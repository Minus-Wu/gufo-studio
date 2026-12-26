use std::collections::{HashSet, VecDeque};
use std::process::ExitStatus;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Child;
use tokio::sync::Mutex;

use super::binary_info::now_unix_millis;
use super::cli_args::ENGINE_HTTP_HOST;
use super::config::{GufoServerConfig, ServerStateEnum};
use super::metrics::{
    ActiveInferenceRequest, InferenceMetrics, is_listening_line, parse_completed_request_id,
    parse_received_request_id,
};
use crate::engine_role::EngineRole;
use crate::https_proxy::{HttpsProxyHandle, ProxyUpstreamRoutes};
use crate::process_control;

pub(super) const MAX_LOG_LINES: usize = 1000;
pub(super) const MAX_METRICS: usize = 50;
/// 正常關閉 (Ctrl+C / SIGINT) 的等待上限；Gufo 會在此期間排空磁碟快取寫入。
pub(super) const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(15);
/// 模型載入超過此時間仍未就緒時，於日誌提示可能的原因 (不會中斷載入)。
pub(super) const SLOW_LOAD_HINT_AFTER: Duration = Duration::from_secs(180);
/// 按需喚醒副引擎並等待就緒的上限時間。
pub(super) const ON_DEMAND_WAKE_TIMEOUT: Duration = Duration::from_secs(180);
/// 背景閒置卸載掃描間隔。
pub(super) const IDLE_SWEEPER_INTERVAL: Duration = Duration::from_secs(15);

pub(super) fn find_sidecar_port_conflict(cfg: &GufoServerConfig, role: EngineRole) -> Option<String> {
    let port = cfg.engine_port(role);
    let self_name = role.name();
    if port == 0 {
        return Some(format!("{} Port 不可為 0。", self_name));
    }
    if cfg.https_enabled && port == cfg.https_port {
        return Some(format!(
            "{} Port ({}) 不可與 HTTPS 代理 Port ({}) 相同，請更換其中一個埠號。",
            self_name, port, cfg.https_port
        ));
    }
    EngineRole::ALL
        .into_iter()
        .find(|&other| other != role && cfg.engine_port(other) == port)
        .map(|other| {
            format!(
                "{} Port ({}) 不可與{} Port ({}) 相同，請更換其中一個埠號。",
                self_name,
                port,
                other.name(),
                port
            )
        })
}

#[derive(Default)]
pub(super) struct Runtime {
    pub(super) state: ServerStateEnum,
    pub(super) child: Option<Child>,
    pub(super) adopted: bool,
    pub(super) start_time: Option<Instant>,
    pub(super) error_message: Option<String>,
}

impl Runtime {
    pub(super) fn is_active(&self) -> bool {
        matches!(self.state, ServerStateEnum::Starting | ServerStateEnum::Running)
    }

    /// 子程序結束時更新狀態，回傳 (新狀態, 日誌訊息)；若是預期中的停止則回傳 None。
    pub(super) fn on_child_exited(&mut self, status: ExitStatus, label: &str) -> Option<(ServerStateEnum, String)> {
        self.child = None;
        self.start_time = None;
        self.adopted = false;
        match self.state {
            ServerStateEnum::Starting => {
                let msg = format!(
                    "{}在啟動階段意外中止 ({})。請查看上方日誌，常見原因：模型路徑錯誤、記憶體不足或設定參數衝突。",
                    label, status
                );
                self.state = ServerStateEnum::Error;
                self.error_message = Some(msg.clone());
                Some((ServerStateEnum::Error, format!("[錯誤] {}", msg)))
            }
            ServerStateEnum::Running => {
                self.state = ServerStateEnum::Stopped;
                Some((
                    ServerStateEnum::Stopped,
                    format!(
                        "[系統] ⚠️ 偵測到{}已意外中止 ({})，狀態已自動重置為已停止。",
                        label, status
                    ),
                ))
            }
            _ => None,
        }
    }
}

#[derive(Default)]
pub(super) struct SharedHttpsState {
    pub(super) handle: Option<HttpsProxyHandle>,
    pub(super) cert_path: Option<String>,
}

