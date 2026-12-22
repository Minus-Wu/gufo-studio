use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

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

/// 可儲存的生圖模型設定檔項目（支援 Qwen-Image / FLUX Klein / Krea 2 / 自訂 safetensors 模型一鍵切換）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ImageModelProfile {
    pub id: String,
    pub name: String,
    pub model_family: String,
    pub model_path: String,
    pub served_model_name: String,
    /// 預設去噪步數 (0 = 沿用模型預設，2..=100 傳遞 `--steps-default`)
    pub steps_default: u32,
    pub loras: String,
    pub lora_defaults: String,
    pub extra_args: String,
}

impl Default for ImageModelProfile {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            model_family: "qwen-image-2.1-turbo".to_string(),
            model_path: String::new(),
            served_model_name: "Qwen-Image-2.1-Turbo".to_string(),
            steps_default: 0,
            loras: String::new(),
            lora_defaults: String::new(),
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
    /// 預設去噪步數 (`--steps-default`)；0 = 沿用模型預設，有效範圍 2..=100
    pub steps_default: u32,
    pub loras: String,
    pub lora_defaults: String,
    pub extra_args: String,
    /// 已儲存的多組生圖模型設定檔清單
    pub profiles: Vec<ImageModelProfile>,
    /// 目前套用的生圖設定檔 ID
    pub active_profile_id: String,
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
            steps_default: 0,
            loras: String::new(),
            lora_defaults: String::new(),
            extra_args: String::new(),
            profiles: Vec::new(),
            active_profile_id: String::new(),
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

/// 獨立音樂生成副引擎 (`gufo serve audio-generation`, YuE2 3B) 設定。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct MusicServerConfig {
    pub auto_start: bool,
    pub model_path: String,
    /// 選填：覆寫預設音訊解碼器目錄 (`--vae-model`)；留空時由 Gufo 自動尋找 `vae/` 或相鄰 `YuE2-Vae`
    pub vae_path: String,
    pub served_model_name: String,
    pub port: u16,
    pub max_request_bytes: u64,
    /// 實驗性媒體工作伺服器 job 儲存目錄 (`--root`)；不同伺服器不可共用同一目錄
    pub job_root: String,
    /// 完成後 job 檔案保留秒數 (`--ttl`，1..=31536000)
    pub job_ttl_secs: u64,
    pub extra_args: String,
}

impl Default for MusicServerConfig {
    fn default() -> Self {
        Self {
            auto_start: false,
            model_path: "yue2-3b".to_string(),
            vae_path: String::new(),
            served_model_name: "yue2-3b".to_string(),
            port: 12229,
            max_request_bytes: 16_777_216,
            job_root: "gufo-media-jobs".to_string(),
            job_ttl_secs: 3600,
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
    /// 獨立音樂生成副引擎設定 (YuE2 3B)
    pub music_server: MusicServerConfig,
    /// 副引擎閒置自動卸載時間 (分鐘；0 = 停用，永不自動卸載；主引擎不受影響)
    pub sidecar_idle_unload_minutes: u32,
    /// 當請求命中已停止或待命的副引擎時，是否自動按需喚醒並等待就緒
    pub sidecar_on_demand_wake: bool,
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
            music_server: MusicServerConfig::default(),
            sidecar_idle_unload_minutes: 0,
            sidecar_on_demand_wake: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ConfigResetResult {
    pub config: GufoServerConfig,
    /// 原設定的備份檔名；原本沒有設定檔時為 `None`。
    pub backup_name: Option<String>,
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
    pub(super) fn as_str(&self) -> &'static str {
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
    #[serde(default)]
    pub idle_secs: u64,
    #[serde(default)]
    pub idle_unloaded: bool,
    #[serde(default)]
    pub in_flight_requests: usize,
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
    #[serde(default)]
    pub idle_secs: u64,
    #[serde(default)]
    pub idle_unloaded: bool,
    #[serde(default)]
    pub in_flight_requests: usize,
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
    #[serde(default)]
    pub idle_secs: u64,
    #[serde(default)]
    pub idle_unloaded: bool,
    #[serde(default)]
    pub in_flight_requests: usize,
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
    #[serde(default)]
    pub idle_secs: u64,
    #[serde(default)]
    pub idle_unloaded: bool,
    #[serde(default)]
    pub in_flight_requests: usize,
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
    #[serde(default)]
    pub idle_secs: u64,
    #[serde(default)]
    pub idle_unloaded: bool,
    #[serde(default)]
    pub in_flight_requests: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MusicServerStatus {
    pub state: ServerStateEnum,
    pub pid: Option<u32>,
    pub port: u16,
    pub host: String,
    pub served_model_name: String,
    pub endpoint: String,
    pub https_endpoint: Option<String>,
    pub uptime_secs: u64,
    pub error_message: Option<String>,
    #[serde(default)]
    pub idle_secs: u64,
    #[serde(default)]
    pub idle_unloaded: bool,
    #[serde(default)]
    pub in_flight_requests: usize,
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
    pub supports_flux_klein: bool,
    pub supports_krea2: bool,
    pub supports_qwen3_reranker: bool,
    pub supports_embedding_gemma2: bool,
    pub supports_qwen3_asr: bool,
    pub supports_qwen3_tts: bool,
    pub supports_yue2: bool,
    pub supports_deepseek4: bool,
    pub supports_qwen27: bool,
    pub gpu_arch: Option<String>,
    pub gpu_name: Option<String>,
    pub gpu_family_label: Option<String>,
    pub raw_output: String,
}
