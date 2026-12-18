use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

use crate::https_proxy::{
    self, HttpsProxyHandle, ProxyEvent, ProxyObserver, ProxyUpstreamRoutes, connect_host,
    detect_local_ipv4, effective_bind_host, format_url_host, is_wildcard_host,
};
use crate::process_control;

const MAX_LOG_LINES: usize = 1000;
const MAX_METRICS: usize = 50;
/// 正常關閉 (Ctrl+C / SIGINT) 的等待上限；Gufo 會在此期間排空磁碟快取寫入。
const GRACEFUL_STOP_TIMEOUT: Duration = Duration::from_secs(15);
/// 模型載入超過此時間仍未就緒時，於日誌提示可能的原因 (不會中斷載入)。
const SLOW_LOAD_HINT_AFTER: Duration = Duration::from_secs(180);

/// 可儲存的多模型設定檔項目 (方便在 Qwen3.8 / Inkling-2-Mini 等模型之間一鍵切換)。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ModelProfile {
    pub id: String,
    pub name: String,
    pub model_family: String,
    pub model_path: String,
    pub mtp_path: String,
    pub dspark_path: String,
    pub dflash_path: String,
    pub vision_path: String,
    pub served_model_name: String,
    pub context: u32,
    pub sessions: u32,
    pub think: String,
    pub reasoning_effort: String,
    pub reasoning_budget: i32,
    pub preserve_thinking: String,
    pub temperature: f32,
    pub max_tokens: u32,
    pub speculative: String,
    pub yarn_mode: String,
    pub image_loras: String,
    pub image_lora_defaults: String,
    pub extra_args: String,
}

impl Default for ModelProfile {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            model_family: "qwen3.8-flash-next".to_string(),
            model_path: String::new(),
            mtp_path: String::new(),
            dspark_path: String::new(),
            dflash_path: String::new(),
            vision_path: String::new(),
            served_model_name: "flash-next".to_string(),
            context: 131072,
            sessions: 2,
            think: "off".to_string(),
            reasoning_effort: "auto".to_string(),
            reasoning_budget: -1,
            preserve_thinking: "auto".to_string(),
            temperature: 0.0,
            max_tokens: 32768,
            speculative: "off".to_string(),
            yarn_mode: "auto".to_string(),
            image_loras: String::new(),
            image_lora_defaults: String::new(),
            extra_args: String::new(),
        }
    }
}

/// 獨立生圖副引擎 (Image Sidecar) 設定，可與主 LLM 引擎同時運行並共用 HTTPS 代理分流。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ImageServerConfig {
    pub auto_start: bool,
    pub model_family: String,
    pub model_path: String,
    pub served_model_name: String,
    pub port: u16,
    pub max_request_bytes: u64,
    pub loras: String,
    pub lora_defaults: String,
    pub extra_args: String,
}

impl Default for ImageServerConfig {
    fn default() -> Self {
        Self {
            auto_start: false,
            model_family: "qwen-image-2.1-turbo".to_string(),
            model_path: "qwen-image-2.1-turbo".to_string(),
            served_model_name: "Qwen-Image-2.1-Turbo".to_string(),
            port: 12225,
            max_request_bytes: 67_108_864,
            loras: String::new(),
            lora_defaults: String::new(),
            extra_args: String::new(),
        }
    }
}

/// 獨立重排副引擎 (Rerank Sidecar · Qwen3-Reranker-0.6B) 設定，可與主 LLM 與生圖引擎同時運行並共用 HTTPS 代理分流。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RerankServerConfig {
    pub auto_start: bool,
    pub model_path: String,
    pub served_model_name: String,
    pub port: u16,
    pub max_request_bytes: u64,
    pub extra_args: String,
}

impl Default for RerankServerConfig {
    fn default() -> Self {
        Self {
            auto_start: false,
            model_path: "qwen3-reranker-0.6b".to_string(),
            served_model_name: "Qwen3-Reranker-0.6B".to_string(),
            port: 12226,
            max_request_bytes: 16_777_216,
            extra_args: String::new(),
        }
    }
}

/// 獨立嵌入副引擎 (Embedding Sidecar · EmbeddingGemma 2) 設定，可與主 LLM / 生圖 / 重排引擎同時運行並共用 HTTPS 代理分流。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct EmbeddingServerConfig {
    pub auto_start: bool,
    pub model_path: String,
    pub served_model_name: String,
    pub port: u16,
    pub max_request_bytes: u64,
    pub default_prompt_name: String,
    pub npu: bool,
    pub extra_args: String,
}

impl Default for EmbeddingServerConfig {
    fn default() -> Self {
        Self {
            auto_start: false,
            model_path: "embeddinggemma-2".to_string(),
            served_model_name: "EmbeddingGemma-2".to_string(),
            port: 12224,
            max_request_bytes: 16_777_216,
            default_prompt_name: String::new(),
            npu: false,
            extra_args: String::new(),
        }
    }
}

/// 獨立語音辨識副引擎 (`gufo serve asr`, Qwen3-ASR) 設定。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AsrServerConfig {
    pub auto_start: bool,
    pub model_path: String,
    pub mmproj_path: String,
    pub served_model_name: String,
    pub port: u16,
    pub context: u32,
    pub max_request_bytes: u64,
    pub npu: bool,
    pub extra_args: String,
}

impl Default for AsrServerConfig {
    fn default() -> Self {
        Self {
            auto_start: false,
            model_path: "qwen3-asr".to_string(),
            mmproj_path: String::new(),
            served_model_name: "Qwen3-ASR-1.7B".to_string(),
            port: 12227,
            context: 1024,
            max_request_bytes: 67_108_864,
            npu: false,
            extra_args: String::new(),
        }
    }
}

/// 獨立語音合成副引擎 (`gufo serve tts`, Qwen3-TTS) 設定。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TtsServerConfig {
    pub auto_start: bool,
    pub model_path: String,
    pub mmproj_path: String,
    pub served_model_name: String,
    pub port: u16,
    pub context: u32,
    pub max_request_bytes: u64,
    pub default_voice: String,
    /// 自訂參考音訊聲線 (`NAME=PATH`，每行一筆)
    pub voices: String,
    /// 對應聲線預設語言 (`NAME=LANGUAGE`，每行一筆)
    pub voice_langs: String,
    /// 對應聲線參考逐字稿或 `.txt` 路徑 (`NAME=TEXT|PATH`，每行一筆)
    pub voice_texts: String,
    pub npu: bool,
    pub extra_args: String,
}

impl Default for TtsServerConfig {
    fn default() -> Self {
        Self {
            auto_start: false,
            model_path: "qwen3-tts".to_string(),
            mmproj_path: String::new(),
            served_model_name: "Qwen3-TTS-1.7B".to_string(),
            port: 12228,
            context: 4096,
            max_request_bytes: 16_777_216,
            default_voice: String::new(),
            voices: String::new(),
            voice_langs: String::new(),
            voice_texts: String::new(),
            npu: false,
            extra_args: String::new(),
        }
    }
}

/// 缺少的欄位一律採用 `Default`，讓舊版設定檔可直接升級。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct GufoServerConfig {
    pub gufo_path: String,
    pub model_family: String,
    pub model_path: String,
    pub mtp_path: String,
    pub dspark_path: String,
    pub dflash_path: String,
    pub vision_path: String,
    pub served_model_name: String,
    pub host: String,
    pub port: u16,
    pub context: u32,
    pub sessions: u32,
    pub max_request_bytes: u64,
    pub max_output_bytes: u64,
    pub think: String, // "off", "on", "auto"
    /// 預設推理深度 ("auto", "minimal", "low", "medium", "high", "xhigh", "max")
    pub reasoning_effort: String,
    /// 思考 token 預算上限 (-1 = 不限制, 0 = 禁用思考預算, >0 = token 上限)
    pub reasoning_budget: i32,
    /// 是否在多輪歷史中保留先前思考內容 ("auto", "on", "off")
    pub preserve_thinking: String,
    pub temperature: f32,
    pub speculative: String, // "mtp", "dspark", "dflash2", "off"
    pub mtp_policy: String,  // "survival", "length"
    pub prompt_lookup: bool,
    /// YaRN 位置編碼擴展模式："auto" (超過 256K 自動附加)、"on" (強制開啟)、"off" (強制關閉)
    pub yarn_mode: String,
    /// Qwen-Image-2.1 註冊之 LoRA (`NAME=PATH`，每行一筆)
    pub image_loras: String,
    /// Qwen-Image-2.1 預設套用之 LoRA (`NAME:SCALE`)
    pub image_lora_defaults: String,
    /// 額外 CLI 啟動參數 (空白分隔，支援雙引號/單引號路徑)
    pub extra_args: String,
    /// 已儲存的多模型設定檔清單
    pub model_profiles: Vec<ModelProfile>,
    /// 目前套用的設定檔 ID
    pub active_profile_id: String,
    pub api_key: String,
    pub auto_open_gui: bool,
    pub auto_start_server: bool,
    /// 請求未指定 max_tokens 時的預設生成上限 (0 = 沿用 Gufo 預設：直到 EOS 或 context 用盡)
    pub max_tokens: u32,
    /// MTP 每輪草稿 token 數 (0 = 沿用 Gufo 預設)
    pub draft_tokens: u32,
    /// MTP 草稿詞表："full" (預設) 或 "latin" (僅英文/程式碼輸出時較快)
    pub mtp_draft_vocab: String,
    /// Prefill 分塊大小 (0 = 沿用 Gufo 預設)
    pub prefill_chunk: u32,
    /// 啟用可跨重啟保留的磁碟前綴快取 (--cache-disk)
    pub cache_disk: bool,
    pub cache_disk_dir: String,
    /// 磁碟快取容量上限 bytes (0 = 沿用 Gufo 預設)
    pub cache_disk_bytes: u64,
    /// 是否啟用內建 HTTPS (TLS) 反向代理
    pub https_enabled: bool,
    /// HTTPS 代理監聽埠號 (與 HTTP Port 分開)
    pub https_port: u16,
    /// 自訂 TLS 憑證 PEM 路徑 (留空則自動產生並重複使用自簽憑證)
    pub https_cert_path: String,
    /// 自訂 TLS 私鑰 PEM 路徑 (留空則自動產生並重複使用自簽憑證)
    pub https_key_path: String,
    /// 自動自簽憑證額外包含的 SAN (IP 或網域名稱，逗號分隔)
    pub https_sans: String,
    /// 獨立生圖副引擎設定 (允許與 LLM 主引擎同時運行)
    pub image_server: ImageServerConfig,
    /// 獨立重排副引擎設定 (Qwen3-Reranker-0.6B，允許與 LLM / 生圖引擎同時運行)
    pub rerank_server: RerankServerConfig,
    /// 獨立嵌入副引擎設定 (EmbeddingGemma 2，允許與 LLM / 生圖 / 重排引擎同時運行)
    pub embedding_server: EmbeddingServerConfig,
    /// 獨立語音辨識副引擎設定 (Qwen3-ASR)
    pub asr_server: AsrServerConfig,
    /// 獨立語音合成副引擎設定 (Qwen3-TTS)
    pub tts_server: TtsServerConfig,
}

impl Default for GufoServerConfig {
    fn default() -> Self {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| PathBuf::from("."));
        let exists = |rel: &Path| cwd.join(rel).exists() || exe_dir.join(rel).exists();

        // 工作目錄下尋找 gufo.exe 的相對候選
        let gufo_candidates = [r"gufo.exe", r"build\release\gufo.exe", r"bin\gufo.exe"];
        let default_gufo = gufo_candidates
            .iter()
            .find(|rel| exists(Path::new(rel)))
            .unwrap_or(&gufo_candidates[0])
            .to_string();

        // 工作目錄下尋找模型目錄的相對候選
        const MODEL_FILE: &str = "Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf";
        let model_dir_candidates = [r"models\Qwen3.8-Flash-Next-GGUF", r"models", r""];
        let chosen_model_dir = model_dir_candidates
            .iter()
            .find(|rel| exists(&Path::new(rel).join(MODEL_FILE)))
            .unwrap_or(&model_dir_candidates[0]);
        let in_model_dir = |file: &str| {
            if chosen_model_dir.is_empty() {
                file.to_string()
            } else {
                format!(r"{}\{}", chosen_model_dir, file)
            }
        };

        Self {
            gufo_path: default_gufo,
            model_family: "qwen3.8-flash-next".to_string(),
            model_path: in_model_dir(MODEL_FILE),
            mtp_path: in_model_dir("mtp-Qwen3.8-Flash-Next-shared-Q8_0.gguf"),
            dspark_path: String::new(),
            dflash_path: String::new(),
            vision_path: in_model_dir("mmproj-BF16.gguf"),
            served_model_name: "flash-next".to_string(),
            host: "0.0.0.0".to_string(),
            port: 12223,
            context: 131072, // 128K context
            sessions: 2,
            max_request_bytes: 67108864, // 64MB (支援多模態圖片上傳)
            max_output_bytes: 8388608,   // 8MB
            think: "off".to_string(),
            reasoning_effort: "auto".to_string(),
            reasoning_budget: -1,
            preserve_thinking: "auto".to_string(),
            temperature: 0.0,
            speculative: "mtp".to_string(),
            mtp_policy: "survival".to_string(),
            prompt_lookup: true,
            yarn_mode: "auto".to_string(),
            image_loras: String::new(),
            image_lora_defaults: String::new(),
            extra_args: String::new(),
            model_profiles: Vec::new(),
            active_profile_id: String::new(),
            api_key: String::new(),
            auto_open_gui: true,
            auto_start_server: false,
            max_tokens: 32768,
            draft_tokens: 0,
            mtp_draft_vocab: "full".to_string(),
            prefill_chunk: 0,
            cache_disk: true,
            cache_disk_dir: "gufo-cache".to_string(),
            cache_disk_bytes: 0,
            https_enabled: true,
            https_port: 12443,
            https_cert_path: String::new(),
            https_key_path: String::new(),
            https_sans: String::new(),
            image_server: ImageServerConfig::default(),
            rerank_server: RerankServerConfig::default(),
            embedding_server: EmbeddingServerConfig::default(),
            asr_server: AsrServerConfig::default(),
            tts_server: TtsServerConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ServerStateEnum {
    #[default]
    Stopped,
    Starting,
    Running,
    Error,
}

impl ServerStateEnum {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Stopped => "stopped",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerStatus {
    pub state: ServerStateEnum,
    pub pid: Option<u32>,
    pub port: u16,
    pub host: String,
    pub served_model_name: String,
    pub model_family: String,
    pub speculative: String,
    pub endpoint: String,
    pub uptime_secs: u64,
    pub error_message: Option<String>,
    pub api_key: Option<String>,
    pub https_enabled: bool,
    pub https_port: u16,
    pub https_running: bool,
    pub https_endpoint: Option<String>,
    pub https_cert_path: Option<String>,
    pub lan_ip: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageServerStatus {
    pub state: ServerStateEnum,
    pub pid: Option<u32>,
    pub port: u16,
    pub host: String,
    pub served_model_name: String,
    pub model_family: String,
    pub endpoint: String,
    pub https_endpoint: Option<String>,
    pub uptime_secs: u64,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RerankServerStatus {
    pub state: ServerStateEnum,
    pub pid: Option<u32>,
    pub port: u16,
    pub host: String,
    pub served_model_name: String,
    pub endpoint: String,
    pub https_endpoint: Option<String>,
    pub uptime_secs: u64,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmbeddingServerStatus {
    pub state: ServerStateEnum,
    pub pid: Option<u32>,
    pub port: u16,
    pub host: String,
    pub served_model_name: String,
    pub endpoint: String,
    pub https_endpoint: Option<String>,
    pub uptime_secs: u64,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AsrServerStatus {
    pub state: ServerStateEnum,
    pub pid: Option<u32>,
    pub port: u16,
    pub host: String,
    pub served_model_name: String,
    pub endpoint: String,
    pub https_endpoint: Option<String>,
    pub uptime_secs: u64,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TtsServerStatus {
    pub state: ServerStateEnum,
    pub pid: Option<u32>,
    pub port: u16,
    pub host: String,
    pub served_model_name: String,
    pub endpoint: String,
    pub https_endpoint: Option<String>,
    pub uptime_secs: u64,
    pub error_message: Option<String>,
}

/// 偵測本機 `gufo.exe --version` 的版本與內建擴充能力資訊。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GufoBinaryInfo {
    pub version: Option<String>,
    pub revision: Option<String>,
    pub extensions: Vec<String>,
    pub providers: Vec<String>,
    pub supports_inkling2: bool,
    pub supports_qwen4: bool,
    pub supports_qwen_image: bool,
    pub supports_qwen3_reranker: bool,
    pub supports_embedding_gemma2: bool,
    pub supports_qwen3_asr: bool,
    pub supports_qwen3_tts: bool,
    pub supports_deepseek4: bool,
    pub supports_qwen27: bool,
    pub gpu_arch: Option<String>,
    pub gpu_name: Option<String>,
    pub gpu_family_label: Option<String>,
    pub raw_output: String,
}

/// 檢查版本字串（如 `0.40.0`）是否大於等於指定的 `(major, minor)`。
pub fn version_at_least(v: Option<&str>, major: u32, minor: u32) -> bool {
    let Some(raw) = v else {
        return false;
    };
    let clean = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = clean.split('.');
    let Some(maj) = parts.next().and_then(|s| s.parse::<u32>().ok()) else {
        return false;
    };
    let Some(min) = parts.next().and_then(|s| {
        let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() {
            None
        } else {
            digits.parse::<u32>().ok()
        }
    }) else {
        return false;
    };
    (maj, min) >= (major, minor)
}

/// 解析 `gufo --version` 輸出內容，擷取版本號、建置擴充與可用 provider。
pub fn parse_gufo_version_output(raw: &str) -> GufoBinaryInfo {
    let mut version: Option<String> = None;
    let mut revision: Option<String> = None;
    let mut extensions: Vec<String> = Vec::new();
    let mut providers: Vec<String> = Vec::new();
    let mut in_extensions = false;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if version.is_none() {
            if let Some(rest) = trimmed.strip_prefix("gufo version ") {
                let mut parts = rest.split_whitespace();
                if let Some(ver) = parts.next() {
                    version = Some(ver.trim().to_string());
                }
                if let Some(rev) = parts.next() {
                    let clean_rev = rev.trim_matches(|c| c == '(' || c == ')').trim();
                    if !clean_rev.is_empty() {
                        revision = Some(clean_rev.to_string());
                    }
                }
                continue;
            }
        }

        if trimmed.eq_ignore_ascii_case("Built extensions:") {
            in_extensions = true;
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("provider ") {
            in_extensions = false;
            if let Some((provider_id, _status)) = rest.split_once(':') {
                let id = provider_id.trim();
                if !id.is_empty() && !providers.iter().any(|p| p == id) {
                    providers.push(id.to_string());
                }
            }
            continue;
        }

        if in_extensions && (line.starts_with(' ') || line.starts_with('\t')) {
            if let Some(ext_name) = trimmed.split_whitespace().next() {
                if !ext_name.is_empty() && !extensions.iter().any(|e| e == ext_name) {
                    extensions.push(ext_name.to_string());
                }
            }
        } else if !line.starts_with(' ') && !line.starts_with('\t') {
            in_extensions = false;
        }
    }

    let supports_inkling2 = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| item.eq_ignore_ascii_case("inkling2") || item.to_ascii_lowercase().contains("inkling"));
    let supports_qwen4 = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| item.to_ascii_lowercase().contains("qwen4"));
    let supports_qwen_image = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| {
            let lower = item.to_ascii_lowercase();
            lower.contains("qwen_image") || lower.contains("qwen-image")
        });
    let supports_qwen3_reranker = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| {
            let lower = item.to_ascii_lowercase();
            lower.contains("qwen3_reranker") || lower.contains("qwen3-reranker")
        });
    let supports_embedding_gemma2 = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| {
            let lower = item.to_ascii_lowercase();
            lower.contains("embedding_gemma2") || lower.contains("embeddinggemma")
        });
    let supports_qwen3_asr = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| {
            let lower = item.to_ascii_lowercase();
            lower.contains("qwen3_asr") || lower.contains("qwen3-asr")
        });
    let supports_qwen3_tts = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| {
            let lower = item.to_ascii_lowercase();
            lower.contains("qwen3_tts") || lower.contains("qwen3-tts")
        });
    let supports_deepseek4 = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| {
            let lower = item.to_ascii_lowercase();
            lower.contains("deepseek_v4_flash")
                || lower.contains("deepseek4")
                || lower.contains("deepseek41flash")
        });
    let supports_qwen27 = extensions.iter().any(|e| e.eq_ignore_ascii_case("qwen"))
        || extensions
            .iter()
            .chain(providers.iter())
            .any(|item| item.to_ascii_lowercase().contains("qwen27"));

    GufoBinaryInfo {
        version,
        revision,
        extensions,
        providers,
        supports_inkling2,
        supports_qwen4,
        supports_qwen_image,
        supports_qwen3_reranker,
        supports_embedding_gemma2,
        supports_qwen3_asr,
        supports_qwen3_tts,
        supports_deepseek4,
        supports_qwen27,
        gpu_arch: None,
        gpu_name: None,
        gpu_family_label: None,
        raw_output: raw.trim().to_string(),
    }
}