#[derive(Default)]
pub(super) struct EngineSlot {
    pub(super) runtime: Mutex<Runtime>,
    /// 每次啟動/接管/停止都會遞增；舊的監控與讀取任務發現不相符時即自行結束。
    pub(super) generation: AtomicU64,
    /// 序列化 start/stop，避免托盤與 UI 同時操作造成重複啟動。
    pub(super) op_lock: Mutex<()>,
    /// 最後一次活動的 Unix 毫秒時間戳 (0 代表尚未記錄)。
    pub(super) last_activity_ms: AtomicU64,
    /// 經由 HTTPS 代理且正在處理中的請求數；完整的數量見 `Shared::role_in_flight`。
    pub(super) in_flight: AtomicUsize,
    /// 引擎日誌中已收到、尚未完成的請求。
    pub(super) logged_requests: std::sync::Mutex<LoggedRequests>,
    /// 是否由閒置自動卸載機制進入待命狀態。
    pub(super) idle_unloaded: AtomicBool,
}

/// 工作台與其他直接連到引擎的程式不經過代理，只能從引擎日誌得知請求是否仍在處理。
#[derive(Default)]
pub(super) struct LoggedRequests {
    /// 請求編號每次啟動引擎都會重新開始，所以只對同一個 generation 有效。
    generation: u64,
    ids: HashSet<String>,
}

/// 進行中請求的 RAII 守衛：建立時遞增 `in_flight` 並刷新活動時間，Drop 時遞減並刷新。
pub struct RoleRequestGuard {
    shared: Arc<Shared>,
    role: EngineRole,
}

impl Drop for RoleRequestGuard {
    fn drop(&mut self) {
        let slot = self.shared.slot(self.role);
        slot.in_flight.fetch_sub(1, Ordering::AcqRel);
        slot.last_activity_ms
            .store(now_unix_millis(), Ordering::Relaxed);
    }
}

pub(super) struct Shared {
    /// 以 `EngineRole` 為索引，透過 `slot` 存取。
    pub(super) engines: [EngineSlot; EngineRole::ALL.len()],
    pub(super) https_state: Mutex<SharedHttpsState>,
    pub(super) proxy_routes: Arc<std::sync::RwLock<ProxyUpstreamRoutes>>,
    pub(super) proxy_api_key: Arc<std::sync::RwLock<Option<String>>>,
    pub(super) proxy_observe_adopted: Arc<AtomicBool>,
    pub(super) sweeper_started: AtomicBool,
    pub(super) config: Mutex<GufoServerConfig>,
    pub(super) logs: Mutex<VecDeque<String>>,
    pub(super) metrics: Mutex<VecDeque<InferenceMetrics>>,
}

impl Shared {
    pub(super) fn slot(&self, role: EngineRole) -> &EngineSlot {
        &self.engines[role as usize]
    }

    pub(super) fn generation_for(&self, role: EngineRole) -> u64 {
        self.slot(role).generation.load(Ordering::SeqCst)
    }

