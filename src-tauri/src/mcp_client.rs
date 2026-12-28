use crate::config_file;
use crate::gufo_manager::GufoManager;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, RwLock};

const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
const MCP_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MCP_TOOL_CALL_TIMEOUT: Duration = Duration::from_secs(60);
const MCP_MAX_STDIO_LINES_SKIP: usize = 256;

static MCP_RPC_ID: AtomicU64 = AtomicU64::new(1);

fn default_true() -> bool {
    true
}

fn default_max_tool_rounds() -> usize {
    5
}

fn next_rpc_id() -> u64 {
    MCP_RPC_ID.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum McpTransport {
    #[default]
    Stdio,
    Http,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: McpTransport,
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub require_approval: bool,
}

impl Default for McpServerConfig {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            enabled: true,
            transport: McpTransport::Stdio,
            command: String::new(),
            args: Vec::new(),
            env: HashMap::new(),
            url: String::new(),
            headers: HashMap::new(),
            require_approval: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct McpConfig {
    #[serde(default = "default_true")]
    pub builtin_web_search: bool,
    #[serde(default = "default_true")]
    pub builtin_rag_search: bool,
    #[serde(default = "default_true")]
    pub builtin_datetime: bool,
    #[serde(default = "default_true")]
    pub builtin_image_gen: bool,
    #[serde(default = "default_true")]
    pub builtin_code_tools: bool,
    #[serde(default = "default_true")]
    pub auto_approve_builtin: bool,
    #[serde(default = "default_true")]
    pub auto_approve_code_read: bool,
    #[serde(default)]
    pub auto_approve_code_write: bool,
    #[serde(default)]
    pub auto_approve_code_exec: bool,
    #[serde(default = "default_max_tool_rounds")]
    pub max_tool_rounds: usize,
    pub servers: Vec<McpServerConfig>,
}

impl Default for McpConfig {
    fn default() -> Self {
        Self {
            builtin_web_search: true,
            builtin_rag_search: true,
            builtin_datetime: true,
            builtin_image_gen: true,
            builtin_code_tools: true,
            auto_approve_builtin: true,
            auto_approve_code_read: true,
            auto_approve_code_write: false,
            auto_approve_code_exec: false,
            max_tool_rounds: default_max_tool_rounds(),
            servers: Vec::new(),
        }
    }
}

impl McpConfig {
    pub fn normalized(mut self) -> Self {
        self.max_tool_rounds = self.max_tool_rounds.clamp(1, 200);
        for srv in &mut self.servers {
            srv.id = srv.id.trim().to_string();
            srv.name = srv.name.trim().to_string();
            srv.command = srv.command.trim().to_string();
            srv.url = srv.url.trim().to_string();
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolInfo {
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
    pub qualified_name: String,
    pub description: String,
    pub input_schema: Value,
    pub require_approval: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpServerStatus {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: McpTransport,
    pub connected: bool,
    pub tools_count: usize,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolCallResult {
    pub content: String,
    pub is_error: bool,
    pub elapsed_ms: u64,
}

/// 產生滿足 OpenAI function name `[a-zA-Z0-9_-]{1,64}` 限制且穩定的工具識別名稱。
pub fn encode_mcp_tool_name(server_id: &str, tool_name: &str) -> String {
    let sanitize = |raw: &str| -> String {
        let out: String = raw
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let trimmed = out.trim_matches('_');
        if trimmed.is_empty() {
            "x".to_string()
        } else {
            trimmed.to_string()
        }
    };

    let s = sanitize(server_id);
    let t = sanitize(tool_name);
    let full = format!("mcp__{}__{}", s, t);
    if full.len() <= 64 {
        return full;
    }

    // 超長時以 FNV-1a 64-bit 雜湊取 8 位十六進位後綴避免名稱碰撞
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in format!("{}\0{}", server_id, tool_name).bytes() {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let suffix = format!("_{:08x}", (hash & 0xffff_ffff) as u32);
    let s_keep = s.chars().take(18).collect::<String>();
    let prefix = format!("mcp__{}__", s_keep);
    let remain = 64usize.saturating_sub(prefix.len() + suffix.len());
    let t_keep = t.chars().take(remain).collect::<String>();
    format!("{}{}{}", prefix, t_keep, suffix)
}

/// 從 MCP `tools/call` 回傳的 `result` 物件擷取人類與 LLM 可讀文字與 `isError`。
pub fn extract_mcp_tool_content(result: &Value) -> (String, bool) {
    let is_error = result
        .get("isError")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    if let Some(items) = result.get("content").and_then(|v| v.as_array()) {
        let mut parts: Vec<String> = Vec::with_capacity(items.len());
        for item in items {
            let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match item_type {
                "text" => {
                    if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                        parts.push(text.to_string());
                    }
                }
                "image" => {
                    let mime = item
                        .get("mimeType")
                        .and_then(|v| v.as_str())
                        .unwrap_or("image/*");
                    parts.push(format!("[image attachment: {}]", mime));
                }
                "resource" => {
                    if let Some(res) = item.get("resource") {
                        if let Some(text) = res.get("text").and_then(|v| v.as_str()) {
                            let uri = res.get("uri").and_then(|v| v.as_str()).unwrap_or("");
                            if uri.is_empty() {
                                parts.push(text.to_string());
                            } else {
                                parts.push(format!("[resource: {}]\n{}", uri, text));
                            }
                        } else if let Some(uri) = res.get("uri").and_then(|v| v.as_str()) {
                            parts.push(format!("[resource: {}]", uri));
                        }
                    }
                }
                _ => {
                    parts.push(serde_json::to_string(item).unwrap_or_default());
                }
            }
        }
        return (parts.join("\n\n"), is_error);
    }

    if let Some(text) = result.as_str() {
        return (text.to_string(), is_error);
    }

    (
        serde_json::to_string_pretty(result).unwrap_or_else(|_| result.to_string()),
        is_error,
    )
}

/// 解析 Streamable HTTP 的 SSE 回應主體，尋找符合目標 JSON-RPC `id` 的訊息。
pub fn parse_sse_jsonrpc_response(body: &str, expected_id: u64) -> Option<Value> {
    let mut current_data: Vec<&str> = Vec::new();
    let check_event = |lines: &[&str]| -> Option<Value> {
        if lines.is_empty() {
            return None;
        }
        let payload = lines.join("\n");
        let val = serde_json::from_str::<Value>(payload.trim()).ok()?;
        let id_matches = val
            .get("id")
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            == Some(expected_id);
        if id_matches { Some(val) } else { None }
    };

    for raw_line in body.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            if let Some(found) = check_event(&current_data) {
                return Some(found);
            }
            current_data.clear();
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            current_data.push(rest.trim_start());
        }
    }
    check_event(&current_data)
}

fn format_rpc_error(val: &Value) -> String {
    if let Some(err) = val.get("error") {
        let code = err.get("code").and_then(|v| v.as_i64());
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown MCP error");
        return match code {
            Some(c) => format!("MCP Error ({}): {}", c, msg),
            None => format!("MCP Error: {}", msg),
        };
    }
    "MCP 回應缺少 result 欄位".to_string()
}

fn parse_tools_list_result(cfg: &McpServerConfig, result: &Value) -> Vec<McpToolInfo> {
    let Some(arr) = result.get("tools").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let tool_name = item.get("name")?.as_str()?.trim().to_string();
            if tool_name.is_empty() {
                return None;
            }
            let description = item
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let input_schema = item
                .get("inputSchema")
                .cloned()
                .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
            Some(McpToolInfo {
                server_id: cfg.id.clone(),
                server_name: cfg.name.clone(),
                qualified_name: encode_mcp_tool_name(&cfg.id, &tool_name),
                tool_name,
                description,
                input_schema,
                require_approval: cfg.require_approval,
            })
        })
        .collect()
}

struct StdioTransport {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl StdioTransport {
    async fn spawn(cfg: &McpServerConfig) -> Result<Self, String> {
        if cfg.command.trim().is_empty() {
            return Err("Stdio MCP Server 缺少 command 啟動指令。".to_string());
        }
        let mut cmd = Command::new(&cfg.command);
        cmd.args(&cfg.args)
            .envs(&cfg.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(0x0800_0000);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("啟動 MCP 子程序「{}」失敗：{}", cfg.command, e))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "無法取得 MCP 子程序 stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "無法取得 MCP 子程序 stdout".to_string())?;
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = String::new();
                loop {
                    buf.clear();
                    match reader.read_line(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                }
            });
        }

        Ok(Self {
            child,
            stdin,
            stdout: BufReader::new(stdout),
        })
    }

    async fn send_raw(&mut self, msg: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(msg)
            .map_err(|e| format!("序列化 JSON-RPC 訊息失敗：{}", e))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("寫入 MCP stdin 失敗：{}", e))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| format!("flush MCP stdin 失敗：{}", e))?;
        Ok(())
    }

    async fn request(
        &mut self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = next_rpc_id();
        let mut payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        self.send_raw(&payload).await?;

        let read_fut = async {
            let mut line = String::new();
            for _ in 0..MCP_MAX_STDIO_LINES_SKIP {
                line.clear();
                let n = self
                    .stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|e| format!("讀取 MCP stdout 失敗：{}", e))?;
                if n == 0 {
                    return Err("MCP 子程序已提前關閉連線".to_string());
                }
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let matches_id = val
                    .get("id")
                    .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                    == Some(id);
                if matches_id {
                    if val.get("error").is_some() {
                        return Err(format_rpc_error(&val));
                    }
                    return val
                        .get("result")
                        .cloned()
                        .ok_or_else(|| format_rpc_error(&val));
                }
            }
            Err("讀取 MCP 回應超過最大略過行數上限".to_string())
        };

        tokio::time::timeout(timeout, read_fut)
            .await
            .map_err(|_| format!("MCP 呼叫 `{}` 逾時（{}s）", method, timeout.as_secs()))?
    }

    async fn notify(&mut self, method: &str, params: Option<Value>) -> Result<(), String> {
        let mut payload = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        self.send_raw(&payload).await
    }

    async fn shutdown(&mut self) {
        let _ = self.child.kill().await;
    }
}