pub fn format_gpu_family_label(arch: Option<&str>, name: Option<&str>) -> Option<String> {
    let clean_name = name.map(str::trim).filter(|s| !s.is_empty());
    let clean_arch = arch.map(str::trim).filter(|s| !s.is_empty());
    match clean_arch {
        Some(a) => {
            let lower = a.to_ascii_lowercase();
            if lower == "gfx1151" {
                Some("AMD Strix Halo (gfx1151)".to_string())
            } else if lower == "gfx1150" {
                Some("AMD Strix Point (gfx1150)".to_string())
            } else if let Some(n) = clean_name {
                Some(format!("{} ({})", n, a))
            } else {
                Some(format!("AMD GPU ({})", a))
            }
        }
        None => clean_name.map(ToString::to_string),
    }
}

fn non_empty_gpu_field(val: Option<&serde_json::Value>) -> Option<String> {
    val.and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unavailable"))
        .map(ToString::to_string)
}

pub fn parse_gufo_diagnose_gpu_info(raw: &str) -> (Option<String>, Option<String>, Option<String>) {
    let Some(start) = raw.find('{') else {
        return (None, None, None);
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&raw[start..]) else {
        return (None, None, None);
    };
    let arch = non_empty_gpu_field(json.pointer("/inventory/gpu/architecture"))
        .or_else(|| non_empty_gpu_field(json.pointer("/fingerprint/canonical/gpuArchitecture")))
        .or_else(|| non_empty_gpu_field(json.pointer("/checks/0/details/architecture")));
    let name = non_empty_gpu_field(json.pointer("/inventory/gpu/name"))
        .or_else(|| non_empty_gpu_field(json.pointer("/fingerprint/canonical/gpuName")))
        .or_else(|| non_empty_gpu_field(json.pointer("/checks/0/details/name")));
    let label = format_gpu_family_label(arch.as_deref(), name.as_deref());
    (arch, name, label)
}

/// 判斷是否為影像生成/編輯模型家族 (`Qwen-Image-2.1` 或 `Qwen-Image-2.1-Turbo`)。
pub fn is_image_model_family(family: &str) -> bool {
    matches!(family.trim(), "qwen-image-2.1" | "qwen-image-2.1-turbo")
}

/// 依換行拆分 `NAME=PATH` 格式的 LoRA 設定（不以逗號拆分，避免誤切含逗號的 Windows 路徑）。
pub fn parse_image_lora_specs(raw: &str) -> Vec<String> {
    raw.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && line.contains('='))
        .map(ToString::to_string)
        .collect()
}

/// 依換行、逗號、分號或空白拆分 `NAME:SCALE` 格式的預設 LoRA 設定。
pub fn parse_image_lora_defaults(raw: &str) -> Vec<String> {
    raw.split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(str::trim)
        .filter(|item| !item.is_empty())
        .map(ToString::to_string)
        .collect()
}

/// 判斷是否為 `gufo model install <id>` 管理的官方託管模型 ID (例如 `inkling-2-mini`)，
/// 而非本機檔案或目錄路徑。
pub fn is_managed_model_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains(':') {
        return false;
    }
    if trimmed.to_ascii_lowercase().ends_with(".gguf") {
        return false;
    }
    trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

pub(crate) fn now_unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ActiveInferenceRequest {
    pub request_id: String,
    pub method: String,
    pub path: String,
    pub body_bytes: u64,
    pub timestamp: u64,
}

impl ActiveInferenceRequest {
    pub fn parse_received_line(line: &str) -> Option<Self> {
        if !line.contains("[http]") || !line.contains("event=received") {
            return None;
        }
        let mut req = Self {
            request_id: String::new(),
            method: String::new(),
            path: String::new(),
            body_bytes: 0,
            timestamp: now_unix_millis(),
        };
        for part in line.split_whitespace() {
            if let Some((k, v)) = part.split_once('=') {
                match k {
                    "request" => req.request_id = v.to_string(),
                    "method" => req.method = v.to_string(),
                    "path" => req.path = v.to_string(),
                    "body_bytes" => req.body_bytes = v.parse().unwrap_or(0),
                    _ => {}
                }
            }
        }
        let is_llm_endpoint = matches!(
            req.path.as_str(),
            "/v1/chat/completions"
                | "/v1/completions"
                | "/v1/responses"
                | "/v1/messages"
                | "/completion"
                | "/v1/images/generations"
                | "/v1/images/edits"
                | "/sdapi/v1/txt2img"
                | "/sdapi/v1/img2img"
                | "/v1/rerank"
                | "/v1/reranking"
                | "/rerank"
                | "/reranking"
                | "/v2/rerank"
        );
        if req.request_id.is_empty() || req.method != "POST" || !is_llm_endpoint {
            return None;
        }
        Some(req)
    }
}

