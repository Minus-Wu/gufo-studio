use crate::commands::decode_base64;
use crate::gufo_manager::{GufoManager, now_unix_millis};
use crate::project_shards::{GalleryDbContext, projects_dir_from_db_path, shard_key};
use rusqlite::{Connection, OptionalExtension, params};
use serde::de::{self, Deserializer, Visitor};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];
const META_ITXT_KEYWORD: &str = "gufo_studio_meta";
const PARAM_TEXT_KEYWORD: &str = "parameters";
const BUNDLE_MANIFEST_NAME: &str = "manifest.json";
const BUNDLE_IMAGE_NAME: &str = "image.png";
const BUNDLE_FORMAT_VERSION: u32 = 1;
const MAX_IMAGE_TAGS: usize = 20;
const MAX_TAG_LENGTH: usize = 32;

/// 正規化圖片標籤：去除前後空白與開頭 `#`、壓縮內部空白、截斷長度、不分大小寫去重並限制數量。
pub fn normalize_tags(raw: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for item in raw {
        let stripped = item.trim().trim_start_matches('#').trim();
        if stripped.is_empty() {
            continue;
        }
        let collapsed: String = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
        let truncated: String = collapsed.chars().take(MAX_TAG_LENGTH).collect();
        let trimmed = truncated.trim().to_string();
        if trimmed.is_empty() {
            continue;
        }
        let key = trimmed.to_lowercase();
        if seen.insert(key) {
            out.push(trimmed);
            if out.len() >= MAX_IMAGE_TAGS {
                break;
            }
        }
    }
    out
}

fn parse_tags_json(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .map(normalize_tags)
        .unwrap_or_default()
}

static GALLERY_ID_SEQ: AtomicU64 = AtomicU64::new(1);
static FOLDER_ID_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_gallery_id() -> String {
    let seq = GALLERY_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("img_{}_{}", now_unix_millis(), seq)
}