struct HttpTransport {
    client: reqwest::Client,
    url: String,
    headers: HashMap<String, String>,
    session_id: Option<String>,
}

impl HttpTransport {
    fn new(client: reqwest::Client, cfg: &McpServerConfig) -> Result<Self, String> {
        let url = cfg.url.trim().to_string();
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("HTTP MCP Server 的 URL 必須以 http:// 或 https:// 開頭。".to_string());
        }
        Ok(Self {
            client,
            url,
            headers: cfg.headers.clone(),
            session_id: None,
        })
    }

    async fn post_json(&mut self, payload: &Value, timeout: Duration) -> Result<(reqwest::StatusCode, String, String), String> {
        let mut req = self
            .client
            .post(&self.url)
            .timeout(timeout)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream");
        for (k, v) in &self.headers {
            if !k.trim().is_empty() {
                req = req.header(k.trim(), v.as_str());
            }
        }
        if let Some(ref sid) = self.session_id {
            req = req.header("Mcp-Session-Id", sid);
        }
        let resp = req
            .json(payload)
            .send()
            .await
            .map_err(|e| format!("連線 MCP HTTP 端點失敗：{}", e))?;

        if let Some(sid) = resp
            .headers()
            .get("mcp-session-id")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            self.session_id = Some(sid.to_string());
        }

        let status = resp.status();
        let content_type = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("讀取 MCP HTTP 回應失敗：{}", e))?;
        Ok((status, content_type, text))
    }

    async fn request(
        &mut self,
        method: &str,
        params: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = next_rpc_id();
        let mut payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        let (status, content_type, body) = self.post_json(&payload, timeout).await?;
        if !status.is_success() {
            let preview: String = body.chars().take(300).collect();
            return Err(format!("MCP HTTP {}：{}", status, preview));
        }

        let val = if content_type.contains("text/event-stream") || body.trim_start().starts_with("data:") || body.trim_start().starts_with("event:") {
            parse_sse_jsonrpc_response(&body, id)
                .ok_or_else(|| "無法從 MCP SSE 回應中解析對應的 JSON-RPC 結果".to_string())?
        } else {
            serde_json::from_str::<Value>(&body)
                .map_err(|e| format!("解析 MCP JSON 回應失敗：{}", e))?
        };

        if val.get("error").is_some() {
            return Err(format_rpc_error(&val));
        }
        val.get("result")
            .cloned()
            .ok_or_else(|| format_rpc_error(&val))
    }

    async fn notify(&mut self, method: &str, params: Option<Value>) {
        let mut payload = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        // notifications/initialized 在部分 Streamable HTTP 伺服器可能回 202/204/405，皆視為非致命
        let _ = self.post_json(&payload, Duration::from_secs(10)).await;
    }
}