pub fn parse_completed_request_id(line: &str) -> Option<String> {
    if !line.contains("[http]") || !line.contains("event=completed") {
        return None;
    }
    for part in line.split_whitespace() {
        if let Some(("request", id)) = part.split_once('=') {
            if !id.is_empty() {
                return Some(id.to_string());
            }
        }
    }
    None
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InferenceMetrics {
    pub request_id: String,
    pub method: String,
    pub path: String,
    pub status: u16,
    pub duration_ms: f64,
    pub prompt_tokens: u64,
    pub prefill_tokens: u64,
    pub generated_tokens: u64,
    pub ttft_ms: f64,
    pub prefill_tps: f64,
    pub decode_tps: f64,
    pub draft_accepted: u64,
    pub draft_proposed: u64,
    pub acceptance_pct: Option<f64>,
    pub outcome: String,
    pub finish: String,
    pub cache: String,
    pub cached_tokens: u64,
    pub cache_hit_pct: f64,
    pub cache_restore_ms: f64,
    pub cache_miss_reason: Option<String>,
    pub common_prefix_tokens: Option<u64>,
    pub nearest_checkpoint_tokens: Option<u64>,
    pub lookup_accepted: u64,
    pub lookup_proposed: u64,
    pub timestamp: u64,
}

impl InferenceMetrics {
    /// 由 HTTPS 代理觀察到的完成事件建立指標。接管外部 Gufo 時讀不到其 stdout，改用此路徑。
    pub fn from_proxy(c: &https_proxy::ProxyCompletion) -> Self {
        let cache_hit_pct = if c.prompt_tokens > 0 {
            ((c.cached_tokens as f64 * 100.0) / (c.prompt_tokens as f64)).min(100.0)
        } else {
            0.0
        };
        let acceptance_pct = (c.draft_proposed > 0)
            .then(|| (c.draft_accepted as f64 * 100.0) / (c.draft_proposed as f64));
        Self {
            request_id: c.request_id.clone(),
            method: c.method.clone(),
            path: c.path.clone(),
            status: c.status,
            duration_ms: c.duration_ms,
            prompt_tokens: c.prompt_tokens,
            prefill_tokens: c.prefill_tokens,
            generated_tokens: c.generated_tokens,
            ttft_ms: c.ttft_ms,
            prefill_tps: c.prefill_tps,
            decode_tps: c.decode_tps,
            draft_accepted: c.draft_accepted,
            draft_proposed: c.draft_proposed,
            acceptance_pct,
            outcome: c.outcome.clone(),
            finish: c.finish.clone(),
            cache: if c.cached_tokens > 0 { "memory" } else { "miss" }.to_string(),
            cached_tokens: c.cached_tokens,
            cache_hit_pct,
            cache_restore_ms: 0.0,
            cache_miss_reason: None,
            common_prefix_tokens: None,
            nearest_checkpoint_tokens: None,
            lookup_accepted: 0,
            lookup_proposed: 0,
            timestamp: now_unix_millis(),
        }
    }

    pub fn parse_log_line(line: &str) -> Option<Self> {
        if !line.contains("[http]") || (!line.contains("decode_tps=") && !line.contains("prefill_tps=")) {
            return None;
        }

        let mut metrics = Self {
            request_id: String::new(),
            method: String::new(),
            path: String::new(),
            status: 200,
            duration_ms: 0.0,
            prompt_tokens: 0,
            prefill_tokens: 0,
            generated_tokens: 0,
            ttft_ms: 0.0,
            prefill_tps: 0.0,
            decode_tps: 0.0,
            draft_accepted: 0,
            draft_proposed: 0,
            acceptance_pct: None,
            outcome: "completed".to_string(),
            finish: "stop".to_string(),
            cache: "miss".to_string(),
            cached_tokens: 0,
            cache_hit_pct: 0.0,
            cache_restore_ms: 0.0,
            cache_miss_reason: None,
            common_prefix_tokens: None,
            nearest_checkpoint_tokens: None,
            lookup_accepted: 0,
            lookup_proposed: 0,
            timestamp: now_unix_millis(),
        };

        for part in line.split_whitespace() {
            if let Some((k, v)) = part.split_once('=') {
                match k {
                    "request" => metrics.request_id = v.to_string(),
                    "method" => metrics.method = v.to_string(),
                    "path" => metrics.path = v.to_string(),
                    "status" => metrics.status = v.parse().unwrap_or(200),
                    "duration_ms" => metrics.duration_ms = v.parse().unwrap_or(0.0),
                    "prompt_tokens" => metrics.prompt_tokens = v.parse().unwrap_or(0),
                    "prefill_tokens" => metrics.prefill_tokens = v.parse().unwrap_or(0),
                    "generated_tokens" => metrics.generated_tokens = v.parse().unwrap_or(0),
                    "ttft_ms" => metrics.ttft_ms = v.parse().unwrap_or(0.0),
                    "prefill_tps" => metrics.prefill_tps = v.parse().unwrap_or(0.0),
                    "decode_tps" => metrics.decode_tps = v.parse().unwrap_or(0.0),
                    "draft_accepted" => metrics.draft_accepted = v.parse().unwrap_or(0),
                    "draft_proposed" => metrics.draft_proposed = v.parse().unwrap_or(0),
                    "acceptance_pct" => metrics.acceptance_pct = v.parse().ok(),
                    "outcome" => metrics.outcome = v.to_string(),
                    "finish" => metrics.finish = v.to_string(),
                    "cache" => metrics.cache = v.to_string(),
                    "cached_tokens" => metrics.cached_tokens = v.parse().unwrap_or(0),
                    "cache_restore_ms" => metrics.cache_restore_ms = v.parse().unwrap_or(0.0),
                    "cache_miss_reason" => metrics.cache_miss_reason = Some(v.to_string()),
                    "common_prefix_tokens" => metrics.common_prefix_tokens = v.parse().ok(),
                    "nearest_checkpoint_tokens" => metrics.nearest_checkpoint_tokens = v.parse().ok(),
                    "lookup_accepted" => metrics.lookup_accepted = v.parse().unwrap_or(0),
                    "lookup_proposed" => metrics.lookup_proposed = v.parse().unwrap_or(0),
                    _ => {}
                }
            }
        }

        if metrics.prompt_tokens == 0 && (metrics.prefill_tokens > 0 || metrics.cached_tokens > 0) {
            metrics.prompt_tokens = metrics.prefill_tokens + metrics.cached_tokens;
        }
        if metrics.cached_tokens > 0 && metrics.cache == "miss" {
            metrics.cache = "memory".to_string();
        }
        if metrics.prompt_tokens > 0 {
            metrics.cache_hit_pct =
                ((metrics.cached_tokens as f64 * 100.0) / (metrics.prompt_tokens as f64)).min(100.0);
        }

        if metrics.draft_proposed > 0 && metrics.acceptance_pct.is_none() {
            metrics.acceptance_pct = Some(
                (metrics.draft_accepted as f64 * 100.0) / (metrics.draft_proposed as f64),
            );
        }

        Some(metrics)
    }
}

/// 將代理觀察到的完成事件格式化成一行易讀日誌。
pub fn format_proxy_completion(c: &https_proxy::ProxyCompletion) -> String {
    if c.outcome == "aborted" {
        return format!(
            "[代理] ⚠️ 推論請求 #{} 連線中斷 (耗時 {:.1}s，已生成 {} tok)",
            c.request_id,
            c.duration_ms / 1000.0,
            c.generated_tokens
        );
    }
    if c.status >= 400 {
        return format!(
            "[代理] ✖ 推論請求 #{} 失敗 (HTTP {}，耗時 {:.1}s)",
            c.request_id,
            c.status,
            c.duration_ms / 1000.0
        );
    }
    format!(
        "[代理] ✔ #{} {} {} status={} 耗時 {:.1}s | prompt {} tok (快取 {}) | prefill {} tok @ {:.0} tok/s | TTFT {:.0} ms | 生成 {} tok @ {:.1} tok/s | finish={}",
        c.request_id,
        c.method,
        c.path,
        c.status,
        c.duration_ms / 1000.0,
        c.prompt_tokens,
        c.cached_tokens,
        c.prefill_tokens,
        c.prefill_tps,
        c.ttft_ms,
        c.generated_tokens,
        c.decode_tps,
        c.finish
    )
}

/// Gufo 在模型載入完成、HTTP 伺服器開始監聽後會輸出 `event=listening`。
/// 只比對此事件，避免 "Error starting HTTP server" 之類的錯誤訊息被誤判為就緒。
fn is_listening_line(line: &str) -> bool {
    line.contains("event=listening")
}

#[derive(Debug, Clone, Copy)]
pub enum SpeculativeArg<'a> {
    Mtp(&'a Path),
    MtpBuiltin,
    Dspark(&'a Path),
    DsparkBuiltin,
    Dflash2(&'a Path),
    Dflash2Builtin,
}

/// 拆分額外 CLI 參數字串，支援單引號／雙引號包住的含空白路徑，並保留 Windows 反斜線路徑。
pub fn split_cli_args(raw: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut has_token = false;
    let mut in_single = false;
    let mut in_double = false;
    let mut chars = raw.chars().peekable();

    while let Some(c) = chars.next() {
        if in_double {
            if c == '\\' && chars.peek() == Some(&'"') {
                if let Some(q) = chars.next() {
                    current.push(q);
                }
            } else if c == '"' {
                in_double = false;
            } else {
                current.push(c);
            }
        } else if in_single {
            if c == '\'' {
                in_single = false;
            } else {
                current.push(c);
            }
        } else if c.is_whitespace() {
            if has_token {
                args.push(std::mem::take(&mut current));
                has_token = false;
            }
        } else if c == '"' {
            in_double = true;
            has_token = true;
        } else if c == '\'' {
            in_single = true;
            has_token = true;
        } else {
            current.push(c);
            has_token = true;
        }
    }

    if has_token {
        args.push(current);
    }
    args
}

/// 決定底層裸 HTTP 引擎實際綁定位址：
/// 當同時啟用 API Key 與 HTTPS 反向代理且原本設定為萬用綁定 (`0.0.0.0` / `::`) 時，
/// 強制將裸 HTTP 鎖定於本機迴環 (`127.0.0.1` / `::1`)，避免區網客戶端繞過 HTTPS 驗證直連。
pub fn engine_http_bind_host(cfg: &GufoServerConfig) -> String {
    let bind_host = effective_bind_host(&cfg.host);
    if !cfg.api_key.trim().is_empty() && cfg.https_enabled && is_wildcard_host(&bind_host) {
        connect_host(&bind_host)
    } else {
        bind_host
    }
}

fn security_bind_notice(cfg: &GufoServerConfig, prefix: &str) -> Option<String> {
    let has_key = !cfg.api_key.trim().is_empty();
    let wildcard = is_wildcard_host(&cfg.host);
    if has_key && cfg.https_enabled && wildcard {
        Some(format!(
            "{}[安全] 已啟用 API Key + HTTPS 代理，底層裸 HTTP 引擎自動鎖定於 {}（區域網路請使用 HTTPS 端點）。",
            prefix,
            connect_host(&effective_bind_host(&cfg.host))
        ))
    } else if has_key && !cfg.https_enabled && wildcard {
        Some(format!(
            "{}[安全警告] 已設定 API Key 但未啟用 HTTPS 代理，底層裸 HTTP 引擎綁定於 {} 且不具備金鑰驗證。",
            prefix,
            effective_bind_host(&cfg.host)
        ))
    } else {
        None
    }
}

/// 組裝官方 `gufo-org/gufo` (`v0.35.0+` / `v0.37.0+` / `v0.40.0+`) `gufo serve` 參數。純函式，方便測試。
pub fn build_args(
    cfg: &GufoServerConfig,
    model: &Path,
    speculative: Option<SpeculativeArg<'_>>,
    vision: Option<&Path>,
    cache_dir: Option<&Path>,
) -> Vec<String> {
    const FLASH_NEXT_NATIVE_CONTEXT: u32 = 262_144;

    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    let bind_host = engine_http_bind_host(cfg);

    if is_image_model_family(&cfg.model_family) {
        push(&[
            "serve",
            "image",
            "--host",
            &bind_host,
            "--port",
            &cfg.port.to_string(),
            "--max-request-bytes",
            &cfg.max_request_bytes.to_string(),
            "--model",
            &model.to_string_lossy(),
            "--served-model-name",
            &cfg.served_model_name,
        ]);
        for spec in parse_image_lora_specs(&cfg.image_loras) {
            push(&["--lora", &spec]);
        }
        for spec in parse_image_lora_defaults(&cfg.image_lora_defaults) {
            push(&["--lora-default", &spec]);
        }
        if !cfg.extra_args.trim().is_empty() {
            args.extend(split_cli_args(&cfg.extra_args));
        }
        return args;
    }

    push(&["serve", "--host", &bind_host, "--port", &cfg.port.to_string()]);
    push(&["--sessions", &cfg.sessions.to_string()]);
    push(&["--max-request-bytes", &cfg.max_request_bytes.to_string()]);

    push(&["llm", "--model", &model.to_string_lossy()]);
    push(&["--served-model-name", &cfg.served_model_name]);
    if cfg.context > 0 {
        push(&["--context", &cfg.context.to_string()]);
    }
    let enable_yarn = match cfg.yarn_mode.trim().to_ascii_lowercase().as_str() {
        "on" => true,
        "off" => false,
        _ => {
            !matches!(
                cfg.model_family.as_str(),
                "inkling-2-mini" | "qwen4-35b-a3b" | "deepseek-v4-flash" | "qwen3.8-27b"
            ) && cfg.context > FLASH_NEXT_NATIVE_CONTEXT
        }
    };
    if enable_yarn {
        push(&["--enable-yarn"]);
    }
    push(&["--max-output-bytes", &cfg.max_output_bytes.to_string()]);

    let think_mode = cfg.think.trim().to_ascii_lowercase();
    push(&["--think", cfg.think.trim()]);

    // 官方 Gufo 規定 `--think off` 時不可同時指定 `--reasoning-effort`
    let effort = cfg.reasoning_effort.trim().to_ascii_lowercase();
    if !effort.is_empty() && effort != "auto" && think_mode != "off" {
        push(&["--reasoning-effort", &effort]);
    }
    if cfg.reasoning_budget >= 0 {
        push(&["--reasoning-budget", &cfg.reasoning_budget.to_string()]);
    }
    let preserve = cfg.preserve_thinking.trim().to_ascii_lowercase();
    if matches!(preserve.as_str(), "on" | "off") {
        push(&["--preserve-thinking", &preserve]);
    }

    if cfg.temperature >= 0.0 {
        push(&["--temperature", &cfg.temperature.to_string()]);
    }
    if cfg.max_tokens > 0 {
        push(&["--max-tokens", &cfg.max_tokens.to_string()]);
    }

    match speculative {
        Some(SpeculativeArg::Mtp(mtp)) => {
            push(&["--speculative", "mtp", "--mtp-model", &mtp.to_string_lossy()]);
        }
        Some(SpeculativeArg::MtpBuiltin) => {
            push(&["--speculative", "mtp"]);
        }
        Some(SpeculativeArg::Dspark(dspark)) => {
            push(&[
                "--speculative",
                "dspark",
                "--dspark-model",
                &dspark.to_string_lossy(),
            ]);
        }
        Some(SpeculativeArg::DsparkBuiltin) => {
            push(&["--speculative", "dspark"]);
        }
        Some(SpeculativeArg::Dflash2(dflash)) => {
            push(&[
                "--speculative",
                "dflash2",
                "--dflash-model",
                &dflash.to_string_lossy(),
            ]);
        }
        Some(SpeculativeArg::Dflash2Builtin) => {
            push(&["--speculative", "dflash2"]);
        }
        None => {}
    }

    if let Some(dir) = cache_dir {
        push(&["--cache-disk", &dir.to_string_lossy()]);
        if cfg.cache_disk_bytes > 0 {
            push(&["--cache-disk-bytes", &cfg.cache_disk_bytes.to_string()]);
        }
    }
    if let Some(vision) = vision {
        push(&["--mmproj", &vision.to_string_lossy()]);
    }
    if !cfg.extra_args.trim().is_empty() {
        args.extend(split_cli_args(&cfg.extra_args));
    }
    args
}

/// 組裝獨立生圖副引擎 `gufo serve image ...` 參數。純函式，方便測試。
pub fn build_image_sidecar_args(
    host: &str,
    cfg: &ImageServerConfig,
    model: &Path,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    let bind_host = effective_bind_host(host);
    push(&[
        "serve",
        "image",
        "--host",
        &bind_host,
        "--port",
        &cfg.port.to_string(),
        "--max-request-bytes",
        &cfg.max_request_bytes.to_string(),
        "--model",
        &model.to_string_lossy(),
        "--served-model-name",
        &cfg.served_model_name,
    ]);
    for spec in parse_image_lora_specs(&cfg.loras) {
        push(&["--lora", &spec]);
    }
    for spec in parse_image_lora_defaults(&cfg.lora_defaults) {
        push(&["--lora-default", &spec]);
    }
    if !cfg.extra_args.trim().is_empty() {
        args.extend(split_cli_args(&cfg.extra_args));
    }
    args
}

/// 組裝獨立重排副引擎 `gufo serve rerank ...` 參數。純函式，方便測試。
pub fn build_rerank_sidecar_args(
    host: &str,
    cfg: &RerankServerConfig,
    model: &Path,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    let bind_host = effective_bind_host(host);
    push(&[
        "serve",
        "rerank",
        "--host",
        &bind_host,
        "--port",
        &cfg.port.to_string(),
        "--max-request-bytes",
        &cfg.max_request_bytes.to_string(),
        "--model",
        &model.to_string_lossy(),
        "--served-model-name",
        &cfg.served_model_name,
    ]);
    if !cfg.extra_args.trim().is_empty() {
        args.extend(split_cli_args(&cfg.extra_args));
    }
    args
}

/// 組裝獨立嵌入副引擎 `gufo serve embedding ...` 參數。純函式，方便測試。
pub fn build_embedding_sidecar_args(
    host: &str,
    cfg: &EmbeddingServerConfig,
    model: &Path,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    let bind_host = effective_bind_host(host);
    push(&[
        "serve",
        "embedding",
        "--host",
        &bind_host,
        "--port",
        &cfg.port.to_string(),
        "--max-request-bytes",
        &cfg.max_request_bytes.to_string(),
        "--model",
        &model.to_string_lossy(),
        "--served-model-name",
        &cfg.served_model_name,
    ]);
    if !cfg.default_prompt_name.trim().is_empty() {
        args.push("--default-prompt-name".to_string());
        args.push(cfg.default_prompt_name.trim().to_string());
    }
    if cfg.npu {
        args.push("--npu".to_string());
    }
    if !cfg.extra_args.trim().is_empty() {
        args.extend(split_cli_args(&cfg.extra_args));
    }
    args
}

/// 解析每行一筆的 `NAME=VALUE` 設定（忽略空白行與 `#` 註解）。
pub fn parse_key_value_specs(raw: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((name, val)) = trimmed.split_once('=') {
            let n = name.trim();
            let v = val.trim();
            if !n.is_empty() && !v.is_empty() {
                out.push((n.to_string(), v.to_string()));
            }
        }
    }
    out
}

/// 組裝獨立語音辨識副引擎 `gufo serve asr ...` 參數。純函式，方便測試。
pub fn build_asr_sidecar_args(
    host: &str,
    cfg: &AsrServerConfig,
    model: &Path,
    mmproj: Option<&Path>,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    let bind_host = effective_bind_host(host);
    push(&[
        "serve",
        "asr",
        "--host",
        &bind_host,
        "--port",
        &cfg.port.to_string(),
        "--max-request-bytes",
        &cfg.max_request_bytes.to_string(),
        "--model",
        &model.to_string_lossy(),
        "--served-model-name",
        &cfg.served_model_name,
    ]);
    if let Some(proj) = mmproj {
        args.push("--mmproj".to_string());
        args.push(proj.to_string_lossy().into_owned());
    }
    if cfg.context > 0 {
        args.push("--context".to_string());
        args.push(cfg.context.to_string());
    }
    if cfg.npu {
        args.push("--npu".to_string());
    }
    if !cfg.extra_args.trim().is_empty() {
        args.extend(split_cli_args(&cfg.extra_args));
    }
    args
}

/// 組裝獨立語音合成副引擎 `gufo serve tts ...` 參數。純函式，方便測試。
pub fn build_tts_sidecar_args<F>(
    host: &str,
    cfg: &TtsServerConfig,
    model: &Path,
    mmproj: Option<&Path>,
    resolve_path: F,
) -> Vec<String>
where
    F: Fn(&str) -> PathBuf,
{
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    let bind_host = effective_bind_host(host);
    push(&[
        "serve",
        "tts",
        "--host",
        &bind_host,
        "--port",
        &cfg.port.to_string(),
        "--max-request-bytes",
        &cfg.max_request_bytes.to_string(),
        "--model",
        &model.to_string_lossy(),
        "--served-model-name",
        &cfg.served_model_name,
    ]);
    if let Some(proj) = mmproj {
        args.push("--mmproj".to_string());
        args.push(proj.to_string_lossy().into_owned());
    }
    if cfg.context > 0 {
        args.push("--context".to_string());
        args.push(cfg.context.to_string());
    }
    for (name, path_raw) in parse_key_value_specs(&cfg.voices) {
        let resolved = resolve_path(&path_raw);
        args.push("--voice".to_string());
        args.push(format!("{}={}", name, resolved.to_string_lossy()));
    }
    for (name, lang) in parse_key_value_specs(&cfg.voice_langs) {
        args.push("--voice-lang".to_string());
        args.push(format!("{}={}", name, lang));
    }
    for (name, txt) in parse_key_value_specs(&cfg.voice_texts) {
        args.push("--voice-text".to_string());
        args.push(format!("{}={}", name, txt));
    }
    if cfg.npu {
        args.push("--npu".to_string());
    }
    if !cfg.extra_args.trim().is_empty() {
        args.extend(split_cli_args(&cfg.extra_args));
    }
    args
}

/// 產生可安全寫入日誌的指令字串 (遮蔽 API Key)。
pub fn redacted_command(program: &Path, args: &[String]) -> String {
    let mut out = vec![quote_arg(&program.to_string_lossy())];
    let mut mask_next = false;
    for arg in args {
        if mask_next {
            out.push("******".to_string());
            mask_next = false;
        } else {
            mask_next = arg == "--api-key";
            out.push(quote_arg(arg));
        }
    }
    out.join(" ")
}

fn quote_arg(arg: &str) -> String {
    if arg.contains(' ') {
        format!("\"{}\"", arg)
    } else {
        arg.to_string()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EngineRole {
    Primary,
    Image,
    Rerank,
    Embedding,
    Asr,
    Tts,
}

impl EngineRole {
    fn label(self) -> &'static str {
        match self {
            Self::Primary => "Gufo 推理伺服器",
            Self::Image => "Gufo 生圖副引擎",
            Self::Rerank => "Gufo 重排副引擎",
            Self::Embedding => "Gufo 嵌入副引擎",
            Self::Asr => "Gufo 語音辨識副引擎",
            Self::Tts => "Gufo 語音合成副引擎",
        }
    }

    fn log_prefix(self) -> &'static str {
        match self {
            Self::Primary => "",
            Self::Image => "[生圖] ",
            Self::Rerank => "[重排] ",
            Self::Embedding => "[嵌入] ",
            Self::Asr => "[語音辨識] ",
            Self::Tts => "[語音合成] ",
        }
    }

    fn system_prefix(self) -> &'static str {
        match self {
            Self::Primary => "[系統] ",
            Self::Image => "[生圖] ",
            Self::Rerank => "[重排] ",
            Self::Embedding => "[嵌入] ",
            Self::Asr => "[語音辨識] ",
            Self::Tts => "[語音合成] ",
        }
    }

    fn error_prefix(self) -> &'static str {
        match self {
            Self::Primary => "[錯誤]",
            Self::Image => "[生圖][錯誤]",
            Self::Rerank => "[重排][錯誤]",
            Self::Embedding => "[嵌入][錯誤]",
            Self::Asr => "[語音辨識][錯誤]",
            Self::Tts => "[語音合成][錯誤]",
        }
    }

    fn stop_banner(self) -> &'static str {
        match self {
            Self::Primary => "[系統] 正在停止 Gufo 推理引擎（先嘗試正常關閉以保存快取）...",
            Self::Image => "[生圖] 正在停止 Gufo 生圖副引擎...",
            Self::Rerank => "[重排] 正在停止 Gufo 重排副引擎...",
            Self::Embedding => "[嵌入] 正在停止 Gufo 嵌入副引擎...",
            Self::Asr => "[語音辨識] 正在停止 Gufo 語音辨識副引擎...",
            Self::Tts => "[語音合成] 正在停止 Gufo 語音合成副引擎...",
        }
    }

    fn stop_adopted_label(self) -> &'static str {
        match self {
            Self::Primary => "[系統] 正在停止已接管的 Gufo 伺服器",
            Self::Image => "[生圖] 正在停止已接管的 Gufo 生圖副引擎",
            Self::Rerank => "[重排] 正在停止已接管的 Gufo 重排副引擎",
            Self::Embedding => "[嵌入] 正在停止已接管的 Gufo 嵌入副引擎",
            Self::Asr => "[語音辨識] 正在停止已接管的 Gufo 語音辨識副引擎",
            Self::Tts => "[語音合成] 正在停止已接管的 Gufo 語音合成副引擎",
        }
    }

    fn port_from_config(self, cfg: &GufoServerConfig) -> u16 {
        match self {
            Self::Primary => cfg.port,
            Self::Image => cfg.image_server.port,
            Self::Rerank => cfg.rerank_server.port,
            Self::Embedding => cfg.embedding_server.port,
            Self::Asr => cfg.asr_server.port,
            Self::Tts => cfg.tts_server.port,
        }
    }
}