fn next_folder_id() -> String {
    let seq = FOLDER_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("imgfld_{}_{}", now_unix_millis(), seq)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryFolder {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub sort_order: i64,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GalleryFolderCounts {
    pub total: usize,
    pub unclassified: usize,
    pub by_folder: HashMap<String, usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageLoraEntry {
    pub name: String,
    pub scale: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageMetadataPayload {
    pub prompt: String,
    #[serde(default)]
    pub negative_prompt: String,
    #[serde(default)]
    pub model_name: String,
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default = "default_size")]
    pub size: String,
    #[serde(default = "default_steps")]
    pub steps: u32,
    #[serde(default)]
    pub seed: Option<i64>,
    #[serde(default = "default_cfg")]
    pub guidance_scale: f64,
    #[serde(default = "default_strength")]
    pub strength: f64,
    #[serde(default = "default_background")]
    pub background: String,
    #[serde(default)]
    pub loras: Vec<ImageLoraEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<u64>,
}

fn default_mode() -> String {
    "generate".to_string()
}
fn default_size() -> String {
    "auto".to_string()
}
fn default_steps() -> u32 {
    8
}
fn default_cfg() -> f64 {
    1.0
}
fn default_strength() -> f64 {
    1.0
}
fn default_background() -> String {
    "auto".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGallerySettings {
    pub output_dir: String,
    pub auto_save: bool,
}

fn deserialize_u64_lenient<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: Deserializer<'de>,
{
    struct U64LenientVisitor;

    impl<'de> Visitor<'de> for U64LenientVisitor {
        type Value = u64;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a non-negative integer or finite floating-point number")
        }

        fn visit_u64<E>(self, value: u64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(value)
        }

        fn visit_i64<E>(self, value: i64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            Ok(value.max(0) as u64)
        }

        fn visit_f64<E>(self, value: f64) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            if !value.is_finite() {
                return Err(E::custom("expected finite number for elapsedMs"));
            }
            if value <= 0.0 {
                return Ok(0);
            }
            Ok(value.round().min(u64::MAX as f64) as u64)
        }
    }

    deserializer.deserialize_any(U64LenientVisitor)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GalleryReferenceImage {
    pub name: String,
    pub data_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask_data_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredReferenceRecord {
    pub(crate) name: String,
    pub(crate) file_path: String,
    pub(crate) mime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) mask_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleReferenceManifest {
    name: String,
    file: String,
    mime: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mask_file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BundleManifest {
    version: u32,
    image: String,
    metadata: ImageMetadataPayload,
    #[serde(default, deserialize_with = "deserialize_u64_lenient")]
    elapsed_ms: u64,
    #[serde(default)]
    references: Vec<BundleReferenceManifest>,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParsedImageBundle {
    pub base64_data: String,
    pub metadata: ImageMetadataPayload,
    pub elapsed_ms: u64,
    pub references: Vec<GalleryReferenceImage>,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveGalleryImageRequest {
    pub base64_data: String,
    #[serde(default)]
    pub thumbnail_base64: Option<String>,
    #[serde(default)]
    pub source_ref_thumb: Option<String>,
    pub metadata: ImageMetadataPayload,
    #[serde(default, deserialize_with = "deserialize_u64_lenient")]
    pub elapsed_ms: u64,
    /// 所屬專案；`None` 代表不屬於任何專案。
    #[serde(default)]
    pub project_id: Option<String>,
    /// 所屬資料夾；`None` 代表未分類。
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub references: Vec<GalleryReferenceImage>,
    #[serde(default)]
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageGalleryItem {
    pub id: String,
    pub file_path: String,
    pub file_name: String,
    pub has_thumb: bool,
    pub prompt: String,
    pub negative_prompt: String,
    pub model_name: String,
    pub mode: String,
    pub size: String,
    pub steps: u32,
    pub seed: Option<i64>,
    pub guidance_scale: f64,
    pub strength: f64,
    pub background: String,
    pub loras: Vec<ImageLoraEntry>,
    pub elapsed_ms: u64,
    pub favorite: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_ref_thumb: Option<String>,
    #[serde(default)]
    pub reference_count: usize,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub project_ids: Vec<Option<String>>,
    pub created_at: u64,
}

pub fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let (chunks, rem) = bytes.as_chunks::<3>();
    for &[b0, b1, b2] in chunks {
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        out.push(TABLE[(b2 & 0x3f) as usize] as char);
    }
    match rem {
        [b0] => {
            out.push(TABLE[(b0 >> 2) as usize] as char);
            out.push(TABLE[((b0 & 0x03) << 4) as usize] as char);
            out.push('=');
            out.push('=');
        }
        [b0, b1] => {
            out.push(TABLE[(b0 >> 2) as usize] as char);
            out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
            out.push(TABLE[((b1 & 0x0f) << 2) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

fn crc32_ieee(chunk_type: &[u8; 4], data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in chunk_type.iter().chain(data.iter()) {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320u32 & mask);
        }
    }
    !crc
}

fn write_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    let len = data.len() as u32;
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let crc = crc32_ieee(chunk_type, data);
    out.extend_from_slice(&crc.to_be_bytes());
}

fn format_a1111_parameters(meta: &ImageMetadataPayload) -> String {
    let mut lines = Vec::new();
    lines.push(meta.prompt.trim().replace('\n', " "));
    if !meta.negative_prompt.trim().is_empty() {
        lines.push(format!(
            "Negative prompt: {}",
            meta.negative_prompt.trim().replace('\n', " ")
        ));
    }
    let mut params = vec![
        format!("Steps: {}", meta.steps),
        format!("CFG scale: {}", meta.guidance_scale),
        format!("Size: {}", meta.size),
        format!("Model: {}", meta.model_name),
        format!("Mode: {}", meta.mode),
    ];
    if let Some(seed) = meta.seed {
        params.push(format!("Seed: {}", seed));
    }
    if meta.strength < 1.0 {
        params.push(format!("Denoising strength: {}", meta.strength));
    }
    lines.push(params.join(", "));
    lines.join("\n")
}

fn parse_a1111_parameters(raw: &str) -> Option<ImageMetadataPayload> {
    let lines: Vec<&str> = raw.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if lines.is_empty() {
        return None;
    }

    let mut prompt_lines = Vec::new();
    let mut negative_prompt = String::new();
    let mut steps = 8u32;
    let mut guidance_scale = 1.0f64;
    let mut strength = 1.0f64;
    let mut seed: Option<i64> = None;
    let mut size = "auto".to_string();
    let mut model_name = String::new();
    let mut mode = "generate".to_string();

    for line in lines {
        if let Some(neg) = line.strip_prefix("Negative prompt:") {
            negative_prompt = neg.trim().to_string();
        } else if line.contains("Steps:") && line.contains(',') {
            for part in line.split(',') {
                if let Some((k, v)) = part.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim();
                    match key.as_str() {
                        "steps" => {
                            if let Ok(n) = val.parse::<u32>() {
                                steps = n;
                            }
                        }
                        "cfg scale" => {
                            if let Ok(n) = val.parse::<f64>() {
                                guidance_scale = n;
                            }
                        }
                        "seed" => {
                            if let Ok(n) = val.parse::<i64>() {
                                seed = Some(n);
                            }
                        }
                        "size" => size = val.to_string(),
                        "model" => model_name = val.to_string(),
                        "mode" => mode = val.to_string(),
                        "denoising strength" => {
                            if let Ok(n) = val.parse::<f64>() {
                                strength = n;
                            }
                        }
                        _ => {}
                    }
                }
            }
        } else {
            prompt_lines.push(line);
        }
    }

    let prompt = prompt_lines.join("\n").trim().to_string();
    if prompt.is_empty() {
        return None;
    }

    Some(ImageMetadataPayload {
        prompt,
        negative_prompt,
        model_name,
        mode,
        size,
        steps,
        seed,
        guidance_scale,
        strength,
        background: "auto".to_string(),
        loras: Vec::new(),
        created_at: None,
    })
}

fn chunk_keyword(data: &[u8]) -> Option<&str> {
    let nul = data.iter().position(|&b| b == 0)?;
    std::str::from_utf8(&data[..nul]).ok()
}

/// 將完整參數 JSON (`iTXt`) 與 A1111 相容參數摘要 (`tEXt`) 寫入 PNG 位元組（於 `IEND` 之前）。
pub fn inject_png_metadata(
    png_bytes: &[u8],
    meta: &ImageMetadataPayload,
) -> Result<Vec<u8>, String> {
    if png_bytes.len() < 8 || png_bytes[..8] != PNG_SIGNATURE {
        return Err("不是有效的 PNG 圖片格式".to_string());
    }

    let meta_json =
        serde_json::to_string(meta).map_err(|e| format!("序列化圖片 Metadata 失敗：{}", e))?;
    let param_text = format_a1111_parameters(meta);

    let mut out = Vec::with_capacity(png_bytes.len() + meta_json.len() + param_text.len() + 128);
    out.extend_from_slice(&PNG_SIGNATURE);

    let mut pos = 8usize;
    let mut wrote_meta = false;

    while pos + 12 <= png_bytes.len() {
        let len = u32::from_be_bytes([
            png_bytes[pos],
            png_bytes[pos + 1],
            png_bytes[pos + 2],
            png_bytes[pos + 3],
        ]) as usize;
        let type_start = pos + 4;
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| "PNG Chunk 長度溢位".to_string())?;
        let chunk_end = data_end
            .checked_add(4)
            .ok_or_else(|| "PNG Chunk 結尾溢位".to_string())?;
        if chunk_end > png_bytes.len() {
            return Err("PNG 檔案結構損毀或已截斷".to_string());
        }

        let chunk_type: [u8; 4] = [
            png_bytes[type_start],
            png_bytes[type_start + 1],
            png_bytes[type_start + 2],
            png_bytes[type_start + 3],
        ];
        let data = &png_bytes[data_start..data_end];

        // 避免重複累積先前的同名中繼資料 Chunk
        let is_existing_meta = (&chunk_type == b"iTXt" || &chunk_type == b"tEXt")
            && matches!(
                chunk_keyword(data),
                Some(META_ITXT_KEYWORD) | Some(PARAM_TEXT_KEYWORD)
            );
        if is_existing_meta {
            pos = chunk_end;
            continue;
        }

        if &chunk_type == b"IEND" && !wrote_meta {
            let mut itxt_data = Vec::with_capacity(META_ITXT_KEYWORD.len() + 5 + meta_json.len());
            itxt_data.extend_from_slice(META_ITXT_KEYWORD.as_bytes());
            itxt_data.push(0); // keyword null separator
            itxt_data.push(0); // compression flag = 0 (uncompressed)
            itxt_data.push(0); // compression method = 0
            itxt_data.push(0); // empty language tag terminator
            itxt_data.push(0); // empty translated keyword terminator
            itxt_data.extend_from_slice(meta_json.as_bytes());
            write_png_chunk(&mut out, b"iTXt", &itxt_data);

            let mut text_data = Vec::with_capacity(PARAM_TEXT_KEYWORD.len() + 1 + param_text.len());
            text_data.extend_from_slice(PARAM_TEXT_KEYWORD.as_bytes());
            text_data.push(0);
            text_data.extend_from_slice(param_text.as_bytes());
            write_png_chunk(&mut out, b"tEXt", &text_data);
            wrote_meta = true;
        }

        out.extend_from_slice(&png_bytes[pos..chunk_end]);
        pos = chunk_end;
        if &chunk_type == b"IEND" {
            break;
        }
    }

    if !wrote_meta {
        return Err("PNG 缺少 IEND 結束標記".to_string());
    }

    Ok(out)
}

/// 移除 PNG 中所有文字與 EXIF 中繼資料 Chunk（`tEXt`、`iTXt`、`zTXt`、`eXIf`），保留影像與色彩資料。
pub fn strip_png_metadata(png_bytes: &[u8]) -> Result<Vec<u8>, String> {
    if png_bytes.len() < 8 || png_bytes[..8] != PNG_SIGNATURE {
        return Err("不是有效的 PNG 圖片格式".to_string());
    }

    let mut out = Vec::with_capacity(png_bytes.len());
    out.extend_from_slice(&PNG_SIGNATURE);

    let mut pos = 8usize;
    let mut saw_iend = false;

    while pos + 12 <= png_bytes.len() {
        let len = u32::from_be_bytes([
            png_bytes[pos],
            png_bytes[pos + 1],
            png_bytes[pos + 2],
            png_bytes[pos + 3],
        ]) as usize;
        let type_start = pos + 4;
        let data_start = pos + 8;
        let data_end = data_start
            .checked_add(len)
            .ok_or_else(|| "PNG Chunk 長度溢位".to_string())?;
        let chunk_end = data_end
            .checked_add(4)
            .ok_or_else(|| "PNG Chunk 結尾溢位".to_string())?;
        if chunk_end > png_bytes.len() {
            return Err("PNG 檔案結構損毀或已截斷".to_string());
        }

        let chunk_type: [u8; 4] = [
            png_bytes[type_start],
            png_bytes[type_start + 1],
            png_bytes[type_start + 2],
            png_bytes[type_start + 3],
        ];
        if !matches!(&chunk_type, b"tEXt" | b"iTXt" | b"zTXt" | b"eXIf") {
            out.extend_from_slice(&png_bytes[pos..chunk_end]);
        }

        pos = chunk_end;
        if &chunk_type == b"IEND" {
            saw_iend = true;
            break;
        }
    }

    if !saw_iend {
        return Err("PNG 缺少 IEND 結束標記".to_string());
    }

    Ok(out)
}

fn parse_itxt_value(data: &[u8], expected_kw: &str) -> Option<String> {
    let kw_end = data.iter().position(|&b| b == 0)?;
    if std::str::from_utf8(&data[..kw_end]).ok()? != expected_kw {
        return None;
    }
    let idx = kw_end + 1;
    if idx + 2 > data.len() {
        return None;
    }
    let comp_flag = data[idx];
    if comp_flag != 0 {
        return None;
    }
    let mut cursor = idx + 2;
    // language tag (\0-terminated)
    let lang_end = data[cursor..].iter().position(|&b| b == 0)?;
    cursor += lang_end + 1;
    // translated keyword (\0-terminated)
    let trans_end = data[cursor..].iter().position(|&b| b == 0)?;
    cursor += trans_end + 1;
    String::from_utf8(data[cursor..].to_vec()).ok()
}

fn parse_text_value(data: &[u8], expected_kw: &str) -> Option<String> {
    let kw_end = data.iter().position(|&b| b == 0)?;
    if std::str::from_utf8(&data[..kw_end]).ok()? != expected_kw {
        return None;
    }
    let val = &data[kw_end + 1..];
    Some(String::from_utf8_lossy(val).into_owned())
}

/// 從 PNG 位元組還原 Gufo Studio `iTXt` 或相容 `tEXt` 參數中繼資料。
pub fn extract_png_metadata(png_bytes: &[u8]) -> Result<Option<ImageMetadataPayload>, String> {
    if png_bytes.len() < 8 || png_bytes[..8] != PNG_SIGNATURE {
        return Err("僅支援從 PNG 圖片讀取生成參數 (PNG Info)".to_string());
    }

    let mut fallback_text_json: Option<String> = None;
    let mut fallback_params: Option<String> = None;
    let mut pos = 8usize;

    while pos + 12 <= png_bytes.len() {
        let len = u32::from_be_bytes([
            png_bytes[pos],
            png_bytes[pos + 1],
            png_bytes[pos + 2],
            png_bytes[pos + 3],
        ]) as usize;
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(len) else {
            break;
        };
        let Some(chunk_end) = data_end.checked_add(4) else {
            break;
        };
        if chunk_end > png_bytes.len() {
            break;
        }
        let chunk_type = &png_bytes[pos + 4..pos + 8];
        let data = &png_bytes[data_start..data_end];

        if chunk_type == b"iTXt"
            && let Some(json_str) = parse_itxt_value(data, META_ITXT_KEYWORD)
            && let Ok(parsed) = serde_json::from_str::<ImageMetadataPayload>(&json_str)
        {
            return Ok(Some(parsed));
        } else if chunk_type == b"tEXt" {
            if let Some(val) = parse_text_value(data, META_ITXT_KEYWORD) {
                fallback_text_json = Some(val);
            } else if let Some(val) = parse_text_value(data, PARAM_TEXT_KEYWORD) {
                fallback_params = Some(val);
            }
        }

        pos = chunk_end;
        if chunk_type == b"IEND" {
            break;
        }
    }

    if let Some(json_str) = fallback_text_json
        && let Ok(parsed) = serde_json::from_str::<ImageMetadataPayload>(&json_str)
    {
        return Ok(Some(parsed));
    }
    if let Some(raw_params) = fallback_params
        && let Some(parsed) = parse_a1111_parameters(&raw_params)
    {
        return Ok(Some(parsed));
    }

    Ok(None)
}

fn detect_image_mime_and_ext(data_url: &str, bytes: &[u8]) -> (&'static str, &'static str) {
    let lower = data_url.trim().to_ascii_lowercase();
    if lower.starts_with("data:image/jpeg")
        || lower.starts_with("data:image/jpg")
        || bytes.starts_with(&[0xff, 0xd8, 0xff])
    {
        ("image/jpeg", "jpg")
    } else {
        ("image/png", "png")
    }
}

fn is_safe_bundle_entry(name: &str) -> bool {
    if name.is_empty() || name.starts_with('/') || name.contains('\\') || name.contains(':') {
        return false;
    }
    Path::new(name)
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
}

fn count_refs_json(raw: Option<&str>) -> usize {
    raw.and_then(|s| serde_json::from_str::<Vec<StoredReferenceRecord>>(s).ok())
        .map(|v| v.len())
        .unwrap_or(0)
}

fn remove_ref_storage(file_path: &str, id: &str, refs_json: Option<&str>) {
    if let Some(raw) = refs_json
        && let Ok(records) = serde_json::from_str::<Vec<StoredReferenceRecord>>(raw)
    {
        for rec in records {
            let _ = fs::remove_file(&rec.file_path);
            if let Some(mp) = rec.mask_path {
                let _ = fs::remove_file(mp);
            }
        }
    }
    if let Some(out_dir) = Path::new(file_path).parent() {
        let ref_dir = out_dir.join(".refs").join(id);
        let _ = fs::remove_dir_all(ref_dir);
    }
}

fn read_refs_from_records(
    records: &[StoredReferenceRecord],
) -> Result<Vec<GalleryReferenceImage>, String> {
    let mut out = Vec::with_capacity(records.len());
    for rec in records {
        let bytes = fs::read(&rec.file_path)
            .map_err(|e| format!("讀取參考圖檔案失敗 {}: {}", rec.file_path, e))?;
        let mime = if rec.mime.trim().is_empty() {
            "image/png"
        } else {
            rec.mime.as_str()
        };
        let mask_data_url = match rec.mask_path.as_deref() {
            Some(mp) if !mp.trim().is_empty() => match fs::read(mp) {
                Ok(mb) => Some(format!("data:image/png;base64,{}", encode_base64(&mb))),
                Err(_) => None,
            },
            _ => None,
        };
        out.push(GalleryReferenceImage {
            name: rec.name.clone(),
            data_url: format!("data:{};base64,{}", mime, encode_base64(&bytes)),
            mask_data_url,
        });
    }
    Ok(out)
}

/// 將圖片、參數、參考圖／遮罩與標籤封裝成 `.gufopkg`（ZIP 容器）位元組。
pub fn build_bundle_bytes(
    png_bytes: &[u8],
    meta: &ImageMetadataPayload,
    elapsed_ms: u64,
    references: &[GalleryReferenceImage],
    tags: &[String],
) -> Result<Vec<u8>, String> {
    let png_with_meta = inject_png_metadata(png_bytes, meta)?;
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut zip = ZipWriter::new(&mut cursor);
        let stored_opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        let deflated_opts =
            SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        zip.start_file(BUNDLE_IMAGE_NAME, stored_opts)
            .map_err(|e| format!("建立作品包圖片項目失敗：{}", e))?;
        zip.write_all(&png_with_meta)
            .map_err(|e| format!("寫入作品包圖片失敗：{}", e))?;

        let mut ref_manifests = Vec::with_capacity(references.len());
        for (idx, r) in references.iter().enumerate() {
            let bytes = decode_base64(&r.data_url)?;
            let (mime, ext) = detect_image_mime_and_ext(&r.data_url, &bytes);
            let file_entry = format!("refs/ref-{}.{}", idx, ext);
            zip.start_file(&file_entry, stored_opts)
                .map_err(|e| format!("建立作品包參考圖項目失敗：{}", e))?;
            zip.write_all(&bytes)
                .map_err(|e| format!("寫入作品包參考圖失敗：{}", e))?;

            let mask_file = if let Some(ref mask_url) = r.mask_data_url
                && !mask_url.trim().is_empty()
            {
                let mask_bytes = decode_base64(mask_url)?;
                let mask_entry = format!("refs/mask-{}.png", idx);
                zip.start_file(&mask_entry, stored_opts)
                    .map_err(|e| format!("建立作品包遮罩項目失敗：{}", e))?;
                zip.write_all(&mask_bytes)
                    .map_err(|e| format!("寫入作品包遮罩失敗：{}", e))?;
                Some(mask_entry)
            } else {
                None
            };

            ref_manifests.push(BundleReferenceManifest {
                name: r.name.clone(),
                file: file_entry,
                mime: mime.to_string(),
                mask_file,
            });
        }

        let manifest = BundleManifest {
            version: BUNDLE_FORMAT_VERSION,
            image: BUNDLE_IMAGE_NAME.to_string(),
            metadata: meta.clone(),
            elapsed_ms,
            references: ref_manifests,
            tags: normalize_tags(tags.to_vec()),
        };
        let manifest_json = serde_json::to_vec_pretty(&manifest)
            .map_err(|e| format!("序列化作品包清單失敗：{}", e))?;
        zip.start_file(BUNDLE_MANIFEST_NAME, deflated_opts)
            .map_err(|e| format!("建立作品包清單項目失敗：{}", e))?;
        zip.write_all(&manifest_json)
            .map_err(|e| format!("寫入作品包清單失敗：{}", e))?;

        zip.finish()
            .map_err(|e| format!("完成封裝作品包失敗：{}", e))?;
    }
    Ok(cursor.into_inner())
}

/// 解析 `.gufopkg`（ZIP 容器）位元組，還原圖片、參數與參考圖／遮罩。
pub fn parse_bundle_bytes(zip_bytes: &[u8]) -> Result<ParsedImageBundle, String> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes))
        .map_err(|e| format!("不是有效的 Gufo 作品包（.gufopkg）：{}", e))?;

    let manifest_raw = {
        let mut entry = archive
            .by_name(BUNDLE_MANIFEST_NAME)
            .map_err(|_| "作品包缺少 manifest.json".to_string())?;
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("讀取作品包清單失敗：{}", e))?;
        buf
    };

    let manifest: BundleManifest = serde_json::from_slice(&manifest_raw)
        .map_err(|e| format!("解析作品包清單失敗：{}", e))?;
    if manifest.version != BUNDLE_FORMAT_VERSION {
        return Err(format!("不支援的作品包版本：v{}", manifest.version));
    }
    if !is_safe_bundle_entry(&manifest.image) {
        return Err("作品包內的圖片路徑不合法".to_string());
    }

    let image_bytes = {
        let mut entry = archive
            .by_name(&manifest.image)
            .map_err(|_| format!("作品包缺少主圖片：{}", manifest.image))?;
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .map_err(|e| format!("讀取作品包主圖片失敗：{}", e))?;
        buf
    };
    if image_bytes.len() < 8 || image_bytes[..8] != PNG_SIGNATURE {
        return Err("作品包內的主圖片不是有效的 PNG 格式".to_string());
    }

    let mut references = Vec::with_capacity(manifest.references.len());
    for r in manifest.references {
        if !is_safe_bundle_entry(&r.file) {
            return Err(format!("作品包內的參考圖路徑不合法：{}", r.file));
        }
        let ref_bytes = {
            let mut entry = archive
                .by_name(&r.file)
                .map_err(|_| format!("作品包缺少參考圖：{}", r.file))?;
            let mut buf = Vec::new();
            entry
                .read_to_end(&mut buf)
                .map_err(|e| format!("讀取作品包參考圖失敗：{}", e))?;
            buf
        };
        let mime = if r.mime.trim().is_empty() {
            detect_image_mime_and_ext("", &ref_bytes).0.to_string()
        } else {
            r.mime
        };

        let mask_data_url = if let Some(ref mask_entry) = r.mask_file {
            if !is_safe_bundle_entry(mask_entry) {
                return Err(format!("作品包內的遮罩路徑不合法：{}", mask_entry));
            }
            let mask_bytes = {
                let mut entry = archive
                    .by_name(mask_entry)
                    .map_err(|_| format!("作品包缺少遮罩檔案：{}", mask_entry))?;
                let mut buf = Vec::new();
                entry
                    .read_to_end(&mut buf)
                    .map_err(|e| format!("讀取作品包遮罩失敗：{}", e))?;
                buf
            };
            Some(format!("data:image/png;base64,{}", encode_base64(&mask_bytes)))
        } else {
            None
        };

        references.push(GalleryReferenceImage {
            name: r.name,
            data_url: format!("data:{};base64,{}", mime, encode_base64(&ref_bytes)),
            mask_data_url,
        });
    }

    Ok(ParsedImageBundle {
        base64_data: encode_base64(&image_bytes),
        metadata: manifest.metadata,
        elapsed_ms: manifest.elapsed_ms,
        references,
        tags: normalize_tags(manifest.tags),
    })
}

/// 以 SQLite（依專案分片）+ 輸出目錄持久化管理 Image Studio Pro 生成作品與縮圖快取。
pub struct ImageGalleryStore {
    db_path: PathBuf,
    default_output_dir: PathBuf,
    ctx: Arc<Mutex<Option<GalleryDbContext>>>,
}

impl Default for ImageGalleryStore {
    fn default() -> Self {
        Self::new()
    }
}

impl ImageGalleryStore {
    pub fn new() -> Self {
        let base = GufoManager::app_base_dir();
        Self::with_paths(
            base.join("gufo-studio-gallery.db"),
            base.join("gufo-images"),
        )
    }

    pub fn with_paths(db_path: PathBuf, default_output_dir: PathBuf) -> Self {
        Self {
            db_path,
            default_output_dir,
            ctx: Arc::new(Mutex::new(None)),
        }
    }

    pub(crate) async fn run_ctx<F, T>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut GalleryDbContext) -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        let db_path = self.db_path.clone();
        let default_dir = self.default_output_dir.clone();
        let ctx_arc = self.ctx.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = ctx_arc
                .lock()
                .map_err(|_| "畫廊資料庫鎖定失敗".to_string())?;
            if guard.is_none() {
                if let Some(parent) = db_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("建立畫廊資料庫目錄失敗：{}", e))?;
                }
                let conn = Connection::open(&db_path)
                    .map_err(|e| format!("開啟畫廊 SQLite 失敗：{}", e))?;
                let projects_dir = projects_dir_from_db_path(&db_path);
                let mut ctx = GalleryDbContext::new(conn, projects_dir, default_dir);
                init_gallery_schema_and_migrate(&mut ctx)?;
                *guard = Some(ctx);
            }
            let ctx = guard.as_mut().expect("gallery context initialized above");
            f(ctx)
        })
        .await
        .map_err(|e| format!("畫廊工作執行緒異常：{}", e))?
    }

    pub(crate) async fn run_db<F, T>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut Connection, &Path) -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        self.run_ctx(move |ctx| f(&mut ctx.index, &ctx.default_output_dir))
            .await
    }

    pub async fn get_settings(&self) -> Result<ImageGallerySettings, String> {
        self.run_db(|conn, default_dir| Ok(get_settings_sync(conn, default_dir)))
            .await
    }

    pub async fn save_settings(
        &self,
        output_dir: String,
        auto_save: bool,
    ) -> Result<ImageGallerySettings, String> {
        self.run_db(move |conn, default_dir| {
            let trimmed = output_dir.trim();
            let target_dir = if trimmed.is_empty() {
                default_dir.to_string_lossy().to_string()
            } else {
                trimmed.to_string()
            };
            let dir_path = Path::new(&target_dir);
            fs::create_dir_all(dir_path)
                .map_err(|e| format!("無法建立或存取輸出目錄 {}: {}", target_dir, e))?;

            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟設定交易失敗：{}", e))?;
            tx.execute(
                "INSERT INTO gallery_settings (key, value) VALUES ('output_dir', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![&target_dir],
            )
            .map_err(|e| format!("儲存輸出目錄失敗：{}", e))?;
            tx.execute(
                "INSERT INTO gallery_settings (key, value) VALUES ('auto_save', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![if auto_save { "1" } else { "0" }],
            )
            .map_err(|e| format!("儲存自動存檔設定失敗：{}", e))?;
            tx.commit()
                .map_err(|e| format!("提交畫廊設定失敗：{}", e))?;

            Ok(ImageGallerySettings {
                output_dir: target_dir,
                auto_save,
            })
        })
        .await
    }

    pub async fn save_item(
        &self,
        environment_id: String,
        req: SaveGalleryImageRequest,
    ) -> Result<ImageGalleryItem, String> {
        self.run_ctx(move |ctx| {
            let settings = get_settings_sync(&ctx.index, &ctx.default_output_dir);
            let out_dir = PathBuf::from(&settings.output_dir);
            fs::create_dir_all(&out_dir)
                .map_err(|e| format!("無法建立輸出目錄 {}: {}", out_dir.display(), e))?;

            let raw_png = decode_base64(&req.base64_data)?;
            let now = req.metadata.created_at.unwrap_or_else(now_unix_millis);
            let mut meta = req.metadata;
            meta.created_at = Some(now);
            let png_with_meta = inject_png_metadata(&raw_png, &meta)?;

            let id = next_gallery_id();
            let file_name = format!("gufo-{}.png", id.trim_start_matches("img_"));
            let file_path = out_dir.join(&file_name);
            fs::write(&file_path, &png_with_meta)
                .map_err(|e| format!("寫入生成圖片失敗 {}: {}", file_path.display(), e))?;

            let mut thumb_path_str: Option<String> = None;
            if let Some(ref thumb_b64) = req.thumbnail_base64
                && !thumb_b64.trim().is_empty()
                && let Ok(thumb_bytes) = decode_base64(thumb_b64)
                && !thumb_bytes.is_empty()
            {
                let thumb_dir = out_dir.join(".thumbs");
                if fs::create_dir_all(&thumb_dir).is_ok() {
                    let t_path = thumb_dir.join(format!("{}.jpg", id));
                    if fs::write(&t_path, thumb_bytes).is_ok() {
                        thumb_path_str = Some(t_path.to_string_lossy().to_string());
                    }
                }
            }

            let mut stored_refs: Vec<StoredReferenceRecord> = Vec::new();
            if !req.references.is_empty() {
                let ref_dir = out_dir.join(".refs").join(&id);
                fs::create_dir_all(&ref_dir)
                    .map_err(|e| format!("無法建立參考圖目錄 {}: {}", ref_dir.display(), e))?;
                for (idx, r) in req.references.iter().enumerate() {
                    let ref_bytes = decode_base64(&r.data_url)?;
                    let (mime, ext) = detect_image_mime_and_ext(&r.data_url, &ref_bytes);
                    let r_path = ref_dir.join(format!("ref-{}.{}", idx, ext));
                    fs::write(&r_path, &ref_bytes)
                        .map_err(|e| format!("寫入參考圖失敗 {}: {}", r_path.display(), e))?;

                    let mask_path = if let Some(ref mask_url) = r.mask_data_url
                        && !mask_url.trim().is_empty()
                    {
                        let mask_bytes = decode_base64(mask_url)?;
                        let m_path = ref_dir.join(format!("mask-{}.png", idx));
                        fs::write(&m_path, &mask_bytes)
                            .map_err(|e| format!("寫入遮罩失敗 {}: {}", m_path.display(), e))?;
                        Some(m_path.to_string_lossy().to_string())
                    } else {
                        None
                    };

                    stored_refs.push(StoredReferenceRecord {
                        name: r.name.clone(),
                        file_path: r_path.to_string_lossy().to_string(),
                        mime: mime.to_string(),
                        mask_path,
                    });
                }
            }
            let reference_count = stored_refs.len();
            let refs_json = if stored_refs.is_empty() {
                None
            } else {
                serde_json::to_string(&stored_refs).ok()
            };

            let tags = normalize_tags(req.tags);
            let tags_json = if tags.is_empty() {
                None
            } else {
                serde_json::to_string(&tags).ok()
            };
            let loras_json = if meta.loras.is_empty() {
                None
            } else {
                serde_json::to_string(&meta.loras).ok()
            };
            let file_path_str = file_path.to_string_lossy().to_string();

            let owner_shard = shard_key(&environment_id, req.project_id.as_deref());
            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            let resolved_folder_id = resolve_valid_folder_id(
                shard,
                &environment_id,
                req.project_id.as_deref(),
                req.folder_id.as_deref(),
            )?;

            shard
                .execute(
                    "INSERT INTO gallery_images (
                       id, environment_id, file_path, thumb_path, prompt, negative_prompt, model_name,
                       mode, size, steps, seed, guidance_scale, strength, background,
                       loras_json, elapsed_ms, favorite, source_ref_thumb, created_at,
                       project_id, refs_json, tags_json, folder_id
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 0, ?17, ?18, ?19, ?20, ?21, ?22)",
                    params![
                        id,
                        environment_id,
                        file_path_str,
                        thumb_path_str,
                        meta.prompt,
                        meta.negative_prompt,
                        meta.model_name,
                        meta.mode,
                        meta.size,
                        meta.steps as i64,
                        meta.seed,
                        meta.guidance_scale,
                        meta.strength,
                        meta.background,
                        loras_json,
                        req.elapsed_ms as i64,
                        req.source_ref_thumb,
                        now as i64,
                        req.project_id,
                        refs_json,
                        tags_json,
                        resolved_folder_id,
                    ],
                )
                .map_err(|e| format!("寫入畫廊索引失敗：{}", e))?;

            let idx_res = (|| -> Result<(), String> {
                let tx = index
                    .transaction()
                    .map_err(|e| format!("開啟寫入畫廊主索引交易失敗：{}", e))?;
                tx.execute(
                    "INSERT INTO gallery_image_index (image_id, owner_shard, environment_id)
                     VALUES (?1, ?2, ?3)",
                    params![&id, &owner_shard, &environment_id],
                )
                .map_err(|e| format!("寫入畫廊主索引失敗：{}", e))?;
                insert_image_project_link(
                    &tx,
                    &id,
                    req.project_id.as_deref(),
                    resolved_folder_id.as_deref(),
                    now as i64,
                )?;
                tx.commit()
                    .map_err(|e| format!("提交畫廊主索引交易失敗：{}", e))?;
                Ok(())
            })();
            if let Err(e) = idx_res {
                let _ = shard.execute("DELETE FROM gallery_images WHERE id = ?1", params![&id]);
                return Err(e);
            }

            Ok(ImageGalleryItem {
                id,
                file_path: file_path_str,
                file_name,
                has_thumb: thumb_path_str.is_some(),
                prompt: meta.prompt,
                negative_prompt: meta.negative_prompt,
                model_name: meta.model_name,
                mode: meta.mode,
                size: meta.size,
                steps: meta.steps,
                seed: meta.seed,
                guidance_scale: meta.guidance_scale,
                strength: meta.strength,
                background: meta.background,
                loras: meta.loras,
                elapsed_ms: req.elapsed_ms,
                favorite: false,
                source_ref_thumb: req.source_ref_thumb,
                reference_count,
                tags,
                folder_id: resolved_folder_id,
                project_ids: vec![req.project_id],
                created_at: now,
            })
        })
        .await
    }

    /// 只列出屬於 `environment_id` 與 `project_id` 的圖片；`project_id` 為 `None` 代表該環境的「一般」。
    #[allow(clippy::too_many_arguments)]
    pub async fn list_items(
        &self,
        environment_id: String,
        project_id: Option<String>,
        query: Option<String>,
        model: Option<String>,
        favorites_only: Option<bool>,
        tag: Option<String>,
        seed: Option<i64>,
        folder_id: Option<String>,
        include_subfolders: Option<bool>,
        limit: Option<usize>,
        offset: Option<usize>,
    ) -> Result<Vec<ImageGalleryItem>, String> {
        self.run_ctx(move |ctx| {
            let pkey = gallery_project_key(project_id.as_deref()).to_string();

            // 資料夾篩選集合取自檢視專案自己的分片
            let allowed_folders: Option<HashSet<Option<String>>> = if let Some(ref fid) = folder_id {
                let tf = fid.trim();
                if tf == "__unclassified__" {
                    let mut s = HashSet::new();
                    s.insert(None);
                    Some(s)
                } else if !tf.is_empty() && tf != "__all__" {
                    if include_subfolders.unwrap_or(true) {
                        let viewing_shard = shard_key(&environment_id, project_id.as_deref());
                        let shard = ctx.open_shard(&viewing_shard)?;
                        let ids = collect_subtree_folder_ids(
                            shard,
                            &environment_id,
                            project_id.as_deref(),
                            tf,
                        )?;
                        Some(ids.into_iter().map(Some).collect())
                    } else {
                        let mut s = HashSet::new();
                        s.insert(Some(tf.to_string()));
                        Some(s)
                    }
                } else {
                    None
                }
            } else {
                None
            };
            if let Some(ref allowed) = allowed_folders
                && allowed.is_empty()
            {
                return Ok(Vec::new());
            }

            let mut by_shard: HashMap<String, Vec<(String, Option<String>)>> = HashMap::new();
            {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT i.image_id, i.owner_shard, p.folder_id
                         FROM gallery_image_projects p
                         INNER JOIN gallery_image_index i ON i.image_id = p.image_id
                         WHERE i.environment_id = ?1 AND p.project_key = ?2",
                    )
                    .map_err(|e| format!("查詢畫廊索引失敗：{}", e))?;
                let rows = stmt
                    .query_map(params![&environment_id, &pkey], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })
                    .map_err(|e| format!("讀取畫廊索引失敗：{}", e))?;
                for row in rows {
                    let (img_id, owner_shard, mem_folder) =
                        row.map_err(|e| format!("解析畫廊索引失敗：{}", e))?;
                    if let Some(ref allowed) = allowed_folders
                        && !allowed.contains(&mem_folder)
                    {
                        continue;
                    }
                    by_shard
                        .entry(owner_shard)
                        .or_default()
                        .push((img_id, mem_folder));
                }
            }
            if by_shard.is_empty() {
                return Ok(Vec::new());
            }

            let mut items = Vec::new();
            for (owner_shard, entries) in by_shard {
                let folder_by_id: HashMap<String, Option<String>> = entries
                    .iter()
                    .map(|(id, fid)| (id.clone(), fid.clone()))
                    .collect();
                let mut conditions: Vec<String> = Vec::new();
                let mut sql_params: Vec<rusqlite::types::Value> = Vec::new();

                let mut id_placeholders = Vec::with_capacity(entries.len());
                for (id, _) in &entries {
                    sql_params.push(rusqlite::types::Value::Text(id.clone()));
                    id_placeholders.push(format!("?{}", sql_params.len()));
                }
                conditions.push(format!("id IN ({})", id_placeholders.join(", ")));

                if favorites_only.unwrap_or(false) {
                    conditions.push("favorite != 0".to_string());
                }
                if let Some(ref m) = model {
                    let tm = m.trim();
                    if !tm.is_empty() && tm != "__all__" {
                        sql_params.push(rusqlite::types::Value::Text(tm.to_string()));
                        conditions.push(format!("model_name = ?{}", sql_params.len()));
                    }
                }
                if let Some(ref tg) = tag {
                    let clean = tg.trim().trim_start_matches('#').trim();
                    if !clean.is_empty() {
                        sql_params.push(rusqlite::types::Value::Text(clean.to_string()));
                        conditions.push(format!(
                            "EXISTS (SELECT 1 FROM json_each(COALESCE(tags_json, '[]')) WHERE LOWER(value) = LOWER(?{}))",
                            sql_params.len()
                        ));
                    }
                }
                if let Some(s) = seed {
                    sql_params.push(rusqlite::types::Value::Integer(s));
                    conditions.push(format!("seed = ?{}", sql_params.len()));
                }
                if let Some(ref q) = query {
                    let tq = q.trim();
                    if !tq.is_empty() {
                        let pat = format!("%{}%", tq.to_lowercase());
                        sql_params.push(rusqlite::types::Value::Text(pat));
                        let p_idx = sql_params.len();
                        conditions.push(format!(
                            "(LOWER(prompt) LIKE ?{0} OR LOWER(negative_prompt) LIKE ?{0} OR LOWER(model_name) LIKE ?{0} OR LOWER(COALESCE(tags_json, '')) LIKE ?{0} OR CAST(seed AS TEXT) LIKE ?{0})",
                            p_idx
                        ));
                    }
                }

                let sql = format!(
                    "SELECT id, file_path, thumb_path, prompt, negative_prompt, model_name,
                            mode, size, steps, seed, guidance_scale, strength, background,
                            loras_json, elapsed_ms, favorite, source_ref_thumb, created_at, refs_json,
                            tags_json, folder_id
                     FROM gallery_images
                     WHERE {}",
                    conditions.join(" AND ")
                );
                let shard = ctx.open_shard(&owner_shard)?;
                let mut stmt = shard
                    .prepare(&sql)
                    .map_err(|e| format!("查詢畫廊列表失敗：{}", e))?;
                let rows = stmt
                    .query_map(rusqlite::params_from_iter(sql_params), map_gallery_row)
                    .map_err(|e| format!("讀取畫廊列表失敗：{}", e))?;
                for row in rows {
                    let mut item = row.map_err(|e| format!("解析畫廊項目失敗：{}", e))?;
                    if let Some(mem_folder) = folder_by_id.get(&item.id) {
                        item.folder_id = mem_folder.clone();
                    }
                    items.push(item);
                }
            }

            items.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| a.id.cmp(&b.id)));
            let off = offset.unwrap_or(0);
            let lim = limit.unwrap_or(200).clamp(1, 1000);
            let mut sliced: Vec<ImageGalleryItem> = items.into_iter().skip(off).take(lim).collect();
            for item in &mut sliced {
                item.project_ids = list_image_project_ids(&ctx.index, &item.id)?;
            }
            Ok(sliced)
        })
        .await
    }

    pub async fn count_items(
        &self,
        environment_id: String,
        project_id: Option<String>,
    ) -> Result<usize, String> {
        self.run_db(move |conn, _| {
            let pkey = gallery_project_key(project_id.as_deref());
            conn.query_row(
                "SELECT COUNT(*) FROM gallery_image_index i
                 INNER JOIN gallery_image_projects p ON p.image_id = i.image_id
                 WHERE i.environment_id = ?1 AND p.project_key = ?2",
                params![environment_id, pkey],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n.max(0) as usize)
            .map_err(|e| format!("查詢畫廊數量失敗：{}", e))
        })
        .await
    }

    pub async fn get_item_environment_id(&self, id: String) -> Result<Option<String>, String> {
        self.run_db(move |conn, _| {
            conn.query_row(
                "SELECT environment_id FROM gallery_image_index WHERE image_id = ?1",
                params![&id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| format!("查詢圖片所屬環境失敗：{}", e))
        })
        .await
    }

    pub async fn all_items_in_environment(
        &self,
        ids: Vec<String>,
        environment_id: String,
    ) -> Result<bool, String> {
        if ids.is_empty() {
            return Ok(true);
        }
        self.run_db(move |conn, _| {
            let placeholders = std::iter::repeat_n("?", ids.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT COUNT(*) FROM gallery_image_index
                 WHERE image_id IN ({placeholders}) AND environment_id != ?{}",
                ids.len() + 1
            );
            let mut params_vec: Vec<&dyn rusqlite::ToSql> =
                ids.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
            params_vec.push(&environment_id);
            let count: i64 = conn
                .query_row(&sql, params_vec.as_slice(), |r| r.get(0))
                .map_err(|e| format!("查詢圖片批次環境歸屬失敗：{}", e))?;
            Ok(count == 0)
        })
        .await
    }

    pub async fn update_project_environment(
        &self,
        project_id: String,
        target_env_id: String,
    ) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let pkey = gallery_project_key(Some(&project_id));
            let linked: Vec<(String, String)> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT p.image_id, i.owner_shard
                         FROM gallery_image_projects p
                         INNER JOIN gallery_image_index i ON i.image_id = p.image_id
                         WHERE p.project_key = ?1",
                    )
                    .map_err(|e| format!("查詢專案圖片關聯失敗：{}", e))?;
                stmt.query_map(params![pkey], |r| Ok((r.get(0)?, r.get(1)?)))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取專案圖片關聯失敗：{}", e))?
            };
            for (img_id, owner_shard) in linked {
                let other_count: i64 = ctx
                    .index
                    .query_row(
                        "SELECT COUNT(*) FROM gallery_image_projects
                         WHERE image_id = ?1 AND project_key != ?2",
                        params![&img_id, pkey],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查圖片共享關聯失敗：{}", e))?;
                if other_count > 0 {
                    // 跨專案共享的圖片留在原環境，僅解除移出專案的關聯
                    ctx.index
                        .execute(
                            "DELETE FROM gallery_image_projects WHERE image_id = ?1 AND project_key = ?2",
                            params![&img_id, pkey],
                        )
                        .map_err(|e| format!("解除跨環境共享圖片關聯失敗：{}", e))?;
                    sync_image_primary_or_relocate(ctx, &img_id, &owner_shard)?;
                } else {
                    ctx.index
                        .execute(
                            "UPDATE gallery_image_index SET environment_id = ?1 WHERE image_id = ?2",
                            params![&target_env_id, &img_id],
                        )
                        .map_err(|e| format!("移動專案圖片環境索引失敗：{}", e))?;
                    let shard = ctx.open_shard(&owner_shard)?;
                    shard
                        .execute(
                            "UPDATE gallery_images SET environment_id = ?1 WHERE id = ?2",
                            params![&target_env_id, &img_id],
                        )
                        .map_err(|e| format!("移動專案圖片環境歸屬失敗：{}", e))?;
                }
            }

            let folder_shards: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT DISTINCT owner_shard FROM gallery_folder_index WHERE project_id = ?1",
                    )
                    .map_err(|e| format!("查詢專案圖片資料夾分片失敗：{}", e))?;
                stmt.query_map(params![&project_id], |r| r.get::<_, String>(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取專案圖片資料夾分片失敗：{}", e))?
            };
            ctx.index
                .execute(
                    "UPDATE gallery_folder_index SET environment_id = ?1 WHERE project_id = ?2",
                    params![&target_env_id, &project_id],
                )
                .map_err(|e| format!("移動專案圖片資料夾環境索引失敗：{}", e))?;
            for fs_key in folder_shards {
                let shard = ctx.open_shard(&fs_key)?;
                shard
                    .execute(
                        "UPDATE gallery_folders SET environment_id = ?1 WHERE project_id = ?2",
                        params![&target_env_id, &project_id],
                    )
                    .map_err(|e| format!("移動專案圖片資料夾環境歸屬失敗：{}", e))?;
            }
            Ok(())
        })
        .await
    }

    pub async fn move_environment_images_to_public(
        &self,
        environment_id: String,
    ) -> Result<(), String> {
        if environment_id == crate::environment_lock::PUBLIC_ENVIRONMENT_ID {
            return Ok(());
        }
        self.run_ctx(move |ctx| {
            let src_general = shard_key(&environment_id, None);
            let dst_general = shard_key(crate::environment_lock::PUBLIC_ENVIRONMENT_ID, None);

            // 1. 先將 _general_<env> 的資料夾搬至 _general
            let gen_folders: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT folder_id FROM gallery_folder_index
                         WHERE environment_id = ?1 AND owner_shard = ?2",
                    )
                    .map_err(|e| format!("查詢環境圖片資料夾失敗：{}", e))?;
                stmt.query_map(params![&environment_id, &src_general], |r| r.get::<_, String>(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取環境圖片資料夾失敗：{}", e))?
            };
            if !gen_folders.is_empty() {
                relocate_folders_between_shards(
                    ctx,
                    &src_general,
                    &dst_general,
                    &environment_id,
                    None,
                    "public",
                    None,
                )?;
            }

            // 2. 將 _general_<env> 的圖片搬至 _general
            let gen_images: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT image_id FROM gallery_image_index
                         WHERE environment_id = ?1 AND owner_shard = ?2",
                    )
                    .map_err(|e| format!("查詢環境一般圖片失敗：{}", e))?;
                stmt.query_map(params![&environment_id, &src_general], |r| r.get::<_, String>(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取環境一般圖片失敗：{}", e))?
            };
            for img_id in gen_images {
                let primary = first_project_id_and_folder(&ctx.index, &img_id)?;
                let (pid, fid) = primary.unwrap_or((None, None));
                let target_shard = shard_key("public", pid.as_deref());
                relocate_gallery_item_sync(
                    ctx,
                    &img_id,
                    &src_general,
                    &target_shard,
                    pid.as_deref(),
                    fid.as_deref(),
                    "public",
                )?;
            }
            ctx.remove_gallery_shard(&src_general);

            // 3. 更新其餘具名專案分片內的 environment_id
            let folder_shards: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT DISTINCT owner_shard FROM gallery_folder_index WHERE environment_id = ?1",
                    )
                    .map_err(|e| format!("查詢環境資料夾分片失敗：{}", e))?;
                stmt.query_map(params![&environment_id], |r| r.get::<_, String>(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取環境資料夾分片失敗：{}", e))?
            };
            let image_shards: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT DISTINCT owner_shard FROM gallery_image_index WHERE environment_id = ?1",
                    )
                    .map_err(|e| format!("查詢環境圖片分片失敗：{}", e))?;
                stmt.query_map(params![&environment_id], |r| r.get::<_, String>(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取環境圖片分片失敗：{}", e))?
            };
            ctx.index
                .execute(
                    "UPDATE gallery_folder_index SET environment_id = 'public' WHERE environment_id = ?1",
                    params![&environment_id],
                )
                .map_err(|e| format!("將環境圖片資料夾索引移回公開環境失敗：{}", e))?;
            ctx.index
                .execute(
                    "UPDATE gallery_image_index SET environment_id = 'public' WHERE environment_id = ?1",
                    params![&environment_id],
                )
                .map_err(|e| format!("將環境圖片索引移回公開環境失敗：{}", e))?;
            for sk in folder_shards {
                let shard = ctx.open_shard(&sk)?;
                shard
                    .execute(
                        "UPDATE gallery_folders SET environment_id = 'public' WHERE environment_id = ?1",
                        params![&environment_id],
                    )
                    .map_err(|e| format!("將環境圖片資料夾移回公開環境失敗：{}", e))?;
            }
            for sk in image_shards {
                let shard = ctx.open_shard(&sk)?;
                shard
                    .execute(
                        "UPDATE gallery_images SET environment_id = 'public' WHERE environment_id = ?1",
                        params![&environment_id],
                    )
                    .map_err(|e| format!("將環境圖片移回公開環境失敗：{}", e))?;
            }
            Ok(())
        })
        .await
    }

    pub async fn delete_environment_images(
        &self,
        environment_id: String,
        delete_files: bool,
    ) -> Result<usize, String> {
        self.run_ctx(move |ctx| {
            let mut affected_shards: HashSet<String> = HashSet::new();
            {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT DISTINCT owner_shard FROM gallery_image_index WHERE environment_id = ?1",
                    )
                    .map_err(|e| format!("查詢環境圖片分片失敗：{}", e))?;
                for r in stmt
                    .query_map(params![&environment_id], |r| r.get::<_, String>(0))
                    .map_err(|e| format!("讀取環境圖片分片失敗：{}", e))?
                {
                    affected_shards.insert(r.map_err(|e| e.to_string())?);
                }
            }
            {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT DISTINCT owner_shard FROM gallery_folder_index WHERE environment_id = ?1",
                    )
                    .map_err(|e| format!("查詢環境資料夾分片失敗：{}", e))?;
                for r in stmt
                    .query_map(params![&environment_id], |r| r.get::<_, String>(0))
                    .map_err(|e| format!("讀取環境資料夾分片失敗：{}", e))?
                {
                    affected_shards.insert(r.map_err(|e| e.to_string())?);
                }
            }
            if environment_id != crate::environment_lock::PUBLIC_ENVIRONMENT_ID {
                affected_shards.insert(shard_key(&environment_id, None));
            }

            let mut entries = Vec::new();
            for sk in &affected_shards {
                if !ctx.shard_db_path(sk).exists() {
                    continue;
                }
                let shard = ctx.open_shard(sk)?;
                let mut stmt = shard
                    .prepare("SELECT id, file_path, thumb_path, refs_json FROM gallery_images WHERE environment_id = ?1")
                    .map_err(|e| format!("查詢環境畫廊檔案失敗：{}", e))?;
                let rows: Vec<(String, String, Option<String>, Option<String>)> = stmt
                    .query_map(params![&environment_id], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                    })
                    .map_err(|e| format!("讀取環境畫廊檔案失敗：{}", e))?
                    .filter_map(Result::ok)
                    .collect();
                entries.extend(rows);
            }

            let count = ctx
                .index
                .execute(
                    "DELETE FROM gallery_image_index WHERE environment_id = ?1",
                    params![&environment_id],
                )
                .map_err(|e| format!("刪除環境畫廊主索引失敗：{}", e))?;
            ctx.index
                .execute(
                    "DELETE FROM gallery_folder_index WHERE environment_id = ?1",
                    params![&environment_id],
                )
                .map_err(|e| format!("刪除環境圖片資料夾索引失敗：{}", e))?;

            for sk in affected_shards {
                if !ctx.shard_db_path(&sk).exists() {
                    continue;
                }
                let empty = {
                    let shard = ctx.open_shard(&sk)?;
                    shard
                        .execute(
                            "DELETE FROM gallery_images WHERE environment_id = ?1",
                            params![&environment_id],
                        )
                        .map_err(|e| format!("刪除環境畫廊分片失敗：{}", e))?;
                    shard
                        .execute(
                            "DELETE FROM gallery_folders WHERE environment_id = ?1",
                            params![&environment_id],
                        )
                        .map_err(|e| format!("刪除環境圖片資料夾分片失敗：{}", e))?;
                    is_gallery_shard_empty(shard)?
                };
                if empty && sk != "_general" {
                    ctx.remove_gallery_shard(&sk);
                }
            }

            for (id, fp, tp, refs_json) in entries {
                remove_ref_storage(&fp, &id, refs_json.as_deref());
                if let Some(thumb) = tp {
                    let _ = fs::remove_file(thumb);
                }
                if delete_files {
                    let _ = fs::remove_file(fp);
                }
            }
            Ok(count)
        })
        .await
    }

    // ── 畫廊樹狀分類資料夾 CRUD ──

    pub async fn get_folder_environment_id(&self, id: String) -> Result<Option<String>, String> {
        self.run_db(move |conn, _| {
            conn.query_row(
                "SELECT environment_id FROM gallery_folder_index WHERE folder_id = ?1",
                params![&id],
                |r| r.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| format!("查詢圖片資料夾環境歸屬失敗：{}", e))
        })
        .await
    }

    pub async fn list_folders(
        &self,
        environment_id: String,
        project_id: Option<String>,
    ) -> Result<Vec<GalleryFolder>, String> {
        self.run_ctx(move |ctx| {
            let sk = shard_key(&environment_id, project_id.as_deref());
            if !ctx.shard_db_path(&sk).exists() {
                return Ok(Vec::new());
            }
            let shard = ctx.open_shard(&sk)?;
            let mut stmt = shard
                .prepare(
                    "SELECT id, parent_id, name, sort_order, created_at, updated_at
                     FROM gallery_folders
                     WHERE environment_id = ?1 AND project_id IS ?2
                     ORDER BY sort_order ASC, LOWER(name) ASC, created_at ASC",
                )
                .map_err(|e| format!("查詢圖片資料夾失敗：{}", e))?;
            let rows = stmt
                .query_map(params![environment_id, project_id], map_gallery_folder_row)
                .map_err(|e| format!("讀取圖片資料夾失敗：{}", e))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("解析圖片資料夾失敗：{}", e))?);
            }
            Ok(out)
        })
        .await
    }

    pub async fn count_items_by_folder(
        &self,
        environment_id: String,
        project_id: Option<String>,
    ) -> Result<GalleryFolderCounts, String> {
        self.run_db(move |conn, _| {
            let pkey = gallery_project_key(project_id.as_deref());
            let mut stmt = conn
                .prepare(
                    "SELECT p.folder_id, COUNT(*)
                     FROM gallery_image_index i
                     INNER JOIN gallery_image_projects p ON p.image_id = i.image_id
                     WHERE i.environment_id = ?1 AND p.project_key = ?2
                     GROUP BY p.folder_id",
                )
                .map_err(|e| format!("統計圖片資料夾數量失敗：{}", e))?;
            let rows = stmt
                .query_map(params![environment_id, pkey], |r| {
                    Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?))
                })
                .map_err(|e| format!("讀取圖片資料夾統計失敗：{}", e))?;

            let mut total = 0usize;
            let mut unclassified = 0usize;
            let mut by_folder = HashMap::new();
            for row in rows {
                let (fid, cnt) = row.map_err(|e| format!("解析圖片資料夾統計失敗：{}", e))?;
                let count = cnt.max(0) as usize;
                total += count;
                match fid {
                    Some(id) => {
                        by_folder.insert(id, count);
                    }
                    None => {
                        unclassified += count;
                    }
                }
            }
            Ok(GalleryFolderCounts {
                total,
                unclassified,
                by_folder,
            })
        })
        .await
    }

    pub async fn create_folder(
        &self,
        environment_id: String,
        project_id: Option<String>,
        name: String,
        parent_id: Option<String>,
    ) -> Result<GalleryFolder, String> {
        self.run_ctx(move |ctx| {
            let clean_name = name.trim().to_string();
            if clean_name.is_empty() {
                return Err("資料夾名稱不可為空白".to_string());
            }
            let clean_parent = parent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let sk = shard_key(&environment_id, project_id.as_deref());
            let (index, shard) = ctx.index_and_shard(&sk)?;
            if let Some(ref pid) = clean_parent {
                let exists: i64 = shard
                    .query_row(
                        "SELECT COUNT(*) FROM gallery_folders
                         WHERE id = ?1 AND environment_id = ?2 AND project_id IS ?3",
                        params![pid, &environment_id, &project_id],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查上層資料夾失敗：{}", e))?;
                if exists == 0 {
                    return Err(format!("找不到上層資料夾：{}", pid));
                }
            }
            let next_order: i64 = shard
                .query_row(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1
                     FROM gallery_folders
                     WHERE environment_id = ?1 AND project_id IS ?2 AND parent_id IS ?3",
                    params![&environment_id, &project_id, &clean_parent],
                    |r| r.get(0),
                )
                .map_err(|e| format!("計算資料夾排序失敗：{}", e))?;
            let id = next_folder_id();
            let now = now_unix_millis();
            shard
                .execute(
                    "INSERT INTO gallery_folders (
                       id, environment_id, project_id, parent_id, name, sort_order, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
                    params![
                        &id,
                        &environment_id,
                        &project_id,
                        &clean_parent,
                        &clean_name,
                        next_order,
                        now as i64,
                    ],
                )
                .map_err(|e| format!("建立圖片資料夾失敗：{}", e))?;
            if let Err(e) = index.execute(
                "INSERT INTO gallery_folder_index (folder_id, owner_shard, environment_id, project_id)
                 VALUES (?1, ?2, ?3, ?4)",
                params![&id, &sk, &environment_id, &project_id],
            ) {
                let _ = shard.execute("DELETE FROM gallery_folders WHERE id = ?1", params![&id]);
                return Err(format!("建立圖片資料夾索引失敗：{}", e));
            }
            Ok(GalleryFolder {
                id,
                parent_id: clean_parent,
                name: clean_name,
                sort_order: next_order,
                created_at: now,
                updated_at: now,
            })
        })
        .await
    }

    pub async fn rename_folder(&self, id: String, name: String) -> Result<GalleryFolder, String> {
        self.run_ctx(move |ctx| {
            let clean_name = name.trim().to_string();
            if clean_name.is_empty() {
                return Err("資料夾名稱不可為空白".to_string());
            }
            let Some((sk, _, _)) = lookup_folder_owner(&ctx.index, &id)? else {
                return Err(format!("找不到資料夾：{}", id));
            };
            let shard = ctx.open_shard(&sk)?;
            let now = now_unix_millis() as i64;
            let affected = shard
                .execute(
                    "UPDATE gallery_folders SET name = ?1, updated_at = ?2 WHERE id = ?3",
                    params![clean_name, now, &id],
                )
                .map_err(|e| format!("重新命名圖片資料夾失敗：{}", e))?;
            if affected == 0 {
                return Err(format!("找不到資料夾：{}", id));
            }
            shard
                .query_row(
                    "SELECT id, parent_id, name, sort_order, created_at, updated_at
                     FROM gallery_folders WHERE id = ?1",
                    params![&id],
                    map_gallery_folder_row,
                )
                .map_err(|e| format!("讀取更新後的圖片資料夾失敗：{}", e))
        })
        .await
    }

    pub async fn move_folder(
        &self,
        id: String,
        parent_id: Option<String>,
    ) -> Result<GalleryFolder, String> {
        self.run_ctx(move |ctx| {
            let Some((sk, env_id, project_id)) = lookup_folder_owner(&ctx.index, &id)? else {
                return Err(format!("找不到資料夾：{}", id));
            };
            let shard = ctx.open_shard(&sk)?;

            let clean_parent = parent_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            if let Some(ref pid) = clean_parent {
                if pid == &id {
                    return Err("無法將資料夾移動到自身或子資料夾下".to_string());
                }
                let mut cursor = Some(pid.clone());
                let mut depth = 0usize;
                while let Some(curr) = cursor {
                    depth += 1;
                    if depth > 256 {
                        return Err("偵測到異常的資料夾層級循環".to_string());
                    }
                    if curr == id {
                        return Err("無法將資料夾移動到自身或子資料夾下".to_string());
                    }
                    let next_parent: Option<Option<String>> = shard
                        .query_row(
                            "SELECT parent_id FROM gallery_folders
                             WHERE id = ?1 AND environment_id = ?2 AND project_id IS ?3",
                            params![&curr, &env_id, &project_id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("檢查目標資料夾層級失敗：{}", e))?;
                    match next_parent {
                        None => return Err(format!("找不到目標上層資料夾：{}", pid)),
                        Some(p) => cursor = p,
                    }
                }
            }
            let next_order: i64 = shard
                .query_row(
                    "SELECT COALESCE(MAX(sort_order), -1) + 1
                     FROM gallery_folders
                     WHERE environment_id = ?1 AND project_id IS ?2 AND parent_id IS ?3",
                    params![&env_id, &project_id, &clean_parent],
                    |r| r.get(0),
                )
                .map_err(|e| format!("計算資料夾排序失敗：{}", e))?;
            let now = now_unix_millis() as i64;
            shard
                .execute(
                    "UPDATE gallery_folders SET parent_id = ?1, sort_order = ?2, updated_at = ?3 WHERE id = ?4",
                    params![clean_parent, next_order, now, &id],
                )
                .map_err(|e| format!("移動圖片資料夾失敗：{}", e))?;
            shard
                .query_row(
                    "SELECT id, parent_id, name, sort_order, created_at, updated_at
                     FROM gallery_folders WHERE id = ?1",
                    params![&id],
                    map_gallery_folder_row,
                )
                .map_err(|e| format!("讀取移動後的圖片資料夾失敗：{}", e))
        })
        .await
    }

    pub async fn delete_folder(&self, id: String) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((sk, env_id, project_id)) = lookup_folder_owner(&ctx.index, &id)? else {
                return Err(format!("找不到資料夾：{}", id));
            };
            let (index, shard) = ctx.index_and_shard(&sk)?;
            let subtree_ids =
                collect_subtree_folder_ids(shard, &env_id, project_id.as_deref(), &id)?;

            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟刪除資料夾交易失敗：{}", e))?;
            if !subtree_ids.is_empty() {
                let placeholders = std::iter::repeat_n("?", subtree_ids.len())
                    .collect::<Vec<_>>()
                    .join(", ");
                let sql = format!(
                    "UPDATE gallery_images SET folder_id = NULL WHERE folder_id IN ({})",
                    placeholders
                );
                let params_vec: Vec<&dyn rusqlite::ToSql> = subtree_ids
                    .iter()
                    .map(|s| s as &dyn rusqlite::ToSql)
                    .collect();
                tx.execute(&sql, params_vec.as_slice())
                    .map_err(|e| format!("移回資料夾內圖片失敗：{}", e))?;
            }
            tx.execute("DELETE FROM gallery_folders WHERE id = ?1", params![&id])
                .map_err(|e| format!("刪除圖片資料夾失敗：{}", e))?;
            tx.commit()
                .map_err(|e| format!("提交刪除資料夾交易失敗：{}", e))?;

            if !subtree_ids.is_empty() {
                let idx_tx = index
                    .transaction()
                    .map_err(|e| format!("開啟刪除資料夾索引交易失敗：{}", e))?;
                let placeholders = std::iter::repeat_n("?", subtree_ids.len())
                    .collect::<Vec<_>>()
                    .join(", ");
                let params_vec: Vec<&dyn rusqlite::ToSql> = subtree_ids
                    .iter()
                    .map(|s| s as &dyn rusqlite::ToSql)
                    .collect();
                let sql_links = format!(
                    "UPDATE gallery_image_projects SET folder_id = NULL WHERE folder_id IN ({})",
                    placeholders
                );
                idx_tx
                    .execute(&sql_links, params_vec.as_slice())
                    .map_err(|e| format!("移回資料夾內共享圖片失敗：{}", e))?;
                let sql_idx = format!(
                    "DELETE FROM gallery_folder_index WHERE folder_id IN ({})",
                    placeholders
                );
                idx_tx
                    .execute(&sql_idx, params_vec.as_slice())
                    .map_err(|e| format!("刪除圖片資料夾索引失敗：{}", e))?;
                idx_tx
                    .commit()
                    .map_err(|e| format!("提交刪除資料夾索引交易失敗：{}", e))?;
            }
            Ok(())
        })
        .await
    }

    pub async fn move_items_to_folder(
        &self,
        environment_id: String,
        project_id: Option<String>,
        ids: Vec<String>,
        folder_id: Option<String>,
    ) -> Result<usize, String> {
        self.run_ctx(move |ctx| {
            let clean_folder = folder_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            let viewing_shard = shard_key(&environment_id, project_id.as_deref());
            if let Some(ref fid) = clean_folder {
                let shard = ctx.open_shard(&viewing_shard)?;
                let exists: i64 = shard
                    .query_row(
                        "SELECT COUNT(*) FROM gallery_folders
                         WHERE id = ?1 AND environment_id = ?2 AND project_id IS ?3",
                        params![fid, &environment_id, &project_id],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查目標資料夾失敗：{}", e))?;
                if exists == 0 {
                    return Err(format!("找不到目標資料夾：{}", fid));
                }
            }
            let pkey = gallery_project_key(project_id.as_deref());
            let mut moved = 0usize;
            let mut shard_updates: Vec<(String, String)> = Vec::new();
            {
                let tx = ctx
                    .index
                    .transaction()
                    .map_err(|e| format!("開啟移動圖片交易失敗：{}", e))?;
                for img_id in ids {
                    let owner: Option<String> = tx
                        .query_row(
                            "SELECT owner_shard FROM gallery_image_index
                             WHERE image_id = ?1 AND environment_id = ?2",
                            params![&img_id, &environment_id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("查詢圖片歸屬分片失敗：{}", e))?;
                    let Some(owner_shard) = owner else {
                        continue;
                    };
                    let affected = tx
                        .execute(
                            "UPDATE gallery_image_projects
                             SET folder_id = ?1
                             WHERE image_id = ?2 AND project_key = ?3",
                            params![&clean_folder, &img_id, pkey],
                        )
                        .map_err(|e| format!("移動圖片至資料夾失敗：{}", e))?;
                    if affected > 0 {
                        moved += affected;
                        if owner_shard == viewing_shard {
                            shard_updates.push((owner_shard, img_id));
                        }
                    }
                }
                tx.commit()
                    .map_err(|e| format!("提交移動圖片交易失敗：{}", e))?;
            }
            for (owner_shard, img_id) in shard_updates {
                let shard = ctx.open_shard(&owner_shard)?;
                shard
                    .execute(
                        "UPDATE gallery_images
                         SET folder_id = ?1
                         WHERE id = ?2 AND environment_id = ?3 AND project_id IS ?4",
                        params![&clean_folder, &img_id, &environment_id, &project_id],
                    )
                    .map_err(|e| format!("同步圖片資料夾失敗：{}", e))?;
            }
            Ok(moved)
        })
        .await
    }

    pub async fn delete_project_folders(
        &self,
        environment_id: String,
        project_id: Option<String>,
    ) -> Result<usize, String> {
        self.run_ctx(move |ctx| {
            let sk = shard_key(&environment_id, project_id.as_deref());
            let removed = ctx
                .index
                .execute(
                    "DELETE FROM gallery_folder_index WHERE environment_id = ?1 AND project_id IS ?2",
                    params![&environment_id, &project_id],
                )
                .map_err(|e| format!("刪除專案圖片資料夾索引失敗：{}", e))?;
            if ctx.shard_db_path(&sk).exists() {
                let empty = {
                    let shard = ctx.open_shard(&sk)?;
                    shard
                        .execute(
                            "DELETE FROM gallery_folders WHERE environment_id = ?1 AND project_id IS ?2",
                            params![&environment_id, &project_id],
                        )
                        .map_err(|e| format!("刪除專案圖片資料夾失敗：{}", e))?;
                    is_gallery_shard_empty(shard)?
                };
                if empty && sk != "_general" {
                    ctx.remove_gallery_shard(&sk);
                }
            }
            Ok(removed)
        })
        .await
    }

    pub async fn toggle_favorite(&self, id: String, favorite: bool) -> Result<bool, String> {
        self.run_ctx(move |ctx| {
            let Some((sk, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let shard = ctx.open_shard(&sk)?;
            let affected = shard
                .execute(
                    "UPDATE gallery_images SET favorite = ?1 WHERE id = ?2",
                    params![i64::from(favorite), &id],
                )
                .map_err(|e| format!("更新收藏狀態失敗：{}", e))?;
            if affected == 0 {
                return Err("找不到指定的畫廊圖片".to_string());
            }
            Ok(favorite)
        })
        .await
    }

    pub async fn update_tags(&self, id: String, tags: Vec<String>) -> Result<Vec<String>, String> {
        self.run_ctx(move |ctx| {
            let Some((sk, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let shard = ctx.open_shard(&sk)?;
            let normalized = normalize_tags(tags);
            let tags_json = if normalized.is_empty() {
                None
            } else {
                serde_json::to_string(&normalized).ok()
            };
            let affected = shard
                .execute(
                    "UPDATE gallery_images SET tags_json = ?1 WHERE id = ?2",
                    params![tags_json, &id],
                )
                .map_err(|e| format!("更新圖片標籤失敗：{}", e))?;
            if affected == 0 {
                return Err("找不到指定的畫廊圖片".to_string());
            }
            Ok(normalized)
        })
        .await
    }

    pub async fn batch_update_tags(
        &self,
        ids: Vec<String>,
        add_tags: Vec<String>,
        remove_tags: Vec<String>,
    ) -> Result<HashMap<String, Vec<String>>, String> {
        self.run_ctx(move |ctx| {
            let to_add = normalize_tags(add_tags);
            let to_remove: HashSet<String> = normalize_tags(remove_tags)
                .into_iter()
                .map(|t| t.to_lowercase())
                .collect();

            let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
            for id in ids {
                if let Some((sk, _)) = lookup_image_owner(&ctx.index, &id)? {
                    by_shard.entry(sk).or_default().push(id);
                }
            }

            let mut updated = HashMap::new();
            for (sk, shard_ids) in by_shard {
                let shard = ctx.open_shard(&sk)?;
                let tx = shard
                    .transaction()
                    .map_err(|e| format!("開啟標籤更新交易失敗：{}", e))?;
                for id in shard_ids {
                    let raw: Option<Option<String>> = tx
                        .query_row(
                            "SELECT tags_json FROM gallery_images WHERE id = ?1",
                            params![&id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("查詢圖片標籤失敗：{}", e))?;
                    let Some(existing_raw) = raw else {
                        continue;
                    };
                    let mut merged: Vec<String> = parse_tags_json(existing_raw.as_deref())
                        .into_iter()
                        .filter(|tag| !to_remove.contains(&tag.to_lowercase()))
                        .collect();
                    merged.extend(to_add.iter().cloned());
                    let next_tags = normalize_tags(merged);
                    let tags_json = if next_tags.is_empty() {
                        None
                    } else {
                        serde_json::to_string(&next_tags).ok()
                    };
                    tx.execute(
                        "UPDATE gallery_images SET tags_json = ?1 WHERE id = ?2",
                        params![tags_json, &id],
                    )
                    .map_err(|e| format!("批次更新圖片標籤失敗：{}", e))?;
                    updated.insert(id, next_tags);
                }
                tx.commit()
                    .map_err(|e| format!("提交標籤更新失敗：{}", e))?;
            }
            Ok(updated)
        })
        .await
    }

    pub async fn list_tags(
        &self,
        environment_id: String,
        project_id: Option<String>,
    ) -> Result<Vec<String>, String> {
        self.run_ctx(move |ctx| {
            let pkey = gallery_project_key(project_id.as_deref());
            let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
            {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT i.image_id, i.owner_shard
                         FROM gallery_image_index i
                         INNER JOIN gallery_image_projects p ON p.image_id = i.image_id
                         WHERE i.environment_id = ?1 AND p.project_key = ?2",
                    )
                    .map_err(|e| format!("查詢標籤索引失敗：{}", e))?;
                let rows = stmt
                    .query_map(params![environment_id, pkey], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })
                    .map_err(|e| format!("讀取標籤索引失敗：{}", e))?;
                for row in rows {
                    let (id, sk) = row.map_err(|e| format!("解析標籤索引失敗：{}", e))?;
                    by_shard.entry(sk).or_default().push(id);
                }
            }

            let mut seen = HashSet::new();
            let mut tags = Vec::new();
            for (sk, ids) in by_shard {
                let shard = ctx.open_shard(&sk)?;
                let placeholders = std::iter::repeat_n("?", ids.len())
                    .collect::<Vec<_>>()
                    .join(", ");
                let sql = format!(
                    "SELECT tags_json FROM gallery_images WHERE id IN ({}) AND tags_json IS NOT NULL",
                    placeholders
                );
                let params_vec: Vec<&dyn rusqlite::ToSql> =
                    ids.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
                let mut stmt = shard
                    .prepare(&sql)
                    .map_err(|e| format!("查詢標籤清單失敗：{}", e))?;
                let rows = stmt
                    .query_map(params_vec.as_slice(), |r| r.get::<_, String>(0))
                    .map_err(|e| format!("讀取標籤清單失敗：{}", e))?;
                for row in rows {
                    let raw = row.map_err(|e| format!("解析標籤清單失敗：{}", e))?;
                    for tag in parse_tags_json(Some(&raw)) {
                        let key = tag.to_lowercase();
                        if seen.insert(key) {
                            tags.push(tag);
                        }
                    }
                }
            }
            tags.sort_by_key(|a| a.to_lowercase());
            Ok(tags)
        })
        .await
    }

    pub async fn delete_item(&self, id: String, delete_file: bool) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((sk, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let (index, shard) = ctx.index_and_shard(&sk)?;
            let paths: Option<(String, Option<String>, Option<String>)> = shard
                .query_row(
                    "SELECT file_path, thumb_path, refs_json FROM gallery_images WHERE id = ?1",
                    params![&id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| format!("查詢圖片路徑失敗：{}", e))?;

            let Some((file_path, thumb_path, refs_json)) = paths else {
                return Err("找不到指定的畫廊圖片".to_string());
            };

            index
                .execute(
                    "DELETE FROM gallery_image_index WHERE image_id = ?1",
                    params![&id],
                )
                .map_err(|e| format!("刪除畫廊主索引失敗：{}", e))?;
            shard
                .execute("DELETE FROM gallery_images WHERE id = ?1", params![&id])
                .map_err(|e| format!("刪除畫廊索引失敗：{}", e))?;

            remove_ref_storage(&file_path, &id, refs_json.as_deref());
            if let Some(tp) = thumb_path {
                let _ = fs::remove_file(tp);
            }
            if delete_file {
                let _ = fs::remove_file(file_path);
            }
            Ok(())
        })
        .await
    }

    /// 移到其他專案；`None` 代表移出專案。跨專案移動時清空原本的 `folder_id`。
    pub async fn move_item(&self, id: String, project_id: Option<String>) -> Result<(), String> {
        self.move_item_from(id, None, project_id).await
    }

    /// 若指定 `from_project_key`（`""` 代表一般），僅移除該專案關聯並加入目標專案，保留其他專案的關聯與資料夾位置。
    pub async fn move_item_from(
        &self,
        id: String,
        from_project_key: Option<String>,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((owner_shard, _env_id)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let target_pid = project_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let target_key = gallery_project_key(target_pid.as_deref()).to_string();
            let now = now_unix_millis() as i64;

            let changed = {
                let tx = ctx
                    .index
                    .transaction()
                    .map_err(|e| format!("開啟移動圖片交易失敗：{}", e))?;
                let did_change = if let Some(from_key) = from_project_key {
                    if from_key == target_key {
                        false
                    } else {
                        tx.execute(
                            "DELETE FROM gallery_image_projects WHERE image_id = ?1 AND project_key = ?2",
                            params![&id, &from_key],
                        )
                        .map_err(|e| format!("移除原專案圖片關聯失敗：{}", e))?;
                        insert_image_project_link(&tx, &id, target_pid.as_deref(), None, now)?;
                        true
                    }
                } else {
                    let existing = list_image_project_ids(&tx, &id)?;
                    if existing.len() == 1 && existing[0] == target_pid {
                        false
                    } else {
                        tx.execute(
                            "DELETE FROM gallery_image_projects WHERE image_id = ?1",
                            params![&id],
                        )
                        .map_err(|e| format!("清除原專案圖片關聯失敗：{}", e))?;
                        insert_image_project_link(&tx, &id, target_pid.as_deref(), None, now)?;
                        true
                    }
                };
                tx.commit()
                    .map_err(|e| format!("提交移動圖片交易失敗：{}", e))?;
                did_change
            };
            if changed {
                sync_image_primary_or_relocate(ctx, &id, &owner_shard)?;
            }
            Ok(())
        })
        .await
    }

    /// 更新圖片所屬的多個專案（共用同一份 PNG／縮圖／參考圖，保留既有專案的資料夾位置）。
    pub async fn set_item_projects(
        &self,
        id: String,
        project_ids: Vec<Option<String>>,
    ) -> Result<Vec<Option<String>>, String> {
        self.run_ctx(move |ctx| {
            let Some((owner_shard, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };

            let mut seen = HashSet::new();
            let mut resolved = Vec::new();
            for raw in project_ids {
                let pid = raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
                let key = gallery_project_key(pid.as_deref()).to_string();
                if seen.insert(key) {
                    resolved.push(pid);
                }
            }
            if resolved.is_empty() {
                return Err("至少必須保留一個所屬專案".to_string());
            }

            let final_ids = {
                let tx = ctx
                    .index
                    .transaction()
                    .map_err(|e| format!("開啟更新圖片專案交易失敗：{}", e))?;
                let keep_keys: HashSet<String> = resolved
                    .iter()
                    .map(|p| gallery_project_key(p.as_deref()).to_string())
                    .collect();
                let existing = list_image_project_ids(&tx, &id)?;
                for pid in existing {
                    let key = gallery_project_key(pid.as_deref());
                    if !keep_keys.contains(key) {
                        tx.execute(
                            "DELETE FROM gallery_image_projects WHERE image_id = ?1 AND project_key = ?2",
                            params![&id, key],
                        )
                        .map_err(|e| format!("移除圖片專案關聯失敗：{}", e))?;
                    }
                }
                let now = now_unix_millis() as i64;
                for pid in &resolved {
                    insert_image_project_link(&tx, &id, pid.as_deref(), None, now)?;
                }
                let ids = list_image_project_ids(&tx, &id)?;
                tx.commit()
                    .map_err(|e| format!("提交更新圖片專案交易失敗：{}", e))?;
                ids
            };
            sync_image_primary_or_relocate(ctx, &id, &owner_shard)?;
            Ok(final_ids)
        })
        .await
    }

    /// 批次將多張圖片加入多個專案（不複製實體檔，不覆寫既有專案的資料夾位置）。
    pub async fn add_items_to_projects(
        &self,
        ids: Vec<String>,
        project_ids: Vec<Option<String>>,
    ) -> Result<usize, String> {
        if ids.is_empty() || project_ids.is_empty() {
            return Ok(0);
        }
        self.run_db(move |conn, _| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟批次加入專案交易失敗：{}", e))?;
            let now = now_unix_millis() as i64;
            let mut added = 0usize;
            let mut seen_targets = HashSet::new();
            let mut targets = Vec::new();
            for raw in project_ids {
                let pid = raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
                let key = gallery_project_key(pid.as_deref()).to_string();
                if seen_targets.insert(key) {
                    targets.push(pid);
                }
            }
            for id in ids {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM gallery_image_index WHERE image_id = ?1",
                        params![&id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("查詢圖片失敗：{}", e))?;
                if exists.is_none() {
                    continue;
                }
                for pid in &targets {
                    let changes = tx
                        .execute(
                            "INSERT OR IGNORE INTO gallery_image_projects (image_id, project_key, project_id, folder_id, added_at)
                             VALUES (?1, ?2, ?3, NULL, ?4)",
                            params![&id, gallery_project_key(pid.as_deref()), pid.as_deref(), now],
                        )
                        .map_err(|e| format!("加入圖片專案關聯失敗：{}", e))?;
                    added += changes;
                }
            }
            tx.commit()
                .map_err(|e| format!("提交批次加入專案交易失敗：{}", e))?;
            Ok(added)
        })
        .await
    }

    /// 僅從指定專案移除圖片關聯，絕不刪除 PNG／縮圖／參考圖；若只剩下這一個專案則拒絕操作。
    pub async fn remove_item_from_project(
        &self,
        id: String,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((owner_shard, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let pkey = gallery_project_key(project_id.as_deref());
            {
                let tx = ctx
                    .index
                    .transaction()
                    .map_err(|e| format!("開啟移除圖片關聯交易失敗：{}", e))?;
                let other_count: i64 = tx
                    .query_row(
                        "SELECT COUNT(*) FROM gallery_image_projects
                         WHERE image_id = ?1 AND project_key != ?2",
                        params![&id, pkey],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查圖片所屬專案失敗：{}", e))?;
                if other_count == 0 {
                    return Err("此項目僅屬於目前專案，無法只移除關聯".to_string());
                }
                tx.execute(
                    "DELETE FROM gallery_image_projects WHERE image_id = ?1 AND project_key = ?2",
                    params![&id, pkey],
                )
                .map_err(|e| format!("移除圖片專案關聯失敗：{}", e))?;
                tx.commit()
                    .map_err(|e| format!("提交移除圖片關聯交易失敗：{}", e))?;
            }
            sync_image_primary_or_relocate(ctx, &id, &owner_shard)?;
            Ok(())
        })
        .await
    }

    /// 深複製圖片（含原圖 PNG、縮圖與參考圖／遮罩）至指定專案，`None` 代表「一般」。
    pub async fn copy_item(
        &self,
        id: String,
        project_id: Option<String>,
    ) -> Result<ImageGalleryItem, String> {
        self.run_ctx(move |ctx| {
            let Some((src_shard, src_env_id)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let settings = get_settings_sync(&ctx.index, &ctx.default_output_dir);
            let default_fallback_dir = PathBuf::from(settings.output_dir);

            #[allow(clippy::type_complexity)]
            let row: Option<(
                String,
                Option<String>,
                String,
                String,
                String,
                String,
                String,
                i64,
                Option<i64>,
                f64,
                f64,
                String,
                Option<String>,
                i64,
                i64,
                Option<String>,
                Option<String>,
                Option<String>,
                String,
                Option<String>,
                Option<String>,
            )> = {
                let shard = ctx.open_shard(&src_shard)?;
                shard
                    .query_row(
                        "SELECT file_path, thumb_path, prompt, negative_prompt, model_name,
                                mode, size, steps, seed, guidance_scale, strength, background,
                                loras_json, elapsed_ms, favorite, source_ref_thumb, refs_json,
                                tags_json, environment_id, project_id, folder_id
                         FROM gallery_images WHERE id = ?1",
                        params![&id],
                        |r| {
                            Ok((
                                r.get(0)?,
                                r.get(1)?,
                                r.get(2)?,
                                r.get(3)?,
                                r.get(4)?,
                                r.get(5)?,
                                r.get(6)?,
                                r.get(7)?,
                                r.get(8)?,
                                r.get(9)?,
                                r.get(10)?,
                                r.get(11)?,
                                r.get(12)?,
                                r.get(13)?,
                                r.get(14)?,
                                r.get(15)?,
                                r.get(16)?,
                                r.get(17)?,
                                r.get(18)?,
                                r.get(19)?,
                                r.get(20)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(|e| format!("查詢原畫廊圖片失敗：{}", e))?
            };

            let Some((
                src_file_path,
                src_thumb_path,
                prompt,
                negative_prompt,
                model_name,
                mode,
                size,
                steps,
                seed,
                guidance_scale,
                strength,
                background,
                loras_json,
                elapsed_ms,
                favorite,
                source_ref_thumb,
                src_refs_json,
                tags_json,
                _row_env_id,
                src_project_id,
                src_folder_id,
            )) = row
            else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let copied_folder_id = if src_project_id == project_id {
                src_folder_id
            } else {
                None
            };

            let src_path = Path::new(&src_file_path);
            let out_dir = src_path
                .parent()
                .filter(|p| !p.as_os_str().is_empty() && p.exists())
                .map(Path::to_path_buf)
                .unwrap_or(default_fallback_dir);
            fs::create_dir_all(&out_dir)
                .map_err(|e| format!("建立輸出目錄失敗 {}: {}", out_dir.display(), e))?;

            let new_id = next_gallery_id();
            let now = now_unix_millis();
            let file_name = format!("gufo-{}.png", new_id.trim_start_matches("img_"));
            let dst_file_path = out_dir.join(&file_name);

            let mut created_files: Vec<PathBuf> = Vec::new();
            let mut created_ref_dir: Option<PathBuf> = None;
            let cleanup = |files: &[PathBuf], ref_dir: &Option<PathBuf>| {
                for f in files {
                    let _ = fs::remove_file(f);
                }
                if let Some(d) = ref_dir {
                    let _ = fs::remove_dir_all(d);
                }
            };

            if let Err(e) = fs::copy(src_path, &dst_file_path) {
                return Err(format!("複製圖片檔案失敗 {}: {}", src_path.display(), e));
            }
            created_files.push(dst_file_path.clone());

            let mut dst_thumb_path_str: Option<String> = None;
            if let Some(ref tp) = src_thumb_path {
                let src_thumb = Path::new(tp);
                if src_thumb.is_file() {
                    let thumb_dir = out_dir.join(".thumbs");
                    if fs::create_dir_all(&thumb_dir).is_ok() {
                        let dst_thumb = thumb_dir.join(format!("{}.jpg", new_id));
                        if fs::copy(src_thumb, &dst_thumb).is_ok() {
                            created_files.push(dst_thumb.clone());
                            dst_thumb_path_str = Some(dst_thumb.to_string_lossy().to_string());
                        }
                    }
                }
            }

            let mut new_refs: Vec<StoredReferenceRecord> = Vec::new();
            if let Some(ref raw_refs) = src_refs_json
                && let Ok(parsed_refs) = serde_json::from_str::<Vec<StoredReferenceRecord>>(raw_refs)
                && !parsed_refs.is_empty()
            {
                let ref_dir = out_dir.join(".refs").join(&new_id);
                if let Err(e) = fs::create_dir_all(&ref_dir) {
                    cleanup(&created_files, &created_ref_dir);
                    return Err(format!("建立參考圖副本目錄失敗 {}: {}", ref_dir.display(), e));
                }
                created_ref_dir = Some(ref_dir.clone());

                for (idx, r) in parsed_refs.iter().enumerate() {
                    let src_ref = Path::new(&r.file_path);
                    if !src_ref.is_file() {
                        continue;
                    }
                    let ext = src_ref
                        .extension()
                        .and_then(|e| e.to_str())
                        .filter(|e| !e.is_empty())
                        .unwrap_or("png");
                    let dst_ref = ref_dir.join(format!("ref-{}.{}", idx, ext));
                    if let Err(e) = fs::copy(src_ref, &dst_ref) {
                        cleanup(&created_files, &created_ref_dir);
                        return Err(format!("複製參考圖失敗 {}: {}", src_ref.display(), e));
                    }

                    let dst_mask_str = if let Some(ref mp) = r.mask_path {
                        let src_mask = Path::new(mp);
                        if src_mask.is_file() {
                            let dst_mask = ref_dir.join(format!("mask-{}.png", idx));
                            if let Err(e) = fs::copy(src_mask, &dst_mask) {
                                cleanup(&created_files, &created_ref_dir);
                                return Err(format!("複製遮罩圖失敗 {}: {}", src_mask.display(), e));
                            }
                            Some(dst_mask.to_string_lossy().to_string())
                        } else {
                            None
                        }
                    } else {
                        None
                    };

                    new_refs.push(StoredReferenceRecord {
                        name: r.name.clone(),
                        file_path: dst_ref.to_string_lossy().to_string(),
                        mime: r.mime.clone(),
                        mask_path: dst_mask_str,
                    });
                }
            }
            let reference_count = new_refs.len();
            let new_refs_json = if new_refs.is_empty() {
                None
            } else {
                serde_json::to_string(&new_refs).ok()
            };

            let dst_file_path_str = dst_file_path.to_string_lossy().to_string();
            let dst_shard = shard_key(&src_env_id, project_id.as_deref());
            let (index, dst_conn) = ctx.index_and_shard(&dst_shard)?;
            let insert_res = dst_conn.execute(
                "INSERT INTO gallery_images (
                   id, file_path, thumb_path, prompt, negative_prompt, model_name,
                   mode, size, steps, seed, guidance_scale, strength, background,
                   loras_json, elapsed_ms, favorite, source_ref_thumb, created_at,
                   project_id, refs_json, tags_json, environment_id, folder_id
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)",
                params![
                    new_id,
                    dst_file_path_str,
                    dst_thumb_path_str,
                    prompt,
                    negative_prompt,
                    model_name,
                    mode,
                    size,
                    steps,
                    seed,
                    guidance_scale,
                    strength,
                    background,
                    loras_json,
                    elapsed_ms,
                    favorite,
                    source_ref_thumb,
                    now as i64,
                    project_id,
                    new_refs_json,
                    tags_json,
                    src_env_id,
                    copied_folder_id,
                ],
            );
            if let Err(e) = insert_res {
                cleanup(&created_files, &created_ref_dir);
                return Err(format!("建立圖片副本索引失敗：{}", e));
            }
            let idx_res = (|| -> Result<(), String> {
                let tx = index
                    .transaction()
                    .map_err(|e| format!("開啟複製圖片主索引交易失敗：{}", e))?;
                tx.execute(
                    "INSERT INTO gallery_image_index (image_id, owner_shard, environment_id)
                     VALUES (?1, ?2, ?3)",
                    params![&new_id, &dst_shard, &src_env_id],
                )
                .map_err(|e| format!("寫入圖片副本主索引失敗：{}", e))?;
                insert_image_project_link(
                    &tx,
                    &new_id,
                    project_id.as_deref(),
                    copied_folder_id.as_deref(),
                    now as i64,
                )?;
                tx.commit()
                    .map_err(|e| format!("提交複製圖片主索引交易失敗：{}", e))?;
                Ok(())
            })();
            if let Err(e) = idx_res {
                let _ = dst_conn.execute("DELETE FROM gallery_images WHERE id = ?1", params![&new_id]);
                cleanup(&created_files, &created_ref_dir);
                return Err(e);
            }

            let loras = loras_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<Vec<ImageLoraEntry>>(s).ok())
                .unwrap_or_default();
            let tags = parse_tags_json(tags_json.as_deref());

            Ok(ImageGalleryItem {
                id: new_id,
                file_path: dst_file_path_str,
                file_name,
                has_thumb: dst_thumb_path_str.is_some(),
                prompt,
                negative_prompt,
                model_name,
                mode,
                size,
                steps: steps.max(1) as u32,
                seed,
                guidance_scale,
                strength,
                background,
                loras,
                elapsed_ms: elapsed_ms.max(0) as u64,
                favorite: favorite != 0,
                source_ref_thumb,
                reference_count,
                tags,
                folder_id: copied_folder_id,
                project_ids: vec![project_id],
                created_at: now,
            })
        })
        .await
    }

    /// 刪除專案前呼叫：保留專案內的圖片與資料夾結構，改為不屬於任何專案。
    /// 若圖片同時也屬於其他專案，僅解除此專案關聯而不重複塞進「一般」。
    pub async fn detach_project(&self, project_id: String) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let pkey = gallery_project_key(Some(&project_id));
            let proj_shard = shard_key("public", Some(&project_id));

            // 1. 將此專案分片下的資料夾依原環境搬回對應的 _general 分片
            let folder_envs: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT DISTINCT environment_id FROM gallery_folder_index WHERE project_id = ?1",
                    )
                    .map_err(|e| format!("查詢專案資料夾環境失敗：{}", e))?;
                stmt.query_map(params![&project_id], |r| r.get::<_, String>(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取專案資料夾環境失敗：{}", e))?
            };
            for env_id in folder_envs {
                let dst_general = shard_key(&env_id, None);
                relocate_folders_between_shards(
                    ctx,
                    &proj_shard,
                    &dst_general,
                    &env_id,
                    Some(&project_id),
                    &env_id,
                    None,
                )?;
            }

            // 2. 處理所有關聯到該專案的圖片
            let linked: Vec<(String, String, String)> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT p.image_id, i.owner_shard, i.environment_id
                         FROM gallery_image_projects p
                         INNER JOIN gallery_image_index i ON i.image_id = p.image_id
                         WHERE p.project_key = ?1",
                    )
                    .map_err(|e| format!("查詢專案圖片關聯失敗：{}", e))?;
                stmt.query_map(params![pkey], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取專案圖片關聯失敗：{}", e))?
            };
            for (img_id, owner_shard, env_id) in linked {
                let other_count: i64 = ctx
                    .index
                    .query_row(
                        "SELECT COUNT(*) FROM gallery_image_projects
                         WHERE image_id = ?1 AND project_key != ?2",
                        params![&img_id, pkey],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查圖片共享關聯失敗：{}", e))?;
                if other_count > 0 {
                    ctx.index
                        .execute(
                            "DELETE FROM gallery_image_projects WHERE image_id = ?1 AND project_key = ?2",
                            params![&img_id, pkey],
                        )
                        .map_err(|e| format!("解除圖片專案關聯失敗：{}", e))?;
                    sync_image_primary_or_relocate(ctx, &img_id, &owner_shard)?;
                } else {
                    let existing_folder: Option<String> = ctx
                        .index
                        .query_row(
                            "SELECT folder_id FROM gallery_image_projects WHERE image_id = ?1 AND project_key = ?2",
                            params![&img_id, pkey],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(|e| format!("查詢圖片資料夾失敗：{}", e))?
                        .flatten();
                    let dst_general = shard_key(&env_id, None);
                    relocate_gallery_item_sync(
                        ctx,
                        &img_id,
                        &owner_shard,
                        &dst_general,
                        None,
                        existing_folder.as_deref(),
                        &env_id,
                    )?;
                    ctx.index
                        .execute(
                            "UPDATE gallery_image_projects
                             SET project_key = '', project_id = NULL
                             WHERE image_id = ?1 AND project_key = ?2",
                            params![&img_id, pkey],
                        )
                        .map_err(|e| format!("移出專案圖片關聯失敗：{}", e))?;
                }
            }

            if ctx.shard_db_path(&proj_shard).exists() {
                ctx.remove_gallery_shard(&proj_shard);
            }
            Ok(())
        })
        .await
    }

    /// 只清空指定環境中 `project_id` 的圖片；`None` 代表該環境的「一般」。
    /// 同時屬於其他專案的共享圖片僅解除本專案關聯，絕不刪除實體檔。
    pub async fn clear_project(
        &self,
        environment_id: String,
        project_id: Option<String>,
        delete_files: bool,
    ) -> Result<usize, String> {
        self.run_ctx(move |ctx| {
            let pkey = gallery_project_key(project_id.as_deref());
            let linked: Vec<(String, String)> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT i.image_id, i.owner_shard
                         FROM gallery_image_index i
                         INNER JOIN gallery_image_projects p ON p.image_id = i.image_id
                         WHERE i.environment_id = ?1 AND p.project_key = ?2",
                    )
                    .map_err(|e| format!("查詢畫廊檔案索引失敗：{}", e))?;
                stmt.query_map(params![&environment_id, pkey], |r| Ok((r.get(0)?, r.get(1)?)))
                    .map_err(|e| format!("讀取畫廊檔案索引失敗：{}", e))?
                    .filter_map(Result::ok)
                    .collect()
            };

            let mut to_remove_files = Vec::new();
            let count = linked.len();
            for (id, owner_shard) in linked {
                let other_count: i64 = ctx
                    .index
                    .query_row(
                        "SELECT COUNT(*) FROM gallery_image_projects
                         WHERE image_id = ?1 AND project_key != ?2",
                        params![&id, pkey],
                        |r| r.get(0),
                    )
                    .map_err(|e| format!("檢查圖片共享關聯失敗：{}", e))?;
                if other_count > 0 {
                    ctx.index
                        .execute(
                            "DELETE FROM gallery_image_projects WHERE image_id = ?1 AND project_key = ?2",
                            params![&id, pkey],
                        )
                        .map_err(|e| format!("移除共享圖片專案關聯失敗：{}", e))?;
                    sync_image_primary_or_relocate(ctx, &id, &owner_shard)?;
                } else {
                    let (index, shard) = ctx.index_and_shard(&owner_shard)?;
                    let info: Option<(String, Option<String>, Option<String>)> = shard
                        .query_row(
                            "SELECT file_path, thumb_path, refs_json FROM gallery_images WHERE id = ?1",
                            params![&id],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                        )
                        .optional()
                        .map_err(|e| format!("查詢畫廊檔案失敗：{}", e))?;
                    index
                        .execute(
                            "DELETE FROM gallery_image_index WHERE image_id = ?1",
                            params![&id],
                        )
                        .map_err(|e| format!("清空畫廊主索引失敗：{}", e))?;
                    shard
                        .execute("DELETE FROM gallery_images WHERE id = ?1", params![&id])
                        .map_err(|e| format!("清空畫廊索引失敗：{}", e))?;
                    if let Some((fp, tp, refs_json)) = info {
                        to_remove_files.push((id, fp, tp, refs_json));
                    }
                }
            }

            for (id, fp, tp, refs_json) in to_remove_files {
                remove_ref_storage(&fp, &id, refs_json.as_deref());
                if let Some(thumb) = tp {
                    let _ = fs::remove_file(thumb);
                }
                if delete_files {
                    let _ = fs::remove_file(fp);
                }
            }
            Ok(count)
        })
        .await
    }

    pub async fn get_thumbnail_data_url(&self, id: String) -> Result<String, String> {
        self.run_ctx(move |ctx| {
            let Some((sk, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let shard = ctx.open_shard(&sk)?;
            let row: Option<(String, Option<String>)> = shard
                .query_row(
                    "SELECT file_path, thumb_path FROM gallery_images WHERE id = ?1",
                    params![&id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| format!("查詢縮圖路徑失敗：{}", e))?;
            let Some((file_path, thumb_path)) = row else {
                return Err("找不到指定的畫廊圖片".to_string());
            };

            if let Some(ref tp) = thumb_path
                && let Ok(bytes) = fs::read(tp)
                && !bytes.is_empty()
            {
                return Ok(format!("data:image/jpeg;base64,{}", encode_base64(&bytes)));
            }

            let png_bytes = fs::read(&file_path)
                .map_err(|e| format!("讀取圖片檔案失敗 {}: {}", file_path, e))?;
            Ok(format!("data:image/png;base64,{}", encode_base64(&png_bytes)))
        })
        .await
    }

    pub async fn read_full_data_url(&self, id: String) -> Result<String, String> {
        let bytes = self.read_raw_png_bytes(id).await?;
        Ok(format!("data:image/png;base64,{}", encode_base64(&bytes)))
    }

    pub async fn read_raw_png_bytes(&self, id: String) -> Result<Vec<u8>, String> {
        self.run_ctx(move |ctx| {
            let Some((sk, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let shard = ctx.open_shard(&sk)?;
            let file_path: Option<String> = shard
                .query_row(
                    "SELECT file_path FROM gallery_images WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢原圖路徑失敗：{}", e))?;
            let Some(fp) = file_path else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            fs::read(&fp).map_err(|e| format!("讀取圖片檔案失敗 {}: {}", fp, e))
        })
        .await
    }

    pub async fn read_references(&self, id: String) -> Result<Vec<GalleryReferenceImage>, String> {
        self.run_ctx(move |ctx| {
            let Some((sk, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let shard = ctx.open_shard(&sk)?;
            let refs_json: Option<Option<String>> = shard
                .query_row(
                    "SELECT refs_json FROM gallery_images WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢參考圖失敗：{}", e))?;
            let Some(raw) = refs_json else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let Some(json_str) = raw else {
                return Ok(Vec::new());
            };
            let records: Vec<StoredReferenceRecord> = serde_json::from_str(&json_str)
                .map_err(|e| format!("解析參考圖索引失敗：{}", e))?;
            read_refs_from_records(&records)
        })
        .await
    }

    #[allow(clippy::type_complexity)]
    pub async fn read_bundle_source(
        &self,
        id: String,
    ) -> Result<
        (
            Vec<u8>,
            ImageMetadataPayload,
            u64,
            Vec<GalleryReferenceImage>,
            Vec<String>,
        ),
        String,
    > {
        self.run_ctx(move |ctx| {
            let Some((sk, _)) = lookup_image_owner(&ctx.index, &id)? else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let shard = ctx.open_shard(&sk)?;
            let row = shard
                .query_row(
                    "SELECT id, file_path, thumb_path, prompt, negative_prompt, model_name,
                            mode, size, steps, seed, guidance_scale, strength, background,
                            loras_json, elapsed_ms, favorite, source_ref_thumb, created_at, refs_json,
                            tags_json, folder_id
                     FROM gallery_images WHERE id = ?1",
                    params![&id],
                    |r| {
                        let item = map_gallery_row(r)?;
                        let refs_raw: Option<String> = r.get(18)?;
                        Ok((item, refs_raw))
                    },
                )
                .optional()
                .map_err(|e| format!("查詢作品包資料失敗：{}", e))?;
            let Some((item, refs_raw)) = row else {
                return Err("找不到指定的畫廊圖片".to_string());
            };
            let png_bytes = fs::read(&item.file_path)
                .map_err(|e| format!("讀取圖片檔案失敗 {}: {}", item.file_path, e))?;
            let refs = match refs_raw {
                Some(ref json_str) => {
                    let records: Vec<StoredReferenceRecord> = serde_json::from_str(json_str)
                        .map_err(|e| format!("解析參考圖索引失敗：{}", e))?;
                    read_refs_from_records(&records)?
                }
                None => Vec::new(),
            };
            let meta = ImageMetadataPayload {
                prompt: item.prompt,
                negative_prompt: item.negative_prompt,
                model_name: item.model_name,
                mode: item.mode,
                size: item.size,
                steps: item.steps,
                seed: item.seed,
                guidance_scale: item.guidance_scale,
                strength: item.strength,
                background: item.background,
                loras: item.loras,
                created_at: Some(item.created_at),
            };
            Ok((png_bytes, meta, item.elapsed_ms, refs, item.tags))
        })
        .await
    }
}

/// 目前的資料表版本。0 是加入專案之前的結構；之後變更結構時必須遷移資料，不可刪除重建。
/// 版本 7 起改為依專案切分 `gufo-projects/<shard>/gallery.db`，主資料庫僅保留設定與索引。
const SCHEMA_VERSION: i64 = 7;

fn gallery_project_key(project_id: Option<&str>) -> &str {
    project_id.unwrap_or("")
}

fn lookup_image_owner(
    index: &Connection,
    image_id: &str,
) -> Result<Option<(String, String)>, String> {
    index
        .query_row(
            "SELECT owner_shard, environment_id FROM gallery_image_index WHERE image_id = ?1",
            params![image_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("查詢圖片分片索引失敗：{}", e))
}

fn lookup_folder_owner(
    index: &Connection,
    folder_id: &str,
) -> Result<Option<(String, String, Option<String>)>, String> {
    index
        .query_row(
            "SELECT owner_shard, environment_id, project_id FROM gallery_folder_index WHERE folder_id = ?1",
            params![folder_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("查詢圖片資料夾分片索引失敗：{}", e))
}

type ProjectFolderLink = (Option<String>, Option<String>);

fn first_project_id_and_folder(
    index: &Connection,
    image_id: &str,
) -> Result<Option<ProjectFolderLink>, String> {
    index
        .query_row(
            "SELECT project_id, folder_id FROM gallery_image_projects
             WHERE image_id = ?1 ORDER BY added_at ASC, project_key ASC LIMIT 1",
            params![image_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("查詢圖片主要專案失敗：{}", e))
}

fn is_gallery_shard_empty(shard: &Connection) -> Result<bool, String> {
    let imgs: i64 = shard
        .query_row("SELECT COUNT(*) FROM gallery_images", [], |r| r.get(0))
        .map_err(|e| format!("檢查畫廊分片圖片數失敗：{}", e))?;
    let flds: i64 = shard
        .query_row("SELECT COUNT(*) FROM gallery_folders", [], |r| r.get(0))
        .map_err(|e| format!("檢查畫廊分片資料夾數失敗：{}", e))?;
    Ok(imgs == 0 && flds == 0)
}

pub(crate) fn insert_image_project_link(
    conn: &Connection,
    image_id: &str,
    project_id: Option<&str>,
    folder_id: Option<&str>,
    now: i64,
) -> Result<(), String> {
    conn.execute(
        "INSERT OR IGNORE INTO gallery_image_projects (image_id, project_key, project_id, folder_id, added_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![image_id, gallery_project_key(project_id), project_id, folder_id, now],
    )
    .map_err(|e| format!("寫入圖片專案關聯失敗：{}", e))?;
    Ok(())
}

fn list_image_project_ids(conn: &Connection, image_id: &str) -> Result<Vec<Option<String>>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT project_id FROM gallery_image_projects
             WHERE image_id = ?1 ORDER BY added_at ASC, project_key ASC",
        )
        .map_err(|e| format!("查詢圖片所屬專案失敗：{}", e))?;
    stmt.query_map(params![image_id], |r| r.get::<_, Option<String>>(0))
        .and_then(|rows| rows.collect())
        .map_err(|e| format!("讀取圖片所屬專案失敗：{}", e))
}

fn relocate_gallery_item_sync(
    ctx: &mut GalleryDbContext,
    image_id: &str,
    from_shard: &str,
    to_shard: &str,
    new_primary_pid: Option<&str>,
    new_folder_id: Option<&str>,
    new_env_id: &str,
) -> Result<(), String> {
    if from_shard == to_shard {
        let (index, shard) = ctx.index_and_shard(from_shard)?;
        shard
            .execute(
                "UPDATE gallery_images SET environment_id = ?1, project_id = ?2, folder_id = ?3 WHERE id = ?4",
                params![new_env_id, new_primary_pid, new_folder_id, image_id],
            )
            .map_err(|e| format!("更新圖片主要專案失敗：{}", e))?;
        index
            .execute(
                "UPDATE gallery_image_index SET environment_id = ?1 WHERE image_id = ?2",
                params![new_env_id, image_id],
            )
            .map_err(|e| format!("更新圖片主索引失敗：{}", e))?;
        return Ok(());
    }

    let (index, src, dst) = ctx.index_and_two_shards(from_shard, to_shard)?;
    #[allow(clippy::type_complexity)]
    let row: Option<(
        String,
        Option<String>,
        String,
        String,
        String,
        String,
        String,
        i64,
        Option<i64>,
        f64,
        f64,
        String,
        Option<String>,
        i64,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
    )> = src
        .query_row(
            "SELECT file_path, thumb_path, prompt, negative_prompt, model_name,
                    mode, size, steps, seed, guidance_scale, strength, background,
                    loras_json, elapsed_ms, favorite, source_ref_thumb, refs_json,
                    tags_json, created_at
             FROM gallery_images WHERE id = ?1",
            params![image_id],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                    r.get(8)?,
                    r.get(9)?,
                    r.get(10)?,
                    r.get(11)?,
                    r.get(12)?,
                    r.get(13)?,
                    r.get(14)?,
                    r.get(15)?,
                    r.get(16)?,
                    r.get(17)?,
                    r.get(18)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("讀取搬移圖片失敗：{}", e))?;

    let Some(r) = row else {
        return Ok(());
    };
    let valid_folder = resolve_valid_folder_id(dst, new_env_id, new_primary_pid, new_folder_id)?;
    dst.execute(
        "INSERT OR REPLACE INTO gallery_images (
           id, environment_id, project_id, file_path, thumb_path, prompt, negative_prompt, model_name,
           mode, size, steps, seed, guidance_scale, strength, background,
           loras_json, elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json, folder_id, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)",
        params![
            image_id,
            new_env_id,
            new_primary_pid,
            r.0,
            r.1,
            r.2,
            r.3,
            r.4,
            r.5,
            r.6,
            r.7,
            r.8,
            r.9,
            r.10,
            r.11,
            r.12,
            r.13,
            r.14,
            r.15,
            r.16,
            r.17,
            valid_folder,
            r.18,
        ],
    )
    .map_err(|e| format!("寫入目標分片圖片失敗：{}", e))?;
    index
        .execute(
            "UPDATE gallery_image_index SET owner_shard = ?1, environment_id = ?2 WHERE image_id = ?3",
            params![to_shard, new_env_id, image_id],
        )
        .map_err(|e| format!("更新圖片搬移索引失敗：{}", e))?;
    src.execute("DELETE FROM gallery_images WHERE id = ?1", params![image_id])
        .map_err(|e| format!("清除來源分片圖片失敗：{}", e))?;
    Ok(())
}

fn relocate_folders_between_shards(
    ctx: &mut GalleryDbContext,
    from_shard: &str,
    to_shard: &str,
    src_env_id: &str,
    src_project_id: Option<&str>,
    dst_env_id: &str,
    dst_project_id: Option<&str>,
) -> Result<(), String> {
    if from_shard == to_shard {
        let (index, shard) = ctx.index_and_shard(from_shard)?;
        shard
            .execute(
                "UPDATE gallery_folders SET environment_id = ?1, project_id = ?2
                 WHERE environment_id = ?3 AND project_id IS ?4",
                params![dst_env_id, dst_project_id, src_env_id, src_project_id],
            )
            .map_err(|e| format!("更新圖片資料夾歸屬失敗：{}", e))?;
        index
            .execute(
                "UPDATE gallery_folder_index SET environment_id = ?1, project_id = ?2
                 WHERE environment_id = ?3 AND project_id IS ?4",
                params![dst_env_id, dst_project_id, src_env_id, src_project_id],
            )
            .map_err(|e| format!("更新圖片資料夾索引失敗：{}", e))?;
        return Ok(());
    }
    if !ctx.shard_db_path(from_shard).exists() {
        return Ok(());
    }

    let (index, src, dst) = ctx.index_and_two_shards(from_shard, to_shard)?;
    let rows: Vec<(String, Option<String>, String, i64, i64, i64)> = {
        let mut stmt = src
            .prepare(
                "SELECT id, parent_id, name, sort_order, created_at, updated_at
                 FROM gallery_folders
                 WHERE environment_id = ?1 AND project_id IS ?2",
            )
            .map_err(|e| format!("查詢搬移資料夾失敗：{}", e))?;
        stmt.query_map(params![src_env_id, src_project_id], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        })
        .and_then(|rows| rows.collect())
        .map_err(|e| format!("讀取搬移資料夾失敗：{}", e))?
    };
    if rows.is_empty() {
        return Ok(());
    }

    dst.execute_batch("PRAGMA foreign_keys = OFF;")
        .map_err(|e| format!("暫停目標畫廊分片外鍵失敗：{}", e))?;
    let copy_res = (|| -> Result<(), String> {
        let tx = dst
            .transaction()
            .map_err(|e| format!("開啟資料夾搬移交易失敗：{}", e))?;
        for (id, parent_id, name, sort_order, created_at, updated_at) in &rows {
            tx.execute(
                "INSERT OR REPLACE INTO gallery_folders (
                   id, environment_id, project_id, parent_id, name, sort_order, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    id,
                    dst_env_id,
                    dst_project_id,
                    parent_id,
                    name,
                    sort_order,
                    created_at,
                    updated_at,
                ],
            )
            .map_err(|e| format!("寫入目標分片資料夾失敗：{}", e))?;
        }
        tx.commit()
            .map_err(|e| format!("提交目標分片資料夾失敗：{}", e))?;
        Ok(())
    })();
    let _ = dst.execute_batch("PRAGMA foreign_keys = ON;");
    copy_res?;

    let idx_tx = index
        .transaction()
        .map_err(|e| format!("開啟資料夾索引搬移交易失敗：{}", e))?;
    for (id, _, _, _, _, _) in &rows {
        idx_tx
            .execute(
                "UPDATE gallery_folder_index
                 SET owner_shard = ?1, environment_id = ?2, project_id = ?3
                 WHERE folder_id = ?4",
                params![to_shard, dst_env_id, dst_project_id, id],
            )
            .map_err(|e| format!("更新資料夾搬移索引失敗：{}", e))?;
    }
    idx_tx
        .commit()
        .map_err(|e| format!("提交資料夾搬移索引失敗：{}", e))?;

    src.execute(
        "DELETE FROM gallery_folders WHERE environment_id = ?1 AND project_id IS ?2",
        params![src_env_id, src_project_id],
    )
    .map_err(|e| format!("清除來源分片資料夾失敗：{}", e))?;
    Ok(())
}

fn sync_image_primary_or_relocate(
    ctx: &mut GalleryDbContext,
    image_id: &str,
    current_shard: &str,
) -> Result<(), String> {
    let Some(env_id) = ctx
        .index
        .query_row(
            "SELECT environment_id FROM gallery_image_index WHERE image_id = ?1",
            params![image_id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("查詢圖片環境失敗：{}", e))?
    else {
        return Ok(());
    };
    let (next_pid, next_fid) =
        first_project_id_and_folder(&ctx.index, image_id)?.unwrap_or((None, None));
    let target_shard = shard_key(&env_id, next_pid.as_deref());
    relocate_gallery_item_sync(
        ctx,
        image_id,
        current_shard,
        &target_shard,
        next_pid.as_deref(),
        next_fid.as_deref(),
        &env_id,
    )
}

fn init_gallery_master_v7_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;

         CREATE TABLE IF NOT EXISTS gallery_settings (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL
         );

         CREATE TABLE IF NOT EXISTS gallery_folder_index (
           folder_id TEXT PRIMARY KEY,
           owner_shard TEXT NOT NULL,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT
         );
         CREATE INDEX IF NOT EXISTS idx_gallery_folder_index_env
           ON gallery_folder_index(environment_id, project_id);

         CREATE TABLE IF NOT EXISTS gallery_image_index (
           image_id TEXT PRIMARY KEY,
           owner_shard TEXT NOT NULL,
           environment_id TEXT NOT NULL DEFAULT 'public'
         );
         CREATE INDEX IF NOT EXISTS idx_gallery_image_index_env
           ON gallery_image_index(environment_id);

         CREATE TABLE IF NOT EXISTS gallery_image_projects (
           image_id TEXT NOT NULL REFERENCES gallery_image_index(image_id) ON DELETE CASCADE,
           project_key TEXT NOT NULL,
           project_id TEXT,
           folder_id TEXT,
           added_at INTEGER NOT NULL,
           PRIMARY KEY (image_id, project_key)
         );
         CREATE INDEX IF NOT EXISTS idx_gallery_image_projects_proj
           ON gallery_image_projects(project_key, folder_id, image_id);",
    )
    .map_err(|e| format!("初始化畫廊主索引結構失敗：{}", e))
}

fn init_gallery_schema_and_migrate(ctx: &mut GalleryDbContext) -> Result<(), String> {
    ctx.index
        .execute_batch("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;")
        .map_err(|e| format!("啟用畫廊外鍵約束失敗：{}", e))?;

    let version: i64 = ctx
        .index
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("讀取畫廊資料庫版本失敗：{}", e))?;

    if version >= SCHEMA_VERSION {
        init_gallery_master_v7_tables(&ctx.index)?;
        return Ok(());
    }

    if version == 0 {
        // 不保留加入專案之前的圖庫索引；圖片檔與輸出設定不受影響
        ctx.index
            .execute_batch("DROP TABLE IF EXISTS gallery_images;")
            .map_err(|e| format!("移除舊版畫廊資料表失敗：{}", e))?;
        init_gallery_master_v7_tables(&ctx.index)?;
        ctx.index
            .pragma_update(None, "user_version", SCHEMA_VERSION)
            .map_err(|e| format!("更新畫廊資料庫版本失敗：{}", e))?;
        return Ok(());
    }

    // 舊版（v1..v6）：先升到 v6，再無損搬移到依專案切分的分片資料庫
    init_gallery_schema_legacy_up_to_v6(&ctx.index, version)?;
    migrate_gallery_v6_to_v7(ctx)
}

fn init_gallery_schema_legacy_up_to_v6(conn: &Connection, version: i64) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS gallery_settings (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL
         );

         CREATE TABLE IF NOT EXISTS gallery_folders (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT,
           parent_id TEXT REFERENCES gallery_folders(id) ON DELETE CASCADE,
           name TEXT NOT NULL,
           sort_order INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE TABLE IF NOT EXISTS gallery_images (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT,
           file_path TEXT NOT NULL,
           thumb_path TEXT,
           prompt TEXT NOT NULL,
           negative_prompt TEXT NOT NULL DEFAULT '',
           model_name TEXT NOT NULL DEFAULT '',
           mode TEXT NOT NULL DEFAULT 'generate',
           size TEXT NOT NULL DEFAULT '',
           steps INTEGER NOT NULL DEFAULT 8,
           seed INTEGER,
           guidance_scale REAL NOT NULL DEFAULT 1.0,
           strength REAL NOT NULL DEFAULT 1.0,
           background TEXT NOT NULL DEFAULT 'auto',
           loras_json TEXT,
           elapsed_ms INTEGER NOT NULL DEFAULT 0,
           favorite INTEGER NOT NULL DEFAULT 0,
           source_ref_thumb TEXT,
           refs_json TEXT,
           tags_json TEXT,
           folder_id TEXT REFERENCES gallery_folders(id) ON DELETE SET NULL,
           created_at INTEGER NOT NULL
         );

         CREATE TABLE IF NOT EXISTS gallery_image_projects (
           image_id TEXT NOT NULL REFERENCES gallery_images(id) ON DELETE CASCADE,
           project_key TEXT NOT NULL,
           project_id TEXT,
           folder_id TEXT REFERENCES gallery_folders(id) ON DELETE SET NULL,
           added_at INTEGER NOT NULL,
           PRIMARY KEY (image_id, project_key)
         );",
    )
    .map_err(|e| format!("準備舊版畫廊結構失敗：{}", e))?;

    let add_col_if_missing = |col: &str, ddl: &str| -> Result<(), String> {
        let mut stmt = conn
            .prepare("PRAGMA table_info(gallery_images)")
            .map_err(|e| format!("讀取畫廊資料表欄位失敗：{}", e))?;
        let exists = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| format!("讀取畫廊欄位名稱失敗：{}", e))?
            .filter_map(Result::ok)
            .any(|name| name == col);
        drop(stmt);
        if !exists {
            conn.execute(ddl, [])
                .map_err(|e| format!("升級畫廊資料庫欄位 {} 失敗：{}", col, e))?;
        }
        Ok(())
    };

    if version < 3 {
        add_col_if_missing("refs_json", "ALTER TABLE gallery_images ADD COLUMN refs_json TEXT")?;
        add_col_if_missing("tags_json", "ALTER TABLE gallery_images ADD COLUMN tags_json TEXT")?;
    }
    if version < 4 {
        add_col_if_missing(
            "environment_id",
            "ALTER TABLE gallery_images ADD COLUMN environment_id TEXT NOT NULL DEFAULT 'public'",
        )?;
    }
    if version < 5 {
        add_col_if_missing(
            "folder_id",
            "ALTER TABLE gallery_images ADD COLUMN folder_id TEXT REFERENCES gallery_folders(id) ON DELETE SET NULL",
        )?;
    }
    if version < 6 {
        conn.execute(
            "INSERT OR IGNORE INTO gallery_image_projects (image_id, project_key, project_id, folder_id, added_at)
             SELECT id, COALESCE(project_id, ''), project_id, folder_id, created_at FROM gallery_images",
            [],
        )
        .map_err(|e| format!("升級畫廊多專案關聯表失敗：{}", e))?;
    }
    Ok(())
}

#[allow(clippy::type_complexity)]
fn migrate_gallery_v6_to_v7(ctx: &mut GalleryDbContext) -> Result<(), String> {
    // 1. 讀出所有舊版資料夾、圖片與共享關聯
    let folders: Vec<(String, String, Option<String>, Option<String>, String, i64, i64, i64)> = {
        let mut stmt = ctx
            .index
            .prepare(
                "SELECT id, environment_id, project_id, parent_id, name, sort_order, created_at, updated_at
                 FROM gallery_folders",
            )
            .map_err(|e| format!("遷移讀取舊版畫廊資料夾失敗：{}", e))?;
        stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        })
        .and_then(|rows| rows.collect())
        .map_err(|e| format!("遷移解析舊版畫廊資料夾失敗：{}", e))?
    };

    #[allow(clippy::type_complexity)]
    let images: Vec<(
        String,
        String,
        Option<String>,
        String,
        Option<String>,
        String,
        String,
        String,
        String,
        String,
        i64,
        Option<i64>,
        f64,
        f64,
        String,
        Option<String>,
        i64,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
    )> = {
        let mut stmt = ctx
            .index
            .prepare(
                "SELECT id, environment_id, project_id, file_path, thumb_path, prompt, negative_prompt,
                        model_name, mode, size, steps, seed, guidance_scale, strength, background,
                        loras_json, elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json,
                        folder_id, created_at
                 FROM gallery_images",
            )
            .map_err(|e| format!("遷移讀取舊版畫廊圖片失敗：{}", e))?;
        stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
                r.get(7)?,
                r.get(8)?,
                r.get(9)?,
                r.get(10)?,
                r.get(11)?,
                r.get(12)?,
                r.get(13)?,
                r.get(14)?,
                r.get(15)?,
                r.get(16)?,
                r.get(17)?,
                r.get(18)?,
                r.get(19)?,
                r.get(20)?,
                r.get(21)?,
                r.get(22)?,
            ))
        })
        .and_then(|rows| rows.collect())
        .map_err(|e| format!("遷移解析舊版畫廊圖片失敗：{}", e))?
    };

    let links: Vec<(String, String, Option<String>, Option<String>, i64)> = {
        let mut stmt = ctx
            .index
            .prepare(
                "SELECT image_id, project_key, project_id, folder_id, added_at
                 FROM gallery_image_projects",
            )
            .map_err(|e| format!("遷移讀取舊版圖片關聯失敗：{}", e))?;
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .and_then(|rows| rows.collect())
            .map_err(|e| format!("遷移解析舊版圖片關聯失敗：{}", e))?
    };

    // 2. 將資料夾寫入各自分片
    let mut folder_index_rows = Vec::with_capacity(folders.len());
    for f in folders {
        let sk = shard_key(&f.1, f.2.as_deref());
        let shard = ctx.open_shard(&sk)?;
        shard
            .execute_batch("PRAGMA foreign_keys = OFF;")
            .map_err(|e| format!("暫停分片外鍵失敗：{}", e))?;
        let res = shard.execute(
            "INSERT OR REPLACE INTO gallery_folders (
               id, environment_id, project_id, parent_id, name, sort_order, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![f.0, f.1, f.2, f.3, f.4, f.5, f.6, f.7],
        );
        let _ = shard.execute_batch("PRAGMA foreign_keys = ON;");
        res.map_err(|e| format!("遷移寫入畫廊資料夾分片失敗：{}", e))?;
        folder_index_rows.push((f.0, sk, f.1, f.2));
    }

    // 3. 將圖片寫入各自分片
    let mut image_index_rows = Vec::with_capacity(images.len());
    for img in images {
        let sk = shard_key(&img.1, img.2.as_deref());
        let shard = ctx.open_shard(&sk)?;
        shard
            .execute_batch("PRAGMA foreign_keys = OFF;")
            .map_err(|e| format!("暫停分片外鍵失敗：{}", e))?;
        let res = shard.execute(
            "INSERT OR REPLACE INTO gallery_images (
               id, environment_id, project_id, file_path, thumb_path, prompt, negative_prompt,
               model_name, mode, size, steps, seed, guidance_scale, strength, background,
               loras_json, elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json,
               folder_id, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)",
            params![
                img.0, img.1, img.2, img.3, img.4, img.5, img.6, img.7, img.8, img.9, img.10,
                img.11, img.12, img.13, img.14, img.15, img.16, img.17, img.18, img.19, img.20,
                img.21, img.22
            ],
        );
        let _ = shard.execute_batch("PRAGMA foreign_keys = ON;");
        res.map_err(|e| format!("遷移寫入畫廊圖片分片失敗：{}", e))?;
        image_index_rows.push((img.0, sk, img.1));
    }

    // 4. 重建主資料庫為純索引結構
    ctx.index
        .execute_batch("PRAGMA foreign_keys = OFF;")
        .map_err(|e| format!("暫停畫廊主庫外鍵失敗：{}", e))?;
    let rebuild_res = (|| -> Result<(), String> {
        let tx = ctx
            .index
            .transaction()
            .map_err(|e| format!("開啟畫廊主庫遷移交易失敗：{}", e))?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS gallery_folder_index (
               folder_id TEXT PRIMARY KEY,
               owner_shard TEXT NOT NULL,
               environment_id TEXT NOT NULL DEFAULT 'public',
               project_id TEXT
             );
             CREATE INDEX IF NOT EXISTS idx_gallery_folder_index_env
               ON gallery_folder_index(environment_id, project_id);

             CREATE TABLE IF NOT EXISTS gallery_image_index (
               image_id TEXT PRIMARY KEY,
               owner_shard TEXT NOT NULL,
               environment_id TEXT NOT NULL DEFAULT 'public'
             );
             CREATE INDEX IF NOT EXISTS idx_gallery_image_index_env
               ON gallery_image_index(environment_id);

             CREATE TABLE gallery_image_projects_v7 (
               image_id TEXT NOT NULL REFERENCES gallery_image_index(image_id) ON DELETE CASCADE,
               project_key TEXT NOT NULL,
               project_id TEXT,
               folder_id TEXT,
               added_at INTEGER NOT NULL,
               PRIMARY KEY (image_id, project_key)
             );",
        )
        .map_err(|e| format!("建立畫廊 v7 主索引表失敗：{}", e))?;

        for (fid, sk, env_id, pid) in &folder_index_rows {
            tx.execute(
                "INSERT OR REPLACE INTO gallery_folder_index (folder_id, owner_shard, environment_id, project_id)
                 VALUES (?1, ?2, ?3, ?4)",
                params![fid, sk, env_id, pid],
            )
            .map_err(|e| format!("回填畫廊資料夾索引失敗：{}", e))?;
        }
        for (iid, sk, env_id) in &image_index_rows {
            tx.execute(
                "INSERT OR REPLACE INTO gallery_image_index (image_id, owner_shard, environment_id)
                 VALUES (?1, ?2, ?3)",
                params![iid, sk, env_id],
            )
            .map_err(|e| format!("回填畫廊圖片索引失敗：{}", e))?;
        }
        for (iid, pkey, pid, fid, added_at) in &links {
            tx.execute(
                "INSERT OR IGNORE INTO gallery_image_projects_v7 (image_id, project_key, project_id, folder_id, added_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![iid, pkey, pid, fid, added_at],
            )
            .map_err(|e| format!("回填畫廊共享關聯失敗：{}", e))?;
        }

        tx.execute_batch(
            "DROP TABLE IF EXISTS gallery_image_projects;
             DROP TABLE IF EXISTS gallery_images;
             DROP TABLE IF EXISTS gallery_folders;
             ALTER TABLE gallery_image_projects_v7 RENAME TO gallery_image_projects;
             CREATE INDEX IF NOT EXISTS idx_gallery_image_projects_proj
               ON gallery_image_projects(project_key, folder_id, image_id);",
        )
        .map_err(|e| format!("移除舊版畫廊主庫資料表失敗：{}", e))?;
        tx.commit()
            .map_err(|e| format!("提交畫廊 v7 遷移交易失敗：{}", e))?;
        Ok(())
    })();
    let _ = ctx.index.execute_batch("PRAGMA foreign_keys = ON;");
    rebuild_res?;

    let mut fk_stmt = ctx
        .index
        .prepare("PRAGMA foreign_key_check")
        .map_err(|e| format!("檢查畫廊主庫外鍵失敗：{}", e))?;
    let fk_err: Option<String> = fk_stmt
        .query_map([], |r| r.get::<_, String>(0))
        .ok()
        .and_then(|mut rows| rows.next())
        .and_then(Result::ok);
    drop(fk_stmt);
    if let Some(tbl) = fk_err {
        return Err(format!("畫廊資料庫遷移後外鍵檢查失敗：{}", tbl));
    }

    ctx.index
        .pragma_update(None, "user_version", SCHEMA_VERSION)
        .map_err(|e| format!("更新畫廊資料庫版本失敗：{}", e))?;
    let _ = ctx.index.execute_batch("VACUUM;");
    Ok(())
}

