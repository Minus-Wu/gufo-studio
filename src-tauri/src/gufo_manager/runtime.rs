use std::collections::VecDeque;
use std::process::ExitStatus;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::Child;
use tokio::sync::Mutex;

use super::binary_info::now_unix_millis;
use super::config::{GufoServerConfig, ServerStateEnum};
use super::metrics::{ActiveInferenceRequest, InferenceMetrics, is_listening_line, parse_completed_request_id};
use crate::https_proxy::{
    HttpsProxyHandle, ProxyRouteRole, ProxyUpstreamRoutes, connect_host, effective_bind_host,
    format_url_host,
};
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

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum EngineRole {
    Primary,
    Image,
    Rerank,
    Embedding,
    Asr,
    Tts,
    Music,
}

impl EngineRole {
    pub(super) const SIDECARS: [EngineRole; 6] = [
        Self::Image,
        Self::Rerank,
        Self::Embedding,
        Self::Asr,
        Self::Tts,
        Self::Music,
    ];

    pub(super) fn is_sidecar(self) -> bool {
        self != Self::Primary
    }

    pub(super) fn from_key(key: &str) -> Option<Self> {
        match key.trim().to_ascii_lowercase().as_str() {
            "image" => Some(Self::Image),
            "rerank" => Some(Self::Rerank),
            "embedding" => Some(Self::Embedding),
            "asr" => Some(Self::Asr),
            "tts" => Some(Self::Tts),
            "music" => Some(Self::Music),
            "primary" => Some(Self::Primary),
            _ => None,
        }
    }

    pub(super) fn from_proxy_role(role: ProxyRouteRole) -> Self {
        match role {
            ProxyRouteRole::Primary => Self::Primary,
            ProxyRouteRole::Image => Self::Image,
            ProxyRouteRole::Rerank => Self::Rerank,
            ProxyRouteRole::Embedding => Self::Embedding,
            ProxyRouteRole::Asr => Self::Asr,
            ProxyRouteRole::Tts => Self::Tts,
            ProxyRouteRole::Music => Self::Music,
        }
    }

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Primary => "Gufo 推理伺服器",
            Self::Image => "Gufo 生圖副引擎",
            Self::Rerank => "Gufo 重排副引擎",
            Self::Embedding => "Gufo 嵌入副引擎",
            Self::Asr => "Gufo 語音辨識副引擎",
            Self::Tts => "Gufo 語音合成副引擎",
            Self::Music => "Gufo 音樂生成副引擎",
        }
    }

    pub(super) fn log_prefix(self) -> &'static str {
        match self {
            Self::Primary => "",
            Self::Image => "[生圖] ",
            Self::Rerank => "[重排] ",
            Self::Embedding => "[嵌入] ",
            Self::Asr => "[語音辨識] ",
            Self::Tts => "[語音合成] ",
            Self::Music => "[音樂] ",
        }
    }

    pub(super) fn system_prefix(self) -> &'static str {
        match self {
            Self::Primary => "[系統] ",
            Self::Image => "[生圖] ",
            Self::Rerank => "[重排] ",
            Self::Embedding => "[嵌入] ",
            Self::Asr => "[語音辨識] ",
            Self::Tts => "[語音合成] ",
            Self::Music => "[音樂] ",
        }
    }

    pub(super) fn error_prefix(self) -> &'static str {
        match self {
            Self::Primary => "[錯誤]",
            Self::Image => "[生圖][錯誤]",
            Self::Rerank => "[重排][錯誤]",
            Self::Embedding => "[嵌入][錯誤]",
            Self::Asr => "[語音辨識][錯誤]",
            Self::Tts => "[語音合成][錯誤]",
            Self::Music => "[音樂][錯誤]",
        }
    }

    pub(super) fn stop_banner(self) -> &'static str {
        match self {
            Self::Primary => "[系統] 正在停止 Gufo 推理引擎（先嘗試正常關閉以保存快取）...",
            Self::Image => "[生圖] 正在停止 Gufo 生圖副引擎...",
            Self::Rerank => "[重排] 正在停止 Gufo 重排副引擎...",
            Self::Embedding => "[嵌入] 正在停止 Gufo 嵌入副引擎...",
            Self::Asr => "[語音辨識] 正在停止 Gufo 語音辨識副引擎...",
            Self::Tts => "[語音合成] 正在停止 Gufo 語音合成副引擎...",
            Self::Music => "[音樂] 正在停止 Gufo 音樂生成副引擎...",
        }
    }

    pub(super) fn stop_adopted_label(self) -> &'static str {
        match self {
            Self::Primary => "[系統] 正在停止已接管的 Gufo 伺服器",
            Self::Image => "[生圖] 正在停止已接管的 Gufo 生圖副引擎",
            Self::Rerank => "[重排] 正在停止已接管的 Gufo 重排副引擎",
            Self::Embedding => "[嵌入] 正在停止已接管的 Gufo 嵌入副引擎",
            Self::Asr => "[語音辨識] 正在停止已接管的 Gufo 語音辨識副引擎",
            Self::Tts => "[語音合成] 正在停止已接管的 Gufo 語音合成副引擎",
            Self::Music => "[音樂] 正在停止已接管的 Gufo 音樂生成副引擎",
        }
    }

    pub(super) fn port_from_config(self, cfg: &GufoServerConfig) -> u16 {
        match self {
            Self::Primary => cfg.port,
            Self::Image => cfg.image_server.port,
            Self::Rerank => cfg.rerank_server.port,
            Self::Embedding => cfg.embedding_server.port,
            Self::Asr => cfg.asr_server.port,
            Self::Tts => cfg.tts_server.port,
            Self::Music => cfg.music_server.port,
        }
    }
}

