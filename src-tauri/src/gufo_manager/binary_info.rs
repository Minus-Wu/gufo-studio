use super::config::GufoBinaryInfo;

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
        if version.is_none()
            && let Some(rest) = trimmed.strip_prefix("gufo version ")
        {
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
            if let Some(ext_name) = trimmed.split_whitespace().next()
                && !ext_name.is_empty()
                && !extensions.iter().any(|e| e == ext_name)
            {
                extensions.push(ext_name.to_string());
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
    let supports_flux_klein = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| {
            let lower = item.to_ascii_lowercase();
            lower.contains("flux_klein") || lower.contains("flux-klein")
        });
    let supports_krea2 = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| {
            let lower = item.to_ascii_lowercase();
            lower.contains("krea2") || lower.contains("krea-2")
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
    let supports_yue2 = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| item.to_ascii_lowercase().contains("yue2"));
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
    let supports_nemochonk = extensions
        .iter()
        .chain(providers.iter())
        .any(|item| item.to_ascii_lowercase().contains("nemochonk"));
    let supports_loom = extensions.iter().any(|e| e.eq_ignore_ascii_case("loom"));

    GufoBinaryInfo {
        version,
        revision,
        extensions,
        providers,
        supports_inkling2,
        supports_qwen4,
        supports_qwen_image,
        supports_flux_klein,
        supports_krea2,
        supports_qwen3_reranker,
        supports_embedding_gemma2,
        supports_qwen3_asr,
        supports_qwen3_tts,
        supports_yue2,
        supports_deepseek4,
        supports_qwen27,
        supports_nemochonk,
        supports_loom,
        gpu_arch: None,
        gpu_name: None,
        gpu_family_label: None,
        raw_output: raw.trim().to_string(),
    }
}

pub fn format_gpu_family_label(arch: Option<&str>, name: Option<&str>) -> Option<String> {
    format_gpu_family_label_with_cpu(arch, name, None)
}

fn is_gorgon_halo(cpu_lower: &str, name_lower: &str) -> bool {
    if name_lower.contains("8065s") {
        return true;
    }
    cpu_lower.contains("max")
        && ["495", "490", "485", "480", " 4"]
            .iter()
            .any(|pat| cpu_lower.contains(pat))
}

fn is_gorgon_point(cpu_lower: &str) -> bool {
    if !cpu_lower.contains("ryzen ai 9") && !cpu_lower.contains("ai 9") {
        return false;
    }
    let bytes = cpu_lower.as_bytes();
    bytes.windows(3).any(|w| {
        w[0] == b'4' && w[1].is_ascii_digit() && (w[2] == b'6' || w[2] == b'7')
    })
}

pub(super) fn format_gpu_family_label_with_cpu(
    arch: Option<&str>,
    name: Option<&str>,
    cpu_model: Option<&str>,
) -> Option<String> {
    let clean_name = name.map(str::trim).filter(|s| !s.is_empty());
    let clean_arch = arch.map(str::trim).filter(|s| !s.is_empty());
    let cpu_lower = cpu_model.map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
    let name_lower = clean_name.map(|s| s.to_ascii_lowercase()).unwrap_or_default();
    match clean_arch {
        Some(a) => {
            let lower = a.to_ascii_lowercase();
            if lower == "gfx1151" {
                if is_gorgon_halo(&cpu_lower, &name_lower) {
                    Some("AMD Gorgon Halo (gfx1151)".to_string())
                } else {
                    Some("AMD Strix Halo (gfx1151)".to_string())
                }
            } else if lower == "gfx1150" {
                if is_gorgon_point(&cpu_lower) {
                    Some("AMD Gorgon Point (gfx1150)".to_string())
                } else {
                    Some("AMD Strix Point (gfx1150)".to_string())
                }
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
    let cpu_model = non_empty_gpu_field(json.pointer("/inventory/cpu/modelName"))
        .or_else(|| non_empty_gpu_field(json.pointer("/fingerprint/canonical/cpuModel")));
    let label = format_gpu_family_label_with_cpu(arch.as_deref(), name.as_deref(), cpu_model.as_deref());
    (arch, name, label)
}

/// 不指定 `--mtp-model` 也能使用 MTP 的模型家族：Qwen4 的權重與 Qwythos 的 Loom 套件都內含 MTP。
pub fn has_builtin_mtp(family: &str) -> bool {
    matches!(family.trim(), "qwen4-35b-a3b" | "qwythos-9b")
}

/// 判斷是否為影像生成/編輯模型家族 (`Qwen-Image-2.1` / `Turbo` / `FLUX Klein` / `Krea 2` / `custom-image`)。
pub fn is_image_model_family(family: &str) -> bool {
    matches!(
        family.trim(),
        "qwen-image-2.1" | "qwen-image-2.1-turbo" | "flux-klein" | "krea2" | "custom-image"
    )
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

/// 判斷是否為 `gufo model install <id>` 管理的官方模型 ID (例如 `inkling-2-mini`)，
/// 而非本機檔案或目錄路徑。
pub fn is_managed_model_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains(':') {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if [".gguf", ".safetensors", ".ckpt", ".pt", ".bin"]
        .iter()
        .any(|ext| lower.ends_with(ext))
    {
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