    pub(super) fn next_generation_for(&self, role: EngineRole) -> u64 {
        self.slot(role).generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub(super) fn runtime_mutex(&self, role: EngineRole) -> &Mutex<Runtime> {
        &self.slot(role).runtime
    }

    pub(super) fn op_lock_for(&self, role: EngineRole) -> &Mutex<()> {
        &self.slot(role).op_lock
    }

    pub(super) fn touch_role_activity(&self, role: EngineRole) {
        self.slot(role)
            .last_activity_ms
            .store(now_unix_millis(), Ordering::Relaxed);
    }

    pub(super) fn begin_role_request(self: &Arc<Self>, role: EngineRole) -> RoleRequestGuard {
        let slot = self.slot(role);
        slot.in_flight.fetch_add(1, Ordering::AcqRel);
        slot.last_activity_ms
            .store(now_unix_millis(), Ordering::Relaxed);
        RoleRequestGuard {
            shared: Arc::clone(self),
            role,
        }
    }

    pub(super) fn role_idle_secs(&self, role: EngineRole) -> u64 {
        let last = self.slot(role).last_activity_ms.load(Ordering::Relaxed);
        if last == 0 {
            return 0;
        }
        now_unix_millis().saturating_sub(last) / 1000
    }

    pub(super) fn is_role_idle_unloaded(&self, role: EngineRole) -> bool {
        self.slot(role).idle_unloaded.load(Ordering::Relaxed)
    }

    /// 依引擎的一行日誌更新仍在處理的請求。
    pub(super) fn track_logged_request(&self, role: EngineRole, generation: u64, line: &str) {
        let received = parse_received_request_id(line);
        let completed = parse_completed_request_id(line);
        if received.is_none() && completed.is_none() {
            return;
        }
        let mut logged = self.slot(role).logged_requests.lock().unwrap_or_else(|e| e.into_inner());
        if logged.generation > generation {
            return;
        }
        if logged.generation < generation {
            *logged = LoggedRequests { generation, ids: HashSet::new() };
        }
        logged.ids.extend(received);
        if let Some(id) = completed {
            logged.ids.remove(&id);
        }
    }

    /// 正在處理中的請求數，> 0 時禁止閒置卸載。經由代理的請求也會出現在引擎日誌，所以取較大者而不相加。
    pub(super) fn role_in_flight(&self, role: EngineRole) -> usize {
        let slot = self.slot(role);
        let logged = slot.logged_requests.lock().unwrap_or_else(|e| e.into_inner());
        let direct = if logged.generation == self.generation_for(role) {
            logged.ids.len()
        } else {
            0
        };
        slot.in_flight.load(Ordering::Acquire).max(direct)
    }

    pub(super) fn should_idle_unload_role_with_state(
        &self,
        role: EngineRole,
        state: &ServerStateEnum,
        adopted: bool,
        idle_timeout_secs: u64,
        now_ms: u64,
    ) -> Option<u64> {
        if !role.is_sidecar() || idle_timeout_secs == 0 {
            return None;
        }
        if *state != ServerStateEnum::Running || adopted {
            return None;
        }
        if self.role_in_flight(role) > 0 {
            return None;
        }
        let last_ms = self.slot(role).last_activity_ms.load(Ordering::Relaxed);
        if last_ms == 0 {
            return None;
        }
        let elapsed_secs = now_ms.saturating_sub(last_ms) / 1000;
        (elapsed_secs >= idle_timeout_secs).then_some(elapsed_secs)
    }

    pub(super) async fn should_idle_unload_role(
        &self,
        role: EngineRole,
        idle_timeout_secs: u64,
        now_ms: u64,
    ) -> Option<u64> {
        if !role.is_sidecar() || idle_timeout_secs == 0 {
            return None;
        }
        let (state, adopted) = {
            let rt = self.runtime_mutex(role).lock().await;
            (rt.state.clone(), rt.adopted)
        };
        self.should_idle_unload_role_with_state(role, &state, adopted, idle_timeout_secs, now_ms)
    }

    pub(super) async fn log(&self, app: Option<&AppHandle>, line: impl Into<String>) {
        let line = line.into();
        {
            let mut logs = self.logs.lock().await;
            if logs.len() >= MAX_LOG_LINES {
                logs.pop_front();
            }
            logs.push_back(line.clone());
        }
        if let Some(app) = app {
            let _ = app.emit("gufo-log", line);
        }
    }

    pub(super) async fn push_metrics(&self, app: Option<&AppHandle>, metrics: InferenceMetrics) {
        {
            let mut m = self.metrics.lock().await;
            if m.len() >= MAX_METRICS {
                m.pop_front();
            }
            m.push_back(metrics.clone());
        }
        if let Some(app) = app {
            let _ = app.emit("gufo-metrics", metrics);
        }
    }

    pub(super) async fn sync_tray_status(&self, app: Option<&AppHandle>) {
        if let Some(app) = app {
            let cfg = self.config.lock().await.clone();
            let mut states = Vec::with_capacity(EngineRole::ALL.len());
            for role in EngineRole::ALL {
                states.push(self.runtime_mutex(role).lock().await.state.clone());
            }
            let snap = crate::tray::TrayEnginesSnapshot::new(&cfg, |role| {
                states[role as usize].clone()
            });
            crate::tray::update_tray_all_status(app, &snap);
        }
    }

    pub(super) async fn notify_role_state(&self, role: EngineRole, app: Option<&AppHandle>) {
        if let Some(app) = app {
            let _ = app.emit("engine-status-changed", role);
        }
        self.sync_tray_status(app).await;
    }

    /// 依各座引擎目前的運行狀態同步反向代理路由；若皆已停止且無待命按需喚醒副引擎則關閉共享 HTTPS 代理。
    pub(super) async fn refresh_proxy_routes_and_shutdown_if_idle(&self, app: Option<&AppHandle>) {
        let cfg = self.config.lock().await.clone();
        let mut any_active = false;
        let mut any_adopted = false;
        let mut next_routes = ProxyUpstreamRoutes::default();
        for role in EngineRole::ALL {
            let rt = self.runtime_mutex(role).lock().await;
            // 副引擎僅在 Running 狀態發佈上游路由，避免 Starting 期間外部請求直接連線遭拒而無法等待喚醒
            let published = if role.is_sidecar() {
                rt.state == ServerStateEnum::Running
            } else {
                rt.is_active()
            };
            next_routes.set(
                role,
                published.then(|| (ENGINE_HTTP_HOST.to_string(), cfg.engine_port(role))),
            );
            any_active |= rt.is_active();
            any_adopted |= rt.adopted;
        }
        if let Ok(mut routes) = self.proxy_routes.write() {
            *routes = next_routes;
        }
        self.proxy_observe_adopted.store(any_adopted, Ordering::Relaxed);

        let any_idle_unloaded =
            EngineRole::sidecars().any(|role| self.is_role_idle_unloaded(role));
        let keep_proxy_for_wake = cfg.sidecar_on_demand_wake && any_idle_unloaded;

        if !any_active && !keep_proxy_for_wake {
            let proxy = {
                let mut hs = self.https_state.lock().await;
                hs.cert_path = None;
                hs.handle.take()
            };
            if let Some(mut handle) = proxy {
                handle.shutdown();
                self.log(app, "[系統] 🔒 HTTPS 反向代理已停止。").await;
            }
        }
    }

    /// 若仍屬於同一世代且處於 Starting，轉為 Running 並回傳載入耗時。
    pub(super) async fn mark_running_if_starting(
        &self,
        role: EngineRole,
        generation: u64,
        app: Option<&AppHandle>,
    ) -> Option<Duration> {
        let elapsed = {
            let mut rt = self.runtime_mutex(role).lock().await;
            if self.generation_for(role) != generation || rt.state != ServerStateEnum::Starting {
                return None;
            }
            rt.state = ServerStateEnum::Running;
            let elapsed = rt.start_time.get_or_insert_with(Instant::now).elapsed();
            self.slot(role).idle_unloaded.store(false, Ordering::Relaxed);
            self.touch_role_activity(role);
            elapsed
        };
        self.refresh_proxy_routes_and_shutdown_if_idle(app).await;
        self.notify_role_state(role, app).await;
        self.log(
            app,
            format!(
                "[系統] ✅ {}已就緒 (模型載入耗時 {:.1} 秒)。",
                role.label(),
                elapsed.as_secs_f64()
            ),
        )
        .await;
        Some(elapsed)
    }
}

pub(super) fn http_client(timeout_ms: u64) -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .unwrap_or_default()
}