fn find_sidecar_port_conflict(cfg: &GufoServerConfig, role: EngineRole) -> Option<String> {
    let port = role.port_from_config(cfg);
    let self_name = match role {
        EngineRole::Primary => "主引擎",
        EngineRole::Image => "生圖副引擎",
        EngineRole::Rerank => "重排副引擎",
        EngineRole::Embedding => "嵌入副引擎",
        EngineRole::Asr => "語音辨識副引擎",
        EngineRole::Tts => "語音合成副引擎",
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
struct Runtime {
    state: ServerStateEnum,
    child: Option<Child>,
    adopted: bool,
    start_time: Option<Instant>,
    error_message: Option<String>,
}

impl Runtime {
    fn is_active(&self) -> bool {
        matches!(self.state, ServerStateEnum::Starting | ServerStateEnum::Running)
    }

    /// 子程序結束時更新狀態，回傳 (新狀態, 日誌訊息)；若是預期中的停止則回傳 None。
    fn on_child_exited(&mut self, status: ExitStatus, label: &str) -> Option<(ServerStateEnum, String)> {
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
struct SharedHttpsState {
    handle: Option<HttpsProxyHandle>,
    cert_path: Option<String>,
}

#[derive(Default)]
struct EngineSlot {
    runtime: Mutex<Runtime>,
    /// 每次啟動/接管/停止都會遞增；舊的監控與讀取任務發現不相符時即自行結束。
    generation: AtomicU64,
    /// 序列化 start/stop，避免托盤與 UI 同時操作造成重複啟動。
    op_lock: Mutex<()>,
}

struct Shared {
    primary: EngineSlot,
    image: EngineSlot,
    rerank: EngineSlot,
    embedding: EngineSlot,
    asr: EngineSlot,
    tts: EngineSlot,
    https_state: Mutex<SharedHttpsState>,
    proxy_routes: Arc<std::sync::RwLock<ProxyUpstreamRoutes>>,
    proxy_api_key: Arc<std::sync::RwLock<Option<String>>>,
    proxy_observe_adopted: Arc<AtomicBool>,
    config: Mutex<GufoServerConfig>,
    logs: Mutex<VecDeque<String>>,
    metrics: Mutex<VecDeque<InferenceMetrics>>,
}

impl Shared {
    fn slot(&self, role: EngineRole) -> &EngineSlot {
        match role {
            EngineRole::Primary => &self.primary,
            EngineRole::Image => &self.image,
            EngineRole::Rerank => &self.rerank,
            EngineRole::Embedding => &self.embedding,
            EngineRole::Asr => &self.asr,
            EngineRole::Tts => &self.tts,
        }
    }

    fn generation_for(&self, role: EngineRole) -> u64 {
        self.slot(role).generation.load(Ordering::SeqCst)
    }

    fn next_generation_for(&self, role: EngineRole) -> u64 {
        self.slot(role).generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    fn runtime_mutex(&self, role: EngineRole) -> &Mutex<Runtime> {
        &self.slot(role).runtime
    }

    fn op_lock_for(&self, role: EngineRole) -> &Mutex<()> {
        &self.slot(role).op_lock
    }

    async fn log(&self, app: Option<&AppHandle>, line: impl Into<String>) {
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

    async fn push_metrics(&self, app: Option<&AppHandle>, metrics: InferenceMetrics) {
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

    async fn sync_tray_status(&self, app: Option<&AppHandle>) {
        if let Some(app) = app {
            let cfg = self.config.lock().await.clone();
            let primary_state = self.primary.runtime.lock().await.state.clone();
            let image_state = self.image.runtime.lock().await.state.clone();
            let rerank_state = self.rerank.runtime.lock().await.state.clone();
            let embedding_state = self.embedding.runtime.lock().await.state.clone();
            let asr_state = self.asr.runtime.lock().await.state.clone();
            let tts_state = self.tts.runtime.lock().await.state.clone();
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
            };
            crate::tray::update_tray_all_status(app, &snap);
        }
    }

    async fn notify_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-status-changed", state.as_str());
        }
    }

    async fn notify_image_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-image-status-changed", state.as_str());
        }
    }

    async fn notify_rerank_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-rerank-status-changed", state.as_str());
        }
    }

    async fn notify_embedding_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-embedding-status-changed", state.as_str());
        }
    }

    async fn notify_asr_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-asr-status-changed", state.as_str());
        }
    }

    async fn notify_tts_state(&self, app: Option<&AppHandle>, state: &ServerStateEnum) {
        if let Some(app) = app {
            let _ = app.emit("gufo-tts-status-changed", state.as_str());
        }
    }

    async fn notify_role_state(&self, role: EngineRole, app: Option<&AppHandle>, state: &ServerStateEnum) {
        match role {
            EngineRole::Primary => self.notify_state(app, state).await,
            EngineRole::Image => self.notify_image_state(app, state).await,
            EngineRole::Rerank => self.notify_rerank_state(app, state).await,
            EngineRole::Embedding => self.notify_embedding_state(app, state).await,
            EngineRole::Asr => self.notify_asr_state(app, state).await,
            EngineRole::Tts => self.notify_tts_state(app, state).await,
        }
        self.sync_tray_status(app).await;
    }

    /// 依各座引擎目前的運行狀態同步反向代理路由；若皆已停止則關閉共享 HTTPS 代理。
    async fn refresh_proxy_routes_and_shutdown_if_idle(&self, app: Option<&AppHandle>) {
        let cfg = self.config.lock().await.clone();
        let upstream_host = connect_host(&effective_bind_host(&cfg.host));
        let (p_active, p_adopted) = {
            let rt = self.primary.runtime.lock().await;
            (rt.is_active(), rt.adopted)
        };
        let (i_active, i_adopted) = {
            let rt = self.image.runtime.lock().await;
            (rt.is_active(), rt.adopted)
        };
        let (r_active, r_adopted) = {
            let rt = self.rerank.runtime.lock().await;
            (rt.is_active(), rt.adopted)
        };
        let (e_active, e_adopted) = {
            let rt = self.embedding.runtime.lock().await;
            (rt.is_active(), rt.adopted)
        };
        let (a_active, a_adopted) = {
            let rt = self.asr.runtime.lock().await;
            (rt.is_active(), rt.adopted)
        };
        let (t_active, t_adopted) = {
            let rt = self.tts.runtime.lock().await;
            (rt.is_active(), rt.adopted)
        };
        if let Ok(mut routes) = self.proxy_routes.write() {
            routes.primary = p_active.then(|| (upstream_host.clone(), cfg.port));
            routes.image = i_active.then(|| (upstream_host.clone(), cfg.image_server.port));
            routes.rerank = r_active.then(|| (upstream_host.clone(), cfg.rerank_server.port));
            routes.embedding = e_active.then(|| (upstream_host.clone(), cfg.embedding_server.port));
            routes.asr = a_active.then(|| (upstream_host.clone(), cfg.asr_server.port));
            routes.tts = t_active.then_some((upstream_host, cfg.tts_server.port));
        }
        self.proxy_observe_adopted.store(
            p_adopted || i_adopted || r_adopted || e_adopted || a_adopted || t_adopted,
            Ordering::Relaxed,
        );

        if !p_active && !i_active && !r_active && !e_active && !a_active && !t_active {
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
    async fn mark_running_if_starting(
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
            rt.start_time.get_or_insert_with(Instant::now).elapsed()
        };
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

fn http_client(timeout_ms: u64) -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .unwrap_or_default()
}

async fn probe_status(client: &reqwest::Client, url: &str, api_key: &str) -> Option<reqwest::StatusCode> {
    let mut req = client.get(url);
    if !api_key.is_empty() {
        req = req.bearer_auth(api_key);
    }
    req.send().await.ok().map(|r| r.status())
}

/// 以 `/ready` 判斷模型是否可接受推論 (載入中回 503)；舊版 Gufo 無此端點時退回 `/health`。
async fn probe_ready(client: &reqwest::Client, host: &str, port: u16, api_key: &str) -> bool {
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

async fn port_open(host: &str, port: u16, timeout: Duration) -> bool {
    let target = connect_host(host);
    tokio::time::timeout(timeout, tokio::net::TcpStream::connect((target.as_str(), port)))
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false)
}

/// 逐行讀取子程序輸出。使用 lossy 解碼，避免非 UTF-8 輸出 (例如系統錯誤訊息)
/// 讓讀取中斷進而塞滿管線、卡住 Gufo。
fn spawn_output_reader<R>(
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
                    let _ = app.emit("gufo-request-active", active);
                }
                if role == EngineRole::Primary {
                    if let Some(metrics) = InferenceMetrics::parse_log_line(&line) {
                        shared.push_metrics(Some(&app), metrics).await;
                    }
                }
                if let Some(req_id) = parse_completed_request_id(&line) {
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
fn spawn_lifecycle_monitor(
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
async fn shutdown_child(mut child: Child) -> String {
    if let Ok(Some(status)) = child.try_wait() {
        return format!("[系統] Gufo 子程序已結束 ({})。", status);
    }
    if let Some(pid) = child.id() {
        let sent = tokio::task::spawn_blocking(move || process_control::request_graceful_stop(pid))
            .await
            .unwrap_or(false);
        if sent {
            if let Ok(Ok(status)) = tokio::time::timeout(GRACEFUL_STOP_TIMEOUT, child.wait()).await {
                return format!("[系統] Gufo 已正常關閉 ({})，GPU 記憶體已釋放。", status);
            }
        }
    }
    let _ = child.kill().await;
    "[系統] Gufo 未在時限內正常結束，已強制終止子程序，GPU 記憶體已釋放。".to_string()
}

pub struct GufoManager {
    shared: Arc<Shared>,
}

impl Default for GufoManager {
    fn default() -> Self {
        Self::new()
    }
}

static CONFIG_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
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
        let initial_config = Self::load_saved_config().unwrap_or_default();
        let initial_api_key = normalize_api_key(&initial_config.api_key);
        Self {
            shared: Arc::new(Shared {
                primary: EngineSlot::default(),
                image: EngineSlot::default(),
                rerank: EngineSlot::default(),
                embedding: EngineSlot::default(),
                asr: EngineSlot::default(),
                tts: EngineSlot::default(),
                https_state: Mutex::new(SharedHttpsState::default()),
                proxy_routes: Arc::new(std::sync::RwLock::new(ProxyUpstreamRoutes::default())),
                proxy_api_key: Arc::new(std::sync::RwLock::new(initial_api_key)),
                proxy_observe_adopted: Arc::new(AtomicBool::new(false)),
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

    pub fn load_saved_config() -> Option<GufoServerConfig> {
        let content = std::fs::read_to_string(Self::get_config_file_path()).ok()?;
        serde_json::from_str::<GufoServerConfig>(&content).ok()
    }

    pub async fn save_config(&self, app: Option<&AppHandle>, cfg: GufoServerConfig) -> Result<(), String> {
        *self.shared.config.lock().await = cfg.clone();
        if let Ok(mut key_guard) = self.shared.proxy_api_key.write() {
            *key_guard = normalize_api_key(&cfg.api_key);
        }
        self.shared.sync_tray_status(app).await;
        let path = Self::get_config_file_path();
        let json = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
        tokio::task::spawn_blocking(move || {
            if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("建立設定目錄失敗 {}: {}", parent.display(), e))?;
            }
            let seq = CONFIG_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let tmp_path = path.with_file_name(format!(
                "gufo-studio.config.json.{}.{}.tmp",
                std::process::id(),
                seq
            ));
            std::fs::write(&tmp_path, json)
                .map_err(|e| format!("寫入暫存設定檔失敗 {}: {}", tmp_path.display(), e))?;
            if let Err(err) = std::fs::rename(&tmp_path, &path) {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!("無法寫入設定檔 {}: {}", path.display(), err));
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(())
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
                exited_transition = rt.on_child_exited(exit_status, role.label());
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

        if let Some((new_state, msg)) = exited_transition {
            self.shared.refresh_proxy_routes_and_shutdown_if_idle(app).await;
            self.shared.log(app, msg).await;
            self.shared.notify_role_state(role, app, &new_state).await;
        }
        snapshot
    }

    pub async fn get_status(&self, app: Option<&AppHandle>) -> ServerStatus {
        let cfg = self.shared.config.lock().await.clone();
        let configured_bind_host = effective_bind_host(&cfg.host);
        let bind_host = engine_http_bind_host(&cfg);
        let client_host = format_url_host(&connect_host(&bind_host));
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
            host: bind_host,
            served_model_name: cfg.served_model_name.clone(),
            model_family: cfg.model_family.clone(),
            speculative: cfg.speculative.clone(),
            endpoint: format!("http://{}:{}/v1", client_host, cfg.port),
            uptime_secs,
            error_message,
            api_key: Some(cfg.api_key.trim().to_string()).filter(|k| !k.is_empty()),
            https_enabled: cfg.https_enabled,
            https_port: cfg.https_port,
            https_running,
            https_endpoint: cfg
                .https_enabled
                .then(|| format!("https://{}:{}/v1", client_host, cfg.https_port)),
            https_cert_path,
            lan_ip,
        }
    }

    pub async fn get_image_status(&self, app: Option<&AppHandle>) -> ImageServerStatus {
        let cfg = self.shared.config.lock().await.clone();
        let bind_host = engine_http_bind_host(&cfg);
        let client_host = format_url_host(&connect_host(&bind_host));
        let (state, pid, uptime_secs, error_message) =
            self.poll_role_snapshot(EngineRole::Image, app).await;

        ImageServerStatus {
            state,
            pid,
            port: cfg.image_server.port,
            host: bind_host,
            served_model_name: cfg.image_server.served_model_name.clone(),
            model_family: cfg.image_server.model_family.clone(),
            endpoint: format!("http://{}:{}/v1", client_host, cfg.image_server.port),
            https_endpoint: cfg
                .https_enabled
                .then(|| format!("https://{}:{}/v1", client_host, cfg.https_port)),
            uptime_secs,
            error_message,
        }
    }

    pub async fn get_rerank_status(&self, app: Option<&AppHandle>) -> RerankServerStatus {
        let cfg = self.shared.config.lock().await.clone();
        let bind_host = engine_http_bind_host(&cfg);
        let client_host = format_url_host(&connect_host(&bind_host));
        let (state, pid, uptime_secs, error_message) =
            self.poll_role_snapshot(EngineRole::Rerank, app).await;

        RerankServerStatus {
            state,
            pid,
            port: cfg.rerank_server.port,
            host: bind_host,
            served_model_name: cfg.rerank_server.served_model_name.clone(),
            endpoint: format!("http://{}:{}/v1", client_host, cfg.rerank_server.port),
            https_endpoint: cfg
                .https_enabled
                .then(|| format!("https://{}:{}/v1", client_host, cfg.https_port)),
            uptime_secs,
            error_message,
        }
    }

    pub async fn get_embedding_status(&self, app: Option<&AppHandle>) -> EmbeddingServerStatus {
        let cfg = self.shared.config.lock().await.clone();
        let bind_host = engine_http_bind_host(&cfg);
        let client_host = format_url_host(&connect_host(&bind_host));
        let (state, pid, uptime_secs, error_message) =
            self.poll_role_snapshot(EngineRole::Embedding, app).await;

        EmbeddingServerStatus {
            state,
            pid,
            port: cfg.embedding_server.port,
            host: bind_host,
            served_model_name: cfg.embedding_server.served_model_name.clone(),
            endpoint: format!("http://{}:{}/v1", client_host, cfg.embedding_server.port),
            https_endpoint: cfg
                .https_enabled
                .then(|| format!("https://{}:{}/v1", client_host, cfg.https_port)),
            uptime_secs,
            error_message,
        }
    }

    pub async fn get_asr_status(&self, app: Option<&AppHandle>) -> AsrServerStatus {
        let cfg = self.shared.config.lock().await.clone();
        let bind_host = engine_http_bind_host(&cfg);
        let client_host = format_url_host(&connect_host(&bind_host));
        let (state, pid, uptime_secs, error_message) =
            self.poll_role_snapshot(EngineRole::Asr, app).await;

        AsrServerStatus {
            state,
            pid,
            port: cfg.asr_server.port,
            host: bind_host,
            served_model_name: cfg.asr_server.served_model_name.clone(),
            endpoint: format!("http://{}:{}/v1", client_host, cfg.asr_server.port),
            https_endpoint: cfg
                .https_enabled
                .then(|| format!("https://{}:{}/v1", client_host, cfg.https_port)),
            uptime_secs,
            error_message,
        }
    }

    /// 取得 6 座引擎目前執行中或已接管的實例資訊 `(role, label, pid, state, port)`，供硬體遙測查詢記憶體。
    pub async fn get_engine_process_snapshots(&self) -> Vec<(String, String, Option<u32>, String, u16)> {
        let cfg = self.shared.config.lock().await.clone();
        let roles: [(EngineRole, &str, &str); 6] = [
            (EngineRole::Primary, "primary", "主引擎 (LLM)"),
            (EngineRole::Image, "image", "生圖副引擎"),
            (EngineRole::Rerank, "rerank", "重排副引擎"),
            (EngineRole::Embedding, "embedding", "嵌入副引擎"),
            (EngineRole::Asr, "asr", "語音辨識 (ASR)"),
            (EngineRole::Tts, "tts", "語音合成 (TTS)"),
        ];
        let mut out = Vec::with_capacity(roles.len());
        for (role, key, label) in roles {
            let port = role.port_from_config(&cfg);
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
            out.push((key.to_string(), label.to_string(), pid, state, port));
        }
        out
    }

    pub async fn get_tts_status(&self, app: Option<&AppHandle>) -> TtsServerStatus {
        let cfg = self.shared.config.lock().await.clone();
        let bind_host = engine_http_bind_host(&cfg);
        let client_host = format_url_host(&connect_host(&bind_host));
        let (state, pid, uptime_secs, error_message) =
            self.poll_role_snapshot(EngineRole::Tts, app).await;

        TtsServerStatus {
            state,
            pid,
            port: cfg.tts_server.port,
            host: bind_host,
            served_model_name: cfg.tts_server.served_model_name.clone(),
            endpoint: format!("http://{}:{}/v1", client_host, cfg.tts_server.port),
            https_endpoint: cfg
                .https_enabled
                .then(|| format!("https://{}:{}/v1", client_host, cfg.https_port)),
            uptime_secs,
            error_message,
        }
    }

    pub async fn get_logs(&self) -> Vec<String> {
        self.shared.logs.lock().await.iter().cloned().collect()
    }

    pub async fn get_metrics(&self) -> Vec<InferenceMetrics> {
        self.shared.metrics.lock().await.iter().cloned().collect()
    }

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

    /// 確保共享 HTTPS 反向代理啟動並更新雙上游路由；若已運行則僅同步路由而不中斷既有連線。
    async fn ensure_shared_https(
        &self,
        app: &AppHandle,
        cfg: &GufoServerConfig,
        role: EngineRole,
        adopted: bool,
    ) -> Result<Vec<String>, String> {
        let bind_host = effective_bind_host(&cfg.host);
        let upstream_host = connect_host(&bind_host);

        {
            let mut routes = self.shared.proxy_routes.write().map_err(|e| e.to_string())?;
            match role {
                EngineRole::Primary => routes.primary = Some((upstream_host.clone(), cfg.port)),
                EngineRole::Image => routes.image = Some((upstream_host.clone(), cfg.image_server.port)),
                EngineRole::Rerank => routes.rerank = Some((upstream_host.clone(), cfg.rerank_server.port)),
                EngineRole::Embedding => routes.embedding = Some((upstream_host.clone(), cfg.embedding_server.port)),
                EngineRole::Asr => routes.asr = Some((upstream_host.clone(), cfg.asr_server.port)),
                EngineRole::Tts => routes.tts = Some((upstream_host.clone(), cfg.tts_server.port)),
            }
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
        if role == EngineRole::Image && cfg.https_port == cfg.image_server.port {
            return Err(format!(
                "生圖 HTTP Port ({}) 與 HTTPS Port ({}) 不可相同，請更換其中一個埠號。",
                cfg.image_server.port, cfg.https_port
            ));
        }
        if role == EngineRole::Rerank && cfg.https_port == cfg.rerank_server.port {
            return Err(format!(
                "重排 HTTP Port ({}) 與 HTTPS Port ({}) 不可相同，請更換其中一個埠號。",
                cfg.rerank_server.port, cfg.https_port
            ));
        }
        if role == EngineRole::Embedding && cfg.https_port == cfg.embedding_server.port {
            return Err(format!(
                "嵌入 HTTP Port ({}) 與 HTTPS Port ({}) 不可相同，請更換其中一個埠號。",
                cfg.embedding_server.port, cfg.https_port
            ));
        }
        if role == EngineRole::Asr && cfg.https_port == cfg.asr_server.port {
            return Err(format!(
                "語音辨識 HTTP Port ({}) 與 HTTPS Port ({}) 不可相同，請更換其中一個埠號。",
                cfg.asr_server.port, cfg.https_port
            ));
        }
        if role == EngineRole::Tts && cfg.https_port == cfg.tts_server.port {
            return Err(format!(
                "語音合成 HTTP Port ({}) 與 HTTPS Port ({}) 不可相同，請更換其中一個埠號。",
                cfg.tts_server.port, cfg.https_port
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
                let target_port = role.port_from_config(cfg);
                logs.push(format!(
                    "[系統] 🔒 共享 HTTPS 代理 (Port {}) 已註冊{}路由 -> http://{}:{}",
                    cfg.https_port,
                    role.label(),
                    format_url_host(&upstream_host),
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
            let handle = https_proxy::start_https_proxy_routed_dynamic(
                &bind_host,
                cfg.https_port,
                self.shared.proxy_routes.clone(),
                prepared.server_config,
                self.shared.proxy_api_key.clone(),
                Some(observer),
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
                ""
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
            generation
        };
        self.shared.log(Some(&app), message).await;
        for line in extra_logs.drain(..) {
            self.shared.log(Some(&app), line).await;
        }
        self.shared
            .notify_role_state(role, Some(&app), &ServerStateEnum::Running)
            .await;
        spawn_lifecycle_monitor(
            self.shared.clone(),
            app,
            role,
            generation,
            connect_host(&cfg.host),
            port,
            cfg.api_key.trim().to_string(),
        );
    }

    async fn sync_existing_role_on_startup(&self, app: AppHandle, role: EngineRole) {
        let _op = self.shared.op_lock_for(role).lock().await;
        let cfg = self.get_config().await;
        let port = role.port_from_config(&cfg);
        let port_conflict = match role {
            EngineRole::Primary => false,
            EngineRole::Image => port == cfg.port,
            EngineRole::Rerank => port == cfg.port || port == cfg.image_server.port,
            EngineRole::Embedding => {
                port == cfg.port || port == cfg.image_server.port || port == cfg.rerank_server.port
            }
            EngineRole::Asr => {
                port == cfg.port
                    || port == cfg.image_server.port
                    || port == cfg.rerank_server.port
                    || port == cfg.embedding_server.port
            }
            EngineRole::Tts => {
                port == cfg.port
                    || port == cfg.image_server.port
                    || port == cfg.rerank_server.port
                    || port == cfg.embedding_server.port
                    || port == cfg.asr_server.port
            }
        };
        if port_conflict {
            return;
        }
        if self.shared.runtime_mutex(role).lock().await.state != ServerStateEnum::Stopped {
            return;
        }
        if probe_ready(&http_client(800), &cfg.host, port, cfg.api_key.trim()).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 {}，已自動同步運行狀態。",
                port,
                role.label()
            );
            self.adopt_running_server(app, &cfg, role, port, msg).await;
        }
    }

    pub async fn sync_existing_server_on_startup(&self, app: AppHandle) {
        self.sync_existing_role_on_startup(app, EngineRole::Primary).await;
    }

    pub async fn sync_existing_image_server_on_startup(&self, app: AppHandle) {
        self.sync_existing_role_on_startup(app, EngineRole::Image).await;
    }

    pub async fn sync_existing_rerank_server_on_startup(&self, app: AppHandle) {
        self.sync_existing_role_on_startup(app, EngineRole::Rerank).await;
    }

    pub async fn sync_existing_embedding_server_on_startup(&self, app: AppHandle) {
        self.sync_existing_role_on_startup(app, EngineRole::Embedding).await;
    }

    pub async fn sync_existing_asr_server_on_startup(&self, app: AppHandle) {
        self.sync_existing_role_on_startup(app, EngineRole::Asr).await;
    }

    pub async fn sync_existing_tts_server_on_startup(&self, app: AppHandle) {
        self.sync_existing_role_on_startup(app, EngineRole::Tts).await;
    }

    async fn fail_role(&self, role: EngineRole, app: &AppHandle, msg: String) -> String {
        {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            self.shared.next_generation_for(role);
            rt.state = ServerStateEnum::Error;
            rt.error_message = Some(msg.clone());
            rt.start_time = None;
        }
        self.shared.refresh_proxy_routes_and_shutdown_if_idle(Some(app)).await;
        self.shared.log(Some(app), format!("{} {}", role.error_prefix(), msg)).await;
        self.shared.notify_role_state(role, Some(app), &ServerStateEnum::Error).await;
        msg
    }

    async fn fail(&self, app: &AppHandle, msg: String) -> Result<ServerStatus, String> {
        Err(self.fail_role(EngineRole::Primary, app, msg).await)
    }

    async fn fail_image(&self, app: &AppHandle, msg: String) -> Result<ImageServerStatus, String> {
        Err(self.fail_role(EngineRole::Image, app, msg).await)
    }

    async fn fail_rerank(&self, app: &AppHandle, msg: String) -> Result<RerankServerStatus, String> {
        Err(self.fail_role(EngineRole::Rerank, app, msg).await)
    }

    async fn fail_embedding(&self, app: &AppHandle, msg: String) -> Result<EmbeddingServerStatus, String> {
        Err(self.fail_role(EngineRole::Embedding, app, msg).await)
    }

    async fn fail_asr(&self, app: &AppHandle, msg: String) -> Result<AsrServerStatus, String> {
        Err(self.fail_role(EngineRole::Asr, app, msg).await)
    }

    async fn fail_tts(&self, app: &AppHandle, msg: String) -> Result<TtsServerStatus, String> {
        Err(self.fail_role(EngineRole::Tts, app, msg).await)
    }

    async fn ensure_role_not_running(&self, role: EngineRole, already_msg: &str) -> Result<(), String> {
        let mut rt = self.shared.runtime_mutex(role).lock().await;
        if let Some(child) = rt.child.as_mut() {
            match child.try_wait() {
                Ok(Some(_)) => rt.child = None,
                _ => return Err(already_msg.to_string()),
            }
        }
        Ok(())
    }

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
        let generation = {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            let generation = self.shared.next_generation_for(role);
            rt.state = ServerStateEnum::Starting;
            rt.adopted = false;
            rt.error_message = None;
            rt.start_time = None;
            generation
        };
        let https_logs = match self.ensure_shared_https(app, cfg, role, false).await {
            Ok(logs) => logs,
            Err(e) => return Err(self.fail_role(role, app, e).await),
        };
        self.shared
            .notify_role_state(role, Some(app), &ServerStateEnum::Starting)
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
                format!("{}{}", role.system_prefix(), format!("準備啟動：{}", redacted_command(resolved_gufo, args))),
            )
            .await;

        let mut command = Command::new(resolved_gufo);
        if let Ok(cwd) = std::env::current_dir() {
            command.current_dir(cwd);
        }
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // CREATE_NO_WINDOW：隱藏主控台視窗，但保留主控台以便停止時送出 Ctrl+C。
        // 不可加上 CREATE_NEW_PROCESS_GROUP，否則 Ctrl+C 會被停用。
        #[cfg(target_os = "windows")]
        command.creation_flags(0x0800_0000);

        let mut spawned = match command.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = match role {
                    EngineRole::Primary => format!("無法啟動 Gufo 程序: {}", e),
                    EngineRole::Image => format!("無法啟動生圖副引擎程序: {}", e),
                    EngineRole::Rerank => format!("無法啟動重排副引擎程序: {}", e),
                    EngineRole::Embedding => format!("無法啟動嵌入副引擎程序: {}", e),
                    EngineRole::Asr => format!("無法啟動語音辨識副引擎程序: {}", e),
                    EngineRole::Tts => format!("無法啟動語音合成副引擎程序: {}", e),
                };
                return Err(self.fail_role(role, app, msg).await);
            }
        };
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
            connect_host(&cfg.host),
            port,
            api_key,
        );
        Ok(())
    }

    async fn stop_role(&self, role: EngineRole, app: Option<&AppHandle>) -> Result<(), String> {
        let _op = self.shared.op_lock_for(role).lock().await;
        let (child, adopted) = {
            let mut rt = self.shared.runtime_mutex(role).lock().await;
            self.shared.next_generation_for(role);
            let child = rt.child.take();
            let adopted = rt.adopted;
            rt.state = ServerStateEnum::Stopped;
            rt.adopted = false;
            rt.start_time = None;
            rt.error_message = None;
            (child, adopted)
        };
        self.shared.refresh_proxy_routes_and_shutdown_if_idle(app).await;
        let cfg = self.get_config().await;
        let mut result = Ok(());

        if let Some(child) = child {
            self.shared.log(app, role.stop_banner()).await;
            let msg = shutdown_child(child).await;
            self.shared.log(app, msg).await;
        } else if adopted {
            let port = role.port_from_config(&cfg);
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
            .notify_role_state(role, app, &ServerStateEnum::Stopped)
            .await;
        result
    }

    pub async fn start(&self, app: AppHandle, new_config: Option<GufoServerConfig>) -> Result<ServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Primary).lock().await;
        self.ensure_role_not_running(EngineRole::Primary, "伺服器已在運行中").await?;

        if let Some(cfg) = new_config {
            *self.shared.config.lock().await = cfg;
        }
        let cfg = self.get_config().await;
        let port = cfg.port;
        let api_key = cfg.api_key.trim().to_string();

        // 目標 Port 已有就緒的 Gufo 伺服器 (例如先前實例啟動) → 直接接管，避免重複佔用記憶體
        if probe_ready(&http_client(800), &cfg.host, port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 伺服器，已自動接管該服務，避免重複啟動耗損顯存。",
                port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Primary, port, msg)
                .await;
            return Ok(self.get_status(Some(&app)).await);
        }

        if port_open(&cfg.host, port, Duration::from_millis(500)).await {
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
        let expects_qwen_image = is_image_family
            || model_path_lower.contains("qwen-image");
        let expects_deepseek4 = cfg.model_family == "deepseek-v4-flash"
            || model_path_lower.contains("deepseek");
        let expects_qwen27 = cfg.model_family == "qwen3.8-27b"
            || model_path_lower.contains("qwen27")
            || model_path_lower.contains("qwen3.8-27b");
        let binary_info = if expects_inkling2
            || expects_qwen4
            || expects_qwen_image
            || expects_deepseek4
            || expects_qwen27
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
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `deepseek_v4_flash` 引擎，無法啟動 DeepSeek V4 / V4.1 Flash。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.40.0 以上版本。",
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
        if let Some(sec_note) = security_bind_notice(&cfg, "") {
            warnings.push(sec_note);
        }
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
            let is_qwen4_family = cfg.model_family == "qwen4-35b-a3b";
            let (mtp_path_buf, use_builtin_mtp) = if speculative_mode == "mtp" {
                if !cfg.mtp_path.trim().is_empty() {
                    let p = Self::resolve_path(&cfg.mtp_path);
                    if p.exists() {
                        (Some(p), false)
                    } else if is_qwen4_family {
                        warnings.push(format!(
                            "[警告] 找不到外掛 MTP 模型 {}，本次將改用 Qwen4 權重內建的 MTP head。",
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
                } else if is_qwen4_family {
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
                            "[警告] 找不到指定 DSpark 模型 {}，本次將使用託管模型內建 DSpark 元件。",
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
                            "[警告] 找不到指定 DFlash2 模型 {}，本次將使用託管模型內建 DFlash2 元件。",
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
                let dir_str = if cfg.cache_disk_dir.trim().is_empty() { "gufo-cache" } else { cfg.cache_disk_dir.trim() };
                let dir = Self::resolve_path(dir_str);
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
        let speculative_arg = match (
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
            _ => None,
        };

        let args = build_args(
            &cfg,
            &resolved_model,
            speculative_arg,
            vision.as_deref(),
            cache_dir.as_deref(),
        );
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Primary,
            &resolved_gufo,
            &args,
            warnings,
            port,
            api_key,
        )
        .await?;

        Ok(self.get_status(Some(&app)).await)
    }

    /// 停止伺服器。只會終止本程式啟動的子程序，或在設定 Port 上監聽、且確認為 Gufo 的已接管程序；
    /// 不會以映像名稱終止其他 Gufo 實例。
    pub async fn stop(&self, app: Option<&AppHandle>) -> Result<ServerStatus, String> {
        self.stop_role(EngineRole::Primary, app).await?;
        Ok(self.get_status(app).await)
    }

    /// 啟動獨立生圖副引擎 (與主 LLM 引擎並存)。
    pub async fn start_image(
        &self,
        app: AppHandle,
        override_cfg: Option<ImageServerConfig>,
    ) -> Result<ImageServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Image).lock().await;
        self.ensure_role_not_running(EngineRole::Image, "生圖副引擎已在運行中").await?;

        if let Some(img_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.image_server = img_cfg;
        }
        let cfg = self.get_config().await;
        let img = &cfg.image_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Image) {
            return self.fail_image(&app, conflict_msg).await;
        }

        {
            let primary_rt = self.shared.primary.runtime.lock().await;
            if primary_rt.is_active() && is_image_model_family(&cfg.model_family) {
                return self
                    .fail_image(
                        &app,
                        "主引擎目前已在運行影像模型，請先停止主引擎並改為 LLM（如 Qwen4-35B-A3B），再啟動獨立生圖副引擎。".to_string(),
                    )
                    .await;
            }
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, img.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 生圖副引擎，已自動接管該服務。",
                img.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Image, img.port, msg)
                .await;
            return Ok(self.get_image_status(Some(&app)).await);
        }

        if port_open(&cfg.host, img.port, Duration::from_millis(500)).await {
            return self
                .fail_image(
                    &app,
                    format!(
                        "生圖 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換生圖 Port。",
                        img.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_image(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await {
            if !info.supports_qwen_image {
                let ver_desc = info
                    .version
                    .as_deref()
                    .map(|v| format!("v{}", v))
                    .unwrap_or_else(|| "目前版本".to_string());
                return self
                    .fail_image(
                        &app,
                        format!(
                            "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen_image_21` 引擎，無法啟動生圖副引擎。請將 `gufo.exe` 更新為官方 v0.40.0+。",
                            ver_desc
                        ),
                    )
                    .await;
            }
        }

        let resolved_model = if is_managed_model_id(&img.model_path) {
            PathBuf::from(img.model_path.trim())
        } else {
            let p = Self::resolve_path(&img.model_path);
            if !p.exists() {
                return self
                    .fail_image(&app, format!("找不到影像模型目錄：{}", img.model_path))
                    .await;
            }
            p
        };

        let mut warnings = Vec::new();
        if let Some(sec_note) = security_bind_notice(&cfg, "[生圖] ") {
            warnings.push(sec_note);
        }
        {
            let primary_rt = self.shared.primary.runtime.lock().await;
            if primary_rt.is_active() && cfg.model_family == "qwen3.8-flash-next" {
                warnings.push(
                    "[警告] 主引擎目前運行 Qwen3.8-Flash-Next（約 112 GB），與生圖副引擎並存可能會超過系統可用記憶體，建議改搭配 Qwen4-35B-A3B 或 Inkling-2-Mini。".to_string(),
                );
            }
        }

        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_image_sidecar_args(&engine_bind_host, img, &resolved_model);
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Image,
            &resolved_gufo,
            &args,
            warnings,
            img.port,
            api_key,
        )
        .await?;

        Ok(self.get_image_status(Some(&app)).await)
    }

    pub async fn stop_image(&self, app: Option<&AppHandle>) -> Result<ImageServerStatus, String> {
        self.stop_role(EngineRole::Image, app).await?;
        Ok(self.get_image_status(app).await)
    }

    /// 啟動獨立重排副引擎 (Qwen3-Reranker-0.6B，與主 LLM / 生圖引擎並存)。
    pub async fn start_rerank(
        &self,
        app: AppHandle,
        override_cfg: Option<RerankServerConfig>,
    ) -> Result<RerankServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Rerank).lock().await;
        self.ensure_role_not_running(EngineRole::Rerank, "重排副引擎已在運行中").await?;

        if let Some(rr_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.rerank_server = rr_cfg;
        }
        let cfg = self.get_config().await;
        let rr = &cfg.rerank_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Rerank) {
            return self.fail_rerank(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, rr.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 重排副引擎，已自動接管該服務。",
                rr.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Rerank, rr.port, msg)
                .await;
            return Ok(self.get_rerank_status(Some(&app)).await);
        }

        if port_open(&cfg.host, rr.port, Duration::from_millis(500)).await {
            return self
                .fail_rerank(
                    &app,
                    format!(
                        "重排 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換重排 Port。",
                        rr.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_rerank(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await {
            if !info.supports_qwen3_reranker {
                let ver_desc = info
                    .version
                    .as_deref()
                    .map(|v| format!("v{}", v))
                    .unwrap_or_else(|| "目前版本".to_string());
                return self
                    .fail_rerank(
                        &app,
                        format!(
                            "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen3_reranker` 引擎，無法啟動重排副引擎。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.39.0 以上版本。",
                            ver_desc
                        ),
                    )
                    .await;
            }
        }

        let resolved_model = if is_managed_model_id(&rr.model_path) {
            PathBuf::from(rr.model_path.trim())
        } else {
            let p = Self::resolve_path(&rr.model_path);
            if !p.exists() {
                return self
                    .fail_rerank(&app, format!("找不到重排模型目錄：{}", rr.model_path))
                    .await;
            }
            p
        };

        let mut warnings = Vec::new();
        if let Some(sec_note) = security_bind_notice(&cfg, "[重排] ") {
            warnings.push(sec_note);
        }
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_rerank_sidecar_args(&engine_bind_host, rr, &resolved_model);
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Rerank,
            &resolved_gufo,
            &args,
            warnings,
            rr.port,
            api_key,
        )
        .await?;

        Ok(self.get_rerank_status(Some(&app)).await)
    }

    pub async fn stop_rerank(&self, app: Option<&AppHandle>) -> Result<RerankServerStatus, String> {
        self.stop_role(EngineRole::Rerank, app).await?;
        Ok(self.get_rerank_status(app).await)
    }

    /// 啟動獨立嵌入副引擎 (EmbeddingGemma 2，與主 LLM / 生圖 / 重排引擎並存)。
    pub async fn start_embedding(
        &self,
        app: AppHandle,
        override_cfg: Option<EmbeddingServerConfig>,
    ) -> Result<EmbeddingServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Embedding).lock().await;
        self.ensure_role_not_running(EngineRole::Embedding, "嵌入副引擎已在運行中")
            .await?;

        if let Some(emb_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.embedding_server = emb_cfg;
        }
        let cfg = self.get_config().await;
        let emb = &cfg.embedding_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Embedding) {
            return self.fail_embedding(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, emb.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 嵌入副引擎，已自動接管該服務。",
                emb.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Embedding, emb.port, msg)
                .await;
            return Ok(self.get_embedding_status(Some(&app)).await);
        }

        if port_open(&cfg.host, emb.port, Duration::from_millis(500)).await {
            return self
                .fail_embedding(
                    &app,
                    format!(
                        "嵌入 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換嵌入 Port。",
                        emb.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_embedding(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_embedding_gemma2
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail_embedding(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `embedding_gemma2` 引擎，無法啟動嵌入副引擎。請將 `gufo.exe` 更新為官方 `gufo-org/gufo` v0.40.0 以上版本。",
                        ver_desc
                    ),
                )
                .await;
        }

        let resolved_model = if is_managed_model_id(&emb.model_path) {
            PathBuf::from(emb.model_path.trim())
        } else {
            let p = Self::resolve_path(&emb.model_path);
            if !p.exists() {
                return self
                    .fail_embedding(&app, format!("找不到嵌入模型目錄：{}", emb.model_path))
                    .await;
            }
            p
        };

        let mut warnings = Vec::new();
        if let Some(sec_note) = security_bind_notice(&cfg, "[嵌入] ") {
            warnings.push(sec_note);
        }
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_embedding_sidecar_args(&engine_bind_host, emb, &resolved_model);
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Embedding,
            &resolved_gufo,
            &args,
            warnings,
            emb.port,
            api_key,
        )
        .await?;

        Ok(self.get_embedding_status(Some(&app)).await)
    }

    pub async fn stop_embedding(&self, app: Option<&AppHandle>) -> Result<EmbeddingServerStatus, String> {
        self.stop_role(EngineRole::Embedding, app).await?;
        Ok(self.get_embedding_status(app).await)
    }

    /// 啟動獨立語音辨識副引擎 (Qwen3-ASR，與其他引擎並存)。
    pub async fn start_asr(
        &self,
        app: AppHandle,
        override_cfg: Option<AsrServerConfig>,
    ) -> Result<AsrServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Asr).lock().await;
        self.ensure_role_not_running(EngineRole::Asr, "語音辨識副引擎已在運行中")
            .await?;

        if let Some(asr_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.asr_server = asr_cfg;
        }
        let cfg = self.get_config().await;
        let asr = &cfg.asr_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Asr) {
            return self.fail_asr(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, asr.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 語音辨識副引擎，已自動接管該服務。",
                asr.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Asr, asr.port, msg)
                .await;
            return Ok(self.get_asr_status(Some(&app)).await);
        }

        if port_open(&cfg.host, asr.port, Duration::from_millis(500)).await {
            return self
                .fail_asr(
                    &app,
                    format!(
                        "語音辨識 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換 Port。",
                        asr.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_asr(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_qwen3_asr
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail_asr(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen3_asr` 引擎，無法啟動語音辨識副引擎。",
                        ver_desc
                    ),
                )
                .await;
        }

        let resolved_model = if is_managed_model_id(&asr.model_path) {
            PathBuf::from(asr.model_path.trim())
        } else {
            let p = Self::resolve_path(&asr.model_path);
            if !p.exists() {
                return self
                    .fail_asr(&app, format!("找不到語音辨識模型目錄：{}", asr.model_path))
                    .await;
            }
            p
        };

        let resolved_mmproj = if asr.mmproj_path.trim().is_empty() {
            None
        } else {
            let p = Self::resolve_path(asr.mmproj_path.trim());
            if !p.exists() {
                return self
                    .fail_asr(&app, format!("找不到 ASR mmproj 檔案：{}", asr.mmproj_path))
                    .await;
            }
            Some(p)
        };

        let mut warnings = Vec::new();
        if let Some(sec_note) = security_bind_notice(&cfg, "[語音辨識] ") {
            warnings.push(sec_note);
        }
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_asr_sidecar_args(
            &engine_bind_host,
            asr,
            &resolved_model,
            resolved_mmproj.as_deref(),
        );
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Asr,
            &resolved_gufo,
            &args,
            warnings,
            asr.port,
            api_key,
        )
        .await?;

        Ok(self.get_asr_status(Some(&app)).await)
    }

    pub async fn stop_asr(&self, app: Option<&AppHandle>) -> Result<AsrServerStatus, String> {
        self.stop_role(EngineRole::Asr, app).await?;
        Ok(self.get_asr_status(app).await)
    }

    /// 啟動獨立語音合成副引擎 (Qwen3-TTS，與其他引擎並存)。
    pub async fn start_tts(
        &self,
        app: AppHandle,
        override_cfg: Option<TtsServerConfig>,
    ) -> Result<TtsServerStatus, String> {
        let _op = self.shared.op_lock_for(EngineRole::Tts).lock().await;
        self.ensure_role_not_running(EngineRole::Tts, "語音合成副引擎已在運行中")
            .await?;

        if let Some(tts_cfg) = override_cfg {
            let mut cfg_guard = self.shared.config.lock().await;
            cfg_guard.tts_server = tts_cfg;
        }
        let cfg = self.get_config().await;
        let tts = &cfg.tts_server;

        if let Some(conflict_msg) = find_sidecar_port_conflict(&cfg, EngineRole::Tts) {
            return self.fail_tts(&app, conflict_msg).await;
        }

        let api_key = cfg.api_key.trim().to_string();
        if probe_ready(&http_client(800), &cfg.host, tts.port, &api_key).await {
            let msg = format!(
                "[系統] 偵測到 Port {} 已有運行的 Gufo 語音合成副引擎，已自動接管該服務。",
                tts.port
            );
            self.adopt_running_server(app.clone(), &cfg, EngineRole::Tts, tts.port, msg)
                .await;
            return Ok(self.get_tts_status(Some(&app)).await);
        }

        if port_open(&cfg.host, tts.port, Duration::from_millis(500)).await {
            return self
                .fail_tts(
                    &app,
                    format!(
                        "語音合成 Port {} 已被佔用但尚未通過就緒檢查。請稍候再試或更換 Port。",
                        tts.port
                    ),
                )
                .await;
        }

        let resolved_gufo = Self::resolve_path(&cfg.gufo_path);
        if !resolved_gufo.exists() {
            return self
                .fail_tts(&app, format!("找不到 Gufo 主程式檔案：{}", cfg.gufo_path))
                .await;
        }

        if let Ok(info) = Self::inspect_binary(&cfg.gufo_path).await
            && !info.supports_qwen3_tts
        {
            let ver_desc = info
                .version
                .as_deref()
                .map(|v| format!("v{}", v))
                .unwrap_or_else(|| "目前版本".to_string());
            return self
                .fail_tts(
                    &app,
                    format!(
                        "目前偵測到的 Gufo ({}) 尚未內建官方 `qwen3_tts` 引擎，無法啟動語音合成副引擎。",
                        ver_desc
                    ),
                )
                .await;
        }

        let resolved_model = if is_managed_model_id(&tts.model_path) {
            PathBuf::from(tts.model_path.trim())
        } else {
            let p = Self::resolve_path(&tts.model_path);
            if !p.exists() {
                return self
                    .fail_tts(&app, format!("找不到語音合成模型目錄：{}", tts.model_path))
                    .await;
            }
            p
        };

        let resolved_mmproj = if tts.mmproj_path.trim().is_empty() {
            None
        } else {
            let p = Self::resolve_path(tts.mmproj_path.trim());
            if !p.exists() {
                return self
                    .fail_tts(&app, format!("找不到 TTS mmproj 檔案：{}", tts.mmproj_path))
                    .await;
            }
            Some(p)
        };

        let mut warnings = Vec::new();
        if let Some(sec_note) = security_bind_notice(&cfg, "[語音合成] ") {
            warnings.push(sec_note);
        }
        let engine_bind_host = engine_http_bind_host(&cfg);
        let args = build_tts_sidecar_args(
            &engine_bind_host,
            tts,
            &resolved_model,
            resolved_mmproj.as_deref(),
            Self::resolve_path,
        );
        self.spawn_managed_engine(
            &app,
            &cfg,
            EngineRole::Tts,
            &resolved_gufo,
            &args,
            warnings,
            tts.port,
            api_key,
        )
        .await?;

        Ok(self.get_tts_status(Some(&app)).await)
    }

    pub async fn stop_tts(&self, app: Option<&AppHandle>) -> Result<TtsServerStatus, String> {
        self.stop_role(EngineRole::Tts, app).await?;
        Ok(self.get_tts_status(app).await)
    }

    pub async fn stop_all(&self, app: Option<&AppHandle>) {
        let _ = tokio::join!(
            self.stop(app),
            self.stop_image(app),
            self.stop_rerank(app),
            self.stop_embedding(app),
            self.stop_asr(app),
            self.stop_tts(app),
        );
    }

    pub async fn check_health(&self) -> bool {
        let cfg = self.get_config().await;
        probe_ready(&http_client(800), &cfg.host, cfg.port, cfg.api_key.trim()).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_default_config() {
        let config = GufoServerConfig::default();
        assert_eq!(config.port, 12223);
        assert_eq!(config.host, "0.0.0.0");
        assert!(config.https_enabled);
        assert_eq!(config.https_port, 12443);
        assert_eq!(config.https_cert_path, "");
        assert_eq!(config.https_key_path, "");
        assert_eq!(config.https_sans, "");
        assert_eq!(config.context, 131072);
        assert_eq!(config.sessions, 2);
        assert_eq!(config.served_model_name, "flash-next");
        assert_eq!(config.think, "off");
        assert_eq!(config.temperature, 0.0);
        assert_eq!(config.speculative, "mtp");
        assert_eq!(config.mtp_policy, "survival");
        assert!(config.prompt_lookup);
        assert_eq!(config.api_key, "");
        assert!(config.auto_open_gui);
        assert!(!config.auto_start_server);
        assert_eq!(config.max_tokens, 32768);
        assert_eq!(config.mtp_draft_vocab, "full");
        assert!(config.cache_disk);

        // 預設路徑應為相對工作目錄，不應寫死 D:\Agents 或 D:\Models
        assert!(!config.gufo_path.starts_with(r"D:\Agents\gufo"));
        assert!(!config.model_path.starts_with(r"D:\Models\GGUF"));
    }

    #[test]
    fn test_legacy_config_json_gets_new_defaults() {
        let legacy = r#"{"gufo_path":"gufo.exe","model_path":"m.gguf","mtp_path":"","vision_path":"",
            "served_model_name":"x","host":"127.0.0.1","port":9000,"context":32768,"sessions":1,
            "max_request_bytes":1,"max_output_bytes":1,"think":"on","temperature":0.7,
            "speculative":"mtp","mtp_policy":"length","prompt_lookup":false}"#;
        let cfg: GufoServerConfig = serde_json::from_str(legacy).unwrap();
        assert_eq!(cfg.port, 9000);
        assert_eq!(cfg.think, "on");
        assert!(cfg.auto_open_gui);
        assert_eq!(cfg.max_tokens, 32768);
        assert!(cfg.cache_disk);
        assert_eq!(cfg.cache_disk_dir, "gufo-cache");
        assert!(cfg.https_enabled);
        assert_eq!(cfg.https_port, 12443);
        assert_eq!(cfg.yarn_mode, "auto");
        assert_eq!(cfg.model_family, "qwen3.8-flash-next");
        assert_eq!(cfg.reasoning_effort, "auto");
        assert_eq!(cfg.reasoning_budget, -1);
        assert_eq!(cfg.preserve_thinking, "auto");
        assert!(cfg.dspark_path.is_empty());
        assert!(cfg.extra_args.is_empty());
        assert!(cfg.model_profiles.is_empty());
    }

    #[test]
    fn test_build_args_official_gufo_cli_and_yarn() {
        let mut cfg = GufoServerConfig::default();
        cfg.api_key = "sk-gufo-secret".to_string();
        cfg.draft_tokens = 5;
        cfg.mtp_draft_vocab = "latin".to_string();
        cfg.prefill_chunk = 1024;
        cfg.cache_disk_bytes = 1 << 30;
        let args = build_args(
            &cfg,
            Path::new("model.gguf"),
            Some(SpeculativeArg::Mtp(Path::new("mtp.gguf"))),
            None,
            Some(Path::new("cache dir")),
        );
        let joined = args.join(" ");
        for expected in [
            "--host 127.0.0.1",
            "--max-tokens 32768",
            "--speculative mtp --mtp-model mtp.gguf",
            "--cache-disk cache dir",
            "--cache-disk-bytes 1073741824",
        ] {
            assert!(joined.contains(expected), "missing `{}` in `{}`", expected, joined);
        }
        for removed in [
            "--api-key",
            "--mtp-policy",
            "--mtp-draft-vocab",
            "--prompt-lookup",
            "--draft-tokens",
            "--prefill-chunk",
            "--enable-yarn",
            "--mmproj",
        ] {
            assert!(!joined.contains(removed), "unexpected `{}` in `{}`", removed, joined);
        }

        cfg.context = 409_600;
        let yarn_args = build_args(&cfg, Path::new("model.gguf"), None, None, None).join(" ");
        assert!(yarn_args.contains("--context 409600"));
        assert!(yarn_args.contains("--enable-yarn"));

        let shown = redacted_command(Path::new("gufo.exe"), &args);
        assert!(shown.contains("\"cache dir\""));
        let masked = redacted_command(
            Path::new("gufo.exe"),
            &["--api-key".to_string(), "sk-gufo-secret".to_string()],
        );
        assert!(!masked.contains("sk-gufo-secret"));
        assert!(masked.contains("--api-key ******"));
    }

    #[test]
    fn test_build_args_inkling2_dspark_yarn_off_and_extra_args() {
        let cfg = GufoServerConfig {
            served_model_name: "inkling-2-mini".to_string(),
            context: 1_048_576,
            sessions: 4,
            speculative: "dspark".to_string(),
            yarn_mode: "off".to_string(),
            extra_args: r#"--extension "D:\Models\Inkling 2\ext.dll" --log-level debug"#.to_string(),
            ..Default::default()
        };
        let args = build_args(
            &cfg,
            Path::new("Inkling-2-Mini-UD-Q4_K_XL.gguf"),
            Some(SpeculativeArg::Dspark(Path::new("Inkling-2-Mini-dspark-Q8_0.gguf"))),
            Some(Path::new("mmproj-BF16.gguf")),
            None,
        );
        let joined = args.join(" ");
        assert!(joined.contains("--served-model-name inkling-2-mini"));
        assert!(joined.contains("--context 1048576"));
        assert!(!joined.contains("--enable-yarn"));
        assert!(joined.contains("--speculative dspark --dspark-model Inkling-2-Mini-dspark-Q8_0.gguf"));
        assert!(joined.contains("--mmproj mmproj-BF16.gguf"));
        assert!(args.contains(&"--extension".to_string()));
        assert!(args.contains(&r"D:\Models\Inkling 2\ext.dll".to_string()));
        assert!(args.contains(&"--log-level".to_string()));
        assert!(args.contains(&"debug".to_string()));
    }

    #[test]
    fn test_parse_gufo_version_output_v035_and_v037_inkling2() {
        let v035 = r#"
gufo version 0.35.0 (0260e1162f8713caee4d3f4ff77e017de7165f9c)
Extension API: 0.3.20
Extension selection: lock
Built extensions:
  deepseek_v4_flash 0.1.0 (src/models/deepseek_v4_flash)
  qwen38_flash_next 0.1.0 (src/models/qwen38_flash_next)
  provider deepseek4: available
  provider flash-next-q4: available
"#;
        let info_35 = parse_gufo_version_output(v035);
        assert_eq!(info_35.version.as_deref(), Some("0.35.0"));
        assert_eq!(
            info_35.revision.as_deref(),
            Some("0260e1162f8713caee4d3f4ff77e017de7165f9c")
        );
        assert!(!info_35.supports_inkling2);
        assert!(!info_35.supports_qwen_image);
        assert!(info_35.extensions.contains(&"qwen38_flash_next".to_string()));

        let v037 = r#"
gufo version 0.37.0 (e90fbadc15ad971e8b3c069e2ab783bc33a7be9c)
Extension API: 0.3.22
Extension selection: lock
Built extensions:
  inkling2 0.1.0 (src/models/inkling2)
  qwen38_flash_next 0.1.0 (src/models/qwen38_flash_next)
  provider inkling2: available
  provider flash-next-q4: available
"#;
        let info_37 = parse_gufo_version_output(v037);
        assert_eq!(info_37.version.as_deref(), Some("0.37.0"));
        assert!(info_37.supports_inkling2);
        assert!(!info_37.supports_qwen4);
        assert!(!info_37.supports_qwen_image);
        assert!(info_37.extensions.contains(&"inkling2".to_string()));
        assert!(info_37.providers.contains(&"inkling2".to_string()));

        let v040 = r#"
gufo version 0.40.0 (37f2000f4a46aea9a63e481c1fa26c7b014d4f21)
Extension API: 0.3.67
Built extensions:
  deepseek_v4_flash 0.1.0 (src/models/deepseek_v4_flash)
  embedding_gemma2 0.1.0 (src/models/embedding_gemma2)
  inkling2 0.1.0 (src/models/inkling2)
  qwen 0.1.0 (src/models/qwen)
  qwen38_flash_next 0.1.0 (src/models/qwen38_flash_next)
  qwen3_reranker 0.1.0 (src/models/qwen3_reranker)
  qwen4_35b_a3b 0.1.0 (src/models/qwen4_35b_a3b)
  qwen_image_21 0.1.0 (src/models/qwen_image_21)
  provider deepseek4: available
  provider embeddinggemma-2: available
  provider inkling2: available
  provider qwen27-q4: available
  provider flash-next-q4: available
  provider qwen3-reranker: available
  provider qwen4-35b-a3b-q4: available
  provider qwen-image-21: available
"#;
        let info_40 = parse_gufo_version_output(v040);
        assert_eq!(info_40.version.as_deref(), Some("0.40.0"));
        assert!(info_40.supports_inkling2);
        assert!(info_40.supports_qwen4);
        assert!(info_40.supports_qwen_image);
        assert!(info_40.supports_qwen3_reranker);
        assert!(info_40.supports_embedding_gemma2);
        assert!(info_40.supports_deepseek4);
        assert!(info_40.supports_qwen27);
        assert!(info_40.extensions.contains(&"deepseek_v4_flash".to_string()));
        assert!(info_40.extensions.contains(&"embedding_gemma2".to_string()));
        assert!(info_40.extensions.contains(&"qwen".to_string()));
        assert!(info_40.extensions.contains(&"qwen4_35b_a3b".to_string()));
        assert!(info_40.extensions.contains(&"qwen_image_21".to_string()));
        assert!(info_40.extensions.contains(&"qwen3_reranker".to_string()));
        assert!(info_40.providers.contains(&"deepseek4".to_string()));
        assert!(info_40.providers.contains(&"embeddinggemma-2".to_string()));
        assert!(info_40.providers.contains(&"qwen27-q4".to_string()));
        assert!(info_40.providers.contains(&"qwen4-35b-a3b-q4".to_string()));
        assert!(info_40.providers.contains(&"qwen-image-21".to_string()));
        assert!(info_40.providers.contains(&"qwen3-reranker".to_string()));
    }

    #[test]
    fn test_version_at_least() {
        assert!(version_at_least(Some("0.40.0"), 0, 40));
        assert!(version_at_least(Some("v0.41.2"), 0, 40));
        assert!(version_at_least(Some("1.0.0"), 0, 40));
        assert!(!version_at_least(Some("0.37.0"), 0, 40));
        assert!(!version_at_least(Some("0.39.9"), 0, 40));
        assert!(!version_at_least(None, 0, 40));
        assert!(!version_at_least(Some("invalid"), 0, 40));
    }

    #[test]
    fn test_build_args_qwen4_builtin_mtp_and_no_auto_yarn() {
        let cfg = GufoServerConfig {
            model_family: "qwen4-35b-a3b".to_string(),
            served_model_name: "qwen4-35b-a3b".to_string(),
            context: 409_600,
            sessions: 2,
            think: "auto".to_string(),
            reasoning_effort: "high".to_string(),
            temperature: 0.7,
            yarn_mode: "auto".to_string(),
            speculative: "mtp".to_string(),
            ..Default::default()
        };
        let args = build_args(
            &cfg,
            Path::new("Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"),
            Some(SpeculativeArg::MtpBuiltin),
            Some(Path::new("mmproj-BF16.gguf")),
            None,
        );
        let joined = args.join(" ");
        assert!(joined.contains("--speculative mtp"));
        assert!(!joined.contains("--mtp-model"));
        assert!(!args.contains(&"--enable-yarn".to_string()));
        assert!(joined.contains("--reasoning-effort high"));
        assert!(joined.contains("--mmproj mmproj-BF16.gguf"));
    }

    #[test]
    fn test_build_args_qwen_image_and_turbo_with_loras() {
        let cfg = GufoServerConfig {
            model_family: "qwen-image-2.1".to_string(),
            served_model_name: "Qwen-Image-2.1".to_string(),
            port: 12223,
            max_request_bytes: 67_108_864,
            image_loras: "voxel=D:\\Loras\\voxel,v1.safetensors\n\nfix=D:\\Loras\\fix.safetensors\ninvalid_without_eq"
                .to_string(),
            image_lora_defaults: "voxel:0.8, fix:0.5".to_string(),
            extra_args: "--log-level debug".to_string(),
            ..Default::default()
        };
        let args = build_args(&cfg, Path::new("qwen-image-2.1"), None, None, None);
        assert_eq!(args[0], "serve");
        assert_eq!(args[1], "image");
        let joined = args.join(" ");
        assert!(joined.contains("--model qwen-image-2.1"));
        assert!(joined.contains("--served-model-name Qwen-Image-2.1"));
        assert!(joined.contains("--lora voxel=D:\\Loras\\voxel,v1.safetensors"));
        assert!(joined.contains("--lora fix=D:\\Loras\\fix.safetensors"));
        assert!(!joined.contains("invalid_without_eq"));
        assert!(joined.contains("--lora-default voxel:0.8"));
        assert!(joined.contains("--lora-default fix:0.5"));
        assert!(joined.contains("--log-level debug"));
        for forbidden in [
            "llm",
            "--sessions",
            "--context",
            "--enable-yarn",
            "--max-output-bytes",
            "--think",
            "--reasoning-effort",
            "--reasoning-budget",
            "--preserve-thinking",
            "--temperature",
            "--max-tokens",
            "--speculative",
            "--cache-disk",
            "--mmproj",
        ] {
            assert!(!args.contains(&forbidden.to_string()), "unexpected LLM arg `{}` in `{}`", forbidden, joined);
        }

        let turbo_cfg = GufoServerConfig {
            model_family: "qwen-image-2.1-turbo".to_string(),
            served_model_name: "Qwen-Image-2.1-Turbo".to_string(),
            ..Default::default()
        };
        let turbo_args = build_args(&turbo_cfg, Path::new("qwen-image-2.1-turbo"), None, None, None);
        assert_eq!(turbo_args[0], "serve");
        assert_eq!(turbo_args[1], "image");
        assert!(turbo_args.contains(&"qwen-image-2.1-turbo".to_string()));
        assert!(turbo_args.contains(&"Qwen-Image-2.1-Turbo".to_string()));
    }

    #[test]
    fn test_is_managed_model_id() {
        assert!(is_managed_model_id("inkling-2-mini"));
        assert!(is_managed_model_id("  qwen3.8-flash-next "));
        assert!(is_managed_model_id("qwen-image-2.1"));
        assert!(is_managed_model_id("qwen-image-2.1-turbo"));
        assert!(!is_managed_model_id(""));
        assert!(!is_managed_model_id(r"D:\Models\Inkling-2-Mini-UD-Q4_K_XL.gguf"));
        assert!(!is_managed_model_id("models/inkling-2-mini"));
        assert!(!is_managed_model_id("Inkling-2-Mini-UD-Q4_K_XL.gguf"));
    }

    #[test]
    fn test_build_args_inkling2_official_reasoning_and_no_auto_yarn() {
        // Inkling 2 Mini 原生 1M 上下文，yarn_mode="auto" 時不應附加 --enable-yarn
        let cfg = GufoServerConfig {
            model_family: "inkling-2-mini".to_string(),
            served_model_name: "inkling-2-mini".to_string(),
            context: 1_048_576,
            think: "auto".to_string(),
            reasoning_effort: "medium".to_string(),
            reasoning_budget: 2048,
            preserve_thinking: "on".to_string(),
            temperature: 1.0,
            yarn_mode: "auto".to_string(),
            speculative: "off".to_string(),
            ..Default::default()
        };
        let args = build_args(&cfg, Path::new("inkling-2-mini"), None, None, None);
        let joined = args.join(" ");
        assert!(!args.contains(&"--enable-yarn".to_string()));
        assert!(joined.contains("--model inkling-2-mini"));
        assert!(joined.contains("--context 1048576"));
        assert!(joined.contains("--reasoning-effort medium"));
        assert!(joined.contains("--reasoning-budget 2048"));
        assert!(joined.contains("--preserve-thinking on"));
        assert!(joined.contains("--temperature 1"));

        // context=0 應省略 --context；think="off" 時不應同時傳 --reasoning-effort
        let cfg_off = GufoServerConfig {
            model_family: "inkling-2-mini".to_string(),
            context: 0,
            think: "off".to_string(),
            reasoning_effort: "high".to_string(),
            reasoning_budget: -1,
            preserve_thinking: "auto".to_string(),
            ..Default::default()
        };
        let off_args = build_args(&cfg_off, Path::new("m.gguf"), None, None, None);
        assert!(!off_args.contains(&"--context".to_string()));
        assert!(!off_args.contains(&"--reasoning-effort".to_string()));
        assert!(!off_args.contains(&"--reasoning-budget".to_string()));
        assert!(!off_args.contains(&"--preserve-thinking".to_string()));
    }

    #[test]
    fn test_yarn_mode_auto_on_off() {
        let auto_low = GufoServerConfig {
            context: 131_072,
            yarn_mode: "auto".to_string(),
            ..Default::default()
        };
        assert!(!build_args(&auto_low, Path::new("m.gguf"), None, None, None)
            .contains(&"--enable-yarn".to_string()));

        let force_on = GufoServerConfig {
            context: 65_536,
            yarn_mode: "on".to_string(),
            ..Default::default()
        };
        assert!(build_args(&force_on, Path::new("m.gguf"), None, None, None)
            .contains(&"--enable-yarn".to_string()));

        let force_off = GufoServerConfig {
            context: 1_048_576,
            yarn_mode: "off".to_string(),
            ..Default::default()
        };
        assert!(!build_args(&force_off, Path::new("m.gguf"), None, None, None)
            .contains(&"--enable-yarn".to_string()));
    }

    #[test]
    fn test_split_cli_args_windows_paths_and_quotes() {
        let parsed = split_cli_args(
            r#"--flag-a "C:\Program Files\Gufo\ext.dll" --flag-b 'single quoted' --plain=123"#,
        );
        assert_eq!(
            parsed,
            vec![
                "--flag-a",
                r"C:\Program Files\Gufo\ext.dll",
                "--flag-b",
                "single quoted",
                "--plain=123",
            ]
        );
    }

    #[test]
    fn test_build_args_omits_unset_options() {
        let mut cfg = GufoServerConfig::default();
        cfg.max_tokens = 0;
        let args = build_args(&cfg, Path::new("model.gguf"), None, None, None).join(" ");
        for absent in [
            "--api-key",
            "--max-tokens",
            "--speculative",
            "--draft-tokens",
            "--mtp-draft-vocab",
            "--prefill-chunk",
            "--cache-disk",
            "--enable-yarn",
        ] {
            assert!(!args.contains(absent), "unexpected `{}` in `{}`", absent, args);
        }
    }

    #[test]
    fn test_listening_detection_ignores_errors() {
        assert!(is_listening_line("2026-01-01 00:00:00 [INFO] [http] event=listening address=127.0.0.1:12223"));
        assert!(!is_listening_line("[ERROR] [http] Error starting HTTP server: address in use"));
        assert!(!is_listening_line("serving model flash-next"));
    }

    #[tokio::test]
    async fn test_manager_initial_status() {
        let manager = GufoManager::new();
        let status = manager.get_status(None).await;
        assert_eq!(status.state, ServerStateEnum::Stopped);
        assert_eq!(status.host, "0.0.0.0");
        assert_eq!(status.port, 12223);
        assert_eq!(status.pid, None);
        assert_eq!(status.endpoint, "http://127.0.0.1:12223/v1");
        assert!(status.https_enabled);
        assert_eq!(status.https_port, 12443);
        assert!(!status.https_running);
        assert_eq!(status.https_endpoint.as_deref(), Some("https://127.0.0.1:12443/v1"));

        // 未啟動也未接管時，stop 不應終止任何程序，也不會死鎖
        let stop_status = manager.stop(None).await.unwrap();
        assert_eq!(stop_status.state, ServerStateEnum::Stopped);
    }

    async fn spawn_exiting_child() -> Child {
        #[cfg(target_os = "windows")]
        let child = Command::new("cmd").args(["/C", "exit 0"]).spawn().unwrap();
        #[cfg(not(target_os = "windows"))]
        let child = Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap();
        child
    }

    #[tokio::test]
    async fn test_unexpected_process_exit_resets_status() {
        let manager = GufoManager::new();
        {
            let mut rt = manager.shared.primary.runtime.lock().await;
            rt.child = Some(spawn_exiting_child().await);
            rt.state = ServerStateEnum::Running;
            rt.start_time = Some(Instant::now());
        }
        tokio::time::sleep(Duration::from_millis(300)).await;

        let status = manager.get_status(None).await;
        assert_eq!(status.state, ServerStateEnum::Stopped);
        assert_eq!(status.pid, None);
        assert_eq!(status.uptime_secs, 0);
    }

    #[tokio::test]
    async fn test_exit_during_startup_reports_error() {
        let manager = GufoManager::new();
        {
            let mut rt = manager.shared.primary.runtime.lock().await;
            rt.child = Some(spawn_exiting_child().await);
            rt.state = ServerStateEnum::Starting;
        }
        tokio::time::sleep(Duration::from_millis(300)).await;

        let status = manager.get_status(None).await;
        assert_eq!(status.state, ServerStateEnum::Error);
        assert!(status.error_message.is_some());
    }

    #[tokio::test]
    async fn test_resolve_relative_path() {
        let p = GufoManager::resolve_path("Cargo.toml");
        assert!(p.ends_with("Cargo.toml"));
    }

    #[test]
    fn test_parse_metrics_log_line() {
        let sample = "2026-10-24 14:00:00 [INFO] [http] request=r2 event=completed method=POST path=/v1/chat/completions status=200 duration_ms=4520.5 outcome=completed prompt_tokens=512 prefill_tokens=512 generated_tokens=159 finish=stop cache=miss cached_tokens=0 queue_ms=0.1 ttft_ms=12.5 prefill_tps=1240.5 decode_tps=31.8 batch_width=1 draft_accepted=85 draft_proposed=100 acceptance_pct=85.0";
        let parsed = InferenceMetrics::parse_log_line(sample).expect("Should parse successfully");
        assert_eq!(parsed.request_id, "r2");
        assert_eq!(parsed.method, "POST");
        assert_eq!(parsed.path, "/v1/chat/completions");
        assert_eq!(parsed.status, 200);
        assert_eq!(parsed.prompt_tokens, 512);
        assert_eq!(parsed.prefill_tokens, 512);
        assert_eq!(parsed.generated_tokens, 159);
        assert_eq!(parsed.outcome, "completed");
        assert_eq!(parsed.finish, "stop");
        assert_eq!(parsed.cache, "miss");
        assert_eq!(parsed.cached_tokens, 0);
        assert!((parsed.cache_hit_pct - 0.0).abs() < 0.01);
        assert!((parsed.prefill_tps - 1240.5).abs() < 0.01);
        assert!((parsed.decode_tps - 31.8).abs() < 0.01);
        assert!((parsed.ttft_ms - 12.5).abs() < 0.01);
        assert_eq!(parsed.draft_accepted, 85);
        assert_eq!(parsed.draft_proposed, 100);
        assert_eq!(parsed.acceptance_pct, Some(85.0));
    }

    #[test]
    fn test_parse_metrics_cache_hit_and_miss_diagnostics() {
        let memory_hit = "2026-11-19 22:00:00 [INFO] [http] request=r8 event=completed method=POST path=/v1/chat/completions status=200 duration_ms=1800.0 outcome=completed prompt_tokens=20000 prefill_tokens=800 generated_tokens=120 finish=stop cache=memory cached_tokens=19200 cache_restore_ms=14.2 queue_ms=0.1 ttft_ms=650.0 prefill_tps=1280.0 decode_tps=42.5 batch_width=1 draft_accepted=60 draft_proposed=80 acceptance_pct=75.0 lookup_accepted=12 lookup_proposed=16";
        let parsed = InferenceMetrics::parse_log_line(memory_hit).expect("memory hit metrics");
        assert_eq!(parsed.cache, "memory");
        assert_eq!(parsed.cached_tokens, 19200);
        assert_eq!(parsed.prefill_tokens, 800);
        assert!((parsed.cache_hit_pct - 96.0).abs() < 0.01);
        assert!((parsed.cache_restore_ms - 14.2).abs() < 0.01);
        assert_eq!(parsed.lookup_accepted, 12);
        assert_eq!(parsed.lookup_proposed, 16);
        assert_eq!(parsed.cache_miss_reason, None);

        let disk_hit = "2026-11-19 22:01:00 [INFO] [http] request=r9 event=completed method=POST path=/v1/responses status=200 duration_ms=2100.0 outcome=completed prompt_tokens=10000 prefill_tokens=0 generated_tokens=50 finish=length cache=disk cached_tokens=10000 cache_restore_ms=85.5 queue_ms=0.2 ttft_ms=90.0 prefill_tps=0.0 decode_tps=40.0 batch_width=1 draft_accepted=0 draft_proposed=0";
        let parsed_disk = InferenceMetrics::parse_log_line(disk_hit).expect("disk hit metrics");
        assert_eq!(parsed_disk.cache, "disk");
        assert_eq!(parsed_disk.finish, "length");
        assert_eq!(parsed_disk.cached_tokens, 10000);
        assert_eq!(parsed_disk.prefill_tokens, 0);
        assert!((parsed_disk.cache_hit_pct - 100.0).abs() < 0.01);
        assert!((parsed_disk.cache_restore_ms - 85.5).abs() < 0.01);

        let prefix_miss = "2026-11-19 22:02:00 [INFO] [http] request=r10 event=completed method=POST path=/v1/chat/completions status=200 duration_ms=9200.0 outcome=completed prompt_tokens=18000 prefill_tokens=18000 generated_tokens=90 finish=stop cache=miss cached_tokens=0 cache_restore_ms=0.0 queue_ms=0.1 ttft_ms=8100.0 prefill_tps=2200.0 decode_tps=38.0 batch_width=1 draft_accepted=40 draft_proposed=60 cache_miss_reason=prefix_changed common_prefix_tokens=420 nearest_checkpoint_tokens=15000";
        let parsed_miss = InferenceMetrics::parse_log_line(prefix_miss).expect("prefix miss metrics");
        assert_eq!(parsed_miss.cache, "miss");
        assert_eq!(parsed_miss.cached_tokens, 0);
        assert!((parsed_miss.cache_hit_pct - 0.0).abs() < 0.01);
        assert_eq!(parsed_miss.cache_miss_reason.as_deref(), Some("prefix_changed"));
        assert_eq!(parsed_miss.common_prefix_tokens, Some(420));
        assert_eq!(parsed_miss.nearest_checkpoint_tokens, Some(15000));
    }

    #[test]
    fn test_parse_active_and_completed_request_lines() {
        let received = "2026-11-19 22:05:00 [INFO] [http] request=r15 event=received method=POST path=/v1/chat/completions body_bytes=84320";
        let active = ActiveInferenceRequest::parse_received_line(received).expect("should parse received POST");
        assert_eq!(active.request_id, "r15");
        assert_eq!(active.method, "POST");
        assert_eq!(active.path, "/v1/chat/completions");
        assert_eq!(active.body_bytes, 84320);

        let get_models = "2026-11-19 22:05:00 [INFO] [http] request=r16 event=received method=GET path=/v1/models body_bytes=0";
        assert!(ActiveInferenceRequest::parse_received_line(get_models).is_none());

        let completed = "2026-11-19 22:05:03 [WARN] [http] request=r15 event=completed method=POST path=/v1/chat/completions status=400 duration_ms=1.2 outcome=completed error_code=invalid_messages";
        assert_eq!(parse_completed_request_id(completed).as_deref(), Some("r15"));

        let img_gen = "2026-12-01 10:00:00 [INFO] [http] request=r17 event=received method=POST path=/v1/images/generations body_bytes=240";
        assert_eq!(
            ActiveInferenceRequest::parse_received_line(img_gen).map(|r| r.path),
            Some("/v1/images/generations".to_string())
        );

        let img_edit = "2026-12-01 10:01:00 [INFO] [http] request=r18 event=received method=POST path=/v1/images/edits body_bytes=1048576";
        assert_eq!(
            ActiveInferenceRequest::parse_received_line(img_edit).map(|r| r.path),
            Some("/v1/images/edits".to_string())
        );

        let rerank_req = "2026-12-13 10:00:00 [INFO] [http] request=r19 event=received method=POST path=/v1/rerank body_bytes=512";
        assert_eq!(
            ActiveInferenceRequest::parse_received_line(rerank_req).map(|r| r.path),
            Some("/v1/rerank".to_string())
        );
    }

    #[test]
    fn test_build_image_sidecar_args_with_loras() {
        let img_cfg = ImageServerConfig {
            auto_start: true,
            model_family: "qwen-image-2.1-turbo".to_string(),
            model_path: r"D:\Models\Diffusers\Qwen-Image-2.1-Turbo".to_string(),
            served_model_name: "Qwen-Image-2.1-Turbo".to_string(),
            port: 12225,
            max_request_bytes: 67_108_864,
            loras: "style=D:\\Loras\\style.safetensors".to_string(),
            lora_defaults: "style:0.8".to_string(),
            extra_args: "--log-level debug".to_string(),
        };
        let args = build_image_sidecar_args("0.0.0.0", &img_cfg, Path::new(r"D:\Models\Diffusers\Qwen-Image-2.1-Turbo"));
        assert_eq!(args[0], "serve");
        assert_eq!(args[1], "image");
        let joined = args.join(" ");
        assert!(joined.contains("--port 12225"));
        assert!(joined.contains("--served-model-name Qwen-Image-2.1-Turbo"));
        assert!(joined.contains("--lora style=D:\\Loras\\style.safetensors"));
        assert!(joined.contains("--lora-default style:0.8"));
        assert!(joined.contains("--log-level debug"));
    }

    #[test]
    fn test_image_server_default_config_and_legacy_deser() {
        let cfg: GufoServerConfig = serde_json::from_str(r#"{"port":12223}"#).unwrap();
        assert_eq!(cfg.image_server.port, 12225);
        assert_eq!(cfg.image_server.model_family, "qwen-image-2.1-turbo");
        assert_eq!(cfg.image_server.served_model_name, "Qwen-Image-2.1-Turbo");
        assert!(!cfg.image_server.auto_start);
    }

    #[tokio::test]
    async fn test_manager_initial_image_status() {
        let manager = GufoManager::new();
        let img_status = manager.get_image_status(None).await;
        assert_eq!(img_status.state, ServerStateEnum::Stopped);
        assert_eq!(img_status.port, 12225);
        assert_eq!(img_status.endpoint, "http://127.0.0.1:12225/v1");
        assert_eq!(img_status.https_endpoint.as_deref(), Some("https://127.0.0.1:12443/v1"));
        let stopped = manager.stop_image(None).await.unwrap();
        assert_eq!(stopped.state, ServerStateEnum::Stopped);
    }

    #[test]
    fn test_build_rerank_sidecar_args() {
        let rr_cfg = RerankServerConfig {
            auto_start: true,
            model_path: "qwen3-reranker-0.6b".to_string(),
            served_model_name: "Qwen3-Reranker-0.6B".to_string(),
            port: 12226,
            max_request_bytes: 16_777_216,
            extra_args: "--log-level debug".to_string(),
        };
        let args = build_rerank_sidecar_args("0.0.0.0", &rr_cfg, Path::new("qwen3-reranker-0.6b"));
        assert_eq!(args[0], "serve");
        assert_eq!(args[1], "rerank");
        let joined = args.join(" ");
        assert!(joined.contains("--host 0.0.0.0"));
        assert!(joined.contains("--port 12226"));
        assert!(joined.contains("--max-request-bytes 16777216"));
        assert!(joined.contains("--model qwen3-reranker-0.6b"));
        assert!(joined.contains("--served-model-name Qwen3-Reranker-0.6B"));
        assert!(joined.contains("--log-level debug"));
        assert!(!args.contains(&"--sessions".to_string()));
    }

    #[test]
    fn test_rerank_server_default_config_and_legacy_deser() {
        let cfg: GufoServerConfig = serde_json::from_str(r#"{"port":12223}"#).unwrap();
        assert_eq!(cfg.rerank_server.port, 12226);
        assert_eq!(cfg.rerank_server.model_path, "qwen3-reranker-0.6b");
        assert_eq!(cfg.rerank_server.served_model_name, "Qwen3-Reranker-0.6B");
        assert_eq!(cfg.rerank_server.max_request_bytes, 16_777_216);
        assert!(!cfg.rerank_server.auto_start);
    }

    #[tokio::test]
    async fn test_manager_initial_rerank_status() {
        let manager = GufoManager::new();
        let rr_status = manager.get_rerank_status(None).await;
        assert_eq!(rr_status.state, ServerStateEnum::Stopped);
        assert_eq!(rr_status.port, 12226);
        assert_eq!(rr_status.endpoint, "http://127.0.0.1:12226/v1");
        assert_eq!(rr_status.https_endpoint.as_deref(), Some("https://127.0.0.1:12443/v1"));
        let stopped = manager.stop_rerank(None).await.unwrap();
        assert_eq!(stopped.state, ServerStateEnum::Stopped);
    }

    #[test]
    fn test_build_embedding_sidecar_args() {
        let emb_cfg = EmbeddingServerConfig {
            auto_start: true,
            model_path: "embeddinggemma-2".to_string(),
            served_model_name: "EmbeddingGemma-2".to_string(),
            port: 12224,
            max_request_bytes: 16_777_216,
            default_prompt_name: "Retrieval-document".to_string(),
            npu: true,
            extra_args: "--log-level debug".to_string(),
        };
        let args = build_embedding_sidecar_args("0.0.0.0", &emb_cfg, Path::new("embeddinggemma-2"));
        assert_eq!(args[0], "serve");
        assert_eq!(args[1], "embedding");
        let joined = args.join(" ");
        assert!(joined.contains("--host 0.0.0.0"));
        assert!(joined.contains("--port 12224"));
        assert!(joined.contains("--max-request-bytes 16777216"));
        assert!(joined.contains("--model embeddinggemma-2"));
        assert!(joined.contains("--served-model-name EmbeddingGemma-2"));
        assert!(joined.contains("--default-prompt-name Retrieval-document"));
        assert!(args.contains(&"--npu".to_string()));
        assert!(joined.contains("--log-level debug"));
        assert!(!args.contains(&"--sessions".to_string()));

        let minimal_cfg = EmbeddingServerConfig::default();
        let minimal_args = build_embedding_sidecar_args("127.0.0.1", &minimal_cfg, Path::new("embeddinggemma-2"));
        assert!(!minimal_args.contains(&"--default-prompt-name".to_string()));
        assert!(!minimal_args.contains(&"--npu".to_string()));
    }

    #[test]
    fn test_embedding_server_default_config_and_legacy_deser() {
        let cfg: GufoServerConfig = serde_json::from_str(r#"{"port":12223}"#).unwrap();
        assert_eq!(cfg.embedding_server.port, 12224);
        assert_eq!(cfg.embedding_server.model_path, "embeddinggemma-2");
        assert_eq!(cfg.embedding_server.served_model_name, "EmbeddingGemma-2");
        assert_eq!(cfg.embedding_server.max_request_bytes, 16_777_216);
        assert_eq!(cfg.embedding_server.default_prompt_name, "");
        assert!(!cfg.embedding_server.npu);
        assert!(!cfg.embedding_server.auto_start);
    }

    #[tokio::test]
    async fn test_manager_initial_embedding_status() {
        let manager = GufoManager::new();
        let emb_status = manager.get_embedding_status(None).await;
        assert_eq!(emb_status.state, ServerStateEnum::Stopped);
        assert_eq!(emb_status.port, 12224);
        assert_eq!(emb_status.endpoint, "http://127.0.0.1:12224/v1");
        assert_eq!(emb_status.https_endpoint.as_deref(), Some("https://127.0.0.1:12443/v1"));
        let stopped = manager.stop_embedding(None).await.unwrap();
        assert_eq!(stopped.state, ServerStateEnum::Stopped);
    }

    #[test]
    fn test_engine_http_bind_host_locks_loopback_when_api_key_and_https_enabled() {
        let mut cfg = GufoServerConfig::default();
        assert_eq!(engine_http_bind_host(&cfg), "0.0.0.0");

        cfg.api_key = "sk-test-key".to_string();
        cfg.https_enabled = true;
        cfg.host = "0.0.0.0".to_string();
        assert_eq!(engine_http_bind_host(&cfg), "127.0.0.1");

        cfg.host = "::".to_string();
        assert_eq!(engine_http_bind_host(&cfg), "::1");

        cfg.https_enabled = false;
        cfg.host = "0.0.0.0".to_string();
        assert_eq!(engine_http_bind_host(&cfg), "0.0.0.0");

        cfg.https_enabled = true;
        cfg.host = "192.168.1.50".to_string();
        assert_eq!(engine_http_bind_host(&cfg), "192.168.1.50");
    }

    #[test]
    fn test_build_args_dflash2_file_and_builtin() {
        let qwen27 = GufoServerConfig {
            model_family: "qwen3.8-27b".to_string(),
            served_model_name: "qwen3.8-27b".to_string(),
            context: 409_600,
            yarn_mode: "auto".to_string(),
            speculative: "dflash2".to_string(),
            ..Default::default()
        };
        let file_args = build_args(
            &qwen27,
            Path::new(r"D:\Models\Qwen3.8-27B.gguf"),
            Some(SpeculativeArg::Dflash2(Path::new(r"D:\Models\dflash2.gguf"))),
            None,
            None,
        );
        let file_joined = file_args.join(" ");
        assert!(file_joined.contains(r"--speculative dflash2 --dflash-model D:\Models\dflash2.gguf"));
        assert!(!file_args.contains(&"--enable-yarn".to_string()));

        let builtin_args = build_args(
            &qwen27,
            Path::new("qwen27-q4"),
            Some(SpeculativeArg::Dflash2Builtin),
            None,
            None,
        );
        let builtin_joined = builtin_args.join(" ");
        assert!(builtin_joined.contains("--speculative dflash2"));
        assert!(!builtin_args.contains(&"--dflash-model".to_string()));

        let ds = GufoServerConfig {
            model_family: "deepseek-v4-flash".to_string(),
            served_model_name: "deepseek4".to_string(),
            context: 409_600,
            yarn_mode: "auto".to_string(),
            speculative: "dspark".to_string(),
            ..Default::default()
        };
        let ds_args = build_args(
            &ds,
            Path::new("deepseek4"),
            Some(SpeculativeArg::DsparkBuiltin),
            None,
            None,
        );
        let ds_joined = ds_args.join(" ");
        assert!(ds_joined.contains("--speculative dspark"));
        assert!(!ds_args.contains(&"--dspark-model".to_string()));
        assert!(!ds_args.contains(&"--enable-yarn".to_string()));
    }

    #[test]
    fn test_parse_gufo_diagnose_gpu_info() {
        let halo_json = r#"info: probing...
{"inventory":{"gpu":{"name":"AMD Radeon(TM) 8060S Graphics","architecture":"gfx1151"}}}"#;
        assert_eq!(
            parse_gufo_diagnose_gpu_info(halo_json),
            (
                Some("gfx1151".to_string()),
                Some("AMD Radeon(TM) 8060S Graphics".to_string()),
                Some("AMD Strix Halo (gfx1151)".to_string())
            )
        );

        let point_json = r#"{"fingerprint":{"canonical":{"gpuArchitecture":"gfx1150","gpuName":"AMD Radeon 890M"}}}"#;
        assert_eq!(
            parse_gufo_diagnose_gpu_info(point_json),
            (
                Some("gfx1150".to_string()),
                Some("AMD Radeon 890M".to_string()),
                Some("AMD Strix Point (gfx1150)".to_string())
            )
        );

        let other_json = r#"{"checks":[{"details":{"architecture":"gfx1100","name":"AMD Radeon RX 7900 XTX"}}]}"#;
        assert_eq!(
            parse_gufo_diagnose_gpu_info(other_json),
            (
                Some("gfx1100".to_string()),
                Some("AMD Radeon RX 7900 XTX".to_string()),
                Some("AMD Radeon RX 7900 XTX (gfx1100)".to_string())
            )
        );

        assert_eq!(parse_gufo_diagnose_gpu_info("not json"), (None, None, None));
    }

    #[tokio::test]
    #[ignore]
    async fn smoke_live_inspect_gufo_binary_detects_gpu_and_extensions() {
        let bin = std::env::var("GUFO_BIN")
            .unwrap_or_else(|_| r"D:\Agents\gufo-v0.40.0\gufo.exe".to_string());
        let info = GufoManager::inspect_binary(&bin)
            .await
            .expect("inspect_binary should succeed");
        assert!(info.supports_deepseek4, "supports_deepseek4");
        assert!(info.supports_qwen27, "supports_qwen27");
        assert!(info.supports_embedding_gemma2, "supports_embedding_gemma2");
        assert!(info.gpu_arch.is_some(), "gpu_arch should be detected");
        assert!(info.gpu_family_label.is_some(), "gpu_family_label should be set");
    }

    #[test]
    fn test_build_asr_sidecar_args() {
        let cfg = AsrServerConfig {
            auto_start: false,
            model_path: "qwen3-asr".to_string(),
            mmproj_path: "".to_string(),
            served_model_name: "Qwen3-ASR-1.7B".to_string(),
            port: 12227,
            context: 1024,
            max_request_bytes: 67_108_864,
            npu: true,
            extra_args: "--log-level debug".to_string(),
        };
        let args = build_asr_sidecar_args("127.0.0.1", &cfg, Path::new("qwen3-asr"), None);
        let joined = args.join(" ");
        assert!(joined.starts_with("serve asr --host 127.0.0.1 --port 12227"));
        assert!(joined.contains("--model qwen3-asr --served-model-name Qwen3-ASR-1.7B"));
        assert!(joined.contains("--context 1024"));
        assert!(joined.contains("--npu"));
        assert!(joined.contains("--log-level debug"));
    }

    #[test]
    fn test_build_tts_sidecar_args_with_voices() {
        let cfg = TtsServerConfig {
            auto_start: false,
            model_path: "qwen3-tts".to_string(),
            mmproj_path: "".to_string(),
            served_model_name: "Qwen3-TTS-1.7B".to_string(),
            port: 12228,
            context: 4096,
            max_request_bytes: 16_777_216,
            default_voice: "narrator".to_string(),
            voices: "# comment\nnarrator=voices/narrator.wav\nassistant = voices/assistant.wav".to_string(),
            voice_langs: "narrator=zh".to_string(),
            voice_texts: "narrator=你好世界".to_string(),
            npu: true,
            extra_args: "".to_string(),
        };
        let args = build_tts_sidecar_args(
            "0.0.0.0",
            &cfg,
            Path::new("qwen3-tts"),
            None,
            |rel| PathBuf::from(r"D:\Voices").join(rel),
        );
        let joined = args.join(" ");
        assert!(joined.starts_with("serve tts --host 0.0.0.0 --port 12228"));
        assert!(joined.contains("--context 4096"));
        assert!(joined.contains(r"--voice narrator=D:\Voices\voices/narrator.wav"));
        assert!(joined.contains(r"--voice assistant=D:\Voices\voices/assistant.wav"));
        assert!(joined.contains("--voice-lang narrator=zh"));
        assert!(joined.contains("--voice-text narrator=你好世界"));
        assert!(joined.contains("--npu"));
    }

    #[test]
    fn test_audio_server_default_config_and_legacy_deser() {
        let cfg: GufoServerConfig = serde_json::from_str("{}").expect("legacy empty json");
        assert_eq!(cfg.asr_server.port, 12227);
        assert_eq!(cfg.asr_server.model_path, "qwen3-asr");
        assert_eq!(cfg.asr_server.served_model_name, "Qwen3-ASR-1.7B");
        assert_eq!(cfg.asr_server.context, 1024);
        assert!(!cfg.asr_server.npu);
        assert_eq!(cfg.tts_server.port, 12228);
        assert_eq!(cfg.tts_server.model_path, "qwen3-tts");
        assert_eq!(cfg.tts_server.served_model_name, "Qwen3-TTS-1.7B");
        assert_eq!(cfg.tts_server.context, 4096);
        assert!(!cfg.tts_server.npu);
        assert!(find_sidecar_port_conflict(&cfg, EngineRole::Asr).is_none());
        assert!(find_sidecar_port_conflict(&cfg, EngineRole::Tts).is_none());
    }

    #[tokio::test]
    async fn test_manager_initial_asr_and_tts_status() {
        let manager = GufoManager::new();
        let asr_status = manager.get_asr_status(None).await;
        assert_eq!(asr_status.state, ServerStateEnum::Stopped);
        assert_eq!(asr_status.port, 12227);
        assert_eq!(asr_status.endpoint, "http://127.0.0.1:12227/v1");
        let tts_status = manager.get_tts_status(None).await;
        assert_eq!(tts_status.state, ServerStateEnum::Stopped);
        assert_eq!(tts_status.port, 12228);
        assert_eq!(tts_status.endpoint, "http://127.0.0.1:12228/v1");
        assert_eq!(manager.stop_asr(None).await.unwrap().state, ServerStateEnum::Stopped);
        assert_eq!(manager.stop_tts(None).await.unwrap().state, ServerStateEnum::Stopped);
    }
}