pub(super) fn find_sidecar_port_conflict(cfg: &GufoServerConfig, role: EngineRole) -> Option<String> {
    let port = role.port_from_config(cfg);
    let self_name = match role {
        EngineRole::Primary => "主引擎",
        EngineRole::Image => "生圖副引擎",
        EngineRole::Rerank => "重排副引擎",
        EngineRole::Embedding => "嵌入副引擎",
        EngineRole::Asr => "語音辨識副引擎",
        EngineRole::Tts => "語音合成副引擎",
        EngineRole::Music => "音樂生成副引擎",
    };
    if port == 0 {
        return Some(format!("{} Port 不可為 0。", self_name));
    }
    if cfg.https_enabled && port == cfg.https_port {
        return Some(format!(
            "{} Port ({}) 不可與 HTTPS 代理 Port ({}) 相同，請更換其中一個埠號。",
            self_name, port, cfg.https_port
        ));
    }
    let others: &[(EngineRole, &str)] = &[
        (EngineRole::Primary, "主引擎"),
        (EngineRole::Image, "生圖副引擎"),
        (EngineRole::Rerank, "重排副引擎"),
        (EngineRole::Embedding, "嵌入副引擎"),
        (EngineRole::Asr, "語音辨識副引擎"),
        (EngineRole::Tts, "語音合成副引擎"),
        (EngineRole::Music, "音樂生成副引擎"),
    ];
    for &(other_role, other_name) in others {
        if other_role != role && port == other_role.port_from_config(cfg) {
            return Some(format!(
                "{} Port ({}) 不可與{} Port ({}) 相同，請更換其中一個埠號。",
                self_name,
                port,
                other_name,
                other_role.port_from_config(cfg)
            ));
        }
    }
    None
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
    /// 正在處理中的請求數，> 0 時禁止閒置卸載。
    pub(super) in_flight: AtomicUsize,
    /// 是否由閒置自動卸載機制進入待命狀態。
    pub(super) idle_unloaded: AtomicBool,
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
    pub(super) primary: EngineSlot,
    pub(super) image: EngineSlot,
    pub(super) rerank: EngineSlot,
    pub(super) embedding: EngineSlot,
    pub(super) asr: EngineSlot,
    pub(super) tts: EngineSlot,
    pub(super) music: EngineSlot,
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
        match role {
            EngineRole::Primary => &self.primary,
            EngineRole::Image => &self.image,
            EngineRole::Rerank => &self.rerank,
            EngineRole::Embedding => &self.embedding,
            EngineRole::Asr => &self.asr,
            EngineRole::Tts => &self.tts,
            EngineRole::Music => &self.music,
        }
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

    pub(super) fn role_in_flight(&self, role: EngineRole) -> usize {
        self.slot(role).in_flight.load(Ordering::Relaxed)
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
        let slot = self.slot(role);
        if slot.in_flight.load(Ordering::Acquire) > 0 {
            return None;
        }
        let last_ms = slot.last_activity_ms.load(Ordering::Relaxed);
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
            let primary_state = self.primary.runtime.lock().await.state.clone();
            let image_state = self.image.runtime.lock().await.state.clone();
            let rerank_state = self.rerank.runtime.lock().await.state.clone();
            let embedding_state = self.embedding.runtime.lock().await.state.clone();
            let asr_state = self.asr.runtime.lock().await.state.clone();
            let tts_state = self.tts.runtime.lock().await.state.clone();
            let music_state = self.music.runtime.lock().await.state.clone();
            let snap = crate::tray::TrayEnginesSnapshot {
                primary_state,
                primary_port: cfg.port,
                https_port: cfg.https_enabled.then_some(cfg.https_port),
                image_state,
                image_port: cfg.image_server.port,
                rerank_state,
                rerank_port: cfg.rerank_server.port,
                embedding_state,
                embedding_port: cfg.embedding_server.port,
                asr_state,
                asr_port: cfg.asr_server.port,
                tts_state,
                tts_port: cfg.tts_server.port,
                music_state,
                music_port: cfg.music_server.port,
            };
            crate::tray::update_tray_all_status(app, &snap);
        }
    }

    pub(super) async fn notify_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-status-changed", state.as_str());
        }
    }

    pub(super) async fn notify_image_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-image-status-changed", state.as_str());
        }
    }

    pub(super) async fn notify_rerank_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-rerank-status-changed", state.as_str());
        }
    }

    pub(super) async fn notify_embedding_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-embedding-status-changed", state.as_str());
        }
    }

    pub(super) async fn notify_asr_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-asr-status-changed", state.as_str());
        }
    }

    pub(super) async fn notify_tts_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-tts-status-changed", state.as_str());
        }
    }

    pub(super) async fn notify_music_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-music-status-changed", state.as_str());
        }
    }

    pub(super) async fn notify_role_state(&self, role: EngineRole, app: Option<&AppHandle>, state: &ServerStateEnum) {
        match role {
            EngineRole::Primary => self.notify_state(app, state).await,
            EngineRole::Image => self.notify_image_state(app, state).await,
            EngineRole::Rerank => self.notify_rerank_state(app, state).await,
            EngineRole::Embedding => self.notify_embedding_state(app, state).await,
            EngineRole::Asr => self.notify_asr_state(app, state).await,
            EngineRole::Tts => self.notify_tts_state(app, state).await,
            EngineRole::Music => self.notify_music_state(app, state).await,
        }
        self.sync_tray_status(app).await;
    }

    /// 依各座引擎目前的運行狀態同步反向代理路由；若皆已停止且無待命按需喚醒副引擎則關閉共享 HTTPS 代理。
    pub(super) async fn refresh_proxy_routes_and_shutdown_if_idle(&self, app: Option<&AppHandle>) {
        let cfg = self.config.lock().await.clone();
        let upstream_host = connect_host(&effective_bind_host(&cfg.host));
        let (p_active, p_adopted) = {
            let rt = self.primary.runtime.lock().await;
            (rt.is_active(), rt.adopted)
        };
        let (i_active, i_running, i_adopted) = {
            let rt = self.image.runtime.lock().await;
            (rt.is_active(), rt.state == ServerStateEnum::Running, rt.adopted)
        };
        let (r_active, r_running, r_adopted) = {
            let rt = self.rerank.runtime.lock().await;
            (rt.is_active(), rt.state == ServerStateEnum::Running, rt.adopted)
        };
        let (e_active, e_running, e_adopted) = {
            let rt = self.embedding.runtime.lock().await;
            (rt.is_active(), rt.state == ServerStateEnum::Running, rt.adopted)
        };
        let (a_active, a_running, a_adopted) = {
            let rt = self.asr.runtime.lock().await;
            (rt.is_active(), rt.state == ServerStateEnum::Running, rt.adopted)
        };
        let (t_active, t_running, t_adopted) = {
            let rt = self.tts.runtime.lock().await;
            (rt.is_active(), rt.state == ServerStateEnum::Running, rt.adopted)
        };
        let (m_active, m_running, m_adopted) = {
            let rt = self.music.runtime.lock().await;
            (rt.is_active(), rt.state == ServerStateEnum::Running, rt.adopted)
        };
        if let Ok(mut routes) = self.proxy_routes.write() {
            routes.primary = p_active.then(|| (upstream_host.clone(), cfg.port));
            // 副引擎僅在 Running 狀態發佈上游路由，避免 Starting 期間外部請求直接連線遭拒而無法等待喚醒
            routes.image = i_running.then(|| (upstream_host.clone(), cfg.image_server.port));
            routes.rerank = r_running.then(|| (upstream_host.clone(), cfg.rerank_server.port));
            routes.embedding = e_running.then(|| (upstream_host.clone(), cfg.embedding_server.port));
            routes.asr = a_running.then(|| (upstream_host.clone(), cfg.asr_server.port));
            routes.tts = t_running.then(|| (upstream_host.clone(), cfg.tts_server.port));
            routes.music = m_running.then_some((upstream_host, cfg.music_server.port));
        }
        self.proxy_observe_adopted.store(
            p_adopted || i_adopted || r_adopted || e_adopted || a_adopted || t_adopted || m_adopted,
            Ordering::Relaxed,
        );

        let any_active = p_active || i_active || r_active || e_active || a_active || t_active || m_active;
        let any_idle_unloaded = EngineRole::SIDECARS
            .iter()
            .any(|&role| self.is_role_idle_unloaded(role));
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
        self.notify_role_state(role, app, &ServerStateEnum::Running).await;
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

/// 以 `/ready` 判斷模型是否可接受推論 (載入中回 503)；舊版 Gufo 無此端點時退回 `/health`。
pub(super) async fn probe_ready(client: &reqwest::Client, host: &str, port: u16, api_key: &str) -> bool {
    let target = connect_host(host);
    let base = format!("http://{}:{}", format_url_host(&target), port);
    match probe_status(client, &format!("{}/ready", base), api_key).await {
        Some(s) if s.is_success() => true,
        Some(reqwest::StatusCode::NOT_FOUND) => {
            matches!(probe_status(client, &format!("{}/health", base), api_key).await, Some(s) if s.is_success())
        }
        _ => false,
    }
}

pub(super) async fn port_open(host: &str, port: u16, timeout: Duration) -> bool {
    let target = connect_host(host);
    tokio::time::timeout(timeout, tokio::net::TcpStream::connect((target.as_str(), port)))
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
    host: String,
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
                        let transition = rt.on_child_exited(status, role.label());
                        drop(rt);
                        shared.refresh_proxy_routes_and_shutdown_if_idle(Some(&app)).await;
                        if let Some((state, msg)) = transition {
                            shared.log(Some(&app), msg).await;
                            shared.notify_role_state(role, Some(&app), &state).await;
                        }
                        return;
                    }
                } else if !rt.adopted {
                    return;
                }
            }

            if probe_ready(&client, &host, port, &api_key).await {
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
                    let transition = rt.on_child_exited(status, role.label());
                    drop(rt);
                    shared.refresh_proxy_routes_and_shutdown_if_idle(Some(&app)).await;
                    if let Some((state, msg)) = transition {
                        shared.log(Some(&app), msg).await;
                        shared.notify_role_state(role, Some(&app), &state).await;
                    }
                    return;
                }
                continue;
            }
            if !rt.adopted {
                return;
            }
            drop(rt);

            if port_open(&host, port, Duration::from_millis(500)).await {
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
            shared.notify_role_state(role, Some(&app), &ServerStateEnum::Stopped).await;
            return;
        }
    });
}

/// 先送出 Ctrl+C 讓 Gufo 正常關閉，逾時才強制終止。
pub(super) async fn shutdown_child(mut child: Child) -> String {
    if let Ok(Some(status)) = child.try_wait() {
        return format!("[系統] Gufo 子程序已結束 ({})。", status);
    }
    if let Some(pid) = child.id() {
        let sent = tokio::task::spawn_blocking(move || process_control::request_graceful_stop(pid))
            .await
            .unwrap_or(false);
        if sent
            && let Ok(Ok(status)) = tokio::time::timeout(GRACEFUL_STOP_TIMEOUT, child.wait()).await
        {
            return format!("[系統] Gufo 已正常關閉 ({})，GPU 記憶體已釋放。", status);
        }
    }
    let _ = child.kill().await;
    "[系統] Gufo 未在時限內正常結束，已強制終止子程序，GPU 記憶體已釋放。".to_string()
}