enum ActiveTransport {
    Stdio(Arc<Mutex<StdioTransport>>),
    Http(Arc<Mutex<HttpTransport>>),
}

struct ActiveSession {
    config: McpServerConfig,
    transport: ActiveTransport,
    tools: Vec<McpToolInfo>,
}

pub struct McpManager {
    config_path: PathBuf,
    http_client: reqwest::Client,
    config: RwLock<McpConfig>,
    sessions: RwLock<HashMap<String, ActiveSession>>,
    errors: RwLock<HashMap<String, String>>,
}

impl Default for McpManager {
    fn default() -> Self {
        Self::new()
    }
}

impl McpManager {
    pub fn new() -> Self {
        let config_path = GufoManager::app_base_dir().join("gufo-studio.mcp.json");
        Self::with_config_path(config_path)
    }

    pub fn with_config_path(config_path: PathBuf) -> Self {
        let loaded = config_file::load::<McpConfig>(&config_path)
            .unwrap_or_default()
            .normalized();
        let http_client = reqwest::Client::builder()
            .timeout(MCP_TOOL_CALL_TIMEOUT)
            .build()
            .unwrap_or_default();
        Self {
            config_path,
            http_client,
            config: RwLock::new(loaded),
            sessions: RwLock::new(HashMap::new()),
            errors: RwLock::new(HashMap::new()),
        }
    }

