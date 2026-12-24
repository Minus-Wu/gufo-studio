use crate::commands::decode_base64;
use crate::gufo_manager::{GufoManager, now_unix_millis};
use rusqlite::{Connection, OptionalExtension, params};
use serde::de::{self, Deserializer, Visitor};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];
const META_ITXT_KEYWORD: &str = "gufo_studio_meta";
const PARAM_TEXT_KEYWORD: &str = "parameters";

static GALLERY_ID_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_gallery_id() -> String {
    let seq = GALLERY_ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("img_{}_{}", now_unix_millis(), seq)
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

/// 以 SQLite + 輸出目錄持久化管理 Image Studio Pro 生成作品與縮圖快取。
pub struct ImageGalleryStore {
    db_path: PathBuf,
    default_output_dir: PathBuf,
    conn: Arc<Mutex<Option<Connection>>>,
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
            conn: Arc::new(Mutex::new(None)),
        }
    }

    async fn run_db<F, T>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut Connection, &Path) -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        let db_path = self.db_path.clone();
        let default_dir = self.default_output_dir.clone();
        let conn_arc = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = conn_arc
                .lock()
                .map_err(|_| "畫廊資料庫鎖定失敗".to_string())?;
            if guard.is_none() {
                if let Some(parent) = db_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("建立畫廊資料庫目錄失敗：{}", e))?;
                }
                let conn = Connection::open(&db_path)
                    .map_err(|e| format!("開啟畫廊 SQLite 失敗：{}", e))?;
                init_gallery_schema(&conn)?;
                *guard = Some(conn);
            }
            let conn = guard.as_mut().expect("connection initialized above");
            f(conn, &default_dir)
        })
        .await
        .map_err(|e| format!("畫廊工作執行緒異常：{}", e))?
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
        req: SaveGalleryImageRequest,
    ) -> Result<ImageGalleryItem, String> {
        self.run_db(move |conn, default_dir| {
            let settings = get_settings_sync(conn, default_dir);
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

            let loras_json = if meta.loras.is_empty() {
                None
            } else {
                serde_json::to_string(&meta.loras).ok()
            };
            let file_path_str = file_path.to_string_lossy().to_string();

            conn.execute(
                "INSERT INTO gallery_images (
                   id, file_path, thumb_path, prompt, negative_prompt, model_name,
                   mode, size, steps, seed, guidance_scale, strength, background,
                   loras_json, elapsed_ms, favorite, source_ref_thumb, created_at, project_id
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, 0, ?16, ?17, ?18)",
                params![
                    id,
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
                ],
            )
            .map_err(|e| format!("寫入畫廊索引失敗：{}", e))?;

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
                created_at: now,
            })
        })
        .await
    }

    /// 只列出屬於 `project_id` 的圖片；`None` 代表不屬於任何專案。
    #[allow(clippy::too_many_arguments)]
    pub async fn list_items(
        &self,
        project_id: Option<String>,
        query: Option<String>,
        model: Option<String>,
        favorites_only: Option<bool>,
        seed: Option<i64>,
        limit: Option<usize>,
        offset: Option<usize>,
    ) -> Result<Vec<ImageGalleryItem>, String> {
        self.run_db(move |conn, _| {
            let mut conditions: Vec<String> = vec!["project_id IS ?1".to_string()];
            let mut sql_params: Vec<rusqlite::types::Value> = vec![project_id.into()];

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
                        "(LOWER(prompt) LIKE ?{0} OR LOWER(negative_prompt) LIKE ?{0} OR LOWER(model_name) LIKE ?{0} OR CAST(seed AS TEXT) LIKE ?{0})",
                        p_idx
                    ));
                }
            }

            let where_clause = format!("WHERE {}", conditions.join(" AND "));

            let lim = limit.unwrap_or(200).clamp(1, 1000) as i64;
            let off = offset.unwrap_or(0) as i64;
            sql_params.push(rusqlite::types::Value::Integer(lim));
            let lim_idx = sql_params.len();
            sql_params.push(rusqlite::types::Value::Integer(off));
            let off_idx = sql_params.len();

            let sql = format!(
                "SELECT id, file_path, thumb_path, prompt, negative_prompt, model_name,
                        mode, size, steps, seed, guidance_scale, strength, background,
                        loras_json, elapsed_ms, favorite, source_ref_thumb, created_at
                 FROM gallery_images
                 {}
                 ORDER BY created_at DESC
                 LIMIT ?{} OFFSET ?{}",
                where_clause, lim_idx, off_idx
            );

            let mut stmt = conn
                .prepare(&sql)
                .map_err(|e| format!("查詢畫廊列表失敗：{}", e))?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(sql_params), map_gallery_row)
                .map_err(|e| format!("讀取畫廊列表失敗：{}", e))?;
            let mut items = Vec::new();
            for row in rows {
                items.push(row.map_err(|e| format!("解析畫廊項目失敗：{}", e))?);
            }
            Ok(items)
        })
        .await
    }

    pub async fn count_items(&self, project_id: Option<String>) -> Result<usize, String> {
        self.run_db(move |conn, _| {
            conn.query_row(
                "SELECT COUNT(*) FROM gallery_images WHERE project_id IS ?1",
                params![project_id],
                |r| r.get::<_, i64>(0),
            )
            .map(|n| n.max(0) as usize)
            .map_err(|e| format!("查詢畫廊數量失敗：{}", e))
        })
        .await
    }

    pub async fn toggle_favorite(&self, id: String, favorite: bool) -> Result<bool, String> {
        self.run_db(move |conn, _| {
            let affected = conn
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

    pub async fn delete_item(&self, id: String, delete_file: bool) -> Result<(), String> {
        self.run_db(move |conn, _| {
            let paths: Option<(String, Option<String>)> = conn
                .query_row(
                    "SELECT file_path, thumb_path FROM gallery_images WHERE id = ?1",
                    params![&id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| format!("查詢圖片路徑失敗：{}", e))?;

            let Some((file_path, thumb_path)) = paths else {
                return Err("找不到指定的畫廊圖片".to_string());
            };

            conn.execute("DELETE FROM gallery_images WHERE id = ?1", params![&id])
                .map_err(|e| format!("刪除畫廊索引失敗：{}", e))?;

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

    /// 移到其他專案；`None` 代表移出專案。
    pub async fn move_item(&self, id: String, project_id: Option<String>) -> Result<(), String> {
        self.run_db(move |conn, _| {
            let affected = conn
                .execute(
                    "UPDATE gallery_images SET project_id = ?1 WHERE id = ?2",
                    params![project_id, &id],
                )
                .map_err(|e| format!("移動圖片失敗：{}", e))?;
            if affected == 0 {
                return Err("找不到指定的畫廊圖片".to_string());
            }
            Ok(())
        })
        .await
    }

    /// 刪除專案前呼叫：保留專案內的圖片，改為不屬於任何專案。
    pub async fn detach_project(&self, project_id: String) -> Result<(), String> {
        self.run_db(move |conn, _| {
            conn.execute(
                "UPDATE gallery_images SET project_id = NULL WHERE project_id = ?1",
                params![&project_id],
            )
            .map_err(|e| format!("移出專案圖片失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    /// 只清空 `project_id` 的圖片；`None` 代表不屬於任何專案的圖片。
    pub async fn clear_project(
        &self,
        project_id: Option<String>,
        delete_files: bool,
    ) -> Result<usize, String> {
        self.run_db(move |conn, _| {
            let mut stmt = conn
                .prepare("SELECT file_path, thumb_path FROM gallery_images WHERE project_id IS ?1")
                .map_err(|e| format!("查詢畫廊檔案失敗：{}", e))?;
            let pairs: Vec<(String, Option<String>)> = stmt
                .query_map(params![&project_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| format!("讀取畫廊檔案失敗：{}", e))?
                .filter_map(Result::ok)
                .collect();
            drop(stmt);

            let count = conn
                .execute("DELETE FROM gallery_images WHERE project_id IS ?1", params![&project_id])
                .map_err(|e| format!("清空畫廊索引失敗：{}", e))?;

            for (fp, tp) in pairs {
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
        self.run_db(move |conn, _| {
            let row: Option<(String, Option<String>)> = conn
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
        self.run_db(move |conn, _| {
            let file_path: Option<String> = conn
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
}

/// 目前的資料表版本。0 是加入專案之前的結構；之後變更結構時必須遷移資料，不可刪除重建。
const SCHEMA_VERSION: i64 = 1;

fn init_gallery_schema(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("讀取畫廊資料庫版本失敗：{}", e))?;
    if version == 0 {
        // 不保留加入專案之前的圖庫索引；圖片檔與輸出設定不受影響
        conn.execute_batch("DROP TABLE IF EXISTS gallery_images;")
            .map_err(|e| format!("移除舊版畫廊資料表失敗：{}", e))?;
    }

    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA busy_timeout = 5000;

         CREATE TABLE IF NOT EXISTS gallery_settings (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL
         );

         CREATE TABLE IF NOT EXISTS gallery_images (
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

         CREATE INDEX IF NOT EXISTS idx_gallery_created ON gallery_images(project_id, created_at DESC);
         CREATE INDEX IF NOT EXISTS idx_gallery_fav ON gallery_images(favorite, created_at DESC);",
    )
    .map_err(|e| format!("初始化畫廊資料庫結構失敗：{}", e))?;
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)
        .map_err(|e| format!("更新畫廊資料庫版本失敗：{}", e))
}

fn get_settings_sync(conn: &Connection, default_dir: &Path) -> ImageGallerySettings {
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
            .save_item(SaveGalleryImageRequest {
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
            .save_item(SaveGalleryImageRequest {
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
            })
            .await
            .unwrap();

        store.toggle_favorite(item2.id.clone(), true).await.unwrap();

        // 篩選收藏與關鍵字／Seed
        let favs = store
            .list_items(None, None, None, Some(true), None, None, None)
            .await
            .unwrap();
        assert_eq!(favs.len(), 1);
        assert_eq!(favs[0].id, item2.id);
        assert_eq!(
            favs[0].source_ref_thumb.as_deref(),
            Some("data:image/jpeg;base64,QUJD")
        );

        let by_seed = store
            .list_items(None, None, None, None, Some(12345), None, None)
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
            .list_items(None, None, None, None, None, None, None)
            .await
            .unwrap();
        assert_eq!(all.len(), 2);

        // 刪除單張並清理磁碟檔案
        reopened.delete_item(item1.id.clone(), true).await.unwrap();
        assert!(!Path::new(&item1.file_path).exists());
        assert_eq!(
            reopened
                .list_items(None, None, None, None, None, None, None)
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
        let save = |project: Option<&str>| {
            let req: SaveGalleryImageRequest = serde_json::from_value(serde_json::json!({
                "base64Data": png,
                "metadata": { "prompt": "p" },
                "projectId": project,
            }))
            .unwrap();
            store.save_item(req)
        };
        let list = |project: Option<&str>| {
            store.list_items(project.map(Into::into), None, None, None, None, None, None)
        };
        let general = save(None).await.unwrap();
        let in_a = save(Some("a")).await.unwrap();
        save(Some("b")).await.unwrap();
        assert_eq!(list(None).await.unwrap()[0].id, general.id);
        assert_eq!(list(Some("a")).await.unwrap()[0].id, in_a.id);

        store.move_item(general.id.clone(), Some("a".into())).await.unwrap();
        assert!(list(None).await.unwrap().is_empty());
        assert_eq!(list(Some("a")).await.unwrap().len(), 2);

        // 清空只影響指定的專案
        assert_eq!(store.clear_project(Some("a".into()), true).await.unwrap(), 2);
        assert!(!Path::new(&in_a.file_path).exists());
        assert_eq!(list(Some("b")).await.unwrap().len(), 1);

        store.detach_project("b".into()).await.unwrap();
        assert!(list(Some("b")).await.unwrap().is_empty());
        assert_eq!(list(None).await.unwrap().len(), 1);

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
                .list_items(None, None, None, None, None, None, None)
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
}
