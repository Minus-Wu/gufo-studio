use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::gufo_manager::{GufoManager, is_managed_model_id};

/// safetensors JSON header 最大允許讀取上限 (16 MiB)，避免異常檔案導致記憶體耗盡。
const MAX_SAFETENSORS_HEADER_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SCAN_MODELS: usize = 100;
const MAX_SCAN_LORAS: usize = 200;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ImageModelInspectResult {
    pub exists: bool,
    pub is_dir: bool,
    pub is_file: bool,
    pub is_managed_id: bool,
    /// `"diffusers_dir" | "single_safetensors" | "managed_id" | "directory_other" | "file_other" | "missing"`
    pub kind: String,
    pub display_name: String,
    pub pipeline_class: Option<String>,
    pub safetensors_count: usize,
    pub total_bytes: u64,
    pub components: Vec<String>,
    pub dtypes: Vec<String>,
    pub tensor_count: usize,
    pub is_lora: bool,
    pub detected_family: Option<String>,
    /// `"compatible" | "extension_required" | "lora_only" | "unsupported" | "unknown"`
    pub compatibility: String,
    pub required_extension: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ScannedImageModel {
    pub name: String,
    pub path: String,
    pub inspect: ImageModelInspectResult,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ScannedLoraFile {
    pub alias: String,
    pub file_name: String,
    pub path: String,
    pub bytes: u64,
    pub dtypes: Vec<String>,
}

#[derive(Debug, Clone, Default)]
struct ParsedSafetensorsHeader {
    tensor_count: usize,
    dtypes: Vec<String>,
    keys: Vec<String>,
    metadata_text: String,
}

fn is_safetensors_file(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("safetensors"))
}

fn file_display_name(path: &Path) -> String {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(ToString::to_string)
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

fn sanitize_lora_alias(raw: &str) -> String {
    let stem = raw
        .strip_suffix(".safetensors")
        .or_else(|| raw.strip_suffix(".SAFETENSORS"))
        .unwrap_or(raw);
    let mut out = String::with_capacity(stem.len());
    for ch in stem.chars() {
        if ch.is_whitespace() || matches!(ch, '=' | ':' | ',' | ';' | '"' | '\'') {
            if !out.ends_with('_') {
                out.push('_');
            }
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "lora".to_string()
    } else {
        trimmed.to_string()
    }
}

fn read_safetensors_header(path: &Path) -> Result<ParsedSafetensorsHeader, String> {
    let mut file = File::open(path).map_err(|e| format!("無法開啟檔案：{}", e))?;
    let mut len_buf = [0u8; 8];
    file.read_exact(&mut len_buf)
        .map_err(|e| format!("讀取 safetensors 檔頭長度失敗：{}", e))?;
    let header_len = u64::from_le_bytes(len_buf);
    if header_len == 0 || header_len > MAX_SAFETENSORS_HEADER_BYTES {
        return Err(format!(
            "safetensors header 長度異常（{} bytes），已略過解析。",
            header_len
        ));
    }
    let mut header_bytes = vec![0u8; header_len as usize];
    file.read_exact(&mut header_bytes)
        .map_err(|e| format!("讀取 safetensors header 內容失敗：{}", e))?;
    let json: serde_json::Value = serde_json::from_slice(&header_bytes)
        .map_err(|e| format!("解析 safetensors header JSON 失敗：{}", e))?;
    let Some(obj) = json.as_object() else {
        return Err("safetensors header 非有效 JSON 物件。".to_string());
    };

    let mut dtypes_set: BTreeSet<String> = BTreeSet::new();
    let mut keys = Vec::new();
    let mut tensor_count = 0usize;
    let mut metadata_text = String::new();

    for (k, v) in obj {
        if k == "__metadata__" {
            if let Ok(meta_str) = serde_json::to_string(v) {
                metadata_text = meta_str.to_ascii_lowercase();
            }
            continue;
        }
        tensor_count += 1;
        if keys.len() < 4000 {
            keys.push(k.clone());
        }
        if let Some(dtype) = v.get("dtype").and_then(|d| d.as_str()) {
            let trimmed = dtype.trim();
            if !trimmed.is_empty() {
                dtypes_set.insert(trimmed.to_string());
            }
        }
    }

    Ok(ParsedSafetensorsHeader {
        tensor_count,
        dtypes: dtypes_set.into_iter().collect(),
        keys,
        metadata_text,
    })
}

fn header_looks_like_lora(header: &ParsedSafetensorsHeader) -> bool {
    if header.tensor_count == 0 {
        return false;
    }
    let hits = header
        .keys
        .iter()
        .filter(|k| {
            let lower = k.to_ascii_lowercase();
            lower.contains("lora_a")
                || lower.contains("lora_b")
                || lower.contains("lora_up")
                || lower.contains("lora_down")
                || lower.contains("lokr_")
                || lower.contains("loha_")
                || lower.ends_with(".alpha")
        })
        .count();
    hits >= 2 || (hits > 0 && hits * 2 >= header.keys.len())
}

fn classify_single_safetensors(
    name: &str,
    header: &ParsedSafetensorsHeader,
) -> (bool, Option<String>, String, Option<String>, String) {
    let lower_name = name.to_ascii_lowercase();
    let meta = &header.metadata_text;

    if header_looks_like_lora(header) {
        return (
            true,
            None,
            "lora_only".to_string(),
            None,
            "偵測為 LoRA / 適配器 safetensors，請於下方「LoRA 適配器管理」加入，不可直接作為基礎生圖模型。".to_string(),
        );
    }

    let is_sd_checkpoint = header.keys.iter().any(|k| {
        k.starts_with("model.diffusion_model.")
            || k.starts_with("cond_stage_model.")
            || k.starts_with("conditioner.embedders.")
            || k.starts_with("first_stage_model.")
    });
    if is_sd_checkpoint {
        return (
            false,
            None,
            "unsupported".to_string(),
            None,
            "偵測為 SD 1.5 / SDXL / SD3 類型單檔權重。目前 `gufo` 尚未內建或提供對應擴充，無法直接由 `gufo serve image` 載入。".to_string(),
        );
    }

    let has_double_blocks = header.keys.iter().any(|k| k.contains("double_blocks."));
    let has_single_blocks = header.keys.iter().any(|k| k.contains("single_blocks."));
    let hints_klein = lower_name.contains("klein")
        || lower_name.contains("flux2")
        || lower_name.contains("flux-2")
        || lower_name.contains("flux3")
        || meta.contains("klein")
        || meta.contains("flux2")
        || meta.contains("flux3");
    if (has_double_blocks && has_single_blocks) || hints_klein {
        return (
            false,
            Some("flux-klein".to_string()),
            "extension_required".to_string(),
            Some("flux_klein".to_string()),
            "偵測為 FLUX Klein 單檔 DiT / 權重特徵，需確認 Gufo 已安裝 `flux_klein` 擴充且平台支援。".to_string(),
        );
    }

    let hints_krea2 = lower_name.contains("krea2")
        || lower_name.contains("krea-2")
        || meta.contains("krea2")
        || meta.contains("krea-2");
    if hints_krea2 {
        return (
            false,
            Some("krea2".to_string()),
            "extension_required".to_string(),
            Some("krea2".to_string()),
            "偵測為 Krea 2 權重特徵，需確認 Gufo 已安裝 `krea2` 擴充且平台支援。".to_string(),
        );
    }

    let has_transformer_blocks = header.keys.iter().any(|k| k.contains("transformer_blocks."));
    let has_qwen_img_io = header.keys.iter().any(|k| {
        k.contains("img_in.") || k.contains("txt_in.") || k.contains("time_text_embed.")
    });
    if has_transformer_blocks && has_qwen_img_io {
        let family = if lower_name.contains("turbo") {
            "qwen-image-2.1-turbo"
        } else {
            "qwen-image-2.1"
        };
        return (
            false,
            Some(family.to_string()),
            "compatible".to_string(),
            Some("qwen_image_21".to_string()),
            "偵測為 Qwen-Image DiT 結構特徵（註：官方 `qwen_image_21` 建議使用完整 Diffusers 目錄以包含 text_encoder 與 vae）。".to_string(),
        );
    }

    (
        false,
        Some("custom-image".to_string()),
        "unknown".to_string(),
        None,
        "有效 safetensors 檔案，但未命中已知架構特徵。啟動前請確認對應的 Gufo 影像擴充已支援此單檔格式。".to_string(),
    )
}

fn collect_dir_safetensors(dir: &Path, max_depth: usize) -> (usize, u64, Option<PathBuf>) {
    let mut count = 0usize;
    let mut total_bytes = 0u64;
    let mut sample_file: Option<PathBuf> = None;
    let mut transformer_sample: Option<PathBuf> = None;

    fn walk(
        cur: &Path,
        depth: usize,
        max_depth: usize,
        count: &mut usize,
        total_bytes: &mut u64,
        sample_file: &mut Option<PathBuf>,
        transformer_sample: &mut Option<PathBuf>,
    ) {
        let Ok(entries) = fs::read_dir(cur) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if is_safetensors_file(&path) {
                    *count += 1;
                    if let Ok(meta) = fs::metadata(&path) {
                        *total_bytes = total_bytes.saturating_add(meta.len());
                    }
                    if sample_file.is_none() {
                        *sample_file = Some(path.clone());
                    }
                    if transformer_sample.is_none() {
                        let lower = path.to_string_lossy().to_ascii_lowercase();
                        if lower.contains("transformer") || lower.contains("dit") {
                            *transformer_sample = Some(path);
                        }
                    }
                }
            } else if path.is_dir() && depth < max_depth {
                walk(
                    &path,
                    depth + 1,
                    max_depth,
                    count,
                    total_bytes,
                    sample_file,
                    transformer_sample,
                );
            }
        }
    }

    walk(
        dir,
        0,
        max_depth,
        &mut count,
        &mut total_bytes,
        &mut sample_file,
        &mut transformer_sample,
    );
    (count, total_bytes, transformer_sample.or(sample_file))
}

fn classify_diffusers_dir(
    name: &str,
    pipeline_class: Option<&str>,
    has_model_index: bool,
    safetensors_count: usize,
) -> (Option<String>, String, Option<String>, String) {
    let lower_name = name.to_ascii_lowercase();
    let lower_cls = pipeline_class.unwrap_or("").to_ascii_lowercase();

    if lower_cls.contains("qwenimage") || lower_name.contains("qwen-image") || lower_name.contains("qwen_image") {
        let is_turbo = lower_name.contains("turbo") || lower_cls.contains("turbo");
        let fam = if is_turbo {
            "qwen-image-2.1-turbo"
        } else {
            "qwen-image-2.1"
        };
        return (
            Some(fam.to_string()),
            "compatible".to_string(),
            Some("qwen_image_21".to_string()),
            if is_turbo {
                "符合內建 `qwen_image_21` 擴充規格（Qwen-Image-2.1-Turbo 8 步極速版）。".to_string()
            } else {
                "符合內建 `qwen_image_21` 擴充規格（Qwen-Image-2.1 標準版 / 微調 Diffusers 目錄）。".to_string()
            },
        );
    }

    if lower_cls.contains("flux2")
        || lower_cls.contains("fluxklein")
        || lower_name.contains("klein")
        || lower_name.contains("flux-2")
        || lower_name.contains("flux2")
        || lower_name.contains("flux-3")
        || lower_name.contains("flux3")
    {
        return (
            Some("flux-klein".to_string()),
            "extension_required".to_string(),
            Some("flux_klein".to_string()),
            "偵測為 FLUX.2 / FLUX.3 Klein Diffusers 目錄，需安裝 `flux_klein` 擴充後由 `gufo serve image` 載入。".to_string(),
        );
    }

    if lower_cls.contains("krea") || lower_name.contains("krea2") || lower_name.contains("krea-2") {
        return (
            Some("krea2".to_string()),
            "extension_required".to_string(),
            Some("krea2".to_string()),
            "偵測為 Krea 2 Diffusers 目錄，需安裝 `krea2` 擴充後由 `gufo serve image` 載入。".to_string(),
        );
    }

    if lower_cls.contains("stablediffusion") || lower_cls.contains("sdxl") || lower_name.contains("sdxl") || lower_name.contains("sd15") || lower_name.contains("sd1.5") {
        return (
            None,
            "unsupported".to_string(),
            None,
            "偵測為 Stable Diffusion / SDXL 架構目錄。目前 `gufo` 尚未內建或提供對應擴充，無法直接載入。".to_string(),
        );
    }

    if has_model_index || safetensors_count > 0 {
        return (
            Some("custom-image".to_string()),
            "unknown".to_string(),
            None,
            if has_model_index {
                "偵測為標準 Diffusers safetensors 目錄，請確認已選擇或安裝對應的 Gufo 影像擴充。".to_string()
            } else {
                "目錄內包含 safetensors 檔案但缺少 `model_index.json`，若為擴充專用權重目錄或微調套件仍可嘗試以自訂模式載入。".to_string()
            },
        );
    }

    (
        None,
        "unsupported".to_string(),
        None,
        "此目錄未偵測到 `model_index.json` 或任何 `.safetensors` 權重檔案。".to_string(),
    )
}

pub fn inspect_image_model_path(raw_path: &str) -> ImageModelInspectResult {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return ImageModelInspectResult {
            exists: false,
            is_dir: false,
            is_file: false,
            is_managed_id: false,
            kind: "missing".to_string(),
            display_name: String::new(),
            pipeline_class: None,
            safetensors_count: 0,
            total_bytes: 0,
            components: Vec::new(),
            dtypes: Vec::new(),
            tensor_count: 0,
            is_lora: false,
            detected_family: None,
            compatibility: "unknown".to_string(),
            required_extension: None,
            summary: "尚未填寫影像模型路徑或託管模型 ID。".to_string(),
        };
    }

    if is_managed_model_id(trimmed) {
        let lower = trimmed.to_ascii_lowercase();
        let (detected, compat, req_ext, summary) = if lower.contains("qwen-image") {
            let fam = if lower.contains("turbo") {
                "qwen-image-2.1-turbo"
            } else {
                "qwen-image-2.1"
            };
            (
                Some(fam.to_string()),
                "compatible".to_string(),
                Some("qwen_image_21".to_string()),
                "Gufo 官方託管模型 ID；若尚未安裝，啟動時會自動偵測本機預設目錄。".to_string(),
            )
        } else if lower.contains("klein") || lower.contains("flux") {
            (
                Some("flux-klein".to_string()),
                "extension_required".to_string(),
                Some("flux_klein".to_string()),
                "Gufo 託管模型 ID；需確認已安裝 `flux_klein` 擴充。".to_string(),
            )
        } else if lower.contains("krea") {
            (
                Some("krea2".to_string()),
                "extension_required".to_string(),
                Some("krea2".to_string()),
                "Gufo 託管模型 ID；需確認已安裝 `krea2` 擴充。".to_string(),
            )
        } else {
            (
                Some("custom-image".to_string()),
                "unknown".to_string(),
                None,
                "視為 Gufo 託管模型 ID；請確認已在「模型與擴充庫」完成安裝。".to_string(),
            )
        };
        return ImageModelInspectResult {
            exists: true,
            is_dir: false,
            is_file: false,
            is_managed_id: true,
            kind: "managed_id".to_string(),
            display_name: trimmed.to_string(),
            pipeline_class: None,
            safetensors_count: 0,
            total_bytes: 0,
            components: Vec::new(),
            dtypes: Vec::new(),
            tensor_count: 0,
            is_lora: false,
            detected_family: detected,
            compatibility: compat,
            required_extension: req_ext,
            summary,
        };
    }

    let resolved = GufoManager::resolve_path(trimmed);
    inspect_resolved_path(&resolved)
}