    pub async fn get_config(&self) -> McpConfig {
        self.config.read().await.clone()
    }

    pub async fn save_config(&self, cfg: McpConfig) -> Result<McpConfig, String> {
        let normalized = cfg.normalized();
        {
            // 寫檔期間持有鎖，避免同時儲存時磁碟與記憶體的內容不一致
            let mut guard = self.config.write().await;
            let (path, to_write) = (self.config_path.clone(), normalized.clone());
            tokio::task::spawn_blocking(move || config_file::write_json_atomic(&path, &to_write))
                .await
                .map_err(|e| format!("儲存設定任務失敗：{}", e))??;
            *guard = normalized.clone();
        }

        // 移除已刪除或停用之 server 的連線
        let active_ids: HashMap<String, bool> = normalized
            .servers
            .iter()
            .map(|s| (s.id.clone(), s.enabled))
            .collect();
        let to_disconnect: Vec<String> = {
            let sessions = self.sessions.read().await;
            sessions
                .keys()
                .filter(|id| !matches!(active_ids.get(*id), Some(true)))
                .cloned()
                .collect()
        };
        for id in to_disconnect {
            self.disconnect_server(&id).await;
        }

        // 同步更新已連線 server 的名稱與 approval 旗標
        {
            let mut sessions = self.sessions.write().await;
            for srv in &normalized.servers {
                if let Some(session) = sessions.get_mut(&srv.id) {
                    session.config.name = srv.name.clone();
                    session.config.require_approval = srv.require_approval;
                    for tool in &mut session.tools {
                        tool.server_name = srv.name.clone();
                        tool.require_approval = srv.require_approval;
                    }
                }
            }
        }

        Ok(normalized)
    }

    pub async fn list_servers_status(&self) -> Vec<McpServerStatus> {
        let cfg = self.config.read().await;
        let sessions = self.sessions.read().await;
        let errors = self.errors.read().await;
        cfg.servers
            .iter()
            .map(|s| {
                let session = sessions.get(&s.id);
                McpServerStatus {
                    id: s.id.clone(),
                    name: s.name.clone(),
                    enabled: s.enabled,
                    transport: s.transport.clone(),
                    connected: session.is_some(),
                    tools_count: session.map(|sess| sess.tools.len()).unwrap_or(0),
                    last_error: errors.get(&s.id).cloned(),
                }
            })
            .collect()
    }