pub(super) async fn probe_status(client: &reqwest::Client, url: &str, api_key: &str) -> Option<reqwest::StatusCode> {
    let mut req = client.get(url);
    if !api_key.is_empty() {
        req = req.bearer_auth(api_key);
    }
    req.send().await.ok().map(|r| r.status())
}

/// 解析 `/ready` 或 `/health` 回應中的 `jobs_queued` / `jobs_running`（Gufo v0.45.0+）。
pub(super) fn parse_ready_jobs_busy(body: &str) -> bool {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    let queued = val.get("jobs_queued").and_then(|v| v.as_u64()).unwrap_or(0);
    let running = val.get("jobs_running").and_then(|v| v.as_u64()).unwrap_or(0);
    queued > 0 || running > 0
}

/// 查詢非同步工作型副引擎（如音樂生成）的 `/ready`，確認是否仍有排隊或執行中的任務。
pub(super) async fn probe_sidecar_jobs_busy(
    client: &reqwest::Client,
    port: u16,
    api_key: &str,
) -> bool {
    let url = format!("http://{}:{}/ready", ENGINE_HTTP_HOST, port);
    let mut req = client.get(&url);
    if !api_key.is_empty() {
        req = req.bearer_auth(api_key);
    }
    let Ok(resp) = req.send().await else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(body) = resp.text().await else {
        return false;
    };
    parse_ready_jobs_busy(&body)
}