pub(crate) fn get_settings_sync(conn: &Connection, default_dir: &Path) -> ImageGallerySettings {
    let output_dir: Option<String> = conn
        .query_row(
            "SELECT value FROM gallery_settings WHERE key = 'output_dir'",
            [],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    let auto_save_raw: Option<String> = conn
        .query_row(
            "SELECT value FROM gallery_settings WHERE key = 'auto_save'",
            [],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();

    ImageGallerySettings {
        output_dir: output_dir
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| default_dir.to_string_lossy().to_string()),
        auto_save: auto_save_raw.as_deref() != Some("0"),
    }
}

fn resolve_valid_folder_id(
    conn: &Connection,
    environment_id: &str,
    project_id: Option<&str>,
    folder_id: Option<&str>,
) -> Result<Option<String>, String> {
    let Some(clean) = folder_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM gallery_folders
             WHERE id = ?1 AND environment_id = ?2 AND project_id IS ?3",
            params![clean, environment_id, project_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("驗證圖片資料夾失敗：{}", e))?;
    if exists > 0 {
        Ok(Some(clean.to_string()))
    } else {
        Ok(None)
    }
}

fn collect_subtree_folder_ids(
    conn: &Connection,
    environment_id: &str,
    project_id: Option<&str>,
    root_id: &str,
) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, parent_id FROM gallery_folders
             WHERE environment_id = ?1 AND project_id IS ?2",
        )
        .map_err(|e| format!("讀取圖片資料夾層級失敗：{}", e))?;
    let rows = stmt
        .query_map(params![environment_id, project_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .map_err(|e| format!("查詢圖片資料夾層級失敗：{}", e))?;

    let mut exists = false;
    let mut children_map: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let (id, parent_id) = row.map_err(|e| format!("解析圖片資料夾層級失敗：{}", e))?;
        if id == root_id {
            exists = true;
        }
        if let Some(pid) = parent_id {
            children_map.entry(pid).or_default().push(id);
        }
    }
    if !exists {
        return Ok(Vec::new());
    }

    let mut visited = std::collections::HashSet::new();
    let mut stack = vec![root_id.to_string()];
    let mut out = Vec::new();
    while let Some(curr) = stack.pop() {
        if !visited.insert(curr.clone()) {
            continue;
        }
        out.push(curr.clone());
        if let Some(children) = children_map.get(&curr) {
            for child in children {
                if !visited.contains(child) {
                    stack.push(child.clone());
                }
            }
        }
    }
    Ok(out)
}