    pub async fn list_all_tools(&self) -> Vec<McpToolInfo> {
        let sessions = self.sessions.read().await;
        let mut all: Vec<McpToolInfo> = sessions
            .values()
            .flat_map(|s| s.tools.iter().cloned())
            .collect();
        all.sort_by(|a, b| a.qualified_name.cmp(&b.qualified_name));
        all
    }

    pub async fn connect_server(&self, server_id: &str) -> Result<McpServerStatus, String> {
        let cfg = {
            let guard = self.config.read().await;
            guard
                .servers
                .iter()
                .find(|s| s.id == server_id)
                .cloned()
                .ok_or_else(|| format!("找不到 MCP Server：{}", server_id))?
        };
        if !cfg.enabled {
            return Err(format!("MCP Server「{}」目前為停用狀態。", cfg.name));
        }

        // 若已連線先關閉舊連線
        self.disconnect_server(server_id).await;

        let init_params = json!({
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {
                "name": "gufo-studio",
                "version": env!("CARGO_PKG_VERSION"),
            }
        });

        let connect_result: Result<(ActiveTransport, Vec<McpToolInfo>), String> =
            match cfg.transport {
                McpTransport::Stdio => async {
                    let mut transport = StdioTransport::spawn(&cfg).await?;
                    if let Err(e) = transport
                        .request("initialize", Some(init_params), MCP_REQUEST_TIMEOUT)
                        .await
                    {
                        transport.shutdown().await;
                        return Err(e);
                    }
                    let _ = transport.notify("notifications/initialized", None).await;
                    let tools_val = match transport
                        .request("tools/list", Some(json!({})), MCP_REQUEST_TIMEOUT)
                        .await
                    {
                        Ok(v) => v,
                        Err(e) => {
                            transport.shutdown().await;
                            return Err(e);
                        }
                    };
                    let tools = parse_tools_list_result(&cfg, &tools_val);
                    Ok((ActiveTransport::Stdio(Arc::new(Mutex::new(transport))), tools))
                }
                .await,
                McpTransport::Http => async {
                    let mut transport = HttpTransport::new(self.http_client.clone(), &cfg)?;
                    transport
                        .request("initialize", Some(init_params), MCP_REQUEST_TIMEOUT)
                        .await?;
                    transport.notify("notifications/initialized", None).await;
                    let tools_val = transport
                        .request("tools/list", Some(json!({})), MCP_REQUEST_TIMEOUT)
                        .await?;
                    let tools = parse_tools_list_result(&cfg, &tools_val);
                    Ok((ActiveTransport::Http(Arc::new(Mutex::new(transport))), tools))
                }
                .await,
            };

        match connect_result {
            Ok((transport, tools)) => {
                let count = tools.len();
                self.sessions.write().await.insert(
                    cfg.id.clone(),
                    ActiveSession {
                        config: cfg.clone(),
                        transport,
                        tools,
                    },
                );
                self.errors.write().await.remove(&cfg.id);
                Ok(McpServerStatus {
                    id: cfg.id,
                    name: cfg.name,
                    enabled: cfg.enabled,
                    transport: cfg.transport,
                    connected: true,
                    tools_count: count,
                    last_error: None,
                })
            }
            Err(err) => {
                self.errors.write().await.insert(cfg.id.clone(), err.clone());
                Err(err)
            }
        }
    }

    pub async fn disconnect_server(&self, server_id: &str) {
        let removed = self.sessions.write().await.remove(server_id);
        if let Some(session) = removed
            && let ActiveTransport::Stdio(t) = session.transport
        {
            t.lock().await.shutdown().await;
        }
    }

    pub async fn disconnect_all(&self) {
        let drained: Vec<ActiveSession> = {
            let mut sessions = self.sessions.write().await;
            sessions.drain().map(|(_, s)| s).collect()
        };
        for session in drained {
            if let ActiveTransport::Stdio(t) = session.transport {
                t.lock().await.shutdown().await;
            }
        }
    }

