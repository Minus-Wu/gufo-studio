//! OpenCode、Claude Code、GitHub Copilot (VS Code) 與 GitHub Copilot CLI 的唯讀對話掃描與解析器。
//!
//! 所有外部 SQLite 檔案（`opencode.db`、`.copilot/data.db`）一律先以 [`TempDirGuard`] 複製至
//! 系統暫存目錄後再開啟查詢，絕不寫入任何原始來源目錄。

use crate::agent_import::{
    AgentImageRef, AgentMessage, AgentToolCall, MAX_TITLE_FALLBACK_CHARS, MAX_TOOL_INPUT_CHARS,
    MAX_TOOL_OUTPUT_CHARS, ParsedTranscript, SOURCE_CLAUDE_CODE, TempDirGuard, append_reasoning,
    append_text_block, compact_single_line, copy_sqlite_to_temp, file_mtime_ms, file_uri_to_path,
    is_safe_source_id, parse_rfc3339_millis, save_agent_image_base64, strip_system_reminders,
    summarize_tool_args, truncate_chars_with_ellipsis,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub(crate) struct ScannedItem {
    pub source_id: String,
    pub title: String,
    pub workspace_paths: Vec<String>,
    pub last_activity_at: u64,
    pub size: u64,
    pub is_subagent: bool,
    pub source_kind: String,
}

#[derive(Debug, Clone)]
pub(crate) struct ImportedSourceItem {
    pub source_id: String,
    pub title: String,
    pub workspace_paths: Vec<String>,
    pub parent_source_id: String,
    pub size: u64,
    pub fallback_last_activity_at: u64,
    pub parsed: ParsedTranscript,
}

fn flush_assistant(
    messages: &mut Vec<AgentMessage>,
    current: &mut Option<AgentMessage>,
    pending_tools: &mut HashMap<String, usize>,
) {
    if let Some(msg) = current.take() {
        let has_visible = !msg.content.trim().is_empty()
            || msg.reasoning.as_deref().is_some_and(|r| !r.trim().is_empty())
            || !msg.tool_calls.is_empty()
            || msg.is_error;
        if has_visible {
            messages.push(msg);
        }
    }
    pending_tools.clear();
}

fn normalize_dir_display(raw: &str) -> Option<String> {
    let clean = raw.trim().replace('/', "\\");
    if clean.is_empty() { None } else { Some(clean) }
}

fn summarize_json_input(name: &str, input: Option<&Value>) -> String {
    match input {
        Some(Value::Object(map)) => summarize_tool_args(name, map),
        Some(Value::String(s)) => {
            if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(s) {
                summarize_tool_args(name, &map)
            } else {
                compact_single_line(s, 300)
            }
        }
        Some(other) => compact_single_line(&other.to_string(), 300),
        None => String::new(),
    }
}

fn resolve_file_timestamp(val: &Value) -> u64 {
    match val {
        Value::Number(n) => n.as_u64().unwrap_or(0),
        Value::String(s) => parse_rfc3339_millis(s).unwrap_or(0),
        _ => 0,
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// A. OpenCode（%USERPROFILE%\.local\share\opencode\opencode.db）
// ═══════════════════════════════════════════════════════════════════════════

fn open_opencode_db_copy(root: &Path) -> Result<(TempDirGuard, Connection), String> {
    let src_db = if root.is_file() {
        root.to_path_buf()
    } else {
        root.join("opencode.db")
    };
    if !src_db.is_file() {
        return Err(format!("找不到 OpenCode 資料庫：{}", src_db.display()));
    }
    let tmp = TempDirGuard::new("gufo-agent-opencode")?;
    let dst = copy_sqlite_to_temp(&src_db, tmp.path(), "opencode.db")?;
    let conn =
        Connection::open(&dst).map_err(|e| format!("開啟 OpenCode 資料庫複本失敗：{}", e))?;
    Ok((tmp, conn))
}

pub(crate) fn scan_opencode(root: &Path) -> Result<(Vec<ScannedItem>, Option<String>), String> {
    let (_tmp, conn) = open_opencode_db_copy(root)?;
    let mut stmt = conn
        .prepare(
            "SELECT s.id, COALESCE(s.parent_id, ''), COALESCE(s.directory, ''),
                    COALESCE(s.title, ''), COALESCE(s.time_created, 0),
                    COALESCE(s.time_updated, 0),
                    (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS msg_cnt,
                    COALESCE((SELECT SUM(LENGTH(CAST(p.data AS BLOB))) FROM part p WHERE p.session_id = s.id), 0) AS part_bytes
             FROM session s
             ORDER BY s.time_updated DESC",
        )
        .map_err(|e| format!("查詢 OpenCode 對話清單失敗：{}", e))?;

    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, i64>(4)?.max(0) as u64,
                r.get::<_, i64>(5)?.max(0) as u64,
                r.get::<_, i64>(6)?.max(0) as u64,
                r.get::<_, i64>(7)?.max(0) as u64,
            ))
        })
        .map_err(|e| format!("讀取 OpenCode 對話清單失敗：{}", e))?;

    let mut out = Vec::new();
    for row in rows.flatten() {
        let (id, parent_id, directory, raw_title, created, updated, msg_cnt, part_bytes) = row;
        if msg_cnt == 0 || !is_safe_source_id(&id) {
            continue;
        }
        let title = if raw_title.trim().is_empty() {
            "（未命名對話）".to_string()
        } else {
            raw_title.trim().to_string()
        };
        let workspace_paths = normalize_dir_display(&directory).into_iter().collect();
        let last_activity_at = if updated > 0 { updated } else { created };
        out.push(ScannedItem {
            source_id: id,
            title,
            workspace_paths,
            last_activity_at,
            size: part_bytes.max(msg_cnt),
            is_subagent: !parent_id.trim().is_empty(),
            source_kind: "db".to_string(),
        });
    }
    Ok((out, None))
}

