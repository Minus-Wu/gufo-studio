use std::path::{Path, PathBuf};

use super::binary_info::{is_image_model_family, parse_image_lora_defaults, parse_image_lora_specs};
use super::config::{
    AsrServerConfig, EmbeddingServerConfig, GufoServerConfig, ImageServerConfig,
    MusicServerConfig, RerankServerConfig, TtsServerConfig,
};

#[derive(Debug, Clone, Copy)]
pub enum SpeculativeArg<'a> {
    Off,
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

/// 引擎 HTTP 埠的綁定位址。引擎不驗證 API Key，所以固定只接受本機連線，不受設定的 `host` 影響；
/// 區域網路一律經由會驗證金鑰的 HTTPS 代理連入。
pub const ENGINE_HTTP_HOST: &str = "127.0.0.1";

/// 額外參數是否另外指定了 `--host`，這會蓋掉 `ENGINE_HTTP_HOST`。
pub(super) fn overrides_engine_host(args: &[String]) -> bool {
    let is_host = |arg: &&String| *arg == "--host" || arg.starts_with("--host=");
    args.iter().filter(is_host).count() > 1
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

    if is_image_model_family(&cfg.model_family) {
        push(&[
            "serve",
            "image",
            "--host",
            ENGINE_HTTP_HOST,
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

    push(&["serve", "--host", ENGINE_HTTP_HOST, "--port", &cfg.port.to_string()]);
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
                "inkling-2-mini"
                    | "qwen4-35b-a3b"
                    | "deepseek-v4-flash"
                    | "qwen3.8-27b"
                    | "nemochonk-nano-95b-a7b"
                    | "qwythos-9b"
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
        Some(SpeculativeArg::Off) => {
            push(&["--speculative", "off"]);
        }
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
    cfg: &ImageServerConfig,
    model: &Path,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    push(&[
        "serve",
        "image",
        "--host",
        ENGINE_HTTP_HOST,
        "--port",
        &cfg.port.to_string(),
        "--max-request-bytes",
        &cfg.max_request_bytes.to_string(),
        "--model",
        &model.to_string_lossy(),
        "--served-model-name",
        &cfg.served_model_name,
    ]);
    if cfg.steps_default >= 2 {
        let clamped = cfg.steps_default.clamp(2, 100);
        push(&["--steps-default", &clamped.to_string()]);
    }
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
    cfg: &RerankServerConfig,
    model: &Path,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    push(&[
        "serve",
        "rerank",
        "--host",
        ENGINE_HTTP_HOST,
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
    cfg: &EmbeddingServerConfig,
    model: &Path,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    push(&[
        "serve",
        "embedding",
        "--host",
        ENGINE_HTTP_HOST,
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
    cfg: &AsrServerConfig,
    model: &Path,
    mmproj: Option<&Path>,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    push(&[
        "serve",
        "asr",
        "--host",
        ENGINE_HTTP_HOST,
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
    push(&[
        "serve",
        "tts",
        "--host",
        ENGINE_HTTP_HOST,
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

/// 組裝獨立音樂生成副引擎 `gufo serve audio-generation ...` 參數。純函式，方便測試。
pub fn build_music_sidecar_args(
    cfg: &MusicServerConfig,
    model: &Path,
    vae: Option<&Path>,
    job_root: &Path,
) -> Vec<String> {
    let mut args: Vec<String> = Vec::new();
    let mut push = |items: &[&str]| args.extend(items.iter().map(|s| s.to_string()));
    push(&[
        "serve",
        "audio-generation",
        "--host",
        ENGINE_HTTP_HOST,
        "--port",
        &cfg.port.to_string(),
        "--max-request-bytes",
        &cfg.max_request_bytes.to_string(),
        "--model",
        &model.to_string_lossy(),
        "--served-model-name",
        &cfg.served_model_name,
    ]);
    if let Some(vae_dir) = vae {
        args.push("--vae-model".to_string());
        args.push(vae_dir.to_string_lossy().into_owned());
    }
    args.push("--root".to_string());
    args.push(job_root.to_string_lossy().into_owned());
    if cfg.job_ttl_secs > 0 {
        args.push("--ttl".to_string());
        args.push(cfg.job_ttl_secs.to_string());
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
