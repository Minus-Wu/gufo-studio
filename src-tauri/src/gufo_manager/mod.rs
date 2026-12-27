mod binary_info;
mod cli_args;
mod config;
mod image_recovery;
mod metrics;
mod model_paths;
mod runtime;
mod sidecars;

pub use binary_info::{
    format_gpu_family_label, has_builtin_mtp, is_image_model_family, is_managed_model_id,
    parse_gufo_diagnose_gpu_info, parse_gufo_version_output, parse_image_lora_defaults,
    parse_image_lora_specs, version_at_least,
};
pub(crate) use binary_info::now_unix_millis;
pub use cli_args::{
    SpeculativeArg, build_args, build_asr_sidecar_args, build_embedding_sidecar_args,
    build_image_sidecar_args, build_music_sidecar_args, build_rerank_sidecar_args,
    build_tts_sidecar_args, ENGINE_HTTP_HOST, parse_key_value_specs, redacted_command,
    split_cli_args,
};
pub use config::{
    AsrServerConfig, ConfigResetResult, EmbeddingServerConfig, EngineBasics, EngineStatus,
    GufoBinaryInfo, GufoServerConfig, ImageModelProfile, ImageServerConfig, ModelProfile,
    MusicServerConfig, RerankServerConfig, ServerStateEnum, ServerStatus, TtsServerConfig,
};
pub use image_recovery::{ImageRecovery, RecoveryReason};
pub use metrics::{
    ActiveInferenceRequest, InferenceMetrics, format_proxy_completion, parse_completed_request_id,
};
pub use model_paths::find_local_model;
pub use runtime::RoleRequestGuard;

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use futures_util::future::join_all;
use tauri::{AppHandle, Emitter};
use tokio::process::Command;
use tokio::sync::Mutex;

use runtime::{
    GRACEFUL_STOP_TIMEOUT, IDLE_SWEEPER_INTERVAL, MAX_LOG_LINES,
    MAX_METRICS, ON_DEMAND_WAKE_TIMEOUT, Shared, SharedHttpsState, http_client, port_open,
    probe_ready, probe_sidecar_jobs_busy, shutdown_child, spawn_lifecycle_monitor,
    spawn_output_reader,
};
use cli_args::overrides_engine_host;
use crate::config_file;
use crate::engine_role::EngineRole;
use crate::https_proxy::{
    self, ProxyEvent, ProxyLifecycleHook, ProxyObserver, ProxyUpstreamRoutes,
    ProxyWakeFuture, connect_host, detect_local_ipv4, effective_bind_host, format_url_host,
    is_wildcard_host,
};
use crate::process_control;

/// gufo 讀取模型庫位置的環境變數，`gufo model` 與 `gufo serve` 都會使用。
pub(in crate::gufo_manager) const MODEL_STORE_ENV: &str = "GUFO_MODELS_DIR";

/// `join` 遇到絕對路徑時會直接採用該路徑。
fn data_dir_in(base: &Path, raw: &str, default: &str) -> PathBuf {
    match raw.trim() {
        "" => base.join(default),
        custom => base.join(custom),
    }
}

#[derive(Clone)]
pub struct GufoManager {
    pub(in crate::gufo_manager) shared: Arc<Shared>,
}

struct ManagerProxyLifecycleHook {
    manager: GufoManager,
    app: AppHandle,
}

impl ProxyLifecycleHook for ManagerProxyLifecycleHook {
    fn wake_role(&self, role: EngineRole) -> ProxyWakeFuture {
        let manager = self.manager.clone();
        let app = self.app.clone();
        Box::pin(async move {
            if !role.is_sidecar() {
                return Ok(None);
            }
            let cfg = manager.get_config().await;
            if !cfg.sidecar_on_demand_wake {
                return Ok(None);
            }
            if role == EngineRole::Image && manager.primary_serves_image_model(&cfg).await {
                return Ok(None);
            }
            manager.wake_sidecar_and_wait(&app, role).await.map(Some)
        })
    }

    fn track_request(&self, role: EngineRole) -> Box<dyn Send + Sync> {
        Box::new(self.manager.shared.begin_role_request(role))
    }
}

/// 判斷 URL 是否指向本機迴環位址且符合任一指定埠號。
pub fn endpoint_matches_local_ports(endpoint_url: &str, ports: &[u16]) -> bool {
    let trimmed = endpoint_url.trim();
    let rest = if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else if let Some(r) = trimmed.strip_prefix("https://") {
        r
    } else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let (host, port_str) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let Some((h, tail)) = after_bracket.split_once(']') else {
            return false;
        };
        let Some(p) = tail.strip_prefix(':') else {
            return false;
        };
        (h, p)
    } else {
        let Some((h, p)) = authority.rsplit_once(':') else {
            return false;
        };
        (h, p)
    };
    let is_local = host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "::1";
    if !is_local {
        return false;
    }
    let Ok(port) = port_str.parse::<u16>() else {
        return false;
    };
    ports.contains(&port)
}

impl Default for GufoManager {
    fn default() -> Self {
        Self::new()
    }
}

static APP_BASE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

fn normalize_api_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn dir_is_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".gufo_write_probe_{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn fallback_user_data_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA")
            && !local.trim().is_empty()
        {
            return PathBuf::from(local).join("GufoStudio");
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME")
            && !xdg.trim().is_empty()
        {
            return PathBuf::from(xdg).join("gufo-studio");
        }
        if let Ok(home) = std::env::var("HOME")
            && !home.trim().is_empty()
        {
            return PathBuf::from(home).join(".local").join("share").join("gufo-studio");
        }
    }
    std::env::temp_dir().join("gufo-studio")
}

impl GufoManager {
    pub fn new() -> Self {
        let initial_config: GufoServerConfig =
            config_file::load(&Self::get_config_file_path()).unwrap_or_default();
        let initial_api_key = normalize_api_key(&initial_config.api_key);
        Self {
            shared: Arc::new(Shared {
                engines: Default::default(),
                https_state: Mutex::new(SharedHttpsState::default()),
                proxy_routes: Arc::new(std::sync::RwLock::new(ProxyUpstreamRoutes::default())),
                proxy_api_key: Arc::new(std::sync::RwLock::new(initial_api_key)),
                proxy_observe_adopted: Arc::new(AtomicBool::new(false)),
                sweeper_started: AtomicBool::new(false),
                config: Mutex::new(initial_config),
                logs: Mutex::new(VecDeque::with_capacity(MAX_LOG_LINES)),
                metrics: Mutex::new(VecDeque::with_capacity(MAX_METRICS)),
            }),
        }
    }