fn parse_opencode_session_from_conn(
    conn: &Connection,
    source_id: &str,
) -> Result<ImportedSourceItem, String> {
    let sess: Option<(String, String, String, u64, u64)> = conn
        .query_row(
            "SELECT COALESCE(parent_id, ''), COALESCE(directory, ''), COALESCE(title, ''),
                    COALESCE(time_created, 0), COALESCE(time_updated, 0)
             FROM session WHERE id = ?1",
            params![source_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get::<_, i64>(3)?.max(0) as u64,
                    r.get::<_, i64>(4)?.max(0) as u64,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("查詢 OpenCode 對話失敗：{}", e))?;

    let (parent_id, directory, raw_title, sess_created, sess_updated) =
        sess.ok_or_else(|| "找不到指定的 OpenCode 對話".to_string())?;

    let mut part_bytes = 0u64;
    let mut parts_by_msg: HashMap<String, Vec<Value>> = HashMap::new();
    {
        let mut p_stmt = conn
            .prepare(
                "SELECT message_id, data FROM part
                 WHERE session_id = ?1
                 ORDER BY time_created ASC, id ASC",
            )
            .map_err(|e| format!("查詢 OpenCode 訊息片段失敗：{}", e))?;
        let p_rows = p_stmt
            .query_map(params![source_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|e| format!("讀取 OpenCode 訊息片段失敗：{}", e))?;
        for row in p_rows.flatten() {
            part_bytes = part_bytes.saturating_add(row.1.len() as u64);
            if let Ok(val) = serde_json::from_str::<Value>(&row.1) {
                parts_by_msg.entry(row.0).or_default().push(val);
            }
        }
    }

    let mut msg_stmt = conn
        .prepare(
            "SELECT id, COALESCE(time_created, 0), data FROM message
             WHERE session_id = ?1
             ORDER BY time_created ASC, id ASC",
        )
        .map_err(|e| format!("查詢 OpenCode 訊息失敗：{}", e))?;
    let m_rows = msg_stmt
        .query_map(params![source_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?.max(0) as u64,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| format!("讀取 OpenCode 訊息失敗：{}", e))?;

    let mut messages: Vec<AgentMessage> = Vec::new();
    let mut current_assistant: Option<AgentMessage> = None;
    let mut dummy_pending: HashMap<String, usize> = HashMap::new();
    let mut handoff_summary = String::new();
    let mut started_at = 0u64;
    let mut last_activity_at = 0u64;
    let mut msg_count = 0usize;
    let mut skipped = 0usize;

    for row in m_rows {
        let Ok((msg_id, time_created, data_str)) = row else {
            skipped += 1;
            continue;
        };
        msg_count += 1;
        let Ok(meta) = serde_json::from_str::<Value>(&data_str) else {
            skipped += 1;
            continue;
        };
        let role = meta.get("role").and_then(Value::as_str).unwrap_or("");
        let ts = meta
            .get("time")
            .and_then(|t| t.get("created"))
            .map(resolve_file_timestamp)
            .filter(|&v| v > 0)
            .unwrap_or(time_created);
        if ts > 0 {
            if started_at == 0 {
                started_at = ts;
            }
            last_activity_at = ts;
        }
        let parts = parts_by_msg.remove(&msg_id).unwrap_or_default();

        match role {
            "user" => {
                flush_assistant(&mut messages, &mut current_assistant, &mut dummy_pending);
                let mut text_buf = String::new();
                for p in &parts {
                    if p.get("type").and_then(Value::as_str) == Some("text")
                        && let Some(t) = p.get("text").and_then(Value::as_str)
                    {
                        append_text_block(&mut text_buf, t);
                    }
                }
                if !text_buf.is_empty() {
                    messages.push(AgentMessage {
                        id: format!("{}-{}", source_id, msg_id),
                        role: "user".to_string(),
                        content: text_buf,
                        reasoning: None,
                        tool_calls: Vec::new(),
                        attachments: Vec::new(),
                        images: Vec::new(),
                        timestamp: ts,
                        model: None,
                        is_error: false,
                    });
                }
            }
            "assistant" => {
                let model = meta
                    .get("modelID")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        meta.get("model")
                            .and_then(|m| m.get("modelID"))
                            .and_then(Value::as_str)
                    })
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let turn = current_assistant.get_or_insert_with(|| AgentMessage {
                    id: format!("{}-{}", source_id, msg_id),
                    role: "assistant".to_string(),
                    content: String::new(),
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
                if turn.model.is_none() {
                    turn.model = model;
                }
                for p in &parts {
                    match p.get("type").and_then(Value::as_str).unwrap_or("") {
                        "text" => {
                            if let Some(t) = p.get("text").and_then(Value::as_str) {
                                append_text_block(&mut turn.content, t);
                            }
                        }
                        "reasoning" => {
                            if let Some(t) = p.get("text").and_then(Value::as_str) {
                                append_reasoning(&mut turn.reasoning, t);
                            }
                        }
                        "tool" => {
                            let name = p
                                .get("tool")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let state = p.get("state");
                            let summary =
                                summarize_json_input(&name, state.and_then(|s| s.get("input")));
                            let status = state
                                .and_then(|s| s.get("status"))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let err_str = state
                                .and_then(|s| s.get("error"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty());
                            let out_str = state
                                .and_then(|s| s.get("output"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .or(err_str);
                            let output = out_str
                                .map(|s| truncate_chars_with_ellipsis(s, MAX_TOOL_OUTPUT_CHARS));
                            turn.tool_calls.push(AgentToolCall {
                                name,
                                summary,
                                input: None,
                                output,
                                images: Vec::new(),
                                is_error: status.eq_ignore_ascii_case("error") || err_str.is_some(),
                            });
                        }
                        "compaction" => {
                            if let Some(t) = p
                                .get("summary")
                                .or_else(|| p.get("text"))
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                handoff_summary = t.to_string();
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    flush_assistant(&mut messages, &mut current_assistant, &mut dummy_pending);

    let title = if raw_title.trim().is_empty() {
        "（未命名對話）".to_string()
    } else {
        raw_title.trim().to_string()
    };
    let final_started = if started_at > 0 { started_at } else { sess_created };
    let final_last = if last_activity_at > 0 {
        last_activity_at
    } else if sess_updated > 0 {
        sess_updated
    } else {
        sess_created
    };

    Ok(ImportedSourceItem {
        source_id: source_id.to_string(),
        title,
        workspace_paths: normalize_dir_display(&directory).into_iter().collect(),
        parent_source_id: parent_id.trim().to_string(),
        size: part_bytes.max(msg_count as u64),
        fallback_last_activity_at: final_last,
        parsed: ParsedTranscript {
            messages,
            handoff_summary,
            started_at: final_started,
            last_activity_at: final_last,
            step_count: msg_count,
            skipped_lines: skipped,
        },
    })
}

pub(crate) fn import_opencode_batch(
    root: &Path,
    source_ids: &[String],
    existing_sizes: &HashMap<String, u64>,
) -> (Vec<ImportedSourceItem>, usize, Vec<String>) {
    let (_tmp, conn) = match open_opencode_db_copy(root) {
        Ok(pair) => pair,
        Err(e) => {
            return (
                Vec::new(),
                0,
                source_ids.iter().map(|id| format!("{}: {}", id, e)).collect(),
            );
        }
    };

    // 先取得目前 size 以避免重複解析未變更的對話
    let mut current_sizes: HashMap<String, u64> = HashMap::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT s.id,
                (SELECT COUNT(*) FROM message m WHERE m.session_id = s.id) AS msg_cnt,
                COALESCE((SELECT SUM(LENGTH(CAST(p.data AS BLOB))) FROM part p WHERE p.session_id = s.id), 0) AS part_bytes
         FROM session s",
    ) && let Ok(rows) = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?.max(0) as u64,
            r.get::<_, i64>(2)?.max(0) as u64,
        ))
    }) {
        for (id, msg_cnt, part_bytes) in rows.flatten() {
            current_sizes.insert(id, part_bytes.max(msg_cnt));
        }
    }

    let mut prepared = Vec::new();
    let mut unchanged = 0usize;
    let mut failed = Vec::new();
    for raw_id in source_ids {
        let id = raw_id.trim();
        if !is_safe_source_id(id) {
            failed.push(format!("{}: 無效的對話識別碼格式", id));
            continue;
        }
        if let (Some(&prev), Some(&curr)) = (existing_sizes.get(id), current_sizes.get(id))
            && prev == curr
        {
            unchanged += 1;
            continue;
        }
        match parse_opencode_session_from_conn(&conn, id) {
            Ok(item) => prepared.push(item),
            Err(e) => failed.push(format!("{}: {}", id, e)),
        }
    }
    (prepared, unchanged, failed)
}

// ═══════════════════════════════════════════════════════════════════════════
// B. Claude Code（%USERPROFILE%\.claude\projects\*\*.jsonl）
// ═══════════════════════════════════════════════════════════════════════════

fn resolve_claude_projects_dir(root: &Path) -> Result<PathBuf, String> {
    let sub = root.join("projects");
    if sub.is_dir() {
        return Ok(sub);
    }
    if root.is_dir() {
        return Ok(root.to_path_buf());
    }
    Err(format!("找不到 Claude Code 對話目錄：{}", root.display()))
}

fn index_claude_files(root: &Path) -> Result<HashMap<String, PathBuf>, String> {
    let projects_dir = resolve_claude_projects_dir(root)?;
    let mut index: HashMap<String, (PathBuf, u64)> = HashMap::new();
    let dirs = std::fs::read_dir(&projects_dir)
        .map_err(|e| format!("讀取 Claude Code 專案目錄失敗：{}", e))?;
    for proj_entry in dirs.flatten() {
        if !proj_entry.file_type().is_ok_and(|ft| ft.is_dir()) {
            continue;
        }
        let Ok(files) = std::fs::read_dir(proj_entry.path()) else {
            continue;
        };
        for file_entry in files.flatten() {
            if !file_entry.file_type().is_ok_and(|ft| ft.is_file()) {
                continue;
            }
            let path = file_entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !is_safe_source_id(stem) {
                continue;
            }
            let mtime = file_mtime_ms(&path);
            let replace = index.get(stem).is_none_or(|(_, old_m)| mtime >= *old_m);
            if replace {
                index.insert(stem.to_string(), (path, mtime));
            }
        }
    }
    Ok(index.into_iter().map(|(k, (p, _))| (k, p)).collect())
}

fn format_tool_input(name: &str, input: Option<&Value>) -> Option<String> {
    let val = input?;
    let lower = name.to_ascii_lowercase();
    let raw = if matches!(
        lower.as_str(),
        "bash" | "powershell" | "shell" | "run_command"
    ) {
        val.get("command")
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| serde_json::to_string_pretty(val).ok())?
    } else if matches!(lower.as_str(), "read" | "read_file" | "view_file") {
        val.get("file_path")
            .or_else(|| val.get("path"))
            .and_then(Value::as_str)
            .map(ToString::to_string)
            .or_else(|| serde_json::to_string_pretty(val).ok())?
    } else {
        serde_json::to_string_pretty(val).ok()?
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(truncate_chars_with_ellipsis(trimmed, MAX_TOOL_INPUT_CHARS))
}

fn extract_tool_file_label(input: Option<&Value>) -> Option<String> {
    let val = input?;
    let raw = val
        .get("file_path")
        .or_else(|| val.get("path"))
        .and_then(Value::as_str)?
        .trim();
    if raw.is_empty() {
        return None;
    }
    raw.rsplit(['/', '\\'])
        .find(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn extract_clean_claude_title(raw: &str) -> String {
    let cleaned = strip_system_reminders(raw);
    if cleaned.is_empty() {
        return String::new();
    }
    let normalized = cleaned.replace("\r\n", "\n");
    let target = if let Some(idx) = normalized.find("\nTask:\n") {
        normalized[idx + "\nTask:\n".len()..].trim()
    } else if let Some(rest) = normalized.strip_prefix("Task:\n") {
        rest.trim()
    } else {
        normalized.trim()
    };
    compact_single_line(target, MAX_TITLE_FALLBACK_CHARS)
}

fn extract_claude_base64_image(
    block: &Value,
    media_root: Option<&Path>,
    source_id: &str,
    label: Option<String>,
) -> Option<AgentImageRef> {
    let root = media_root?;
    let src = block.get("source")?;
    if src.get("type").and_then(Value::as_str) != Some("base64") {
        return None;
    }
    let mime = src.get("media_type").and_then(Value::as_str)?;
    let data = src.get("data").and_then(Value::as_str)?;
    save_agent_image_base64(root, SOURCE_CLAUDE_CODE, source_id, mime, data, label)
}

fn extract_claude_user_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Array(arr)) => {
            let mut out = String::new();
            for item in arr {
                if item.get("type").and_then(Value::as_str) == Some("text")
                    && let Some(t) = item.get("text").and_then(Value::as_str)
                {
                    append_text_block(&mut out, t);
                }
            }
            out
        }
        _ => String::new(),
    }
}

fn quick_scan_claude_file(source_id: &str, path: &Path) -> Option<ScannedItem> {
    let meta = std::fs::metadata(path).ok()?;
    let size = meta.len();
    let mtime_ms = file_mtime_ms(path);
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();

    let mut custom_title: Option<String> = None;
    let mut first_user_title: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut is_subagent = source_id.starts_with("agent-");
    let mut saw_dialog_line = false;
    let mut last_ts = 0u64;

    loop {
        line.clear();
        let Ok(n) = reader.read_line(&mut line) else {
            break;
        };
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.contains("\"custom-title\"")
            && let Ok(v) = serde_json::from_str::<Value>(trimmed)
            && v.get("type").and_then(Value::as_str) == Some("custom-title")
            && let Some(t) = v
                .get("customTitle")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            custom_title = Some(t.to_string());
            continue;
        }
        let need_user = first_user_title.is_none() && trimmed.contains("\"type\":\"user\"");
        let need_cwd = cwd.is_none() && trimmed.contains("\"cwd\"");
        let need_sidechain = !saw_dialog_line
            && (trimmed.contains("\"type\":\"user\"") || trimmed.contains("\"type\":\"assistant\""));
        if !need_user && !need_cwd && !need_sidechain {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if let Some(ts_val) = v.get("timestamp") {
            let ts = resolve_file_timestamp(ts_val);
            if ts > last_ts {
                last_ts = ts;
            }
        }
        let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
        if !saw_dialog_line && (ty == "user" || ty == "assistant") {
            saw_dialog_line = true;
            if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                is_subagent = true;
            }
        }
        if cwd.is_none()
            && let Some(c) = v.get("cwd").and_then(Value::as_str)
            && let Some(norm) = normalize_dir_display(c)
        {
            cwd = Some(norm);
        }
        if first_user_title.is_none()
            && ty == "user"
            && v.get("isMeta").and_then(Value::as_bool) != Some(true)
        {
            let text = extract_claude_user_text(v.get("message").and_then(|m| m.get("content")));
            let title = extract_clean_claude_title(&text);
            if !title.is_empty() {
                first_user_title = Some(title);
            }
        }
    }

    if !saw_dialog_line && custom_title.is_none() {
        return None;
    }

    Some(ScannedItem {
        source_id: source_id.to_string(),
        title: custom_title
            .or(first_user_title)
            .unwrap_or_else(|| "（未命名對話）".to_string()),
        workspace_paths: cwd.into_iter().collect(),
        last_activity_at: if last_ts > 0 { last_ts } else { mtime_ms },
        size,
        is_subagent,
        source_kind: "transcript".to_string(),
    })
}

pub(crate) fn scan_claude_code(root: &Path) -> Result<(Vec<ScannedItem>, Option<String>), String> {
    let index = index_claude_files(root)?;
    let mut out = Vec::new();
    for (id, path) in index {
        if let Some(item) = quick_scan_claude_file(&id, &path) {
            out.push(item);
        }
    }
    Ok((out, None))
}

pub(crate) fn parse_claude_jsonl<R: BufRead>(
    mut reader: R,
    source_id: &str,
    media_root: Option<&Path>,
) -> (ParsedTranscript, Option<String>, Option<String>, bool) {
    let mut messages: Vec<AgentMessage> = Vec::new();
    let mut current_assistant: Option<AgentMessage> = None;
    let mut pending_tools: HashMap<String, usize> = HashMap::new();
    let mut pending_tool_labels: HashMap<String, Option<String>> = HashMap::new();
    let mut handoff_summary = String::new();
    let mut custom_title: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut is_subagent = source_id.starts_with("agent-");
    let mut saw_dialog = false;
    let mut started_at = 0u64;
    let mut last_activity_at = 0u64;
    let mut step_count = 0usize;
    let mut skipped_lines = 0usize;

    let mut line = String::new();
    loop {
        line.clear();
        let n = match reader.read_line(&mut line) {
            Ok(n) => n,
            Err(_) => {
                skipped_lines += 1;
                break;
            }
        };
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // 快速略過佔絕大部分體積的內部追蹤列
        let interesting = trimmed.contains("\"type\":\"user\"")
            || trimmed.contains("\"type\":\"assistant\"")
            || trimmed.contains("\"type\":\"custom-title\"")
            || trimmed.contains("\"type\":\"summary\"")
            || trimmed.contains("\"type\": \"user\"")
            || trimmed.contains("\"type\": \"assistant\"")
            || trimmed.contains("\"type\": \"custom-title\"")
            || trimmed.contains("\"type\": \"summary\"");
        if !interesting {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            skipped_lines += 1;
            continue;
        };
        step_count += 1;
        let ts = v
            .get("timestamp")
            .map(resolve_file_timestamp)
            .unwrap_or(0);
        if ts > 0 {
            if started_at == 0 {
                started_at = ts;
            }
            last_activity_at = ts;
        }
        if cwd.is_none()
            && let Some(c) = v.get("cwd").and_then(Value::as_str)
        {
            cwd = normalize_dir_display(c);
        }

        let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
        match ty {
            "custom-title" => {
                if let Some(t) = v
                    .get("customTitle")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    custom_title = Some(t.to_string());
                }
            }
            "summary" => {
                flush_assistant(&mut messages, &mut current_assistant, &mut pending_tools);
                pending_tool_labels.clear();
                if let Some(s) = v
                    .get("summary")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    handoff_summary = s.to_string();
                    messages.push(AgentMessage {
                        id: format!("{}-sum-{}", source_id, step_count),
                        role: "checkpoint".to_string(),
                        content: s.to_string(),
                        reasoning: None,
                        tool_calls: Vec::new(),
                        attachments: Vec::new(),
                        images: Vec::new(),
                        timestamp: ts,
                        model: None,
                        is_error: false,
                    });
                }
            }
            "user" => {
                if !saw_dialog {
                    saw_dialog = true;
                    if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                        is_subagent = true;
                    }
                }
                if v.get("isMeta").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                let content_val = v.get("message").and_then(|m| m.get("content"));
                match content_val {
                    Some(Value::String(s)) => {
                        let clean = s.trim();
                        if !clean.is_empty() {
                            flush_assistant(
                                &mut messages,
                                &mut current_assistant,
                                &mut pending_tools,
                            );
                            pending_tool_labels.clear();
                            messages.push(AgentMessage {
                                id: format!("{}-{}", source_id, step_count),
                                role: "user".to_string(),
                                content: clean.to_string(),
                                reasoning: None,
                                tool_calls: Vec::new(),
                                attachments: Vec::new(),
                                images: Vec::new(),
                                timestamp: ts,
                                model: None,
                                is_error: false,
                            });
                        }
                    }
                    Some(Value::Array(arr)) => {
                        let mut text_buf = String::new();
                        let mut attachments = Vec::new();
                        let mut msg_images = Vec::new();
                        for item in arr {
                            match item.get("type").and_then(Value::as_str).unwrap_or("") {
                                "tool_result" => {
                                    let tid = item
                                        .get("tool_use_id")
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    let is_err =
                                        item.get("is_error").and_then(Value::as_bool) == Some(true);
                                    let label = pending_tool_labels.get(tid).cloned().flatten();
                                    let mut tool_images = Vec::new();
                                    let out_text = match item.get("content") {
                                        Some(Value::String(s)) => s.trim().to_string(),
                                        Some(Value::Array(parts)) => {
                                            let mut buf = String::new();
                                            for p in parts {
                                                match p.get("type").and_then(Value::as_str).unwrap_or("") {
                                                    "text" => {
                                                        if let Some(t) =
                                                            p.get("text").and_then(Value::as_str)
                                                        {
                                                            append_text_block(&mut buf, t);
                                                        }
                                                    }
                                                    "image" => {
                                                        if let Some(img_ref) =
                                                            extract_claude_base64_image(
                                                                p,
                                                                media_root,
                                                                source_id,
                                                                label.clone(),
                                                            )
                                                        {
                                                            tool_images.push(img_ref);
                                                        }
                                                    }
                                                    _ => {}
                                                }
                                            }
                                            buf
                                        }
                                        _ => String::new(),
                                    };
                                    if let Some(&tool_idx) = pending_tools.get(tid)
                                        && let Some(turn) = current_assistant.as_mut()
                                        && let Some(tc) = turn.tool_calls.get_mut(tool_idx)
                                    {
                                        if !out_text.is_empty() {
                                            tc.output = Some(truncate_chars_with_ellipsis(
                                                &out_text,
                                                MAX_TOOL_OUTPUT_CHARS,
                                            ));
                                        }
                                        if !tool_images.is_empty() {
                                            tc.images.extend(tool_images);
                                        }
                                        if is_err {
                                            tc.is_error = true;
                                        }
                                    }
                                }
                                "text" => {
                                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                                        append_text_block(&mut text_buf, t);
                                    }
                                }
                                "image" => {
                                    if let Some(img_ref) =
                                        extract_claude_base64_image(item, media_root, source_id, None)
                                    {
                                        msg_images.push(img_ref);
                                    } else {
                                        attachments.push("image".to_string());
                                    }
                                }
                                _ => {}
                            }
                        }
                        if !text_buf.is_empty() || !attachments.is_empty() || !msg_images.is_empty()
                        {
                            flush_assistant(
                                &mut messages,
                                &mut current_assistant,
                                &mut pending_tools,
                            );
                            pending_tool_labels.clear();
                            messages.push(AgentMessage {
                                id: format!("{}-{}", source_id, step_count),
                                role: "user".to_string(),
                                content: text_buf,
                                reasoning: None,
                                tool_calls: Vec::new(),
                                attachments,
                                images: msg_images,
                                timestamp: ts,
                                model: None,
                                is_error: false,
                            });
                        }
                    }
                    _ => {}
                }
            }
            "assistant" => {
                if !saw_dialog {
                    saw_dialog = true;
                    if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                        is_subagent = true;
                    }
                }
                let msg_obj = v.get("message");
                let model = msg_obj
                    .and_then(|m| m.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                if let Some(Value::Array(arr)) = msg_obj.and_then(|m| m.get("content")) {
                    for (block_idx, item) in arr.iter().enumerate() {
                        let block_type = item.get("type").and_then(Value::as_str).unwrap_or("");
                        // 遇到新的思考或工具區塊時，若目前步驟已有文字說明，先收尾以保留原始時間軸交錯順序
                        if matches!(block_type, "thinking" | "tool_use" | "server_tool_use")
                            && current_assistant
                                .as_ref()
                                .is_some_and(|t| !t.content.trim().is_empty())
                        {
                            flush_assistant(
                                &mut messages,
                                &mut current_assistant,
                                &mut pending_tools,
                            );
                            pending_tool_labels.clear();
                        }
                        match block_type {
                            "text" => {
                                if let Some(t) = item.get("text").and_then(Value::as_str) {
                                    let turn =
                                        current_assistant.get_or_insert_with(|| AgentMessage {
                                            id: format!("{}-{}-{}", source_id, step_count, block_idx),
                                            role: "assistant".to_string(),
                                            content: String::new(),
                                            reasoning: None,
                                            tool_calls: Vec::new(),
                                            attachments: Vec::new(),
                                            images: Vec::new(),
                                            timestamp: ts,
                                            model: model.clone(),
                                            is_error: false,
                                        });
                                    if turn.model.is_none() {
                                        turn.model = model.clone();
                                    }
                                    append_text_block(&mut turn.content, t);
                                }
                            }
                            "thinking" => {
                                if let Some(t) = item
                                    .get("thinking")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                {
                                    let turn =
                                        current_assistant.get_or_insert_with(|| AgentMessage {
                                            id: format!("{}-{}-{}", source_id, step_count, block_idx),
                                            role: "assistant".to_string(),
                                            content: String::new(),
                                            reasoning: None,
                                            tool_calls: Vec::new(),
                                            attachments: Vec::new(),
                                            images: Vec::new(),
                                            timestamp: ts,
                                            model: model.clone(),
                                            is_error: false,
                                        });
                                    if turn.model.is_none() {
                                        turn.model = model.clone();
                                    }
                                    append_reasoning(&mut turn.reasoning, t);
                                }
                            }
                            "tool_use" | "server_tool_use" => {
                                let name = item
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let tid = item.get("id").and_then(Value::as_str).unwrap_or("");
                                let input_val = item.get("input");
                                let summary = summarize_json_input(&name, input_val);
                                let input_str = format_tool_input(&name, input_val);
                                let file_label = extract_tool_file_label(input_val);
                                let turn = current_assistant.get_or_insert_with(|| AgentMessage {
                                    id: format!("{}-{}-{}", source_id, step_count, block_idx),
                                    role: "assistant".to_string(),
                                    content: String::new(),
                                    reasoning: None,
                                    tool_calls: Vec::new(),
                                    attachments: Vec::new(),
                                    images: Vec::new(),
                                    timestamp: ts,
                                    model: model.clone(),
                                    is_error: false,
                                });
                                if turn.model.is_none() {
                                    turn.model = model.clone();
                                }
                                let tool_idx = turn.tool_calls.len();
                                turn.tool_calls.push(AgentToolCall {
                                    name,
                                    summary,
                                    input: input_str,
                                    output: None,
                                    images: Vec::new(),
                                    is_error: false,
                                });
                                if !tid.is_empty() {
                                    pending_tools.insert(tid.to_string(), tool_idx);
                                    pending_tool_labels.insert(tid.to_string(), file_label);
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }
    flush_assistant(&mut messages, &mut current_assistant, &mut pending_tools);

    (
        ParsedTranscript {
            messages,
            handoff_summary,
            started_at,
            last_activity_at,
            step_count,
            skipped_lines,
        },
        custom_title,
        cwd,
        is_subagent,
    )
}

pub(crate) fn import_claude_code_batch(
    root: &Path,
    source_ids: &[String],
    existing_sizes: &HashMap<String, u64>,
    media_root: &Path,
) -> (Vec<ImportedSourceItem>, usize, Vec<String>) {
    let index = match index_claude_files(root) {
        Ok(idx) => idx,
        Err(e) => {
            return (
                Vec::new(),
                0,
                source_ids.iter().map(|id| format!("{}: {}", id, e)).collect(),
            );
        }
    };
    let mut prepared = Vec::new();
    let mut unchanged = 0usize;
    let mut failed = Vec::new();
    for raw_id in source_ids {
        let id = raw_id.trim();
        if !is_safe_source_id(id) {
            failed.push(format!("{}: 無效的對話識別碼格式", id));
            continue;
        }
        let Some(path) = index.get(id) else {
            failed.push(format!("{}: 找不到 Claude Code 對話檔", id));
            continue;
        };
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        if existing_sizes.get(id) == Some(&size) {
            unchanged += 1;
            continue;
        }
        let file = match File::open(path) {
            Ok(f) => f,
            Err(e) => {
                failed.push(format!("{}: 無法開啟對話檔（{}）", id, e));
                continue;
            }
        };
        let (parsed, custom_title, cwd, is_subagent) =
            parse_claude_jsonl(BufReader::new(file), id, Some(media_root));
        let fallback_title = parsed
            .messages
            .iter()
            .find(|m| m.role == "user" && !m.content.trim().is_empty())
            .map(|m| extract_clean_claude_title(&m.content))
            .filter(|s| !s.is_empty());
        let title = custom_title
            .or(fallback_title)
            .unwrap_or_else(|| "（未命名對話）".to_string());
        let mtime = file_mtime_ms(path);
        prepared.push(ImportedSourceItem {
            source_id: id.to_string(),
            title,
            workspace_paths: cwd.into_iter().collect(),
            parent_source_id: if is_subagent {
                "subagent".to_string()
            } else {
                String::new()
            },
            size,
            fallback_last_activity_at: mtime,
            parsed,
        });
    }
    (prepared, unchanged, failed)
}

// ═══════════════════════════════════════════════════════════════════════════
// C. GitHub Copilot (VS Code)（%APPDATA%\Code\User）
// ═══════════════════════════════════════════════════════════════════════════

fn read_vscode_workspace_paths(ws_dir: &Path) -> Vec<String> {
    let wj = ws_dir.join("workspace.json");
    let Ok(raw) = std::fs::read_to_string(wj) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for key in ["folder", "workspace"] {
        if let Some(uri) = v.get(key).and_then(Value::as_str)
            && let Some(path) = file_uri_to_path(uri)
        {
            out.push(path);
        }
    }
    out
}

fn collect_chat_session_files(
    cs_dir: &Path,
    ws_paths: &[String],
    out: &mut HashMap<String, (PathBuf, Vec<String>, u64)>,
) {
    let Ok(entries) = std::fs::read_dir(cs_dir) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|ft| ft.is_file()) {
            continue;
        }
        let path = entry.path();
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if ext != "jsonl" && ext != "json" {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if !is_safe_source_id(stem) {
            continue;
        }
        let mtime = file_mtime_ms(&path);
        let replace = out.get(stem).is_none_or(|(_, _, old_m)| mtime >= *old_m);
        if replace {
            out.insert(stem.to_string(), (path, ws_paths.to_vec(), mtime));
        }
    }
}

fn index_vscode_chat_files(root: &Path) -> Result<HashMap<String, (PathBuf, Vec<String>)>, String> {
    let mut out: HashMap<String, (PathBuf, Vec<String>, u64)> = HashMap::new();
    let ws_storage = if root.join("workspaceStorage").is_dir() {
        Some(root.join("workspaceStorage"))
    } else if root.file_name().and_then(|n| n.to_str()) == Some("workspaceStorage")
        && root.is_dir()
    {
        Some(root.to_path_buf())
    } else {
        None
    };
    let empty_dir = root.join("globalStorage").join("emptyWindowChatSessions");
    if ws_storage.is_none() && !empty_dir.is_dir() {
        return Err(format!("找不到 VS Code Copilot 對話目錄：{}", root.display()));
    }
    if let Some(ws_root) = ws_storage
        && let Ok(entries) = std::fs::read_dir(ws_root)
    {
        for entry in entries.flatten() {
            if !entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                continue;
            }
            let ws_dir = entry.path();
            let cs_dir = ws_dir.join("chatSessions");
            if cs_dir.is_dir() {
                let ws_paths = read_vscode_workspace_paths(&ws_dir);
                collect_chat_session_files(&cs_dir, &ws_paths, &mut out);
            }
        }
    }
    if empty_dir.is_dir() {
        collect_chat_session_files(&empty_dir, &[], &mut out);
    }
    Ok(out.into_iter().map(|(k, (p, ws, _))| (k, (p, ws))).collect())
}

fn should_skip_vscode_patch(keys: &[Value]) -> bool {
    if let Some(k0) = keys.first().and_then(Value::as_str)
        && matches!(k0, "inputState" | "hasPendingEdits" | "pendingRequests")
    {
        return true;
    }
    if keys.len() >= 3
        && let Some(k2) = keys[2].as_str()
        && matches!(
            k2,
            "selections"
                | "followups"
                | "contentReferences"
                | "codeCitations"
                | "responseMarkdownInfo"
                | "variableData"
                | "modelState"
        )
    {
        return true;
    }
    false
}

fn ensure_array_index(arr: &mut Vec<Value>, idx: usize) -> &mut Value {
    if arr.len() <= idx {
        arr.resize(idx + 1, Value::Null);
    }
    &mut arr[idx]
}

fn apply_vscode_patch(state: &mut Value, kind: u64, keys: &[Value], val: Value, splice_idx: Option<usize>) {
    if keys.is_empty() || should_skip_vscode_patch(keys) {
        return;
    }
    let mut cur = state;
    for key in &keys[..keys.len() - 1] {
        match key {
            Value::String(k) => {
                if !cur.is_object() {
                    *cur = Value::Object(serde_json::Map::new());
                }
                let map = cur.as_object_mut().expect("object above");
                cur = map.entry(k.clone()).or_insert_with(|| Value::Object(serde_json::Map::new()));
            }
            Value::Number(n) => {
                let Some(idx) = n.as_u64().map(|u| u as usize) else {
                    return;
                };
                if !cur.is_array() {
                    *cur = Value::Array(Vec::new());
                }
                let arr = cur.as_array_mut().expect("array above");
                cur = ensure_array_index(arr, idx);
            }
            _ => return,
        }
    }
    let last = &keys[keys.len() - 1];
    if kind == 1 {
        match last {
            Value::String(k) => {
                if !cur.is_object() {
                    *cur = Value::Object(serde_json::Map::new());
                }
                cur.as_object_mut().expect("object above").insert(k.clone(), val);
            }
            Value::Number(n) => {
                if let Some(idx) = n.as_u64().map(|u| u as usize) {
                    if !cur.is_array() {
                        *cur = Value::Array(Vec::new());
                    }
                    let slot = ensure_array_index(cur.as_array_mut().expect("array above"), idx);
                    *slot = val;
                }
            }
            _ => {}
        }
    } else if kind == 2 {
        let target = match last {
            Value::String(k) => {
                if !cur.is_object() {
                    *cur = Value::Object(serde_json::Map::new());
                }
                cur.as_object_mut()
                    .expect("object above")
                    .entry(k.clone())
                    .or_insert_with(|| Value::Array(Vec::new()))
            }
            Value::Number(n) => {
                let Some(idx) = n.as_u64().map(|u| u as usize) else {
                    return;
                };
                if !cur.is_array() {
                    *cur = Value::Array(Vec::new());
                }
                ensure_array_index(cur.as_array_mut().expect("array above"), idx)
            }
            _ => return,
        };
        if !target.is_array() {
            *target = Value::Array(Vec::new());
        }
        let arr = target.as_array_mut().expect("array above");
        if let Some(i) = splice_idx
            && i <= arr.len()
        {
            arr.truncate(i);
        }
        if let Value::Array(items) = val {
            arr.extend(items);
        }
    }
}

fn extract_str_or_value(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) => {
            let clean = s.trim();
            if clean.is_empty() { None } else { Some(clean.to_string()) }
        }
        Some(Value::Object(map)) => map
            .get("value")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        _ => None,
    }
}

fn extract_vscode_state_messages(
    state: &Value,
    source_id: &str,
) -> (ParsedTranscript, Option<String>) {
    let custom_title = state
        .get("customTitle")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let creation_date = state
        .get("creationDate")
        .map(resolve_file_timestamp)
        .unwrap_or(0);

    let mut messages = Vec::new();
    let mut started_at = creation_date;
    let mut last_activity_at = creation_date;
    let mut step_count = 0usize;

    if let Some(reqs) = state.get("requests").and_then(Value::as_array) {
        for (idx, req) in reqs.iter().enumerate() {
            step_count += 1;
            let ts = req
                .get("timestamp")
                .map(resolve_file_timestamp)
                .filter(|&t| t > 0)
                .unwrap_or(creation_date);
            if ts > 0 {
                if started_at == 0 || ts < started_at {
                    started_at = ts;
                }
                if ts > last_activity_at {
                    last_activity_at = ts;
                }
            }
            let user_text = req
                .get("message")
                .and_then(|m| m.get("text"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !user_text.is_empty() {
                messages.push(AgentMessage {
                    id: format!("{}-u-{}", source_id, idx),
                    role: "user".to_string(),
                    content: user_text.to_string(),
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
            }

            let model = req
                .get("modelId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let mut content = String::new();
            let mut md_buf = String::new();
            let mut reasoning: Option<String> = None;
            let mut tool_calls = Vec::new();
            let mut is_error = false;

            if let Some(resp) = req.get("response").and_then(Value::as_array) {
                for part in resp {
                    let kind = part.get("kind").and_then(Value::as_str).unwrap_or("");
                    match kind {
                        "thinking" => {
                            if let Some(t) = extract_str_or_value(part.get("value")) {
                                append_reasoning(&mut reasoning, &t);
                            }
                        }
                        "toolInvocationSerialized" => {
                            let name = part
                                .get("toolId")
                                .and_then(Value::as_str)
                                .or_else(|| {
                                    part.get("source")
                                        .and_then(|s| s.get("label"))
                                        .and_then(Value::as_str)
                                })
                                .unwrap_or("tool")
                                .to_string();
                            let summary = extract_str_or_value(part.get("invocationMessage"))
                                .or_else(|| {
                                    part.get("toolSpecificData")
                                        .and_then(|d| d.get("description"))
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string)
                                })
                                .unwrap_or_default();
                            let output = extract_str_or_value(part.get("pastTenseMessage"))
                                .map(|s| truncate_chars_with_ellipsis(&s, MAX_TOOL_OUTPUT_CHARS));
                            tool_calls.push(AgentToolCall {
                                name,
                                summary: truncate_chars_with_ellipsis(&summary, 300),
                                input: None,
                                output,
                                images: Vec::new(),
                                is_error: false,
                            });
                        }
                        "textEditGroup" => {
                            let path_str = part
                                .get("uri")
                                .and_then(|u| u.get("fsPath").or_else(|| u.get("path")))
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            tool_calls.push(AgentToolCall {
                                name: "edit_file".to_string(),
                                summary: truncate_chars_with_ellipsis(path_str, 300),
                                input: None,
                                output: None,
                                images: Vec::new(),
                                is_error: false,
                            });
                        }
                        "" => {
                            if let Some(s) = part.get("value").and_then(Value::as_str) {
                                md_buf.push_str(s);
                            }
                        }
                        _ => {}
                    }
                }
            }
            if !md_buf.trim().is_empty() {
                append_text_block(&mut content, &md_buf);
            }
            if let Some(err_msg) = req
                .get("result")
                .and_then(|r| r.get("errorDetails"))
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                is_error = true;
                append_text_block(&mut content, &format!("⚠️ {}", err_msg));
            }

            if !content.is_empty() || reasoning.is_some() || !tool_calls.is_empty() || is_error {
                messages.push(AgentMessage {
                    id: format!("{}-a-{}", source_id, idx),
                    role: "assistant".to_string(),
                    content,
                    reasoning,
                    tool_calls,
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model,
                    is_error,
                });
            }
        }
    }

    (
        ParsedTranscript {
            messages,
            handoff_summary: String::new(),
            started_at,
            last_activity_at,
            step_count,
            skipped_lines: 0,
        },
        custom_title,
    )
}

fn quick_scan_vscode_file(source_id: &str, path: &Path, ws_paths: &[String]) -> Option<ScannedItem> {
    let meta = std::fs::metadata(path).ok()?;
    let size = meta.len();
    let mtime = file_mtime_ms(path);
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    let mut custom_title: Option<String> = None;
    let mut first_req_title: Option<String> = None;
    let mut creation_date = 0u64;

    if ext == "json" {
        let raw = std::fs::read_to_string(path).ok()?;
        let v: Value = serde_json::from_str(&raw).ok()?;
        custom_title = v
            .get("customTitle")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        creation_date = v.get("creationDate").map(resolve_file_timestamp).unwrap_or(0);
        first_req_title = v
            .get("requests")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .and_then(|r| r.get("message"))
            .and_then(|m| m.get("text"))
            .and_then(Value::as_str)
            .map(|s| compact_single_line(s, MAX_TITLE_FALLBACK_CHARS))
            .filter(|s| !s.is_empty());
    } else {
        let file = File::open(path).ok()?;
        let mut reader = BufReader::new(file);
        let mut line = String::new();
        let mut first_line = true;
        loop {
            line.clear();
            let Ok(n) = reader.read_line(&mut line) else {
                break;
            };
            if n == 0 {
                break;
            }
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if first_line {
                first_line = false;
                if let Ok(v) = serde_json::from_str::<Value>(trimmed)
                    && let Some(root) = v.get("v")
                {
                    creation_date = root
                        .get("creationDate")
                        .map(resolve_file_timestamp)
                        .unwrap_or(0);
                    if let Some(t) = root
                        .get("customTitle")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        custom_title = Some(t.to_string());
                    }
                    if let Some(t) = root
                        .get("requests")
                        .and_then(Value::as_array)
                        .and_then(|a| a.first())
                        .and_then(|r| r.get("message"))
                        .and_then(|m| m.get("text"))
                        .and_then(Value::as_str)
                        .map(|s| compact_single_line(s, MAX_TITLE_FALLBACK_CHARS))
                        .filter(|s| !s.is_empty())
                    {
                        first_req_title = Some(t);
                    }
                }
                continue;
            }
            if trimmed.contains("\"customTitle\"")
                && let Ok(v) = serde_json::from_str::<Value>(trimmed)
                && v.get("kind").and_then(Value::as_u64) == Some(1)
                && v.get("k")
                    .and_then(Value::as_array)
                    .is_some_and(|k| k.len() == 1 && k[0].as_str() == Some("customTitle"))
                && let Some(t) = v
                    .get("v")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                custom_title = Some(t.to_string());
                continue;
            }
            if first_req_title.is_none()
                && trimmed.contains("\"k\":[\"requests\"]")
                && let Ok(v) = serde_json::from_str::<Value>(trimmed)
                && let Some(t) = v
                    .get("v")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(|r| r.get("message"))
                    .and_then(|m| m.get("text"))
                    .and_then(Value::as_str)
                    .map(|s| compact_single_line(s, MAX_TITLE_FALLBACK_CHARS))
                    .filter(|s| !s.is_empty())
            {
                first_req_title = Some(t);
            }
        }
    }

    if custom_title.is_none() && first_req_title.is_none() {
        return None;
    }

    Some(ScannedItem {
        source_id: source_id.to_string(),
        title: custom_title
            .or(first_req_title)
            .unwrap_or_else(|| "（未命名對話）".to_string()),
        workspace_paths: ws_paths.to_vec(),
        last_activity_at: if mtime > 0 { mtime } else { creation_date },
        size,
        is_subagent: false,
        source_kind: ext.to_string(),
    })
}

pub(crate) fn scan_copilot_vscode(root: &Path) -> Result<(Vec<ScannedItem>, Option<String>), String> {
    let index = index_vscode_chat_files(root)?;
    let mut out = Vec::new();
    for (id, (path, ws_paths)) in index {
        if let Some(item) = quick_scan_vscode_file(&id, &path, &ws_paths) {
            out.push(item);
        }
    }
    Ok((out, None))
}

pub(crate) fn parse_vscode_chat_file(
    path: &Path,
    source_id: &str,
) -> Result<(ParsedTranscript, Option<String>), String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    if ext == "json" {
        let raw = std::fs::read_to_string(path).map_err(|e| format!("讀取對話檔失敗：{}", e))?;
        let state: Value =
            serde_json::from_str(&raw).map_err(|e| format!("解析對話 JSON 失敗：{}", e))?;
        return Ok(extract_vscode_state_messages(&state, source_id));
    }

    let file = File::open(path).map_err(|e| format!("開啟對話檔失敗：{}", e))?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut state = Value::Object(serde_json::Map::new());
    let mut skipped = 0usize;

    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("讀取對話檔內容失敗：{}", e))?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(patch) = serde_json::from_str::<Value>(trimmed) else {
            skipped += 1;
            continue;
        };
        let kind = patch.get("kind").and_then(Value::as_u64).unwrap_or(99);
        match kind {
            0 => {
                if let Some(v) = patch.get("v").cloned() {
                    state = v;
                }
            }
            1 | 2 => {
                if let (Some(keys), Some(val)) =
                    (patch.get("k").and_then(Value::as_array), patch.get("v").cloned())
                {
                    let splice_idx = patch.get("i").and_then(Value::as_u64).map(|u| u as usize);
                    apply_vscode_patch(&mut state, kind, keys, val, splice_idx);
                }
            }
            _ => {}
        }
    }

    let (mut parsed, title) = extract_vscode_state_messages(&state, source_id);
    parsed.skipped_lines = skipped;
    Ok((parsed, title))
}

pub(crate) fn import_copilot_vscode_batch(
    root: &Path,
    source_ids: &[String],
    existing_sizes: &HashMap<String, u64>,
) -> (Vec<ImportedSourceItem>, usize, Vec<String>) {
    let index = match index_vscode_chat_files(root) {
        Ok(idx) => idx,
        Err(e) => {
            return (
                Vec::new(),
                0,
                source_ids.iter().map(|id| format!("{}: {}", id, e)).collect(),
            );
        }
    };
    let mut prepared = Vec::new();
    let mut unchanged = 0usize;
    let mut failed = Vec::new();
    for raw_id in source_ids {
        let id = raw_id.trim();
        if !is_safe_source_id(id) {
            failed.push(format!("{}: 無效的對話識別碼格式", id));
            continue;
        }
        let Some((path, ws_paths)) = index.get(id) else {
            failed.push(format!("{}: 找不到 VS Code Copilot 對話檔", id));
            continue;
        };
        let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        if existing_sizes.get(id) == Some(&size) {
            unchanged += 1;
            continue;
        }
        match parse_vscode_chat_file(path, id) {
            Ok((parsed, custom_title)) => {
                let fallback_title = parsed
                    .messages
                    .iter()
                    .find(|m| m.role == "user" && !m.content.trim().is_empty())
                    .map(|m| compact_single_line(&m.content, MAX_TITLE_FALLBACK_CHARS))
                    .filter(|s| !s.is_empty());
                let title = custom_title
                    .or(fallback_title)
                    .unwrap_or_else(|| "（未命名對話）".to_string());
                let mtime = file_mtime_ms(path);
                prepared.push(ImportedSourceItem {
                    source_id: id.to_string(),
                    title,
                    workspace_paths: ws_paths.clone(),
                    parent_source_id: String::new(),
                    size,
                    fallback_last_activity_at: mtime,
                    parsed,
                });
            }
            Err(e) => failed.push(format!("{}: {}", id, e)),
        }
    }
    (prepared, unchanged, failed)
}

// ═══════════════════════════════════════════════════════════════════════════
// D. GitHub Copilot CLI（%USERPROFILE%\.copilot）
// ═══════════════════════════════════════════════════════════════════════════

fn resolve_copilot_session_state_dir(root: &Path) -> Result<(PathBuf, Option<PathBuf>), String> {
    let sub = root.join("session-state");
    if sub.is_dir() {
        let db = root.join("data.db");
        return Ok((sub, db.is_file().then_some(db)));
    }
    if root.is_dir() {
        let parent_db = root.parent().map(|p| p.join("data.db")).filter(|p| p.is_file());
        return Ok((root.to_path_buf(), parent_db));
    }
    Err(format!("找不到 GitHub Copilot CLI 對話目錄：{}", root.display()))
}

fn read_copilot_db_titles(db_path: Option<&Path>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(src) = db_path else {
        return map;
    };
    let Ok(tmp) = TempDirGuard::new("gufo-agent-copilot-db") else {
        return map;
    };
    let Ok(dst) = copy_sqlite_to_temp(src, tmp.path(), "data.db") else {
        return map;
    };
    let Ok(conn) = Connection::open(&dst) else {
        return map;
    };
    if let Ok(mut stmt) = conn.prepare("SELECT id, COALESCE(title, '') FROM sessions")
        && let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
    {
        for (id, title) in rows.flatten() {
            let clean = title.trim();
            if !clean.is_empty() {
                map.insert(id, clean.to_string());
            }
        }
    }
    map
}

#[derive(Default)]
struct CopilotWorkspaceMeta {
    cwd: Option<String>,
    git_root: Option<String>,
    summary: Option<String>,
    updated_at: u64,
}

fn read_copilot_workspace_yaml(path: &Path) -> CopilotWorkspaceMeta {
    let mut meta = CopilotWorkspaceMeta::default();
    let Ok(raw) = std::fs::read_to_string(path) else {
        return meta;
    };
    for line in raw.lines() {
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim().trim_matches('"').trim_matches('\'');
        if val.is_empty() {
            continue;
        }
        match key {
            "cwd" => meta.cwd = normalize_dir_display(val),
            "git_root" => meta.git_root = normalize_dir_display(val),
            "summary" => meta.summary = Some(val.to_string()),
            "updated_at" => meta.updated_at = parse_rfc3339_millis(val).unwrap_or(0),
            "created_at" if meta.updated_at == 0 => {
                meta.updated_at = parse_rfc3339_millis(val).unwrap_or(0);
            }
            _ => {}
        }
    }
    meta
}

pub(crate) fn parse_copilot_cli_events<R: BufRead>(
    mut reader: R,
    source_id: &str,
) -> (ParsedTranscript, Option<String>, Vec<String>) {
    let mut messages: Vec<AgentMessage> = Vec::new();
    let mut current_assistant: Option<AgentMessage> = None;
    let mut pending_tools: HashMap<String, usize> = HashMap::new();
    let mut handoff_summary = String::new();
    let mut renamed_title: Option<String> = None;
    let mut ws_paths: Vec<String> = Vec::new();
    let mut started_at = 0u64;
    let mut last_activity_at = 0u64;
    let mut step_count = 0usize;
    let mut skipped_lines = 0usize;

    let mut line = String::new();
    loop {
        line.clear();
        let n = match reader.read_line(&mut line) {
            Ok(n) => n,
            Err(_) => {
                skipped_lines += 1;
                break;
            }
        };
        if n == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            skipped_lines += 1;
            continue;
        };
        step_count += 1;
        let ts = v.get("timestamp").map(resolve_file_timestamp).unwrap_or(0);
        if ts > 0 {
            if started_at == 0 {
                started_at = ts;
            }
            last_activity_at = ts;
        }
        let data = v.get("data");
        match v.get("type").and_then(Value::as_str).unwrap_or("") {
            "session.start" | "session.resume" => {
                if ws_paths.is_empty()
                    && let Some(ctx) = data.and_then(|d| d.get("context"))
                    && let Some(p) = ctx
                        .get("gitRoot")
                        .or_else(|| ctx.get("cwd"))
                        .and_then(Value::as_str)
                        .and_then(normalize_dir_display)
                {
                    ws_paths.push(p);
                }
            }
            "user.message" => {
                flush_assistant(&mut messages, &mut current_assistant, &mut pending_tools);
                if let Some(content) = data
                    .and_then(|d| d.get("content"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    messages.push(AgentMessage {
                        id: format!("{}-u-{}", source_id, step_count),
                        role: "user".to_string(),
                        content: content.to_string(),
                        reasoning: None,
                        tool_calls: Vec::new(),
                        attachments: Vec::new(),
                        images: Vec::new(),
                        timestamp: ts,
                        model: None,
                        is_error: false,
                    });
                }
            }
            "assistant.message" => {
                let model = data
                    .and_then(|d| d.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let turn = current_assistant.get_or_insert_with(|| AgentMessage {
                    id: format!("{}-a-{}", source_id, step_count),
                    role: "assistant".to_string(),
                    content: String::new(),
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
                if turn.model.is_none() {
                    turn.model = model;
                }
                if let Some(d) = data {
                    if let Some(c) = d.get("content").and_then(Value::as_str) {
                        append_text_block(&mut turn.content, c);
                    }
                    if let Some(r) = d
                        .get("reasoningText")
                        .or_else(|| d.get("thinking"))
                        .and_then(Value::as_str)
                    {
                        append_reasoning(&mut turn.reasoning, r);
                    }
                    if let Some(Value::Array(reqs)) = d.get("toolRequests") {
                        for req in reqs {
                            let name = req
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let tid = req.get("toolCallId").and_then(Value::as_str).unwrap_or("");
                            let args = req.get("arguments");
                            if name == "rename_session"
                                && let Some(t) = args
                                    .and_then(|a| a.get("title"))
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                            {
                                renamed_title = Some(t.to_string());
                            }
                            let summary = summarize_json_input(&name, args);
                            let idx = turn.tool_calls.len();
                            turn.tool_calls.push(AgentToolCall {
                                name,
                                summary,
                                input: None,
                                output: None,
                                images: Vec::new(),
                                is_error: false,
                            });
                            if !tid.is_empty() {
                                pending_tools.insert(tid.to_string(), idx);
                            }
                        }
                    }
                }
            }
            "tool.execution_complete" => {
                if let Some(d) = data {
                    let tid = d.get("toolCallId").and_then(Value::as_str).unwrap_or("");
                    let success = d.get("success").and_then(Value::as_bool).unwrap_or(true);
                    let out = d
                        .get("result")
                        .and_then(|r| r.get("content"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if let Some(&idx) = pending_tools.get(tid)
                        && let Some(turn) = current_assistant.as_mut()
                        && let Some(tc) = turn.tool_calls.get_mut(idx)
                    {
                        if let Some(text) = out {
                            tc.output =
                                Some(truncate_chars_with_ellipsis(text, MAX_TOOL_OUTPUT_CHARS));
                        }
                        if !success {
                            tc.is_error = true;
                        }
                    }
                }
            }
            "session.compaction_complete" => {
                flush_assistant(&mut messages, &mut current_assistant, &mut pending_tools);
                if let Some(sum) = data
                    .and_then(|d| d.get("summaryContent"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    handoff_summary = sum.to_string();
                    messages.push(AgentMessage {
                        id: format!("{}-cp-{}", source_id, step_count),
                        role: "checkpoint".to_string(),
                        content: sum.to_string(),
                        reasoning: None,
                        tool_calls: Vec::new(),
                        attachments: Vec::new(),
                        images: Vec::new(),
                        timestamp: ts,
                        model: None,
                        is_error: false,
                    });
                }
            }
            "session.task_complete" => {
                if handoff_summary.is_empty()
                    && let Some(sum) = data
                        .and_then(|d| d.get("summary"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    handoff_summary = sum.to_string();
                }
            }
            "session.error" => {
                let turn = current_assistant.get_or_insert_with(|| AgentMessage {
                    id: format!("{}-err-{}", source_id, step_count),
                    role: "assistant".to_string(),
                    content: String::new(),
                    reasoning: None,
                    tool_calls: Vec::new(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    timestamp: ts,
                    model: None,
                    is_error: false,
                });
                turn.is_error = true;
                let msg = data
                    .and_then(|d| d.get("message"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("執行失敗");
                append_text_block(&mut turn.content, &format!("⚠️ {}", msg));
            }
            _ => {}
        }
    }
    flush_assistant(&mut messages, &mut current_assistant, &mut pending_tools);

    (
        ParsedTranscript {
            messages,
            handoff_summary,
            started_at,
            last_activity_at,
            step_count,
            skipped_lines,
        },
        renamed_title,
        ws_paths,
    )
}

fn quick_scan_copilot_events(path: &Path) -> (Option<String>, Option<String>) {
    let Ok(file) = File::open(path) else {
        return (None, None);
    };
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut first_user: Option<String> = None;
    let mut ws: Option<String> = None;
    loop {
        line.clear();
        let Ok(n) = reader.read_line(&mut line) else {
            break;
        };
        if n == 0 || (first_user.is_some() && ws.is_some()) {
            break;
        }
        let trimmed = line.trim();
        if ws.is_none()
            && (trimmed.contains("\"session.start\"") || trimmed.contains("\"session.resume\""))
            && let Ok(v) = serde_json::from_str::<Value>(trimmed)
        {
            ws = v
                .get("data")
                .and_then(|d| d.get("context"))
                .and_then(|c| c.get("gitRoot").or_else(|| c.get("cwd")))
                .and_then(Value::as_str)
                .and_then(normalize_dir_display);
        } else if first_user.is_none()
            && trimmed.contains("\"user.message\"")
            && let Ok(v) = serde_json::from_str::<Value>(trimmed)
            && let Some(c) = v
                .get("data")
                .and_then(|d| d.get("content"))
                .and_then(Value::as_str)
        {
            let title = compact_single_line(c, MAX_TITLE_FALLBACK_CHARS);
            if !title.is_empty() {
                first_user = Some(title);
            }
        }
    }
    (first_user, ws)
}

pub(crate) fn scan_copilot_cli(root: &Path) -> Result<(Vec<ScannedItem>, Option<String>), String> {
    let (session_dir, db_path) = resolve_copilot_session_state_dir(root)?;
    let db_titles = read_copilot_db_titles(db_path.as_deref());
    let entries = std::fs::read_dir(&session_dir)
        .map_err(|e| format!("讀取 GitHub Copilot CLI 對話目錄失敗：{}", e))?;
    let mut out = Vec::new();
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|ft| ft.is_dir()) {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        if id.starts_with('.') || !is_safe_source_id(&id) {
            continue;
        }
        let events_path = entry.path().join("events.jsonl");
        if !events_path.is_file() {
            continue;
        }
        let size = std::fs::metadata(&events_path).map(|m| m.len()).unwrap_or(0);
        let mtime = file_mtime_ms(&events_path);
        let yaml_meta = read_copilot_workspace_yaml(&entry.path().join("workspace.yaml"));
        let (first_user, ev_ws) = quick_scan_copilot_events(&events_path);
        let title = db_titles
            .get(&id)
            .cloned()
            .or(yaml_meta.summary)
            .or(first_user)
            .unwrap_or_else(|| "（未命名對話）".to_string());
        let ws = yaml_meta.git_root.or(yaml_meta.cwd).or(ev_ws);
        out.push(ScannedItem {
            source_id: id,
            title,
            workspace_paths: ws.into_iter().collect(),
            last_activity_at: if yaml_meta.updated_at > 0 {
                yaml_meta.updated_at
            } else {
                mtime
            },
            size,
            is_subagent: false,
            source_kind: "events".to_string(),
        });
    }
    Ok((out, None))
}

pub(crate) fn import_copilot_cli_batch(
    root: &Path,
    source_ids: &[String],
    existing_sizes: &HashMap<String, u64>,
) -> (Vec<ImportedSourceItem>, usize, Vec<String>) {
    let (session_dir, db_path) = match resolve_copilot_session_state_dir(root) {
        Ok(pair) => pair,
        Err(e) => {
            return (
                Vec::new(),
                0,
                source_ids.iter().map(|id| format!("{}: {}", id, e)).collect(),
            );
        }
    };
    let db_titles = read_copilot_db_titles(db_path.as_deref());
    let mut prepared = Vec::new();
    let mut unchanged = 0usize;
    let mut failed = Vec::new();
    for raw_id in source_ids {
        let id = raw_id.trim();
        if !is_safe_source_id(id) {
            failed.push(format!("{}: 無效的對話識別碼格式", id));
            continue;
        }
        let dir = session_dir.join(id);
        let events_path = dir.join("events.jsonl");
        if !events_path.is_file() {
            failed.push(format!("{}: 找不到 events.jsonl", id));
            continue;
        }
        let size = std::fs::metadata(&events_path).map(|m| m.len()).unwrap_or(0);
        if existing_sizes.get(id) == Some(&size) {
            unchanged += 1;
            continue;
        }
        let file = match File::open(&events_path) {
            Ok(f) => f,
            Err(e) => {
                failed.push(format!("{}: 無法開啟 events.jsonl（{}）", id, e));
                continue;
            }
        };
        let yaml_meta = read_copilot_workspace_yaml(&dir.join("workspace.yaml"));
        let (parsed, renamed_title, ev_ws) =
            parse_copilot_cli_events(BufReader::new(file), id);
        let first_user = parsed
            .messages
            .iter()
            .find(|m| m.role == "user" && !m.content.trim().is_empty())
            .map(|m| compact_single_line(&m.content, MAX_TITLE_FALLBACK_CHARS))
            .filter(|s| !s.is_empty());
        let title = db_titles
            .get(id)
            .cloned()
            .or(yaml_meta.summary)
            .or(renamed_title)
            .or(first_user)
            .unwrap_or_else(|| "（未命名對話）".to_string());
        let workspace_paths = yaml_meta
            .git_root
            .or(yaml_meta.cwd)
            .map(|p| vec![p])
            .unwrap_or(ev_ws);
        let mtime = file_mtime_ms(&events_path);
        prepared.push(ImportedSourceItem {
            source_id: id.to_string(),
            title,
            workspace_paths,
            parent_source_id: String::new(),
            size,
            fallback_last_activity_at: if yaml_meta.updated_at > 0 {
                yaml_meta.updated_at
            } else {
                mtime
            },
            parsed,
        });
    }
    (prepared, unchanged, failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_import::{
        SOURCE_CLAUDE_CODE, SOURCE_COPILOT_CLI, SOURCE_COPILOT_VSCODE, SOURCE_OPENCODE,
        default_agent_source_dir_for,
    };
    use crate::chat_store::ChatStore;
    use crate::gufo_manager::now_unix_millis;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gufo_agent_sources_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn test_opencode_scan_import_and_source_filter() {
        let dir = temp_dir("opencode");
        let oc_root = dir.join("opencode");
        std::fs::create_dir_all(&oc_root).unwrap();
        {
            let conn = Connection::open(oc_root.join("opencode.db")).unwrap();
            conn.execute_batch(
                "CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);
                 CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
                 CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
                 INSERT INTO session VALUES ('ses_1', NULL, 'D:/Code/demo', 'OpenCode 測試', 1000, 2000);
                 INSERT INTO message VALUES ('m1', 'ses_1', 1000, '{\"role\":\"user\",\"time\":{\"created\":1000}}');
                 INSERT INTO part VALUES ('p1', 'm1', 'ses_1', 1000, '{\"type\":\"text\",\"text\":\"幫我修 bug\"}');
                 INSERT INTO message VALUES ('m2', 'ses_1', 1500, '{\"role\":\"assistant\",\"modelID\":\"qwen3\",\"time\":{\"created\":1500}}');
                 INSERT INTO part VALUES ('p2', 'm2', 'ses_1', 1500, '{\"type\":\"reasoning\",\"text\":\"先查日誌\"}');
                 INSERT INTO part VALUES ('p3', 'm2', 'ses_1', 1501, '{\"type\":\"tool\",\"tool\":\"glob\",\"state\":{\"status\":\"completed\",\"input\":{\"pattern\":\"*.rs\"},\"output\":\"src/main.rs\"}}');
                 INSERT INTO part VALUES ('p4', 'm2', 'ses_1', 1502, '{\"type\":\"text\",\"text\":\"已完成修正\"}');",
            )
            .unwrap();
        }
        let store = ChatStore::with_db_path(dir.join("chat.db"));
        let scan = store
            .scan_agent_source(
                Some(SOURCE_OPENCODE.into()),
                oc_root.to_string_lossy().into_owned(),
            )
            .await
            .unwrap();
        assert_eq!(scan.source, SOURCE_OPENCODE);
        assert_eq!(scan.candidates.len(), 1);
        assert_eq!(scan.candidates[0].title, "OpenCode 測試");

        let res = store
            .import_agent_conversations(
                Some(SOURCE_OPENCODE.into()),
                oc_root.to_string_lossy().into_owned(),
                vec!["ses_1".into()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res.imported, 1);

        let list = store
            .list_agent_conversations_filtered(None, None, true, true, Some(SOURCE_OPENCODE.into()))
            .await
            .unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].source, SOURCE_OPENCODE);
        let detail = store.get_agent_conversation(list[0].id.clone()).await.unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[1].model.as_deref(), Some("qwen3"));
        assert_eq!(detail.messages[1].tool_calls.len(), 1);
        let handoff = store.agent_handoff(list[0].id.clone(), Some(6000)).await.unwrap();
        assert!(handoff.contains("OpenCode"));

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_claude_code_scan_and_import() {
        // 1x1 transparent PNG
        const TINY_PNG_B64: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let dir = temp_dir("claude");
        let proj = dir.join("claude").join("projects").join("D--Code-demo");
        std::fs::create_dir_all(&proj).unwrap();
        let fixture = [
            format!(
                r#"{{"type":"user","isSidechain":false,"cwd":"D:\\Code\\demo","timestamp":"2026-12-24T10:00:00Z","message":{{"role":"user","content":[{{"type":"text","text":"<system-reminder>\nignore me\n</system-reminder>\n\nTask:\n修正頭髮陰影"}},{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{TINY_PNG_B64}"}}}}]}}}}"#
            ),
            r#"{"type":"assistant","timestamp":"2026-12-24T10:00:05Z","message":{"model":"claude-opus-5-6","role":"assistant","content":[{"type":"text","text":"開始處理"},{"type":"tool_use","id":"tu_1","name":"Read","input":{"file_path":"shots/iso.png"}}]}}"#.to_string(),
            format!(
                r#"{{"type":"user","timestamp":"2026-12-24T10:00:06Z","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"tu_1","content":[{{"type":"text","text":"image loaded"}},{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{TINY_PNG_B64}"}}}}]}}]}}}}"#
            ),
            r#"{"type":"assistant","timestamp":"2026-12-24T10:00:07Z","message":{"model":"claude-opus-5-6","role":"assistant","content":[{"type":"text","text":"看到問題了"},{"type":"tool_use","id":"tu_2","name":"Bash","input":{"command":"git status\necho done"}}]}}"#.to_string(),
            r#"{"type":"user","timestamp":"2026-12-24T10:00:08Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"tu_2","content":"clean"}]}}"#.to_string(),
            r#"{"type":"summary","summary":"已完成第一階段"}"#.to_string(),
        ]
        .join("\n");
        std::fs::write(proj.join("sess-c1.jsonl"), fixture).unwrap();

        let store = ChatStore::with_db_path(dir.join("chat.db"));
        let folder = store.create_agent_folder("測試分類".into(), None).await.unwrap();
        let root_str = dir.join("claude").to_string_lossy().into_owned();
        let scan = store
            .scan_agent_source(Some(SOURCE_CLAUDE_CODE.into()), root_str.clone())
            .await
            .unwrap();
        assert_eq!(scan.candidates.len(), 1);
        assert_eq!(scan.candidates[0].title, "修正頭髮陰影");

        let res = store
            .import_agent_conversations(
                Some(SOURCE_CLAUDE_CODE.into()),
                root_str.clone(),
                vec!["sess-c1".into()],
                Some(folder.id.clone()),
                false,
            )
            .await
            .unwrap();
        assert_eq!(res.imported, 1);

        // 不開 force 再匯入應略過為 unchanged
        let res_unchanged = store
            .import_agent_conversations(
                Some(SOURCE_CLAUDE_CODE.into()),
                root_str.clone(),
                vec!["sess-c1".into()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res_unchanged.unchanged, 1);

        // force=true 重新匯入應更新且保留既有 folder_id
        let res_force = store
            .import_agent_conversations(
                Some(SOURCE_CLAUDE_CODE.into()),
                root_str,
                vec!["sess-c1".into()],
                None,
                true,
            )
            .await
            .unwrap();
        assert_eq!(res_force.updated, 1);

        let list = store
            .list_agent_conversations_filtered(
                None,
                None,
                true,
                true,
                Some(SOURCE_CLAUDE_CODE.into()),
            )
            .await
            .unwrap();
        assert_eq!(list[0].folder_id.as_deref(), Some(folder.id.as_str()));
        let detail = store.get_agent_conversation(list[0].id.clone()).await.unwrap();
        // user, assistant("開始處理"), assistant(Read + "看到問題了"), assistant(Bash), checkpoint
        assert_eq!(detail.messages.len(), 5);
        assert_eq!(detail.messages[0].images.len(), 1);
        assert_eq!(detail.messages[1].content, "開始處理");
        assert!(detail.messages[1].tool_calls.is_empty());
        assert_eq!(detail.messages[2].tool_calls[0].name, "Read");
        assert_eq!(detail.messages[2].tool_calls[0].input.as_deref(), Some("shots/iso.png"));
        assert_eq!(detail.messages[2].tool_calls[0].images.len(), 1);
        assert_eq!(detail.messages[2].tool_calls[0].images[0].label.as_deref(), Some("iso.png"));
        assert_eq!(detail.messages[2].content, "看到問題了");
        assert_eq!(detail.messages[3].tool_calls[0].input.as_deref(), Some("git status\necho done"));
        assert_eq!(detail.messages[3].tool_calls[0].output.as_deref(), Some("clean"));
        assert_eq!(detail.handoff_summary, "已完成第一階段");

        // 可讀回落地圖片，且阻擋路徑穿越
        let media_id = detail.messages[2].tool_calls[0].images[0].id.clone();
        let bytes = store.read_agent_media(media_id.clone()).await.unwrap();
        assert!(bytes.starts_with(&[0x89, b'P', b'N', b'G']));
        assert!(store.read_agent_media("../secret.png".into()).await.is_err());
        assert!(store.read_agent_media("a/b/c.png".into()).await.is_err());
        assert!(store.read_agent_media("folder/bad.svg".into()).await.is_err());

        // 刪除對話時應一併清除圖片目錄
        let media_folder = store
            .agent_media_dir()
            .join(media_id.split('/').next().unwrap());
        assert!(media_folder.is_dir());
        store
            .delete_agent_conversation(list[0].id.clone())
            .await
            .unwrap();
        assert!(!media_folder.exists());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_copilot_vscode_patch_replay_and_import() {
        let dir = temp_dir("vscode");
        let ws = dir.join("Code").join("User").join("workspaceStorage").join("abc");
        let cs = ws.join("chatSessions");
        std::fs::create_dir_all(&cs).unwrap();
        std::fs::write(
            ws.join("workspace.json"),
            r#"{"folder":"file:///d%3A/Code/demo"}"#,
        )
        .unwrap();
        let fixture = [
            r#"{"kind":0,"v":{"version":3,"creationDate":1700000000000,"requests":[]}}"#,
            r#"{"kind":1,"k":["customTitle"],"v":"Copilot VS Code 測試"}"#,
            r#"{"kind":2,"k":["requests"],"v":[{"timestamp":1700000001000,"modelId":"copilot/claude","message":{"text":"幫我重構"},"response":[]}]}"#,
            r#"{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"thinking","value":"先讀程式"},{"value":"已完成"},{"value":"重構！"},{"kind":"toolInvocationSerialized","toolId":"read_file","invocationMessage":"讀取檔案"}]}"#,
        ]
        .join("\n");
        std::fs::write(cs.join("vc-1.jsonl"), fixture).unwrap();

        let store = ChatStore::with_db_path(dir.join("chat.db"));
        let root_str = dir.join("Code").join("User").to_string_lossy().into_owned();
        let scan = store
            .scan_agent_source(Some(SOURCE_COPILOT_VSCODE.into()), root_str.clone())
            .await
            .unwrap();
        assert_eq!(scan.candidates.len(), 1);
        assert_eq!(scan.candidates[0].title, "Copilot VS Code 測試");
        assert_eq!(scan.candidates[0].workspace_paths, vec![r"d:\Code\demo"]);

        let res = store
            .import_agent_conversations(
                Some(SOURCE_COPILOT_VSCODE.into()),
                root_str,
                vec!["vc-1".into()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res.imported, 1);
        let list = store
            .list_agent_conversations_filtered(
                None,
                None,
                true,
                true,
                Some(SOURCE_COPILOT_VSCODE.into()),
            )
            .await
            .unwrap();
        let detail = store.get_agent_conversation(list[0].id.clone()).await.unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[1].content, "已完成重構！");
        assert_eq!(detail.messages[1].reasoning.as_deref(), Some("先讀程式"));
        assert_eq!(detail.messages[1].tool_calls.len(), 1);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_copilot_cli_scan_and_import() {
        let dir = temp_dir("copcli");
        let sess = dir.join(".copilot").join("session-state").join("cli-sess-1");
        std::fs::create_dir_all(&sess).unwrap();
        std::fs::write(
            sess.join("workspace.yaml"),
            "cwd: D:\\Code\\demo\nsummary: Copilot CLI 審查\nupdated_at: 2026-10-31T15:00:00Z\n",
        )
        .unwrap();
        let fixture = [
            r#"{"type":"user.message","timestamp":"2026-10-31T14:55:00Z","data":{"content":"檢查安全性"}}"#,
            r#"{"type":"assistant.message","timestamp":"2026-10-31T14:55:05Z","data":{"model":"claude-opus-5.5","content":"正在檢查","toolRequests":[{"toolCallId":"tc1","name":"powershell","arguments":{"command":"git status"}}]}}"#,
            r#"{"type":"tool.execution_complete","timestamp":"2026-10-31T14:55:06Z","data":{"toolCallId":"tc1","success":true,"result":{"content":"clean"}}}"#,
            r#"{"type":"session.compaction_complete","timestamp":"2026-10-31T14:56:00Z","data":{"summaryContent":"審查完成無風險"}}"#,
        ]
        .join("\n");
        std::fs::write(sess.join("events.jsonl"), fixture).unwrap();

        let store = ChatStore::with_db_path(dir.join("chat.db"));
        let root_str = dir.join(".copilot").to_string_lossy().into_owned();
        let scan = store
            .scan_agent_source(Some(SOURCE_COPILOT_CLI.into()), root_str.clone())
            .await
            .unwrap();
        assert_eq!(scan.candidates.len(), 1);
        assert_eq!(scan.candidates[0].title, "Copilot CLI 審查");

        let res = store
            .import_agent_conversations(
                Some(SOURCE_COPILOT_CLI.into()),
                root_str,
                vec!["cli-sess-1".into()],
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(res.imported, 1);
        let list = store
            .list_agent_conversations_filtered(
                None,
                None,
                true,
                true,
                Some(SOURCE_COPILOT_CLI.into()),
            )
            .await
            .unwrap();
        let detail = store.get_agent_conversation(list[0].id.clone()).await.unwrap();
        assert_eq!(detail.messages.len(), 3);
        assert_eq!(detail.messages[1].tool_calls[0].output.as_deref(), Some("clean"));
        assert_eq!(detail.handoff_summary, "審查完成無風險");

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    async fn run_real_source_check(source: &str) {
        let dir = temp_dir(&format!("real_{}", source));
        let root = default_agent_source_dir_for(source);
        let store = ChatStore::with_db_path(dir.join("chat.db"));
        let scan = store
            .scan_agent_source(Some(source.into()), root.clone())
            .await
            .unwrap();
        let ids: Vec<String> = scan.candidates.iter().map(|c| c.source_id.clone()).collect();
        let res = store
            .import_agent_conversations(Some(source.into()), root, ids, None, false)
            .await
            .unwrap();
        let list = store
            .list_agent_conversations_filtered(None, None, true, true, Some(source.into()))
            .await
            .unwrap();
        let total_msgs: usize = list.iter().map(|i| i.message_count).sum();
        let empty_cnt = list.iter().filter(|i| i.message_count == 0).count();
        println!(
            "[real:{}] scanned={}, imported={}, failed={}, total_msgs={}, empty={}",
            source,
            scan.candidates.len(),
            res.imported,
            res.failed.len(),
            total_msgs,
            empty_cnt
        );
        for f in res.failed.iter().take(5) {
            println!("  FAIL: {}", f);
        }
        assert!(res.imported > 0);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    #[ignore]
    async fn test_real_opencode_source_parse_all() {
        run_real_source_check(SOURCE_OPENCODE).await;
    }

    #[tokio::test]
    #[ignore]
    async fn test_real_claude_code_source_parse_all() {
        run_real_source_check(SOURCE_CLAUDE_CODE).await;
    }

    #[tokio::test]
    #[ignore]
    async fn test_real_copilot_vscode_source_parse_all() {
        run_real_source_check(SOURCE_COPILOT_VSCODE).await;
    }

    #[tokio::test]
    #[ignore]
    async fn test_real_copilot_cli_source_parse_all() {
        run_real_source_check(SOURCE_COPILOT_CLI).await;
    }
}