    pub async fn refresh_tools(&self, server_id: &str) -> Result<Vec<McpToolInfo>, String> {
        let (cfg, transport_clone) = {
            let sessions = self.sessions.read().await;
            let session = sessions
                .get(server_id)
                .ok_or_else(|| format!("MCP Server「{}」尚未連線。", server_id))?;
            let tr = match &session.transport {
                ActiveTransport::Stdio(t) => ActiveTransport::Stdio(t.clone()),
                ActiveTransport::Http(t) => ActiveTransport::Http(t.clone()),
            };
            (session.config.clone(), tr)
        };

        let tools_val = match transport_clone {
            ActiveTransport::Stdio(t) => {
                t.lock()
                    .await
                    .request("tools/list", Some(json!({})), MCP_REQUEST_TIMEOUT)
                    .await?
            }
            ActiveTransport::Http(t) => {
                t.lock()
                    .await
                    .request("tools/list", Some(json!({})), MCP_REQUEST_TIMEOUT)
                    .await?
            }
        };

        let tools = parse_tools_list_result(&cfg, &tools_val);
        if let Some(session) = self.sessions.write().await.get_mut(server_id) {
            session.tools = tools.clone();
        }
        Ok(tools)
    }

    pub async fn call_tool(
        &self,
        server_id: &str,
        tool_name: &str,
        arguments: Value,
    ) -> Result<McpToolCallResult, String> {
        let transport_clone = {
            let sessions = self.sessions.read().await;
            let session = sessions
                .get(server_id)
                .ok_or_else(|| format!("MCP Server「{}」尚未連線。", server_id))?;
            match &session.transport {
                ActiveTransport::Stdio(t) => ActiveTransport::Stdio(t.clone()),
                ActiveTransport::Http(t) => ActiveTransport::Http(t.clone()),
            }
        };

        let params = json!({
            "name": tool_name,
            "arguments": if arguments.is_object() { arguments } else { json!({}) },
        });
        let started = Instant::now();
        let result_val = match transport_clone {
            ActiveTransport::Stdio(t) => {
                t.lock()
                    .await
                    .request("tools/call", Some(params), MCP_TOOL_CALL_TIMEOUT)
                    .await?
            }
            ActiveTransport::Http(t) => {
                t.lock()
                    .await
                    .request("tools/call", Some(params), MCP_TOOL_CALL_TIMEOUT)
                    .await?
            }
        };
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let (content, is_error) = extract_mcp_tool_content(&result_val);
        Ok(McpToolCallResult {
            content,
            is_error,
            elapsed_ms,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gufo_manager::now_unix_millis;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpListener;

    #[test]
    fn test_encode_mcp_tool_name_sanitizes_and_bounds_length() {
        assert_eq!(
            encode_mcp_tool_name("fs-main", "read.file"),
            "mcp__fs-main__read_file"
        );
        let long_a = encode_mcp_tool_name("very-long-server-identifier-name", "do_something_with_very_long_tool_name_alpha");
        let long_b = encode_mcp_tool_name("very-long-server-identifier-name", "do_something_with_very_long_tool_name_beta");
        assert!(long_a.len() <= 64);
        assert!(long_b.len() <= 64);
        assert_ne!(long_a, long_b);
        assert!(long_a.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
    }

    #[test]
    fn test_parse_sse_jsonrpc_response_matches_id() {
        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\nevent: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":42,\"result\":{\"tools\":[{\"name\":\"ping\"}]}}\n\n";
        let found = parse_sse_jsonrpc_response(sse, 42).expect("should find id 42");
        assert_eq!(found["result"]["tools"][0]["name"], "ping");
        assert!(parse_sse_jsonrpc_response(sse, 99).is_none());
    }

    #[tokio::test]
    async fn test_mcp_config_persistence_and_http_lifecycle() {
        let temp_dir = std::env::temp_dir().join(format!(
            "gufo_mcp_test_{}_{}",
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let cfg_path = temp_dir.join("gufo-studio.mcp.json");

        // 啟動簡易模擬 Streamable HTTP MCP Server
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = socket.read(&mut buf).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let Some(body_pos) = req.find("\r\n\r\n") else {
                        return;
                    };
                    let body = &req[body_pos + 4..];
                    let val: Value = serde_json::from_str(body).unwrap_or(json!({}));
                    let method = val.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let id = val.get("id").cloned().unwrap_or(Value::Null);

                    let (status, resp_body, extra_header) = match method {
                        "initialize" => (
                            "200 OK",
                            json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "protocolVersion": "2024-11-05",
                                    "capabilities": { "tools": {} },
                                    "serverInfo": { "name": "mock-mcp", "version": "1.0.0" }
                                }
                            })
                            .to_string(),
                            "Mcp-Session-Id: mock-sess-1\r\n",
                        ),
                        "notifications/initialized" => ("202 Accepted", String::new(), ""),
                        "tools/list" => {
                            assert!(req.contains("mock-sess-1"), "expected Mcp-Session-Id header");
                            (
                                "200 OK",
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "tools": [
                                            {
                                                "name": "echo",
                                                "description": "Echo input text",
                                                "inputSchema": {
                                                    "type": "object",
                                                    "properties": { "text": { "type": "string" } },
                                                    "required": ["text"]
                                                }
                                            }
                                        ]
                                    }
                                })
                                .to_string(),
                                "",
                            )
                        }
                        "tools/call" => {
                            let text = val["params"]["arguments"]["text"]
                                .as_str()
                                .unwrap_or("");
                            (
                                "200 OK",
                                json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "content": [{ "type": "text", "text": format!("ECHO: {}", text) }],
                                        "isError": false
                                    }
                                })
                                .to_string(),
                                "",
                            )
                        }
                        _ => ("404 Not Found", "{}".to_string(), ""),
                    };
                    let resp = format!(
                        "HTTP/1.1 {}\r\nContent-Type: application/json\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                        status,
                        extra_header,
                        resp_body.len(),
                        resp_body
                    );
                    let _ = socket.write_all(resp.as_bytes()).await;
                });
            }
        });

        let manager = McpManager::with_config_path(cfg_path.clone());
        let saved = manager
            .save_config(McpConfig {
                max_tool_rounds: 999, // 應 clamp 至 200
                servers: vec![McpServerConfig {
                    id: "mock".to_string(),
                    name: "Mock MCP".to_string(),
                    enabled: true,
                    transport: McpTransport::Http,
                    url: format!("http://{}/mcp", addr),
                    require_approval: false,
                    ..Default::default()
                }],
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(saved.max_tool_rounds, 200);

        // 重新載入驗證原子持久化
        let reloaded = McpManager::with_config_path(cfg_path);
        assert_eq!(reloaded.get_config().await.servers.len(), 1);

        let status = reloaded.connect_server("mock").await.unwrap();
        assert!(status.connected);
        assert_eq!(status.tools_count, 1);

        let tools = reloaded.list_all_tools().await;
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].qualified_name, "mcp__mock__echo");

        let call_res = reloaded
            .call_tool("mock", "echo", json!({ "text": "hello gufo" }))
            .await
            .unwrap();
        assert!(!call_res.is_error);
        assert_eq!(call_res.content, "ECHO: hello gufo");

        reloaded.disconnect_all().await;
        assert_eq!(reloaded.list_all_tools().await.len(), 0);
        server_task.abort();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_mcp_config_builtin_image_gen_default_and_legacy_deser() {
        let cfg = McpConfig::default();
        assert!(cfg.builtin_image_gen);
        assert!(cfg.builtin_code_tools);
        assert!(cfg.auto_approve_code_read);
        assert!(!cfg.auto_approve_code_write);
        assert!(!cfg.auto_approve_code_exec);

        let legacy: McpConfig = serde_json::from_str(
            r#"{"builtin_web_search":false,"builtin_rag_search":true,"builtin_datetime":true}"#,
        )
        .expect("legacy mcp config json");
        assert!(!legacy.builtin_web_search);
        assert!(legacy.builtin_image_gen);
        assert!(legacy.builtin_code_tools);
        assert!(legacy.auto_approve_code_read);
        assert!(!legacy.auto_approve_code_write);
        assert!(!legacy.auto_approve_code_exec);
    }

    #[tokio::test]
    async fn corrupt_config_is_backed_up_before_saving() {
        use crate::config_file::tests::{backups, temp_dir};
        let dir = temp_dir("mcpconfig");
        let path = dir.join("mcp.json");
        std::fs::write(&path, "{ broken").unwrap();

        let manager = McpManager::with_config_path(path.clone());
        manager.save_config(McpConfig::default()).await.unwrap();
        assert_eq!(backups(&path, "corrupt"), vec![b"{ broken".to_vec()]);
        assert!(crate::config_file::load::<McpConfig>(&path).is_some());
        drop(manager);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