fn map_gallery_folder_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<GalleryFolder> {
    Ok(GalleryFolder {
        id: r.get(0)?,
        parent_id: r.get(1)?,
        name: r.get(2)?,
        sort_order: r.get(3)?,
        created_at: r.get::<_, i64>(4)?.max(0) as u64,
        updated_at: r.get::<_, i64>(5)?.max(0) as u64,
    })
}

fn map_gallery_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ImageGalleryItem> {
    let file_path: String = r.get(1)?;
    let thumb_path: Option<String> = r.get(2)?;
    let loras_raw: Option<String> = r.get(13)?;
    let loras = loras_raw
        .and_then(|s| serde_json::from_str::<Vec<ImageLoraEntry>>(&s).ok())
        .unwrap_or_default();
    let file_name = Path::new(&file_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(&file_path)
        .to_string();

    let refs_raw: Option<String> = r.get(18)?;
    let reference_count = count_refs_json(refs_raw.as_deref());
    let tags_raw: Option<String> = r.get(19)?;
    let tags = parse_tags_json(tags_raw.as_deref());
    let folder_id: Option<String> = r.get(20)?;

    Ok(ImageGalleryItem {
        id: r.get(0)?,
        file_path,
        file_name,
        has_thumb: thumb_path.is_some(),
        prompt: r.get(3)?,
        negative_prompt: r.get(4)?,
        model_name: r.get(5)?,
        mode: r.get(6)?,
        size: r.get(7)?,
        steps: r.get::<_, i64>(8)?.max(1) as u32,
        seed: r.get(9)?,
        guidance_scale: r.get(10)?,
        strength: r.get(11)?,
        background: r.get(12)?,
        loras,
        elapsed_ms: r.get::<_, i64>(14)?.max(0) as u64,
        favorite: r.get::<_, i64>(15)? != 0,
        source_ref_thumb: r.get(16)?,
        reference_count,
        tags,
        folder_id,
        project_ids: Vec::new(),
        created_at: r.get::<_, i64>(17)?.max(0) as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 產生合法的 1x1 RGBA 最小 PNG 位元組（含 IHDR、IDAT、IEND）。
    fn minimal_1x1_png() -> Vec<u8> {
        // 1x1 透明像素 PNG
        decode_base64(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        )
        .unwrap()
    }

    #[test]
    fn test_png_metadata_roundtrip_and_a1111_fallback() {
        let base_png = minimal_1x1_png();
        assert_eq!(extract_png_metadata(&base_png).unwrap(), None);

        let meta = ImageMetadataPayload {
            prompt: "日系賽博龐克夜市霓虹，繁體中文看板".to_string(),
            negative_prompt: "blurry, low quality".to_string(),
            model_name: "Qwen-Image-2.1".to_string(),
            mode: "generate".to_string(),
            size: "1344x768".to_string(),
            steps: 40,
            seed: Some(987654),
            guidance_scale: 3.5,
            strength: 0.85,
            background: "auto".to_string(),
            loras: vec![ImageLoraEntry {
                name: "lighting".to_string(),
                scale: 0.7,
            }],
            created_at: Some(1_750_000_000_000),
        };

        let injected = inject_png_metadata(&base_png, &meta).unwrap();
        let restored = extract_png_metadata(&injected).unwrap().unwrap();
        assert_eq!(restored, meta);

        // 重複注入不得產生重複 Chunk 或損壞結構
        let mut meta2 = meta.clone();
        meta2.seed = Some(111222);
        let reinjected = inject_png_metadata(&injected, &meta2).unwrap();
        let restored2 = extract_png_metadata(&reinjected).unwrap().unwrap();
        assert_eq!(restored2.seed, Some(111222));

        // 驗證僅包含純 A1111 `tEXt` parameters 時亦可正確降級解析
        let mut a1111_png = Vec::new();
        a1111_png.extend_from_slice(&PNG_SIGNATURE);
        let ihdr_data = &base_png[16..29];
        write_png_chunk(&mut a1111_png, b"IHDR", ihdr_data);
        let mut txt = b"parameters\0".to_vec();
        txt.extend_from_slice(
            b"red ceramic teapot\nNegative prompt: watermark\nSteps: 28, CFG scale: 2.5, Seed: 42, Size: 1024x1024, Model: qwen-img",
        );
        write_png_chunk(&mut a1111_png, b"tEXt", &txt);
        write_png_chunk(&mut a1111_png, b"IEND", &[]);
        let parsed_a1111 = extract_png_metadata(&a1111_png).unwrap().unwrap();
        assert_eq!(parsed_a1111.prompt, "red ceramic teapot");
        assert_eq!(parsed_a1111.negative_prompt, "watermark");
        assert_eq!(parsed_a1111.steps, 28);
        assert_eq!(parsed_a1111.seed, Some(42));
    }

    #[test]
    fn test_strip_png_metadata_removes_text_and_exif_chunks() {
        let base_png = minimal_1x1_png();
        let meta = ImageMetadataPayload {
            prompt: "secret prompt".to_string(),
            negative_prompt: "bad hands".to_string(),
            model_name: "Qwen-Image-2.1".to_string(),
            mode: "generate".to_string(),
            size: "1024x1024".to_string(),
            steps: 8,
            seed: Some(42),
            guidance_scale: 1.0,
            strength: 1.0,
            background: "auto".to_string(),
            loras: Vec::new(),
            created_at: Some(1_750_000_000_000),
        };
        let injected = inject_png_metadata(&base_png, &meta).unwrap();
        assert_eq!(extract_png_metadata(&injected).unwrap().unwrap().prompt, "secret prompt");

        // 另外加入 zTXt 與 eXIf Chunk，確認一併移除且保留影像 Chunk
        let mut with_extra = Vec::new();
        with_extra.extend_from_slice(&injected[..injected.len() - 12]);
        write_png_chunk(&mut with_extra, b"zTXt", b"Comment\0\0x");
        write_png_chunk(&mut with_extra, b"eXIf", b"Exif\0\0fake");
        with_extra.extend_from_slice(&injected[injected.len() - 12..]);

        let stripped = strip_png_metadata(&with_extra).unwrap();
        assert!(extract_png_metadata(&stripped).unwrap().is_none());

        let mut chunk_types = Vec::new();
        let mut pos = 8usize;
        while pos + 12 <= stripped.len() {
            let len = u32::from_be_bytes([
                stripped[pos],
                stripped[pos + 1],
                stripped[pos + 2],
                stripped[pos + 3],
            ]) as usize;
            chunk_types.push(stripped[pos + 4..pos + 8].to_vec());
            pos += 12 + len;
        }
        assert!(chunk_types.contains(&b"IHDR".to_vec()));
        assert!(chunk_types.contains(&b"IDAT".to_vec()));
        assert_eq!(chunk_types.last(), Some(&b"IEND".to_vec()));
        assert!(!chunk_types.contains(&b"tEXt".to_vec()));
        assert!(!chunk_types.contains(&b"iTXt".to_vec()));
        assert!(!chunk_types.contains(&b"zTXt".to_vec()));
        assert!(!chunk_types.contains(&b"eXIf".to_vec()));
    }

    #[tokio::test]
    async fn test_gallery_store_persistence_filter_and_delete() {
        let dir = std::env::temp_dir().join(format!(
            "gufo_gallery_test_{}",
            now_unix_millis()
        ));
        let _ = fs::remove_dir_all(&dir);
        let db_path = dir.join("gallery.db");
        let out_dir = dir.join("images");

        let store = ImageGalleryStore::with_paths(db_path.clone(), out_dir.clone());
        let cfg = store.get_settings().await.unwrap();
        assert!(cfg.auto_save);

        let png_b64 = encode_base64(&minimal_1x1_png());
        let thumb_b64 = encode_base64(b"FAKEJPEG");

        let item1 = store
            .save_item(
                "public".into(),
                SaveGalleryImageRequest {
                base64_data: png_b64.clone(),
                thumbnail_base64: Some(thumb_b64.clone()),
                source_ref_thumb: None,
                metadata: ImageMetadataPayload {
                    prompt: "morning ceramic teapot".to_string(),
                    negative_prompt: "".to_string(),
                    model_name: "Qwen-Image-2.1-Turbo".to_string(),
                    mode: "generate".to_string(),
                    size: "1024x1024".to_string(),
                    steps: 8,
                    seed: Some(12345),
                    guidance_scale: 1.0,
                    strength: 1.0,
                    background: "auto".to_string(),
                    loras: Vec::new(),
                    created_at: Some(1_000),
                },
                elapsed_ms: 1500,
                project_id: None,
                folder_id: None,
                references: Vec::new(),
                tags: Vec::new(),
            })
            .await
            .unwrap();

        assert!(Path::new(&item1.file_path).exists());
        assert!(item1.has_thumb);

        // 驗證磁碟檔案本身已寫入 PNG iTXt Metadata（拖回可還原參數）
        let disk_png = fs::read(&item1.file_path).unwrap();
        let disk_meta = extract_png_metadata(&disk_png).unwrap().unwrap();
        assert_eq!(disk_meta.prompt, "morning ceramic teapot");
        assert_eq!(disk_meta.seed, Some(12345));

        let item2 = store
            .save_item(
                "public".into(),
                SaveGalleryImageRequest {
                base64_data: png_b64,
                thumbnail_base64: None,
                source_ref_thumb: Some("data:image/jpeg;base64,QUJD".to_string()),
                metadata: ImageMetadataPayload {
                    prompt: "cyberpunk street neon".to_string(),
                    negative_prompt: "blur".to_string(),
                    model_name: "Qwen-Image-2.1".to_string(),
                    mode: "edit".to_string(),
                    size: "1344x768".to_string(),
                    steps: 40,
                    seed: Some(777),
                    guidance_scale: 2.0,
                    strength: 0.75,
                    background: "auto".to_string(),
                    loras: Vec::new(),
                    created_at: Some(2_000),
                },
                elapsed_ms: 4200,
                project_id: None,
                folder_id: None,
                references: Vec::new(),
                tags: Vec::new(),
            })
            .await
            .unwrap();

        store.toggle_favorite(item2.id.clone(), true).await.unwrap();

        // 篩選收藏與關鍵字／Seed
        let favs = store
            .list_items("public".into(), None, None, None, Some(true), None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(favs.len(), 1);
        assert_eq!(favs[0].id, item2.id);
        assert_eq!(
            favs[0].source_ref_thumb.as_deref(),
            Some("data:image/jpeg;base64,QUJD")
        );

        let by_seed = store
            .list_items("public".into(), None, None, None, None, None, Some(12345), None, None, None, None)
            .await
            .unwrap();
        assert_eq!(by_seed.len(), 1);
        assert_eq!(by_seed[0].id, item1.id);

        assert!(store
            .get_thumbnail_data_url(item1.id.clone())
            .await
            .unwrap()
            .starts_with("data:image/jpeg;base64,"));
        assert!(store
            .read_full_data_url(item1.id.clone())
            .await
            .unwrap()
            .starts_with("data:image/png;base64,"));

        // 重啟後以新實例驗證保留
        drop(store);
        let reopened = ImageGalleryStore::with_paths(db_path, out_dir);
        let all = reopened
            .list_items("public".into(), None, None, None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(all.len(), 2);

        // 刪除單張並清理磁碟檔案
        reopened.delete_item(item1.id.clone(), true).await.unwrap();
        assert!(!Path::new(&item1.file_path).exists());
        assert_eq!(
            reopened
                .list_items("public".into(), None, None, None, None, None, None, None, None, None, None)
                .await
                .unwrap()
                .len(),
            1
        );

        drop(reopened);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_projects_isolate_list_clear_and_detach() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_project_{}", now_unix_millis()));
        let store = ImageGalleryStore::with_paths(dir.join("gallery.db"), dir.join("images"));
        let png = encode_base64(&minimal_1x1_png());
        let save = |env: &str, project: Option<&str>| {
            let req: SaveGalleryImageRequest = serde_json::from_value(serde_json::json!({
                "base64Data": png,
                "metadata": { "prompt": "p" },
                "projectId": project,
            }))
            .unwrap();
            store.save_item(env.to_string(), req)
        };
        let list = |env: &str, project: Option<&str>| {
            store.list_items(env.to_string(), project.map(Into::into), None, None, None, None, None, None, None, None, None)
        };
        let general = save("public", None).await.unwrap();
        let in_a = save("public", Some("a")).await.unwrap();
        let in_b = save("public", Some("b")).await.unwrap();
        assert_eq!(list("public", None).await.unwrap()[0].id, general.id);
        assert_eq!(list("public", Some("a")).await.unwrap()[0].id, in_a.id);

        store.move_item(general.id.clone(), Some("a".into())).await.unwrap();
        assert!(list("public", None).await.unwrap().is_empty());
        assert_eq!(list("public", Some("a")).await.unwrap().len(), 2);

        // 清空只影響指定的專案
        assert_eq!(store.clear_project("public".into(), Some("a".into()), true).await.unwrap(), 2);
        assert!(!Path::new(&in_a.file_path).exists());
        assert_eq!(list("public", Some("b")).await.unwrap().len(), 1);

        store.detach_project("b".into()).await.unwrap();
        assert!(list("public", Some("b")).await.unwrap().is_empty());
        assert_eq!(list("public", None).await.unwrap().len(), 1);

        // 驗證跨環境隔離與環境歸屬查詢
        let in_work = save("env_work", Some("work-p")).await.unwrap();
        assert!(list("public", Some("work-p")).await.unwrap().is_empty());
        assert_eq!(list("env_work", Some("work-p")).await.unwrap()[0].id, in_work.id);
        assert_eq!(
            store.get_item_environment_id(in_b.id.clone()).await.unwrap().as_deref(),
            Some("public")
        );
        assert_eq!(
            store.get_item_environment_id(in_work.id.clone()).await.unwrap().as_deref(),
            Some("env_work")
        );
        assert!(
            !store
                .all_items_in_environment(vec![in_b.id, in_work.id.clone()], "public".into())
                .await
                .unwrap()
        );
        assert!(
            store
                .all_items_in_environment(vec![in_work.id], "env_work".into())
                .await
                .unwrap()
        );

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_pre_project_gallery_drops_index_but_keeps_settings() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_legacy_{}", now_unix_millis()));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("gallery.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE gallery_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO gallery_settings VALUES ('auto_save', '0');
                 CREATE TABLE gallery_images (id TEXT PRIMARY KEY);
                 INSERT INTO gallery_images VALUES ('old');",
            )
            .unwrap();
        }
        let store = ImageGalleryStore::with_paths(db_path, dir.join("images"));
        assert!(
            store
                .list_items("public".into(), None, None, None, None, None, None, None, None, None, None)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(!store.get_settings().await.unwrap().auto_save);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_save_gallery_request_deserializes_float_elapsed_ms() {
        let float_json = serde_json::json!({
            "base64Data": "AAAA",
            "metadata": { "prompt": "knight" },
            "elapsedMs": 37108.90000000596
        });
        let req: SaveGalleryImageRequest = serde_json::from_value(float_json).unwrap();
        assert_eq!(req.elapsed_ms, 37109);

        let int_json = serde_json::json!({
            "base64Data": "AAAA",
            "metadata": { "prompt": "knight" },
            "elapsedMs": 1500
        });
        let req_int: SaveGalleryImageRequest = serde_json::from_value(int_json).unwrap();
        assert_eq!(req_int.elapsed_ms, 1500);

        let missing_json = serde_json::json!({
            "base64Data": "AAAA",
            "metadata": { "prompt": "knight" }
        });
        let req_missing: SaveGalleryImageRequest = serde_json::from_value(missing_json).unwrap();
        assert_eq!(req_missing.elapsed_ms, 0);
    }

    #[tokio::test]
    async fn test_upgrade_from_version_1_keeps_existing_data_and_adds_refs() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_v1_{}", now_unix_millis()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("gallery.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE gallery_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE gallery_images (
                   id TEXT PRIMARY KEY,
                   project_id TEXT,
                   file_path TEXT NOT NULL,
                   thumb_path TEXT,
                   prompt TEXT NOT NULL,
                   negative_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   mode TEXT NOT NULL DEFAULT 'generate',
                   size TEXT NOT NULL DEFAULT '',
                   steps INTEGER NOT NULL DEFAULT 8,
                   seed INTEGER,
                   guidance_scale REAL NOT NULL DEFAULT 1.0,
                   strength REAL NOT NULL DEFAULT 1.0,
                   background TEXT NOT NULL DEFAULT 'auto',
                   loras_json TEXT,
                   elapsed_ms INTEGER NOT NULL DEFAULT 0,
                   favorite INTEGER NOT NULL DEFAULT 0,
                   source_ref_thumb TEXT,
                   created_at INTEGER NOT NULL
                 );
                 INSERT INTO gallery_images (id, file_path, prompt, created_at)
                 VALUES ('legacy_1', 'D:\\old.png', 'old prompt', 12345);
                 PRAGMA user_version = 1;",
            )
            .unwrap();
        }
        let store = ImageGalleryStore::with_paths(db_path, dir.join("images"));
        let items = store
            .list_items("public".into(), None, None, None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "legacy_1");
        assert_eq!(items[0].prompt, "old prompt");
        assert_eq!(items[0].reference_count, 0);
        assert!(items[0].tags.is_empty());

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_references_persistence_and_bundle_roundtrip() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_refs_{}", now_unix_millis()));
        let _ = fs::remove_dir_all(&dir);
        let out_dir = dir.join("images");
        let store = ImageGalleryStore::with_paths(dir.join("gallery.db"), out_dir.clone());

        let png = minimal_1x1_png();
        let png_url = format!("data:image/png;base64,{}", encode_base64(&png));
        let jpeg_bytes = vec![0xffu8, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00];
        let jpeg_url = format!("data:image/jpeg;base64,{}", encode_base64(&jpeg_bytes));
        let refs = vec![
            GalleryReferenceImage {
                name: "subject.png".to_string(),
                data_url: png_url.clone(),
                mask_data_url: Some(png_url.clone()),
            },
            GalleryReferenceImage {
                name: "bg.jpg".to_string(),
                data_url: jpeg_url.clone(),
                mask_data_url: None,
            },
        ];

        let saved = store
            .save_item(
                "public".into(),
                SaveGalleryImageRequest {
                base64_data: encode_base64(&png),
                thumbnail_base64: None,
                source_ref_thumb: None,
                metadata: ImageMetadataPayload {
                    prompt: "with refs".to_string(),
                    negative_prompt: String::new(),
                    model_name: "Qwen-Image-2.1-Turbo".to_string(),
                    mode: "edit".to_string(),
                    size: "1024x1024".to_string(),
                    steps: 8,
                    seed: Some(99),
                    guidance_scale: 1.0,
                    strength: 0.85,
                    background: "auto".to_string(),
                    loras: Vec::new(),
                    created_at: Some(1_750_000_000_000),
                },
                elapsed_ms: 4200,
                project_id: None,
                folder_id: None,
                references: refs.clone(),
                tags: vec!["#風景".to_string(), "精選".to_string(), "精選".to_string()],
            })
            .await
            .unwrap();

        assert_eq!(saved.reference_count, 2);
        assert_eq!(saved.tags, vec!["風景".to_string(), "精選".to_string()]);
        let listed = store
            .list_items("public".into(), None, None, None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(listed[0].reference_count, 2);
        assert_eq!(listed[0].tags, vec!["風景".to_string(), "精選".to_string()]);

        let loaded_refs = store.read_references(saved.id.clone()).await.unwrap();
        assert_eq!(loaded_refs, refs);

        let (src_png, src_meta, src_elapsed, src_refs, src_tags) =
            store.read_bundle_source(saved.id.clone()).await.unwrap();
        let bundle =
            build_bundle_bytes(&src_png, &src_meta, src_elapsed, &src_refs, &src_tags).unwrap();
        let parsed = parse_bundle_bytes(&bundle).unwrap();
        assert_eq!(parsed.metadata.prompt, "with refs");
        assert_eq!(parsed.metadata.seed, Some(99));
        assert_eq!(parsed.elapsed_ms, 4200);
        assert_eq!(parsed.references, refs);
        assert_eq!(parsed.tags, vec!["風景".to_string(), "精選".to_string()]);
        assert_eq!(
            extract_png_metadata(&decode_base64(&parsed.base64_data).unwrap())
                .unwrap()
                .unwrap()
                .prompt,
            "with refs"
        );

        let ref_dir = out_dir.join(".refs").join(&saved.id);
        assert!(ref_dir.exists());
        store.delete_item(saved.id.clone(), true).await.unwrap();
        assert!(!ref_dir.exists());

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_tags_crud_filter_search_and_batch_update() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_tags_{}", now_unix_millis()));
        let _ = fs::remove_dir_all(&dir);
        let store = ImageGalleryStore::with_paths(dir.join("gallery.db"), dir.join("images"));
        let png = encode_base64(&minimal_1x1_png());

        let save = |prompt: &str, project_id: Option<&str>, tags: Vec<&str>| {
            let req = SaveGalleryImageRequest {
                base64_data: png.clone(),
                thumbnail_base64: None,
                source_ref_thumb: None,
                metadata: ImageMetadataPayload {
                    prompt: prompt.to_string(),
                    negative_prompt: String::new(),
                    model_name: "Turbo".to_string(),
                    mode: "generate".to_string(),
                    size: "1024x1024".to_string(),
                    steps: 8,
                    seed: None,
                    guidance_scale: 1.0,
                    strength: 1.0,
                    background: "auto".to_string(),
                    loras: Vec::new(),
                    created_at: None,
                },
                elapsed_ms: 100,
                project_id: project_id.map(Into::into),
                folder_id: None,
                references: Vec::new(),
                tags: tags.into_iter().map(Into::into).collect(),
            };
            store.save_item("public".into(), req)
        };

        let a = save("prompt a", None, vec!["#Portrait", "portrait", "  精選  "])
            .await
            .unwrap();
        let b = save("prompt b", None, vec!["風景"]).await.unwrap();
        let _other = save("prompt c", Some("proj2"), vec!["其他專案"]).await.unwrap();

        assert_eq!(a.tags, vec!["Portrait", "精選"]);

        // 依標籤精準篩選（不分大小寫）
        let by_tag = store
            .list_items("public".into(), None, None, None, None, Some("#portrait".into()), None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(by_tag.len(), 1);
        assert_eq!(by_tag[0].id, a.id);

        // 關鍵字搜尋同時匹配標籤
        let by_search = store
            .list_items("public".into(), None, Some("風景".into()), None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(by_search.len(), 1);
        assert_eq!(by_search[0].id, b.id);

        // 標籤清單依專案隔離（依小寫 Unicode 字碼順序排序）
        assert_eq!(
            store.list_tags("public".into(), None).await.unwrap(),
            vec!["Portrait", "精選", "風景"]
        );
        assert_eq!(
            store.list_tags("public".into(), Some("proj2".into())).await.unwrap(),
            vec!["其他專案"]
        );

        // 單張更新標籤
        let next_a = store
            .update_tags(a.id.clone(), vec!["角色".into(), "#Art".into()])
            .await
            .unwrap();
        assert_eq!(next_a, vec!["角色", "Art"]);

        // 批次增刪標籤
        let batch = store
            .batch_update_tags(
                vec![a.id.clone(), b.id.clone()],
                vec!["2026".into()],
                vec!["art".into()],
            )
            .await
            .unwrap();
        assert_eq!(batch.get(&a.id).unwrap(), &vec!["角色", "2026"]);
        assert_eq!(batch.get(&b.id).unwrap(), &vec!["風景", "2026"]);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_upgrade_from_version_2_keeps_existing_data_and_adds_tags() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_v2_{}", now_unix_millis()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("gallery.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE gallery_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE gallery_images (
                   id TEXT PRIMARY KEY,
                   project_id TEXT,
                   file_path TEXT NOT NULL,
                   thumb_path TEXT,
                   prompt TEXT NOT NULL,
                   negative_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   mode TEXT NOT NULL DEFAULT 'generate',
                   size TEXT NOT NULL DEFAULT '',
                   steps INTEGER NOT NULL DEFAULT 8,
                   seed INTEGER,
                   guidance_scale REAL NOT NULL DEFAULT 1.0,
                   strength REAL NOT NULL DEFAULT 1.0,
                   background TEXT NOT NULL DEFAULT 'auto',
                   loras_json TEXT,
                   elapsed_ms INTEGER NOT NULL DEFAULT 0,
                   favorite INTEGER NOT NULL DEFAULT 0,
                   source_ref_thumb TEXT,
                   refs_json TEXT,
                   created_at INTEGER NOT NULL
                 );
                 INSERT INTO gallery_images (id, file_path, prompt, created_at)
                 VALUES ('legacy_v2', 'D:\\old2.png', 'old v2 prompt', 54321);
                 PRAGMA user_version = 2;",
            )
            .unwrap();
        }
        let store = ImageGalleryStore::with_paths(db_path, dir.join("images"));
        let items = store
            .list_items("public".into(), None, None, None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "legacy_v2");
        assert!(items[0].tags.is_empty());

        let updated = store
            .update_tags("legacy_v2".into(), vec!["舊資料".into()])
            .await
            .unwrap();
        assert_eq!(updated, vec!["舊資料"]);
        assert_eq!(store.list_tags("public".into(), None).await.unwrap(), vec!["舊資料"]);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_copy_item_duplicates_png_thumb_and_references_independently() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_copy_{}", now_unix_millis()));
        let store = ImageGalleryStore::with_paths(dir.join("gallery.db"), dir.join("images"));
        let png = encode_base64(&minimal_1x1_png());
        let data_url = format!("data:image/png;base64,{}", png);
        let req: SaveGalleryImageRequest = serde_json::from_value(serde_json::json!({
            "base64Data": png,
            "thumbnailBase64": png,
            "metadata": { "prompt": "forest" },
            "projectId": "p1",
            "tags": ["風景"],
            "references": [
                {
                    "name": "ref1.png",
                    "dataUrl": data_url,
                    "maskDataUrl": data_url
                }
            ]
        }))
        .unwrap();
        let orig = store.save_item("public".into(), req).await.unwrap();
        store.toggle_favorite(orig.id.clone(), true).await.unwrap();

        let copied = store.copy_item(orig.id.clone(), Some("p2".into())).await.unwrap();
        assert_ne!(copied.id, orig.id);
        assert_ne!(copied.file_path, orig.file_path);
        assert!(copied.favorite);
        assert!(copied.has_thumb);
        assert_eq!(copied.tags, vec!["風景"]);
        assert_eq!(copied.reference_count, 1);

        // 刪除原圖含磁碟檔後，副本原圖、縮圖與參考圖仍全部可讀
        store.delete_item(orig.id, true).await.unwrap();
        assert!(!Path::new(&orig.file_path).exists());
        assert!(Path::new(&copied.file_path).exists());
        assert!(!store.read_full_data_url(copied.id.clone()).await.unwrap().is_empty());
        assert!(!store.get_thumbnail_data_url(copied.id.clone()).await.unwrap().is_empty());
        let refs = store.read_references(copied.id).await.unwrap();
        assert_eq!(refs.len(), 1);
        assert!(refs[0].mask_data_url.is_some());

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_upgrade_from_version_4_keeps_existing_data_and_adds_folders() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_v4_{}", now_unix_millis()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("gallery.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE gallery_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE gallery_images (
                   id TEXT PRIMARY KEY,
                   environment_id TEXT NOT NULL DEFAULT 'public',
                   project_id TEXT,
                   file_path TEXT NOT NULL,
                   thumb_path TEXT,
                   prompt TEXT NOT NULL,
                   negative_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   mode TEXT NOT NULL DEFAULT 'generate',
                   size TEXT NOT NULL DEFAULT '',
                   steps INTEGER NOT NULL DEFAULT 8,
                   seed INTEGER,
                   guidance_scale REAL NOT NULL DEFAULT 1.0,
                   strength REAL NOT NULL DEFAULT 1.0,
                   background TEXT NOT NULL DEFAULT 'auto',
                   loras_json TEXT,
                   elapsed_ms INTEGER NOT NULL DEFAULT 0,
                   favorite INTEGER NOT NULL DEFAULT 0,
                   source_ref_thumb TEXT,
                   refs_json TEXT,
                   tags_json TEXT,
                   created_at INTEGER NOT NULL
                 );
                 INSERT INTO gallery_images (id, environment_id, file_path, prompt, created_at)
                 VALUES ('legacy_v4', 'public', 'D:\\old4.png', 'old v4 prompt', 99999);
                 PRAGMA user_version = 4;",
            )
            .unwrap();
        }
        let store = ImageGalleryStore::with_paths(db_path, dir.join("images"));
        let items = store
            .list_items("public".into(), None, None, None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "legacy_v4");
        assert_eq!(items[0].folder_id, None);

        let folder = store
            .create_folder("public".into(), None, "角色".into(), None)
            .await
            .unwrap();
        assert_eq!(
            store
                .move_items_to_folder(
                    "public".into(),
                    None,
                    vec!["legacy_v4".into()],
                    Some(folder.id.clone()),
                )
                .await
                .unwrap(),
            1
        );
        let in_folder = store
            .list_items(
                "public".into(),
                None,
                None,
                None,
                None,
                None,
                None,
                Some(folder.id.clone()),
                Some(true),
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(in_folder.len(), 1);
        assert_eq!(in_folder[0].id, "legacy_v4");
        assert_eq!(in_folder[0].folder_id.as_deref(), Some(folder.id.as_str()));

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_gallery_folders_tree_crud_lifecycle_and_constraints() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_folders_{}", now_unix_millis()));
        let _ = fs::remove_dir_all(&dir);
        let store = ImageGalleryStore::with_paths(dir.join("gallery.db"), dir.join("images"));
        let png = encode_base64(&minimal_1x1_png());

        let root = store
            .create_folder("public".into(), Some("p1".into()), " 角色 ".into(), None)
            .await
            .unwrap();
        assert_eq!(root.name, "角色");
        let child = store
            .create_folder("public".into(), Some("p1".into()), "主角".into(), Some(root.id.clone()))
            .await
            .unwrap();
        let grandchild = store
            .create_folder("public".into(), Some("p1".into()), "草稿".into(), Some(child.id.clone()))
            .await
            .unwrap();
        let other_proj_folder = store
            .create_folder("public".into(), Some("p2".into()), "他案".into(), None)
            .await
            .unwrap();

        // 名稱不可空白、不可跨專案設上層、不可循環移動
        assert!(store.create_folder("public".into(), Some("p1".into()), "   ".into(), None).await.is_err());
        assert!(
            store
                .create_folder(
                    "public".into(),
                    Some("p1".into()),
                    "違規".into(),
                    Some(other_proj_folder.id.clone()),
                )
                .await
                .is_err()
        );
        assert!(store.move_folder(root.id.clone(), Some(grandchild.id.clone())).await.is_err());
        assert!(store.move_folder(root.id.clone(), Some(root.id.clone())).await.is_err());
        assert!(
            store
                .move_folder(root.id.clone(), Some(other_proj_folder.id.clone()))
                .await
                .is_err()
        );

        let renamed = store.rename_folder(grandchild.id.clone(), "定稿".into()).await.unwrap();
        assert_eq!(renamed.name, "定稿");

        let save = |env: &str, project_id: Option<&str>, folder_id: Option<&str>, prompt: &str| {
            let req: SaveGalleryImageRequest = serde_json::from_value(serde_json::json!({
                "base64Data": png,
                "metadata": { "prompt": prompt },
                "projectId": project_id,
                "folderId": folder_id,
            }))
            .unwrap();
            store.save_item(env.to_string(), req)
        };

        let img_unclass = save("public", Some("p1"), None, "unclass").await.unwrap();
        let img_root = save("public", Some("p1"), Some(&root.id), "root").await.unwrap();
        let img_child = save("public", Some("p1"), Some(&child.id), "child").await.unwrap();
        let img_grand = save("public", Some("p1"), Some(&grandchild.id), "grand").await.unwrap();
        // 不存在的 folder_id 在 save_item 時應安全退回未分類
        let img_fallback = save("public", Some("p1"), Some(&other_proj_folder.id), "fallback").await.unwrap();
        assert_eq!(img_fallback.folder_id, None);

        // 篩選驗證：含子資料夾、僅該層、未分類
        let with_sub = store
            .list_items(
                "public".into(),
                Some("p1".into()),
                None,
                None,
                None,
                None,
                None,
                Some(root.id.clone()),
                Some(true),
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(with_sub.len(), 3);

        let direct_only = store
            .list_items(
                "public".into(),
                Some("p1".into()),
                None,
                None,
                None,
                None,
                None,
                Some(root.id.clone()),
                Some(false),
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(direct_only.len(), 1);
        assert_eq!(direct_only[0].id, img_root.id);

        let unclass = store
            .list_items(
                "public".into(),
                Some("p1".into()),
                None,
                None,
                None,
                None,
                None,
                Some("__unclassified__".into()),
                None,
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(unclass.len(), 2);

        // 統計驗證
        let counts = store
            .count_items_by_folder("public".into(), Some("p1".into()))
            .await
            .unwrap();
        assert_eq!(counts.total, 5);
        assert_eq!(counts.unclassified, 2);
        assert_eq!(counts.by_folder.get(&root.id), Some(&1));
        assert_eq!(counts.by_folder.get(&child.id), Some(&1));
        assert_eq!(counts.by_folder.get(&grandchild.id), Some(&1));

        // 批次移動至資料夾
        assert_eq!(
            store
                .move_items_to_folder(
                    "public".into(),
                    Some("p1".into()),
                    vec![img_unclass.id.clone()],
                    Some(child.id.clone()),
                )
                .await
                .unwrap(),
            1
        );
        // 不可跨專案移入資料夾
        assert!(
            store
                .move_items_to_folder(
                    "public".into(),
                    Some("p1".into()),
                    vec![img_unclass.id.clone()],
                    Some(other_proj_folder.id.clone()),
                )
                .await
                .is_err()
        );

        // 跨專案 copy/move 必須清除 folder_id；同專案 copy 保留
        let same_proj_copy = store.copy_item(img_child.id.clone(), Some("p1".into())).await.unwrap();
        assert_eq!(same_proj_copy.folder_id.as_deref(), Some(child.id.as_str()));
        let cross_proj_copy = store.copy_item(img_child.id.clone(), Some("p2".into())).await.unwrap();
        assert_eq!(cross_proj_copy.folder_id, None);
        store.move_item(same_proj_copy.id.clone(), Some("p2".into())).await.unwrap();
        let p2_items = store
            .list_items("public".into(), Some("p2".into()), None, None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert!(p2_items.iter().all(|it| it.folder_id.is_none()));

        // 刪除資料夾會級聯刪除子資料夾，但保留圖片與實體檔並移回未分類
        store.delete_folder(child.id.clone()).await.unwrap();
        assert!(Path::new(&img_child.file_path).exists());
        assert!(Path::new(&img_grand.file_path).exists());
        let folders_after_del = store.list_folders("public".into(), Some("p1".into())).await.unwrap();
        assert_eq!(folders_after_del.len(), 1);
        assert_eq!(folders_after_del[0].id, root.id);
        let counts_after_del = store
            .count_items_by_folder("public".into(), Some("p1".into()))
            .await
            .unwrap();
        assert_eq!(counts_after_del.total, 5);
        assert_eq!(counts_after_del.unclassified, 4);
        assert_eq!(counts_after_del.by_folder.get(&root.id), Some(&1));

        // detach_project 保留資料夾結構並移至一般
        store.detach_project("p1".into()).await.unwrap();
        assert_eq!(store.list_folders("public".into(), None).await.unwrap().len(), 1);
        assert!(store.list_folders("public".into(), Some("p1".into())).await.unwrap().is_empty());

        // 環境遷移與刪除同步處理 gallery_folders
        let env_folder = store
            .create_folder("public".into(), Some("env_p".into()), "搬移".into(), None)
            .await
            .unwrap();
        store
            .update_project_environment("env_p".into(), "env_2".into())
            .await
            .unwrap();
        assert_eq!(
            store.get_folder_environment_id(env_folder.id.clone()).await.unwrap().as_deref(),
            Some("env_2")
        );
        store.move_environment_images_to_public("env_2".into()).await.unwrap();
        assert_eq!(
            store.get_folder_environment_id(env_folder.id.clone()).await.unwrap().as_deref(),
            Some("public")
        );
        store.delete_project_folders("public".into(), Some("env_p".into())).await.unwrap();
        assert!(store.list_folders("public".into(), Some("env_p".into())).await.unwrap().is_empty());

        let env3_folder = store
            .create_folder("env_3".into(), None, "暫存".into(), None)
            .await
            .unwrap();
        store.delete_environment_images("env_3".into(), false).await.unwrap();
        assert_eq!(store.get_folder_environment_id(env3_folder.id).await.unwrap(), None);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_shared_images_independent_folders_and_safe_cleanup() {
        let dir = std::env::temp_dir().join(format!("gufo_gallery_shared_{}", now_unix_millis()));
        let _ = fs::remove_dir_all(&dir);
        let db_path = dir.join("gallery.db");
        let store = ImageGalleryStore::with_paths(db_path.clone(), dir.join("images"));
        let png = encode_base64(&minimal_1x1_png());
        let fa = store
            .create_folder("public".into(), Some("a".into()), "A資料夾".into(), None)
            .await
            .unwrap();
        let fb = store
            .create_folder("public".into(), Some("b".into()), "B資料夾".into(), None)
            .await
            .unwrap();

        let req: SaveGalleryImageRequest = serde_json::from_value(serde_json::json!({
            "base64Data": png,
            "metadata": { "prompt": "shared img" },
            "projectId": "a",
            "folderId": fa.id,
        }))
        .unwrap();
        let img = store.save_item("public".into(), req).await.unwrap();

        // 加入專案 B 並在 B 移至 fb，驗證 A 的 fa 不受影響，且只有 1 份實體檔
        store
            .add_items_to_projects(vec![img.id.clone()], vec![Some("b".into())])
            .await
            .unwrap();
        store
            .move_items_to_folder("public".into(), Some("b".into()), vec![img.id.clone()], Some(fb.id.clone()))
            .await
            .unwrap();

        let in_a = store
            .list_items("public".into(), Some("a".into()), None, None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        let in_b = store
            .list_items("public".into(), Some("b".into()), None, None, None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(in_a[0].folder_id.as_deref(), Some(fa.id.as_str()));
        assert_eq!(in_b[0].folder_id.as_deref(), Some(fb.id.as_str()));
        assert_eq!(in_a[0].project_ids.len(), 2);

        // clear_project("a") 不得刪除專案 B 仍在使用的圖片與實體 PNG
        assert_eq!(store.clear_project("public".into(), Some("a".into()), true).await.unwrap(), 1);
        assert!(Path::new(&img.file_path).exists());
        assert!(
            store
                .list_items("public".into(), Some("a".into()), None, None, None, None, None, None, None, None, None)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            store
                .list_items("public".into(), Some("b".into()), None, None, None, None, None, None, None, None, None)
                .await
                .unwrap()
                .len(),
            1
        );

        // 共享到 C 後對 B 呼叫 update_project_environment，共享圖應留在原環境 C
        store
            .add_items_to_projects(vec![img.id.clone()], vec![Some("c".into())])
            .await
            .unwrap();
        store
            .update_project_environment("b".into(), "env_other".into())
            .await
            .unwrap();
        assert_eq!(
            store.get_item_environment_id(img.id.clone()).await.unwrap().as_deref(),
            Some("public")
        );
        assert_eq!(
            store
                .list_items("public".into(), Some("c".into()), None, None, None, None, None, None, None, None, None)
                .await
                .unwrap()
                .len(),
            1
        );

        // detach_project("c") 因僅剩 C，移入一般
        store.detach_project("c".into()).await.unwrap();
        assert_eq!(
            store
                .list_items("public".into(), None, None, None, None, None, None, None, None, None, None)
                .await
                .unwrap()
                .len(),
            1
        );

        // 驗證實體分片檔案隔離（a/b/c 各自有 gallery.db，detach c 後僅剩 _general）
        let projects_root = projects_dir_from_db_path(&db_path);
        assert!(projects_root.join("a").join("gallery.db").exists());
        assert!(projects_root.join("b").join("gallery.db").exists());
        assert!(projects_root.join("_general").join("gallery.db").exists());
        assert!(!projects_root.join("c").join("gallery.db").exists());

        // 模擬舊版 v5 DB 無損升級至 v7（含回填多專案關聯表與寫入分片）
        drop(store);
        let v5_dir = std::env::temp_dir().join(format!("gufo_gallery_v5_v7_{}", now_unix_millis()));
        let _ = fs::remove_dir_all(&v5_dir);
        fs::create_dir_all(&v5_dir).unwrap();
        let v5_db = v5_dir.join("gallery.db");
        {
            let conn = Connection::open(&v5_db).unwrap();
            conn.execute_batch(
                "CREATE TABLE gallery_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE gallery_folders (
                   id TEXT PRIMARY KEY,
                   environment_id TEXT NOT NULL DEFAULT 'public',
                   project_id TEXT,
                   parent_id TEXT,
                   name TEXT NOT NULL,
                   sort_order INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE gallery_images (
                   id TEXT PRIMARY KEY,
                   environment_id TEXT NOT NULL DEFAULT 'public',
                   project_id TEXT,
                   file_path TEXT NOT NULL,
                   thumb_path TEXT,
                   prompt TEXT NOT NULL,
                   negative_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   mode TEXT NOT NULL DEFAULT 'generate',
                   size TEXT NOT NULL DEFAULT '',
                   steps INTEGER NOT NULL DEFAULT 8,
                   seed INTEGER,
                   guidance_scale REAL NOT NULL DEFAULT 1.0,
                   strength REAL NOT NULL DEFAULT 1.0,
                   background TEXT NOT NULL DEFAULT 'auto',
                   loras_json TEXT,
                   elapsed_ms INTEGER NOT NULL DEFAULT 0,
                   favorite INTEGER NOT NULL DEFAULT 0,
                   source_ref_thumb TEXT,
                   refs_json TEXT,
                   tags_json TEXT,
                   folder_id TEXT,
                   created_at INTEGER NOT NULL
                 );
                 INSERT INTO gallery_folders (id, environment_id, project_id, name, created_at, updated_at)
                 VALUES ('f_v5', 'public', 'p_v5', '舊資料夾', 10, 10);
                 INSERT INTO gallery_images (id, environment_id, project_id, file_path, prompt, folder_id, created_at)
                 VALUES ('img_v5', 'public', 'p_v5', 'D:\\v5.png', 'from v5', 'f_v5', 20);
                 PRAGMA user_version = 5;",
            )
            .unwrap();
        }
        let upgraded = ImageGalleryStore::with_paths(v5_db.clone(), v5_dir.join("images"));
        let after = upgraded
            .list_items(
                "public".into(),
                Some("p_v5".into()),
                None,
                None,
                None,
                None,
                None,
                Some("f_v5".into()),
                Some(false),
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, "img_v5");
        assert!(projects_dir_from_db_path(&v5_db).join("p_v5").join("gallery.db").exists());

        drop(upgraded);
        let _ = fs::remove_dir_all(&v5_dir);
        let _ = fs::remove_dir_all(&dir);
    }
}