pub fn inspect_resolved_path(path: &Path) -> ImageModelInspectResult {
    let display_name = file_display_name(path);
    if !path.exists() {
        return ImageModelInspectResult {
            exists: false,
            is_dir: false,
            is_file: false,
            is_managed_id: false,
            kind: "missing".to_string(),
            display_name,
            pipeline_class: None,
            safetensors_count: 0,
            total_bytes: 0,
            components: Vec::new(),
            dtypes: Vec::new(),
            tensor_count: 0,
            is_lora: false,
            detected_family: None,
            compatibility: "unknown".to_string(),
            required_extension: None,
            summary: "找不到指定的模型目錄或檔案路徑。".to_string(),
        };
    }

    if path.is_dir() {
        let model_index_path = path.join("model_index.json");
        let has_model_index = model_index_path.is_file();
        let mut pipeline_class: Option<String> = None;
        let mut components: Vec<String> = Vec::new();
        if has_model_index
            && let Ok(text) = fs::read_to_string(&model_index_path)
            && let Ok(val) = serde_json::from_str::<serde_json::Value>(&text)
            && let Some(obj) = val.as_object()
        {
            pipeline_class = obj
                .get("_class_name")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            for key in obj.keys() {
                if !key.starts_with('_') {
                    components.push(key.clone());
                }
            }
            components.sort();
        }

        let (safetensors_count, total_bytes, sample_file) = collect_dir_safetensors(path, 2);
        let (dtypes, tensor_count) = sample_file
            .as_deref()
            .and_then(|f| read_safetensors_header(f).ok())
            .map(|h| (h.dtypes, h.tensor_count))
            .unwrap_or_default();

        let (detected_family, compatibility, required_extension, summary) =
            classify_diffusers_dir(
                &display_name,
                pipeline_class.as_deref(),
                has_model_index,
                safetensors_count,
            );
        let kind = if has_model_index {
            "diffusers_dir"
        } else {
            "directory_other"
        };

        return ImageModelInspectResult {
            exists: true,
            is_dir: true,
            is_file: false,
            is_managed_id: false,
            kind: kind.to_string(),
            display_name,
            pipeline_class,
            safetensors_count,
            total_bytes,
            components,
            dtypes,
            tensor_count,
            is_lora: false,
            detected_family,
            compatibility,
            required_extension,
            summary,
        };
    }

    if is_safetensors_file(path) {
        let total_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        return match read_safetensors_header(path) {
            Ok(header) => {
                let (is_lora, detected_family, compatibility, required_extension, summary) =
                    classify_single_safetensors(&display_name, &header);
                ImageModelInspectResult {
                    exists: true,
                    is_dir: false,
                    is_file: true,
                    is_managed_id: false,
                    kind: "single_safetensors".to_string(),
                    display_name,
                    pipeline_class: None,
                    safetensors_count: 1,
                    total_bytes,
                    components: Vec::new(),
                    dtypes: header.dtypes,
                    tensor_count: header.tensor_count,
                    is_lora,
                    detected_family,
                    compatibility,
                    required_extension,
                    summary,
                }
            }
            Err(err) => ImageModelInspectResult {
                exists: true,
                is_dir: false,
                is_file: true,
                is_managed_id: false,
                kind: "single_safetensors".to_string(),
                display_name,
                pipeline_class: None,
                safetensors_count: 1,
                total_bytes,
                components: Vec::new(),
                dtypes: Vec::new(),
                tensor_count: 0,
                is_lora: false,
                detected_family: Some("custom-image".to_string()),
                compatibility: "unknown".to_string(),
                required_extension: None,
                summary: format!("無法解析 safetensors header：{}", err),
            },
        };
    }

    let total_bytes = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    ImageModelInspectResult {
        exists: true,
        is_dir: false,
        is_file: true,
        is_managed_id: false,
        kind: "file_other".to_string(),
        display_name,
        pipeline_class: None,
        safetensors_count: 0,
        total_bytes,
        components: Vec::new(),
        dtypes: Vec::new(),
        tensor_count: 0,
        is_lora: false,
        detected_family: None,
        compatibility: "unsupported".to_string(),
        required_extension: None,
        summary: "非 Diffusers 目錄也非 `.safetensors` 權重檔案，無法用於生圖引擎。".to_string(),
    }
}