/// 以 `/ready` 判斷模型是否可接受推論 (載入中回 503)；舊版 Gufo 無此端點時退回 `/health`。
pub(super) async fn probe_ready(client: &reqwest::Client, port: u16, api_key: &str) -> bool {
    let base = format!("http://{}:{}", ENGINE_HTTP_HOST, port);
    match probe_status(client, &format!("{}/ready", base), api_key).await {
        Some(s) if s.is_success() => true,
        Some(reqwest::StatusCode::NOT_FOUND) => {
            matches!(probe_status(client, &format!("{}/health", base), api_key).await, Some(s) if s.is_success())
        }
        _ => false,
    }
}

pub(super) async fn port_open(host: &str, port: u16, timeout: Duration) -> bool {
    tokio::time::timeout(timeout, tokio::net::TcpStream::connect((host, port)))
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false)
}

/// 判斷副引擎的輸出日誌是否代表有實際 API 推論請求（排除 `/ready` 與 `/health` 探針）。
pub(super) fn is_sidecar_activity_log_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    if lower.contains("/ready") || lower.contains("/health") {
        return false;
    }
    const MARKERS: [&str; 10] = [
        "/v1/images",
        "/sdapi/",
        "/v1/rerank",
        "/v2/rerank",
        "/rerank",
        "/v1/embeddings",
        "/embeddings",
        "/v1/audio/",
        "/audio/transcriptions",
        "/audio/speech",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

/// 逐行讀取子程序輸出。使用 lossy 解碼，避免非 UTF-8 輸出 (例如系統錯誤訊息)
/// 讓讀取中斷進而塞滿管線、卡住 Gufo。
pub(super) fn spawn_output_reader<R>(
    shared: Arc<Shared>,
    app: AppHandle,
    role: EngineRole,
    generation: u64,
    stream: R,
) where
    R: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut reader = BufReader::new(stream);
        let mut buf = Vec::with_capacity(512);
        let prefix = role.log_prefix();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let line = String::from_utf8_lossy(&buf)
                .trim_end_matches(['\r', '\n'])
                .to_string();
            if shared.generation_for(role) == generation {
                shared.track_logged_request(role, generation, &line);
                if let Some(active) = ActiveInferenceRequest::parse_received_line(&line) {
                    shared.touch_role_activity(role);
                    let _ = app.emit("gufo-request-active", active);
                } else if role.is_sidecar() && is_sidecar_activity_log_line(&line) {
                    shared.touch_role_activity(role);
                }
                if role == EngineRole::Primary
                    && let Some(metrics) = InferenceMetrics::parse_log_line(&line)
                {
                    shared.push_metrics(Some(&app), metrics).await;
                }
                if let Some(req_id) = parse_completed_request_id(&line) {
                    shared.touch_role_activity(role);
                    let _ = app.emit("gufo-request-finished", req_id);
                }
            }
            let ready = is_listening_line(&line);
            let display_line = if prefix.is_empty() {
                line
            } else {
                format!("{}{}", prefix, line)
            };
            shared.log(Some(&app), display_line).await;
            if ready {
                shared
                    .mark_running_if_starting(role, generation, Some(&app))
                    .await;
            }
        }
    });
}