    pub fn app_base_dir() -> PathBuf {
        APP_BASE_DIR
            .get_or_init(|| {
                let exe_dir = std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|d| d.to_path_buf()))
                    .unwrap_or_else(|| PathBuf::from("."));
                if dir_is_writable(&exe_dir) {
                    return exe_dir;
                }
                let fallback = fallback_user_data_dir();
                let _ = std::fs::create_dir_all(&fallback);
                fallback
            })
            .clone()
    }

    fn get_config_file_path() -> PathBuf {
        Self::app_base_dir().join("gufo-studio.config.json")
    }

    pub fn has_saved_config() -> bool {
        Self::get_config_file_path().exists()
    }

    pub async fn save_config(&self, app: Option<&AppHandle>, cfg: GufoServerConfig) -> Result<(), String> {
        self.save_config_to(Self::get_config_file_path(), app, cfg).await
    }

    /// 先寫入磁碟，成功後才套用到記憶體、代理金鑰與路由，避免寫入失敗時前後端設定不一致。
    async fn save_config_to(
        &self,
        path: PathBuf,
        app: Option<&AppHandle>,
        cfg: GufoServerConfig,
    ) -> Result<(), String> {
        let to_write = cfg.clone();
        tokio::task::spawn_blocking(move || config_file::write_json_atomic(&path, &to_write))
            .await
            .map_err(|e| e.to_string())??;

        if let Ok(mut key_guard) = self.shared.proxy_api_key.write() {
            *key_guard = normalize_api_key(&cfg.api_key);
        }
        *self.shared.config.lock().await = cfg;
        self.shared.refresh_proxy_routes_and_shutdown_if_idle(app).await;
        self.shared.sync_tray_status(app).await;
        Ok(())
    }

    /// 還原預設配置。先備份原設定檔，備份失敗就不變更任何設定。
    pub async fn reset_config(&self, app: Option<&AppHandle>) -> Result<ConfigResetResult, String> {
        self.reset_config_at(Self::get_config_file_path(), app).await
    }

    async fn reset_config_at(
        &self,
        path: PathBuf,
        app: Option<&AppHandle>,
    ) -> Result<ConfigResetResult, String> {
        let source = path.clone();
        let backup_name = tokio::task::spawn_blocking(move || config_file::backup(&source))
            .await
            .map_err(|e| e.to_string())??;
        let config = GufoServerConfig::default();
        self.save_config_to(path, app, config.clone()).await?;
        Ok(ConfigResetResult { config, backup_name })
    }

    pub async fn get_config(&self) -> GufoServerConfig {
        self.shared.config.lock().await.clone()
    }

    async fn poll_role_snapshot(&self, role: EngineRole, app: Option<&AppHandle>) -> (ServerStateEnum, Option<u32>, u64, Option<String>) {
        let mut exited_transition = None;
        let snapshot = {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            // 主動檢查子程序是否已意外終止 (監控任務也會偵測，此處讓輪詢立即反映)
            let exited = rt.child.as_mut().and_then(|c| c.try_wait().ok().flatten());
            if let Some(exit_status) = exited {
                exited_transition = rt.on_child_exited(exit_status, &role.label());
            }
            let uptime = match (&rt.state, rt.start_time) {
                (ServerStateEnum::Running, Some(t)) => t.elapsed().as_secs(),
                _ => 0,
            };
            (
                rt.state.clone(),
                rt.child.as_ref().and_then(|c| c.id()),
                uptime,
                rt.error_message.clone(),
            )
        };

        if let Some((_, msg)) = exited_transition {
            self.shared.refresh_proxy_routes_and_shutdown_if_idle(app).await;
            self.shared.log(app, msg).await;
            self.shared.notify_role_state(role, app).await;
        }
        snapshot
    }

    pub async fn get_status(&self, app: Option<&AppHandle>) -> ServerStatus {
        let cfg = self.shared.config.lock().await.clone();
        let configured_bind_host = effective_bind_host(&cfg.host);
        let https_host = format_url_host(&connect_host(&configured_bind_host));
        let lan_ip = if is_wildcard_host(&configured_bind_host) {
            https_proxy::parse_san_list(&cfg.https_sans)
                .into_iter()
                .find(|entry| entry.parse::<std::net::IpAddr>().is_ok())
                .or_else(detect_local_ipv4)
        } else {
            None
        };

        let (state, pid, uptime_secs, error_message) =
            self.poll_role_snapshot(EngineRole::Primary, app).await;
        let (https_running, active_cert) = {
            let hs = self.shared.https_state.lock().await;
            (hs.handle.is_some(), hs.cert_path.clone())
        };
        let https_cert_path = active_cert.or_else(|| {
            if !cfg.https_enabled {
                return None;
            }
            if !cfg.https_cert_path.trim().is_empty() {
                Some(Self::resolve_path(cfg.https_cert_path.trim()).to_string_lossy().to_string())
            } else {
                let (default_cert, _) = https_proxy::default_cert_paths(&Self::app_base_dir());
                default_cert.exists().then(|| default_cert.to_string_lossy().to_string())
            }
        });
        ServerStatus {
            state,
            pid,
            port: cfg.port,
            host: ENGINE_HTTP_HOST.to_string(),
            served_model_name: cfg.served_model_name.clone(),
            model_family: cfg.model_family.clone(),
            speculative: cfg.speculative.clone(),
            endpoint: format!("http://{}:{}/v1", ENGINE_HTTP_HOST, cfg.port),
            uptime_secs,
            error_message,
            api_key: Some(cfg.api_key.trim().to_string()).filter(|k| !k.is_empty()),
            https_enabled: cfg.https_enabled,
            https_port: cfg.https_port,
            https_running,
            https_endpoint: cfg
                .https_enabled
                .then(|| format!("https://{}:{}/v1", https_host, cfg.https_port)),
            https_cert_path,
            lan_ip,
        }
    }

    pub(in crate::gufo_manager) async fn role_is_active(&self, role: EngineRole) -> bool {
        self.shared.runtime_mutex(role).lock().await.is_active()
    }

    /// 主引擎以外各引擎的狀態。
    pub async fn get_sidecar_status(&self, role: EngineRole, app: Option<&AppHandle>) -> EngineStatus {
        let cfg = self.shared.config.lock().await.clone();
        let engine = cfg.engine(role);
        let https_host = format_url_host(&connect_host(&effective_bind_host(&cfg.host)));
        let (state, pid, uptime_secs, error_message) = self.poll_role_snapshot(role, app).await;

        EngineStatus {
            role,
            state,
            pid,
            port: engine.port,
            host: ENGINE_HTTP_HOST.to_string(),
            served_model_name: engine.served_model_name.to_string(),
            model_family: engine.model_family.map(str::to_string),
            endpoint: format!("http://{}:{}/v1", ENGINE_HTTP_HOST, engine.port),
            https_endpoint: cfg
                .https_enabled
                .then(|| format!("https://{}:{}/v1", https_host, cfg.https_port)),
            uptime_secs,
            error_message,
            idle_secs: self.shared.role_idle_secs(role),
            idle_unloaded: self.shared.is_role_idle_unloaded(role),
            in_flight_requests: self.shared.role_in_flight(role),
        }
    }

    /// 取得各引擎目前執行中或已接管的實例資訊 `(role, label, pid, state, port)`，供硬體遙測查詢記憶體。
    pub async fn get_engine_process_snapshots(&self) -> Vec<(String, String, Option<u32>, String, u16)> {
        let cfg = self.shared.config.lock().await.clone();
        let mut out = Vec::with_capacity(EngineRole::ALL.len());
        for role in EngineRole::ALL {
            let port = cfg.engine_port(role);
            let (state, child_pid, adopted) = {
                let mut rt = self.shared.runtime_mutex(role).lock().await;
                let pid = rt.child.as_mut().and_then(|c| {
                    let _ = c.try_wait();
                    c.id()
                });
                (rt.state.as_str().to_string(), pid, rt.adopted)
            };
            let pid = if child_pid.is_some() {
                child_pid
            } else if adopted && state == "running" {
                tokio::task::spawn_blocking(move || process_control::find_listening_pid(port))
                    .await
                    .ok()
                    .flatten()
            } else {
                None
            };
            out.push((
                role.key().to_string(),
                role.telemetry_label().to_string(),
                pid,
                state,
                port,
            ));
        }
        out
    }

    pub async fn get_logs(&self) -> Vec<String> {
        self.shared.logs.lock().await.iter().cloned().collect()
    }

    pub async fn get_metrics(&self) -> Vec<InferenceMetrics> {
        self.shared.metrics.lock().await.iter().cloned().collect()
    }

    /// 引擎寫入資料的目錄。相對路徑以程式資料目錄為準，不受啟動位置影響。
    pub fn resolve_data_dir(raw: &str, default: &str) -> PathBuf {
        data_dir_in(&Self::app_base_dir(), raw, default)
    }

    /// 磁碟快取目錄。啟動引擎、統計與清理都必須使用同一個位置。
    pub fn cache_dir(cfg: &GufoServerConfig) -> PathBuf {
        Self::resolve_data_dir(&cfg.cache_disk_dir, "gufo-cache")
    }

    /// 使用者指定的模型庫位置；未指定時回傳 `None`，由 gufo 決定。
    /// 下載模型、啟動引擎與判斷模型是否已安裝都必須使用同一個位置。
    pub fn model_store_dir(cfg: &GufoServerConfig) -> Option<PathBuf> {
        match cfg.model_store_dir.trim() {
            "" => None,
            custom => Some(Self::resolve_data_dir(custom, custom)),
        }
    }

    /// 會讀寫模型庫的 gufo 指令一律由此建立，才會套用使用者指定的位置。
    pub fn gufo_command(gufo: &Path, cfg: &GufoServerConfig) -> Command {
        let mut command = Command::new(gufo);
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(dir) = Self::model_store_dir(cfg) {
            command.env(MODEL_STORE_ENV, dir);
        }
        // CREATE_NO_WINDOW：隱藏主控台視窗，但保留主控台以便停止時送出 Ctrl+C。
        // 不可加上 CREATE_NEW_PROCESS_GROUP，否則 Ctrl+C 會被停用。
        #[cfg(target_os = "windows")]
        command.creation_flags(0x0800_0000);
        command
    }

    /// 尋找使用者指定的既有檔案：依序為目前工作目錄、執行檔目錄。
    pub fn resolve_path(path_str: &str) -> PathBuf {
        let p = Path::new(path_str);
        if p.is_absolute() {
            return p.to_path_buf();
        }
        let cwd = std::env::current_dir().ok();
        let exe_dir = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf));
        for base in [&cwd, &exe_dir].into_iter().flatten() {
            let candidate = base.join(p);
            if candidate.exists() {
                return candidate;
            }
        }
        cwd.map(|c| c.join(p)).unwrap_or_else(|| p.to_path_buf())
    }

    /// 執行 `gufo.exe --version`（並嘗試 `gufo diagnose --json --section gpu`）解析版本號、內建擴充與 GPU 架構資訊。
    pub async fn inspect_binary(gufo_path: &str) -> Result<GufoBinaryInfo, String> {
        let trimmed = gufo_path.trim();
        if trimmed.is_empty() {
            return Err("尚未指定 Gufo 主程式路徑".to_string());
        }
        let resolved = Self::resolve_path(trimmed);
        if !resolved.exists() {
            return Err(format!("找不到 Gufo 主程式檔案：{}", trimmed));
        }

        let mut ver_cmd = Command::new(&resolved);
        ver_cmd
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        ver_cmd.creation_flags(0x0800_0000);

        let mut diag_cmd = Command::new(&resolved);
        diag_cmd
            .args(["diagnose", "--json", "--section", "gpu"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        diag_cmd.creation_flags(0x0800_0000);

        let (ver_res, diag_res) = tokio::join!(
            tokio::time::timeout(Duration::from_secs(5), ver_cmd.output()),
            tokio::time::timeout(Duration::from_secs(3), diag_cmd.output()),
        );

        let output = ver_res
            .map_err(|_| "執行 gufo --version 逾時".to_string())?
            .map_err(|e| format!("無法執行 gufo --version: {}", e))?;

        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let combined = if stderr.trim().is_empty() {
            stdout.into_owned()
        } else if stdout.trim().is_empty() {
            stderr.into_owned()
        } else {
            format!("{}\n{}", stdout.trim_end(), stderr.trim_end())
        };
        let mut info = parse_gufo_version_output(&combined);

        if let Ok(Ok(diag_out)) = diag_res
            && diag_out.status.success()
        {
            let diag_stdout = String::from_utf8_lossy(&diag_out.stdout);
            let (arch, name, label) = parse_gufo_diagnose_gpu_info(&diag_stdout);
            info.gpu_arch = arch;
            info.gpu_name = name;
            info.gpu_family_label = label;
        }

        Ok(info)
    }

    fn collect_required_sans(bind_host: &str, https_sans: &str) -> Vec<String> {
        let mut sans = https_proxy::parse_san_list(https_sans);
        if !is_wildcard_host(bind_host) && !sans.iter().any(|s| s == bind_host) {
            sans.push(bind_host.to_string());
        }
        sans
    }

    /// 確保共享 HTTPS 反向代理啟動並更新路由；若已運行則僅同步路由而不中斷既有連線。
    async fn ensure_shared_https(
        &self,
        app: &AppHandle,
        cfg: &GufoServerConfig,
        role: EngineRole,
        adopted: bool,
    ) -> Result<Vec<String>, String> {
        let bind_host = effective_bind_host(&cfg.host);

        // 副引擎在啟動階段 (adopted == false) 暫不發佈路由，待 mark_running_if_starting 就緒後再發佈
        if role == EngineRole::Primary || adopted {
            let mut routes = self.shared.proxy_routes.write().map_err(|e| e.to_string())?;
            routes.set(role, Some((ENGINE_HTTP_HOST.to_string(), cfg.engine_port(role))));
        }
        if adopted {
            self.shared.proxy_observe_adopted.store(true, Ordering::Relaxed);
        }

        if !cfg.https_enabled {
            return Ok(Vec::new());
        }
        if cfg.https_port == 0 {
            return Err("HTTPS Port 不可為 0。".to_string());
        }
        if cfg.https_port == cfg.port {
            return Err(format!(
                "HTTP Port ({}) 與 HTTPS Port ({}) 不可相同，請更換其中一個埠號。",
                cfg.port, cfg.https_port
            ));
        }
        if role.is_sidecar() && cfg.https_port == cfg.engine_port(role) {
            return Err(format!(
                "{} HTTP Port ({}) 與 HTTPS Port ({}) 不可相同，請更換其中一個埠號。",
                role.title(),
                cfg.engine_port(role),
                cfg.https_port
            ));
        }

        let api_key_opt = normalize_api_key(&cfg.api_key);
        if let Ok(mut key_guard) = self.shared.proxy_api_key.write() {
            *key_guard = api_key_opt.clone();
        }

        let mut logs = Vec::new();
        {
            let mut hs = self.shared.https_state.lock().await;
            if hs.handle.is_some() {
                let target_port = cfg.engine_port(role);
                logs.push(format!(
                    "[系統] 🔒 共享 HTTPS 代理 (Port {}) 已註冊{}路由 -> http://{}:{}",
                    cfg.https_port,
                    role.label(),
                    ENGINE_HTTP_HOST,
                    target_port
                ));
                return Ok(logs);
            }

            let extra_sans = Self::collect_required_sans(&bind_host, &cfg.https_sans);
            let prepared = https_proxy::prepare_tls_server_config(
                &cfg.https_cert_path,
                &cfg.https_key_path,
                &Self::app_base_dir(),
                &extra_sans,
                Self::resolve_path,
            )?;

            let observer = self.make_proxy_observer(app.clone());
            let lifecycle_hook: Arc<dyn ProxyLifecycleHook> = Arc::new(ManagerProxyLifecycleHook {
                manager: self.clone(),
                app: app.clone(),
            });
            let handle = https_proxy::start_https_proxy_routed_dynamic_with_hook(
                &bind_host,
                cfg.https_port,
                self.shared.proxy_routes.clone(),
                prepared.server_config,
                self.shared.proxy_api_key.clone(),
                Some(observer),
                Some(lifecycle_hook),
            )
            .await?;

            let cert_path_str = prepared.cert_path.to_string_lossy().to_string();
            if prepared.newly_created {
                logs.push(format!(
                    "[系統] 🔐 已自動產生本機 HTTPS 自簽憑證：{}",
                    cert_path_str
                ));
            }
            let auth_suffix = if api_key_opt.is_some() {
                "（已啟用 Bearer API Key 驗證）"
            } else {
                "（尚未設定 API Key，只接受本機連線）"
            };
            logs.push(format!(
                "[系統] 🔒 統一 HTTPS 反向代理已監聽 https://{}:{}/v1（自動分流 LLM / 生圖 / 重排與合併 /v1/models）{}",
                format_url_host(&bind_host),
                cfg.https_port,
                auth_suffix
            ));

            hs.handle = Some(handle);
            hs.cert_path = Some(cert_path_str);
        }

        Ok(logs)
    }

    pub async fn regenerate_https_cert(
        &self,
        override_host: Option<String>,
        override_sans: Option<String>,
    ) -> Result<String, String> {
        let cfg = self.get_config().await;
        let bind_host = effective_bind_host(override_host.as_deref().unwrap_or(&cfg.host));
        let sans_raw = override_sans.as_deref().unwrap_or(&cfg.https_sans);
        let extra_sans = Self::collect_required_sans(&bind_host, sans_raw);
        let (cert_path, key_path) = https_proxy::default_cert_paths(&Self::app_base_dir());
        https_proxy::generate_self_signed_cert_files(&cert_path, &key_path, &extra_sans)?;
        Ok(cert_path.to_string_lossy().to_string())
    }

    /// 建立 HTTPS 代理事件觀察者：以單一消費者依序處理事件，維持日誌順序，
    /// 當有引擎處於接管模式時，補齊 `gufo-request-active` / `gufo-metrics` / `gufo-log` 事件。
    fn make_proxy_observer(&self, app: AppHandle) -> ProxyObserver {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<ProxyEvent>();
        let shared = self.shared.clone();
        tokio::spawn(async move {
            while let Some(event) = rx.recv().await {
                let is_external_agent_event = match &event {
                    ProxyEvent::Received(info) => {
                        info.path == "/v1/messages" || info.path == "/v1/responses"
                    }
                    ProxyEvent::Completed(done) => {
                        done.path == "/v1/messages" || done.path == "/v1/responses"
                    }
                    ProxyEvent::Other { .. } => false,
                };
                if !shared.proxy_observe_adopted.load(Ordering::Relaxed) && !is_external_agent_event {
                    continue;
                }
                match event {
                    ProxyEvent::Received(info) => {
                        let line = format!(
                            "[代理] ⇢ 收到推論請求 #{} {} {} (請求大小 {:.1} KB)",
                            info.request_id,
                            info.method,
                            info.path,
                            info.body_bytes as f64 / 1024.0
                        );
                        let active = ActiveInferenceRequest {
                            request_id: info.request_id,
                            method: info.method,
                            path: info.path,
                            body_bytes: info.body_bytes,
                            timestamp: now_unix_millis(),
                        };
                        let _ = app.emit("gufo-request-active", active);
                        shared.log(Some(&app), line).await;
                    }
                    ProxyEvent::Completed(done) => {
                        let line = format_proxy_completion(&done);
                        let request_id = done.request_id.clone();
                        shared
                            .push_metrics(Some(&app), InferenceMetrics::from_proxy(&done))
                            .await;
                        let _ = app.emit("gufo-request-finished", request_id);
                        shared.log(Some(&app), line).await;
                    }
                    ProxyEvent::Other { method, path } => {
                        shared
                            .log(Some(&app), format!("[代理] {} {}", method, path))
                            .await;
                    }
                }
            }
        });
        Arc::new(move |event| {
            let _ = tx.send(event);
        })
    }

    /// 將指定 Port 上已就緒的 Gufo 伺服器標記為「已接管」並開始監控。
    async fn adopt_running_server(
        &self,
        app: AppHandle,
        cfg: &GufoServerConfig,
        role: EngineRole,
        port: u16,
        message: String,
    ) {
        let mut extra_logs = match self.ensure_shared_https(&app, cfg, role, true).await {
            Ok(mut logs) => {
                if cfg.https_enabled {
                    logs.push(format!(
                        "[系統] ℹ️ {}目前為接管模式，無法讀取其主控台輸出；Log 與效能統計改由 HTTPS 代理記錄（https://…:{}/v1）。",
                        role.label(),
                        cfg.https_port
                    ));
                } else {
                    logs.push(format!(
                        "[警告] 目前為接管模式且未啟用 HTTPS 代理，無法取得推論 Log。請啟用 HTTPS 代理，或停止 Port {} 後由 Studio 啟動。",
                        port
                    ));
                }
                logs
            }
            Err(err) => vec![format!(
                "[警告] HTTPS 反向代理啟動失敗（已接管的 HTTP 服務仍維持運行）：{}",
                err
            )],
        };

        let generation = {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            let generation = self.shared.next_generation_for(role);
            rt.state = ServerStateEnum::Running;
            rt.adopted = true;
            rt.start_time = Some(Instant::now());
            rt.error_message = None;
            self.shared.slot(role).idle_unloaded.store(false, Ordering::Relaxed);
            self.shared.touch_role_activity(role);
            generation
        };
        self.shared.log(Some(&app), message).await;
        for line in extra_logs.drain(..) {
            self.shared.log(Some(&app), line).await;
        }
        // 接管的引擎由其他程式啟動，Studio 無法變更它的綁定位址，只能提醒
        if let Some(lan_ip) = detect_local_ipv4()
            && port_open(&lan_ip, port, Duration::from_millis(500)).await
        {
            self.shared
                .log(
                    Some(&app),
                    format!(
                        "[安全警告] {}不是由 Studio 啟動，區域網路的裝置不需要 API Key 就能連入 Port {}。請停止後由 Studio 重新啟動，即可改為只接受本機連線。",
                        role.label(),
                        port
                    ),
                )
                .await;
        }
        self.shared
            .notify_role_state(role, Some(&app))
            .await;
        spawn_lifecycle_monitor(
            self.shared.clone(),
            app,
            role,
            generation,
            port,
            cfg.api_key.trim().to_string(),
        );
    }

    async fn sync_existing_role_on_startup(&self, app: AppHandle, role: EngineRole) {
        let _op = self.shared.op_lock_for(role).lock().await;
        let cfg = self.get_config().await;
        let port = cfg.engine_port(role);
        // 埠號與排在前面的引擎相同時，該埠號上的服務屬於前面的引擎
        if EngineRole::ALL
            .into_iter()
            .take_while(|&earlier| earlier != role)
            .any(|earlier| cfg.engine_port(earlier) == port)
        {
            return;
        }
        if self.shared.runtime_mutex(role).lock().await.state != ServerStateEnum::Stopped {
            return;
        }
        if probe_ready(&http_client(800), port, cfg.api_key.trim()).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 {}，已自動同步運行狀態。",
                port,
                role.label()
            );
            self.adopt_running_server(app, &cfg, role, port, msg).await;
        }
    }

    /// Studio 開啟時，依設定自動啟動引擎，或接管已在執行的引擎。
    pub async fn launch_engines_on_startup(&self, app: &AppHandle) {
        let cfg = self.get_config().await;
        join_all(EngineRole::ALL.map(|role| {
            let auto_start = cfg.engine(role).auto_start;
            async move {
                if !auto_start {
                    self.sync_existing_role_on_startup(app.clone(), role).await;
                } else if role.is_sidecar() {
                    let _ = self.start_sidecar(app.clone(), role).await;
                } else {
                    let _ = self.start(app.clone(), None).await;
                }
            }
        }))
        .await;
    }

    pub(in crate::gufo_manager) async fn fail_role(&self, role: EngineRole, app: &AppHandle, msg: String) -> String {
        {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            self.shared.next_generation_for(role);
            rt.state = ServerStateEnum::Error;
            rt.error_message = Some(msg.clone());
            rt.start_time = None;
        }
        self.shared.refresh_proxy_routes_and_shutdown_if_idle(Some(app)).await;
        self.shared.log(Some(app), format!("{} {}", role.error_prefix(), msg)).await;
        self.shared.notify_role_state(role, Some(app)).await;
        msg
    }

    pub(in crate::gufo_manager) async fn fail(&self, app: &AppHandle, msg: String) -> Result<ServerStatus, String> {
        Err(self.fail_role(EngineRole::Primary, app, msg).await)
    }

    pub(in crate::gufo_manager) async fn ensure_role_not_running(&self, role: EngineRole, already_msg: &str) -> Result<(), String> {
        let mut rt = self.shared.runtime_mutex(role).lock().await;
        if let Some(child) = rt.child.as_mut() {
            match child.try_wait() {
                Ok(Some(_)) => rt.child = None,
                _ => return Err(already_msg.to_string()),
            }
        }
        Ok(())
    }

    /// 啟動引擎程序並開始監控。失敗時由呼叫端負責 `fail_role`。
    #[allow(clippy::too_many_arguments)]
    async fn spawn_managed_engine(
        &self,
        app: &AppHandle,
        cfg: &GufoServerConfig,
        role: EngineRole,
        resolved_gufo: &Path,
        args: &[String],
        warnings: Vec<String>,
        port: u16,
        api_key: String,
    ) -> Result<(), String> {
        if overrides_engine_host(args) {
            return Err("額外 CLI 參數不可包含 --host。引擎的 HTTP 埠不驗證 API Key，固定只接受本機連線；區域網路請使用 HTTPS 埠。".to_string());
        }
        let generation = {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            let generation = self.shared.next_generation_for(role);
            rt.state = ServerStateEnum::Starting;
            rt.adopted = false;
            rt.error_message = None;
            rt.start_time = None;
            self.shared.slot(role).idle_unloaded.store(false, Ordering::Relaxed);
            self.shared.touch_role_activity(role);
            generation
        };
        let https_logs = self.ensure_shared_https(app, cfg, role, false).await?;
        self.shared
            .notify_role_state(role, Some(app))
            .await;
        for w in warnings {
            self.shared.log(Some(app), w).await;
        }
        for line in https_logs {
            self.shared.log(Some(app), line).await;
        }

        self.shared
            .log(
                Some(app),
                format!("{}準備啟動：{}", role.system_prefix(), redacted_command(resolved_gufo, args)),
            )
            .await;

        let mut command = Self::gufo_command(resolved_gufo, cfg);
        if let Ok(cwd) = std::env::current_dir() {
            command.current_dir(cwd);
        }
        command.args(args);

        let mut spawned = command.spawn().map_err(|e| match role {
            EngineRole::Primary => format!("無法啟動 Gufo 程序: {}", e),
            _ => format!("無法啟動{}程序: {}", role.name(), e),
        })?;
        let stdout = spawned.stdout.take();
        let stderr = spawned.stderr.take();
        {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            rt.child = Some(spawned);
            rt.start_time = Some(Instant::now());
        }

        if let Some(stdout) = stdout {
            spawn_output_reader(self.shared.clone(), app.clone(), role, generation, stdout);
        }
        if let Some(stderr) = stderr {
            spawn_output_reader(self.shared.clone(), app.clone(), role, generation, stderr);
        }
        spawn_lifecycle_monitor(
            self.shared.clone(),
            app.clone(),
            role,
            generation,
            port,
            api_key,
        );
        Ok(())
    }

    pub(in crate::gufo_manager) async fn stop_role(
        &self,
        role: EngineRole,
        app: Option<&AppHandle>,
    ) -> Result<(), String> {
        self.stop_role_inner(role, app, false).await
    }

    pub async fn stop_sidecar(
        &self,
        role: EngineRole,
        app: Option<&AppHandle>,
    ) -> Result<EngineStatus, String> {
        if !role.is_sidecar() {
            return Err("主引擎不可作為副引擎停止".to_string());
        }
        self.stop_role(role, app).await?;
        Ok(self.get_sidecar_status(role, app).await)
    }

    async fn stop_role_inner(
        &self,
        role: EngineRole,
        app: Option<&AppHandle>,
        mark_idle_unloaded: bool,
    ) -> Result<(), String> {
        let _op = self.shared.op_lock_for(role).lock().await;
        let cfg = self.get_config().await;
        let mut unloaded_idle_secs: Option<u64> = None;

        if mark_idle_unloaded {
            let timeout_secs = u64::from(cfg.sidecar_idle_unload_minutes) * 60;
            if timeout_secs == 0 {
                return Ok(());
            }
            let now_ms = now_unix_millis();
            unloaded_idle_secs = self
                .shared
                .should_idle_unload_role(role, timeout_secs, now_ms)
                .await;
            if unloaded_idle_secs.is_none() {
                return Ok(());
            }
        }

        let (child, adopted) = {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            self.shared.next_generation_for(role);
            let child = rt.child.take();
            let adopted = rt.adopted;
            rt.state = ServerStateEnum::Stopped;
            rt.adopted = false;
            rt.start_time = None;
            rt.error_message = None;
            let slot = self.shared.slot(role);
            if mark_idle_unloaded {
                slot.idle_unloaded.store(true, Ordering::Relaxed);
            } else {
                slot.idle_unloaded.store(false, Ordering::Relaxed);
                slot.last_activity_ms.store(0, Ordering::Relaxed);
            }
            (child, adopted)
        };
        if let Some(idle_secs) = unloaded_idle_secs {
            let mins = idle_secs / 60;
            let wake_hint = if cfg.sidecar_on_demand_wake {
                "（已進入待命狀態，下次請求將自動按需喚醒）"
            } else {
                ""
            };
            self.shared
                .log(
                    app,
                    format!(
                        "[系統] 💤 {} 已閒置 {} 分鐘，自動卸載釋放 UMA 記憶體{}。",
                        role.label(),
                        mins.max(1),
                        wake_hint
                    ),
                )
                .await;
        }
        self.shared.refresh_proxy_routes_and_shutdown_if_idle(app).await;
        let mut result = Ok(());

        if let Some(child) = child {
            self.shared.log(app, role.stop_banner()).await;
            let msg = shutdown_child(child, GRACEFUL_STOP_TIMEOUT).await;
            self.shared.log(app, msg).await;
        } else if adopted {
            let port = cfg.engine_port(role);
            self.shared
                .log(app, format!("{} (Port {})...", role.stop_adopted_label(), port))
                .await;
            let expected = process_control::expected_gufo_images(&cfg.gufo_path);
            let outcome = tokio::task::spawn_blocking(move || {
                process_control::stop_gufo_on_port(port, &expected, GRACEFUL_STOP_TIMEOUT)
            })
            .await
            .unwrap_or_else(|e| Err(e.to_string()));
            match outcome {
                Ok(msg) => {
                    self.shared
                        .log(app, format!("{}{}", role.system_prefix(), msg))
                        .await;
                }
                Err(msg) => {
                    self.shared
                        .log(app, format!("{} {}", role.error_prefix(), msg))
                        .await;
                    result = Err(msg);
                }
            }
        }

        self.shared
            .notify_role_state(role, app)
            .await;
        result
    }

    /// 喚醒指定的副引擎並等待其進入 `Running` 狀態（合併並行喚醒請求）。
    pub(in crate::gufo_manager) async fn wake_sidecar_and_wait(
        &self,
        app: &AppHandle,
        role: EngineRole,
    ) -> Result<(String, u16), String> {
        if !role.is_sidecar() {
            return Err("主引擎不支援按需喚醒".to_string());
        }
        let cfg = self.get_config().await;
        let port = cfg.engine_port(role);

        let initial_state = self.shared.runtime_mutex(role).lock().await.state.clone();
        if initial_state == ServerStateEnum::Running {
            self.shared.touch_role_activity(role);
            return Ok((ENGINE_HTTP_HOST.to_string(), port));
        }

        if matches!(initial_state, ServerStateEnum::Stopped | ServerStateEnum::Error) {
            self.shared
                .log(
                    Some(app),
                    format!("[系統] ⚡ 偵測到請求，正在按需喚醒 {}...", role.label()),
                )
                .await;
            if let Err(err) = self.start_sidecar(app.clone(), role).await {
                let current_active = self.shared.runtime_mutex(role).lock().await.is_active();
                if !current_active {
                    return Err(format!("按需喚醒{}失敗：{}", role.label(), err));
                }
            }
        }

        self.wait_until_running(role, "按需喚醒").await?;
        let latest_cfg = self.get_config().await;
        Ok((ENGINE_HTTP_HOST.to_string(), latest_cfg.engine_port(role)))
    }

    /// 等待啟動中的引擎就緒；`action` 用於錯誤訊息。
    async fn wait_until_running(&self, role: EngineRole, action: &str) -> Result<(), String> {
        let started = Instant::now();
        loop {
            let (state, err_msg) = {
                let rt = self.shared.runtime_mutex(role).lock().await;
                (rt.state.clone(), rt.error_message.clone())
            };
            match state {
                ServerStateEnum::Running => {
                    self.shared.touch_role_activity(role);
                    return Ok(());
                }
                ServerStateEnum::Error => {
                    return Err(format!(
                        "{}{}失敗：{}",
                        action,
                        role.label(),
                        err_msg.unwrap_or_else(|| "啟動錯誤".to_string())
                    ));
                }
                ServerStateEnum::Stopped => {
                    return Err(format!("{}在{}過程中已停止", role.label(), action));
                }
                ServerStateEnum::Starting => {
                    if started.elapsed() >= ON_DEMAND_WAKE_TIMEOUT {
                        return Err(format!(
                            "{}{}逾時（超過 {} 秒）",
                            action,
                            role.label(),
                            ON_DEMAND_WAKE_TIMEOUT.as_secs()
                        ));
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
            }
        }
    }

    /// 喚醒引擎並等待就緒。
    pub async fn wake_sidecar(&self, app: &AppHandle, role: EngineRole) -> Result<(), String> {
        if !role.is_sidecar() {
            return Err("主引擎不支援按需喚醒".to_string());
        }
        self.wake_sidecar_and_wait(app, role).await.map(|_| ())
    }

    pub fn touch_activity(&self, role: EngineRole) {
        self.shared.touch_role_activity(role);
    }

    /// 供內部模組（如 RAG）在呼叫副引擎端點前使用：若指向本機副引擎埠號（或本機 HTTPS 代理），
    /// 視設定自動按需喚醒並回傳 `RoleRequestGuard` 以防止請求期間被閒置卸載。
    pub async fn prepare_local_sidecar_request(
        &self,
        app: Option<&AppHandle>,
        endpoint_url: &str,
        role: EngineRole,
    ) -> Result<Option<RoleRequestGuard>, String> {
        if !role.is_sidecar() {
            return Ok(None);
        }
        let cfg = self.get_config().await;
        let role_port = cfg.engine_port(role);
        let matches_direct = endpoint_matches_local_ports(endpoint_url, &[role_port]);
        let matches_https = cfg.https_enabled
            && endpoint_matches_local_ports(endpoint_url, &[cfg.https_port]);
        if !matches_direct && !matches_https {
            return Ok(None);
        }
        if cfg.sidecar_on_demand_wake
            && let Some(app_handle) = app
        {
            self.wake_sidecar_and_wait(app_handle, role).await?;
        }
        Ok(Some(self.shared.begin_role_request(role)))
    }

    /// 啟動背景閒置卸載掃描任務（防重複啟動）。
    pub fn start_idle_sweeper(&self, app: AppHandle) {
        if self.shared.sweeper_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let manager = self.clone();
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(IDLE_SWEEPER_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let cfg = manager.get_config().await;
                let timeout_secs = u64::from(cfg.sidecar_idle_unload_minutes) * 60;
                if timeout_secs == 0 {
                    continue;
                }
                let now_ms = now_unix_millis();
                for role in EngineRole::sidecars() {
                    if manager
                        .shared
                        .should_idle_unload_role(role, timeout_secs, now_ms)
                        .await
                        .is_some()
                    {
                        if role == EngineRole::Music
                            && probe_sidecar_jobs_busy(
                                &http_client(1000),
                                cfg.engine_port(role),
                                cfg.api_key.trim(),
                            )
                            .await
                        {
                            manager.shared.touch_role_activity(role);
                            continue;
                        }
                        let _ = manager.stop_role_inner(role, Some(&app), true).await;
                    }
                }
            }
        });
    }

    pub async fn start(&self, app: AppHandle, new_config: Option<GufoServerConfig>) -> Result<ServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Primary).lock().await;
        self.ensure_role_not_running(EngineRole::Primary, "伺服器已在運行中").await?;

        if let Some(cfg) = new_config {
            *self.shared.config.lock().await = cfg;
        }
        self.start_primary(app).await
    }

    /// 以目前的設定啟動主引擎。呼叫端須持有主引擎的 `op_lock`，並確認引擎未在執行。
    async fn start_primary(&self, app: AppHandle) -> Result<ServerStatus, String> {
        let cfg = self.get_config().await;
        let port = cfg.port;
        let api_key = cfg.api_key.trim().to_string();

        // 目標 Port 已有就緒的 Gufo 伺服器 (例如先前實例啟動) → 直接接管，避免重複佔用記憶體
        if probe_ready(&http_client(800), port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 伺服器，已自動接管該服務，避免重複啟動耗損顯存。",
                port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Primary, port, msg)
                .await;
            return Ok(self.get_status(Some(&app)).await);
        }

        if port_open(ENGINE_HTTP_HOST, port, Duration::from_millis(500)).await {
            let msg = format!(
                "Port {} 已被佔用但尚未通過就緒檢查（可能是仍在載入模型的 Gufo，或其他程式）。請稍候再試或更換 Port。",
                port
            );
            return self.fail(&app, msg).await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self.fail(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path)).await;
        }

        let is_image_family = is_image_model_family(&cfg.model_family);
        let model_path_lower = cfg.model_path.to_ascii_lowercase();
        let expects_inkling2 = cfg.model_family == "inkling-2-mini"
            || model_path_lower.contains("inkling");
        let expects_qwen4 = cfg.model_family == "qwen4-35b-a3b"
            || model_path_lower.contains("qwen4");
        let expects_qwen_image = matches!(
            cfg.model_family.as_str(),
            "qwen-image-2.1" | "qwen-image-2.1-turbo"
        ) || model_path_lower.contains("qwen-image");
        let expects_deepseek4 = cfg.model_family == "deepseek-v4-flash"
            || model_path_lower.contains("deepseek");
        let expects_qwen27 = cfg.model_family == "qwen3.8-27b"
            || model_path_lower.contains("qwen27")
            || model_path_lower.contains("qwen3.8-27b");
        let expects_nemochonk = cfg.model_family == "nemochonk-nano-95b-a7b"
            || model_path_lower.contains("nemochonk");
        let expects_loom = cfg.model_family == "qwythos-9b";
        let binary_info = if expects_inkling2
            || expects_qwen4
            || expects_qwen_image
            || expects_deepseek4
            || expects_qwen27
            || expects_nemochonk
            || expects_loom
        {
            Self::inspect_binary(&cfg.gufo_path).await.ok()
        } else {
            None
        };
        if expects_inkling2
            && let Some(info) = binary_info.as_ref()
            && !info.supports_inkling2
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `inkling2` 引擎，無法啟動 Inkling 2 Mini。請將 `gufo.exe` 更新或重新建置為官方 `gufo-org/gufo` v0.37.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }
        if expects_qwen4
            && let Some(info) = binary_info.as_ref()
            && !info.supports_qwen4
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen4_35b_a3b` 引擎，無法啟動 Qwen4 35B-A3B。請將 `gufo.exe` 更新或重新建置為官方 `gufo-org/gufo` v0.40.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }
        if expects_qwen_image
            && let Some(info) = binary_info.as_ref()
            && !info.supports_qwen_image
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen_image_21` 引擎，無法啟動 Qwen-Image-2.1。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.40.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }
        if expects_deepseek4
            && let Some(info) = binary_info.as_ref()
            && !info.supports_deepseek4
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `deepseek41flash` / `deepseek_v4_flash` 引擎，無法啟動 DeepSeek V4 / V4.1 Flash。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.40.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }
        if expects_nemochonk
            && let Some(info) = binary_info.as_ref()
            && !info.supports_nemochonk
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `nemochonk_nano` 引擎，無法啟動 NemoChonk Nano 95B-A7B。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.44.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }
        if expects_loom
            && let Some(info) = binary_info.as_ref()
            && !info.supports_loom
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建 `loom` 引擎，無法啟動 Qwythos-9B。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.45.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }
        if expects_qwen27
            && let Some(info) = binary_info.as_ref()
            && !info.supports_qwen27
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen` (Qwen3.8-27B) 引擎。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.40.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }

        let resolved_model = if is_managed_model_id(&cfg.model_path) {
            PathBuf::from(cfg.model_path.trim())
        } else {
            let p = Self::resolve_path(&cfg.model_path);
            if !p.exists() {
                let target_label = if is_image_family { "影像模型目錄" } else { "模型主檔" };
                return self.fail(&app, format!("找不到{}：{}", target_label, cfg.model_path)).await;
            }
            p
        };

        let mut warnings = Vec::new();
        let is_managed = is_managed_model_id(&cfg.model_path);
        let (mtp_path_buf, use_builtin_mtp, dspark_path_buf, use_builtin_dspark, dflash_path_buf, use_builtin_dflash, vision, cache_dir) = if is_image_family {
            (None, false, None, false, None, false, None, None)
        } else {
            let mut speculative_mode = cfg.speculative.trim().to_ascii_lowercase();
            if expects_inkling2
                && speculative_mode == "dspark"
                && let Some(info) = binary_info.as_ref()
                && version_at_least(info.version.as_deref(), 0, 40)
            {
                warnings.push(
                    "[警告] Gufo v0.40.0 起已移除 Inkling 2 Mini 的 DSpark 草稿模型，本次以自迴歸 (AR) 模式啟動；如需加速請改用 DFlash2。"
                        .to_string(),
                );
                speculative_mode = "off".to_string();
            }
            let builtin_mtp = has_builtin_mtp(&cfg.model_family) || is_managed;
            let (mtp_path_buf, use_builtin_mtp) = if speculative_mode == "mtp" {
                if !cfg.mtp_path.trim().is_empty() {
                    let p = Self::resolve_path(&cfg.mtp_path);
                    if p.exists() {
                        (Some(p), false)
                    } else if builtin_mtp {
                        warnings.push(format!(
                            "[警告] 找不到外掛 MTP 模型 {}，本次將改用模型內建／官方伴隨的 MTP 元件。",
                            cfg.mtp_path
                        ));
                        (None, true)
                    } else {
                        warnings.push(format!(
                            "[警告] 找不到 MTP 模型 {}，本次將不使用投機解碼（生成速度會明顯下降）。",
                            cfg.mtp_path
                        ));
                        (None, false)
                    }
                } else if builtin_mtp {
                    (None, true)
                } else {
                    (None, false)
                }
            } else {
                (None, false)
            };
            let (dspark_path_buf, use_builtin_dspark) = if speculative_mode == "dspark" {
                if !cfg.dspark_path.trim().is_empty() {
                    let p = Self::resolve_path(&cfg.dspark_path);
                    if p.exists() {
                        (Some(p), false)
                    } else if is_managed {
                        warnings.push(format!(
                            "[警告] 找不到指定 DSpark 模型 {}，本次將使用官方模型內建 DSpark 元件。",
                            cfg.dspark_path
                        ));
                        (None, true)
                    } else {
                        warnings.push(format!(
                            "[警告] 找不到 DSpark 模型 {}，本次將不使用投機解碼。",
                            cfg.dspark_path
                        ));
                        (None, false)
                    }
                } else if is_managed {
                    (None, true)
                } else {
                    (None, false)
                }
            } else {
                (None, false)
            };
            let (dflash_path_buf, use_builtin_dflash) = if speculative_mode == "dflash2" {
                if !cfg.dflash_path.trim().is_empty() {
                    let p = Self::resolve_path(&cfg.dflash_path);
                    if p.exists() {
                        (Some(p), false)
                    } else if is_managed {
                        warnings.push(format!(
                            "[警告] 找不到指定 DFlash2 模型 {}，本次將使用官方模型內建 DFlash2 元件。",
                            cfg.dflash_path
                        ));
                        (None, true)
                    } else {
                        warnings.push(format!(
                            "[警告] 找不到 DFlash2 模型 {}，本次將不使用投機解碼。",
                            cfg.dflash_path
                        ));
                        (None, false)
                    }
                } else if is_managed {
                    (None, true)
                } else {
                    warnings.push(
                        "[警告] 未指定 DFlash2 草稿模型檔案，本次不使用投機解碼。".to_string(),
                    );
                    (None, false)
                }
            } else {
                (None, false)
            };
            let vision = if !cfg.vision_path.trim().is_empty() {
                let p = Self::resolve_path(&cfg.vision_path);
                if p.exists() {
                    Some(p)
                } else {
                    warnings.push(format!("[警告] 找不到視覺模型 {}，本次將不啟用圖片輸入。", cfg.vision_path));
                    None
                }
            } else {
                None
            };
            let cache_dir = if cfg.cache_disk {
                let dir = Self::cache_dir(&cfg);
                if let Err(e) = std::fs::create_dir_all(&dir) {
                    return self.fail(&app, format!("無法建立磁碟快取目錄 {}：{}", dir.display(), e)).await;
                }
                Some(dir)
            } else {
                None
            };
            (
                mtp_path_buf,
                use_builtin_mtp,
                dspark_path_buf,
                use_builtin_dspark,
                dflash_path_buf,
                use_builtin_dflash,
                vision,
                cache_dir,
            )
        };
        let speculative_arg = if is_image_family {
            None
        } else {
            match (
                mtp_path_buf.as_deref(),
                use_builtin_mtp,
                dspark_path_buf.as_deref(),
                use_builtin_dspark,
                dflash_path_buf.as_deref(),
                use_builtin_dflash,
            ) {
                (Some(p), _, _, _, _, _) => Some(SpeculativeArg::Mtp(p)),
                (None, true, _, _, _, _) => Some(SpeculativeArg::MtpBuiltin),
                (_, _, Some(p), _, _, _) => Some(SpeculativeArg::Dspark(p)),
                (_, _, None, true, _, _) => Some(SpeculativeArg::DsparkBuiltin),
                (_, _, _, _, Some(p), _) => Some(SpeculativeArg::Dflash2(p)),
                (_, _, _, _, None, true) => Some(SpeculativeArg::Dflash2Builtin),
                // Gufo v0.45.0+ 會為官方模型 ID 自動啟用預設 drafter，未啟用投機時明確傳遞 `--speculative off`
                _ => Some(SpeculativeArg::Off),
            }
        };

        let args = build_args(
            &cfg,
            &resolved_model,
            speculative_arg,
            vision.as_deref(),
            cache_dir.as_deref(),
        );
        if let Err(msg) = self
            .spawn_managed_engine(
                &app,
                &cfg,
                EngineRole::Primary,
                &resolved_gufo,
                &args,
                warnings,
                port,
                api_key,
            )
            .await
        {
            return self.fail(&app, msg).await;
        }

        Ok(self.get_status(Some(&app)).await)
    }

    /// 停止伺服器。只會終止本程式啟動的子程序，或在設定 Port 上監聽、且確認為 Gufo 的已接管程序；
    /// 不會以映像名稱終止其他 Gufo 實例。
    pub async fn stop(&self, app: Option<&AppHandle>) -> Result<ServerStatus, String> {
        self.stop_role(EngineRole::Primary, app).await?;
        Ok(self.get_status(app).await)
    }

    /// 同時停止所有引擎；每座引擎最多等待 `GRACEFUL_STOP_TIMEOUT`，依序停止會拖慢結束程式。
    pub async fn stop_all(&self, app: Option<&AppHandle>) {
        join_all(EngineRole::ALL.map(|role| self.stop_role(role, app))).await;
    }

    pub async fn check_health(&self) -> bool {
        let cfg = self.get_config().await;
        probe_ready(&http_client(800), cfg.port, cfg.api_key.trim()).await
    }
}

#[cfg(test)]
mod tests;