pub fn scan_local_image_models(dir: &Path) -> Result<Vec<ScannedImageModel>, String> {
    if !dir.exists() {
        return Err(format!("找不到掃描目錄：{}", dir.display()));
    }
    if !dir.is_dir() {
        return Err(format!("指定路徑不是資料夾：{}", dir.display()));
    }

    let mut results: Vec<ScannedImageModel> = Vec::new();
    let mut visited_dirs: BTreeSet<PathBuf> = BTreeSet::new();

    fn walk(
        cur: &Path,
        depth: usize,
        results: &mut Vec<ScannedImageModel>,
        visited_dirs: &mut BTreeSet<PathBuf>,
    ) {
        if results.len() >= MAX_SCAN_MODELS || depth > 2 {
            return;
        }
        let Ok(entries) = fs::read_dir(cur) else {
            return;
        };
        let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        paths.sort();

        for path in paths {
            if results.len() >= MAX_SCAN_MODELS {
                break;
            }
            if path.is_dir() {
                if !visited_dirs.insert(path.clone()) {
                    continue;
                }
                let has_model_index = path.join("model_index.json").is_file();
                let (st_count, _, _) = if has_model_index {
                    (1, 0, None)
                } else {
                    collect_dir_safetensors(&path, 0)
                };
                if has_model_index || (depth >= 1 && st_count > 0) {
                    let inspect = inspect_resolved_path(&path);
                    results.push(ScannedImageModel {
                        name: inspect.display_name.clone(),
                        path: path.to_string_lossy().into_owned(),
                        inspect,
                    });
                } else if depth < 2 {
                    walk(&path, depth + 1, results, visited_dirs);
                }
            } else if is_safetensors_file(&path) {
                let inspect = inspect_resolved_path(&path);
                results.push(ScannedImageModel {
                    name: inspect.display_name.clone(),
                    path: path.to_string_lossy().into_owned(),
                    inspect,
                });
            }
        }
    }

    // 若所選目錄本身就是完整的 Diffusers 模型目錄，直接加入回傳。
    if dir.join("model_index.json").is_file() {
        let inspect = inspect_resolved_path(dir);
        results.push(ScannedImageModel {
            name: inspect.display_name.clone(),
            path: dir.to_string_lossy().into_owned(),
            inspect,
        });
    } else {
        walk(dir, 0, &mut results, &mut visited_dirs);
    }

    results.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(results)
}