/// 生命週期監控：啟動階段等待 `/ready`，運行階段偵測子程序崩潰或外部伺服器中止。
pub(super) fn spawn_lifecycle_monitor(
    shared: Arc<Shared>,
    app: AppHandle,
    role: EngineRole,
    generation: u64,
    port: u16,
    api_key: String,
) {
    tokio::spawn(async move {
        let client = http_client(1500);
        let started = Instant::now();
        let mut hinted = false;

        // 第一階段：等待模型載入完成 (不設硬性逾時；Windows carve-out 不足時載入可能需數分鐘)
        loop {
            if shared.generation_for(role) != generation {
                return;
            }
            {
                let mut rt = shared.runtime_mutex(role).lock().await;
                if rt.state != ServerStateEnum::Starting {
                    break;
                }
                if let Some(child) = rt.child.as_mut() {
                    if let Ok(Some(status)) = child.try_wait() {
                        let transition = rt.on_child_exited(status, &role.label());
                        drop(rt);
                        shared.refresh_proxy_routes_and_shutdown_if_idle(Some(&app)).await;
                        if let Some((_, msg)) = transition {
                            shared.log(Some(&app), msg).await;
                            shared.notify_role_state(role, Some(&app)).await;
                        }
                        return;
                    }
                } else if !rt.adopted {
                    return;
                }
            }

            if probe_ready(&client, port, &api_key).await {
                shared
                    .mark_running_if_starting(role, generation, Some(&app))
                    .await;
                break;
            }
            if role == EngineRole::Primary && !hinted && started.elapsed() > SLOW_LOAD_HINT_AFTER {
                hinted = true;
                shared
                    .log(
                        Some(&app),
                        "[系統] 模型仍在載入中…若 BIOS 的 iGPU 記憶體配置 (UMA carve-out) 低於 96GB，Windows 上載入可能需要數分鐘，且解碼速度會下降。",
                    )
                    .await;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }

        // 第二階段：持續監控
        let mut adopted_failures = 0u32;
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if shared.generation_for(role) != generation {
                return;
            }
            let mut rt = shared.runtime_mutex(role).lock().await;
            if rt.state != ServerStateEnum::Running {
                return;
            }
            if let Some(child) = rt.child.as_mut() {
                if let Ok(Some(status)) = child.try_wait() {
                    let transition = rt.on_child_exited(status, &role.label());
                    drop(rt);
                    shared.refresh_proxy_routes_and_shutdown_if_idle(Some(&app)).await;
                    if let Some((_, msg)) = transition {
                        shared.log(Some(&app), msg).await;
                        shared.notify_role_state(role, Some(&app)).await;
                    }
                    return;
                }
                continue;
            }
            if !rt.adopted {
                return;
            }
            drop(rt);

            if port_open(ENGINE_HTTP_HOST, port, Duration::from_millis(500)).await {
                adopted_failures = 0;
                continue;
            }
            adopted_failures += 1;
            if adopted_failures < 2 {
                continue;
            }
            let mut rt = shared.runtime_mutex(role).lock().await;
            if shared.generation_for(role) != generation
                || rt.state != ServerStateEnum::Running
                || !rt.adopted
            {
                return;
            }
            rt.state = ServerStateEnum::Stopped;
            rt.adopted = false;
            rt.start_time = None;
            drop(rt);
            shared.refresh_proxy_routes_and_shutdown_if_idle(Some(&app)).await;
            shared
                .log(
                    Some(&app),
                    format!("[系統] ⚠️ 偵測到外部{}已中止，狀態已自動重置為已停止。", role.label()),
                )
                .await;
            shared.notify_role_state(role, Some(&app)).await;
            return;
        }
    });
}

/// 先送出 Ctrl+C 讓 Gufo 正常關閉，超過 `grace` 才強制終止。
pub(super) async fn shutdown_child(mut child: Child, grace: Duration) -> String {
    if let Ok(Some(status)) = child.try_wait() {
        return format!("[系統] Gufo 子程序已結束 ({})。", status);
    }
    if let Some(pid) = child.id() {
        let sent = tokio::task::spawn_blocking(move || process_control::request_graceful_stop(pid))
            .await
            .unwrap_or(false);
        if sent
            && let Ok(Ok(status)) = tokio::time::timeout(grace, child.wait()).await
        {
            return format!("[系統] Gufo 已正常關閉 ({})，GPU 記憶體已釋放。", status);
        }
    }
    let _ = child.kill().await;
    "[系統] Gufo 未在時限內正常結束，已強制終止子程序，GPU 記憶體已釋放。".to_string()
}