pub fn scan_local_lora_files(dir: &Path) -> Result<Vec<ScannedLoraFile>, String> {
    if !dir.exists() {
        return Err(format!("找不到 LoRA 目錄：{}", dir.display()));
    }
    if !dir.is_dir() {
        return Err(format!("指定路徑不是資料夾：{}", dir.display()));
    }

    let mut results: Vec<ScannedLoraFile> = Vec::new();
    let mut used_aliases: BTreeSet<String> = BTreeSet::new();

    fn walk(
        cur: &Path,
        depth: usize,
        results: &mut Vec<ScannedLoraFile>,
        used_aliases: &mut BTreeSet<String>,
    ) {
        if results.len() >= MAX_SCAN_LORAS || depth > 2 {
            return;
        }
        // 略過完整 Diffusers 基礎模型目錄，避免誤把 transformer/vae 權重列為 LoRA
        if depth > 0 && cur.join("model_index.json").is_file() {
            return;
        }
        let Ok(entries) = fs::read_dir(cur) else {
            return;
        };
        let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        paths.sort();

        for path in paths {
            if results.len() >= MAX_SCAN_LORAS {
                break;
            }
            if path.is_dir() {
                if depth < 2 {
                    walk(&path, depth + 1, results, used_aliases);
                }
            } else if is_safetensors_file(&path) {
                let file_name = file_display_name(&path);
                let base_alias = sanitize_lora_alias(&file_name);
                let mut alias = base_alias.clone();
                let mut suffix = 2usize;
                while !used_aliases.insert(alias.to_ascii_lowercase()) {
                    alias = format!("{}_{}", base_alias, suffix);
                    suffix += 1;
                }
                let bytes = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                let dtypes = read_safetensors_header(&path)
                    .map(|h| h.dtypes)
                    .unwrap_or_default();
                results.push(ScannedLoraFile {
                    alias,
                    file_name,
                    path: path.to_string_lossy().into_owned(),
                    bytes,
                    dtypes,
                });
            }
        }
    }

    walk(dir, 0, &mut results, &mut used_aliases);
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("gufo_st_test_{}_{}", label, nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_minimal_safetensors(path: &Path, header_json: &str) {
        let bytes = header_json.as_bytes();
        let mut content = Vec::with_capacity(8 + bytes.len());
        content.extend_from_slice(&(bytes.len() as u64).to_le_bytes());
        content.extend_from_slice(bytes);
        fs::write(path, content).unwrap();
    }

    #[test]
    fn test_inspect_managed_ids() {
        let qwen = inspect_image_model_path("qwen-image-2.1-turbo");
        assert!(qwen.is_managed_id);
        assert_eq!(qwen.compatibility, "compatible");
        assert_eq!(qwen.detected_family.as_deref(), Some("qwen-image-2.1-turbo"));

        let flux = inspect_image_model_path("flux-klein-9b");
        assert!(flux.is_managed_id);
        assert_eq!(flux.compatibility, "extension_required");
        assert_eq!(flux.required_extension.as_deref(), Some("flux_klein"));

        let st_name = inspect_image_model_path("custom-dit.safetensors");
        assert!(!st_name.is_managed_id);
        assert_eq!(st_name.kind, "missing");
    }

    #[test]
    fn test_inspect_diffusers_dir_and_scan() {
        let root = make_temp_dir("diffusers");
        let qwen_dir = root.join("Qwen-Image-2.1-Turbo-Custom");
        fs::create_dir_all(qwen_dir.join("transformer")).unwrap();
        fs::write(
            qwen_dir.join("model_index.json"),
            r#"{"_class_name":"QwenImagePipeline","transformer":["diffusers","Transformer"],"vae":["diffusers","VAE"]}"#,
        )
        .unwrap();
        write_minimal_safetensors(
            &qwen_dir.join("transformer").join("model.safetensors"),
            r#"{"transformer_blocks.0.attn.weight":{"dtype":"BF16","shape":[1,1],"data_offsets":[0,2]}}"#,
        );

        let inspected = inspect_resolved_path(&qwen_dir);
        assert_eq!(inspected.kind, "diffusers_dir");
        assert_eq!(inspected.pipeline_class.as_deref(), Some("QwenImagePipeline"));
        assert_eq!(inspected.safetensors_count, 1);
        assert_eq!(inspected.dtypes, vec!["BF16"]);
        assert_eq!(inspected.components, vec!["transformer", "vae"]);
        assert_eq!(inspected.compatibility, "compatible");
        assert_eq!(
            inspected.detected_family.as_deref(),
            Some("qwen-image-2.1-turbo")
        );

        let scanned = scan_local_image_models(&root).unwrap();
        assert_eq!(scanned.len(), 1);
        assert_eq!(scanned[0].name, "Qwen-Image-2.1-Turbo-Custom");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_classify_single_safetensors_variants() {
        let root = make_temp_dir("single");

        let lora_file = root.join("my style=v1.safetensors");
        write_minimal_safetensors(
            &lora_file,
            r#"{"transformer.lora_A.weight":{"dtype":"BF16","shape":[1],"data_offsets":[0,2]},"transformer.lora_B.weight":{"dtype":"BF16","shape":[1],"data_offsets":[2,4]}}"#,
        );
        let lora_res = inspect_resolved_path(&lora_file);
        assert!(lora_res.is_lora);
        assert_eq!(lora_res.compatibility, "lora_only");

        let sdxl_file = root.join("animagine-xl.safetensors");
        write_minimal_safetensors(
            &sdxl_file,
            r#"{"model.diffusion_model.input_blocks.0.weight":{"dtype":"F16","shape":[1],"data_offsets":[0,2]}}"#,
        );
        let sdxl_res = inspect_resolved_path(&sdxl_file);
        assert_eq!(sdxl_res.compatibility, "unsupported");

        let flux_file = root.join("flux-2-klein-4b.safetensors");
        write_minimal_safetensors(
            &flux_file,
            r#"{"double_blocks.0.weight":{"dtype":"BF16","shape":[1],"data_offsets":[0,2]},"single_blocks.0.weight":{"dtype":"BF16","shape":[1],"data_offsets":[2,4]}}"#,
        );
        let flux_res = inspect_resolved_path(&flux_file);
        assert_eq!(flux_res.compatibility, "extension_required");
        assert_eq!(flux_res.required_extension.as_deref(), Some("flux_klein"));
        assert_eq!(flux_res.detected_family.as_deref(), Some("flux-klein"));

        let qwen_single = root.join("qwen_edit_finetune.safetensors");
        write_minimal_safetensors(
            &qwen_single,
            r#"{"transformer_blocks.0.weight":{"dtype":"BF16","shape":[1],"data_offsets":[0,2]},"img_in.weight":{"dtype":"BF16","shape":[1],"data_offsets":[2,4]}}"#,
        );
        let qwen_res = inspect_resolved_path(&qwen_single);
        assert_eq!(qwen_res.compatibility, "compatible");
        assert_eq!(qwen_res.detected_family.as_deref(), Some("qwen-image-2.1"));

        let loras = scan_local_lora_files(&root).unwrap();
        assert!(loras.iter().any(|l| l.alias == "my_style_v1"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_scan_skips_diffusers_dir_for_loras() {
        let root = make_temp_dir("lora_skip");
        let base_model = root.join("BaseModel");
        fs::create_dir_all(&base_model).unwrap();
        fs::write(base_model.join("model_index.json"), "{}").unwrap();
        write_minimal_safetensors(
            &base_model.join("weights.safetensors"),
            r#"{"a":{"dtype":"BF16","shape":[1],"data_offsets":[0,2]}}"#,
        );
        write_minimal_safetensors(
            &root.join("detail_enhancer.safetensors"),
            r#"{"a.lora_A.weight":{"dtype":"BF16","shape":[1],"data_offsets":[0,2]}}"#,
        );

        let loras = scan_local_lora_files(&root).unwrap();
        assert_eq!(loras.len(), 1);
        assert_eq!(loras[0].alias, "detail_enhancer");

        let _ = fs::remove_dir_all(&root);
    }
}
