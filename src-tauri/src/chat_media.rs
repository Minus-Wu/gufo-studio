//! 對話內嵌圖片的外部檔案儲存工具。
//! 以內容雜湊（SHA-256）儲存於 `<shard>/chat-media/<session_id>/<sha256>.<ext>`，
//! 避免將大型 Base64 寫入 SQLite 而拖慢查詢、VACUUM 與 WAL 寫入效率。

use crate::commands::decode_base64;
use crate::image_gallery::encode_base64;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

/// 僅允許安全的 ASCII 檔名（禁止路徑分隔符號、`..` 與隱藏檔開頭的 `.`）。
pub(crate) fn validate_media_filename(name: &str) -> Result<&str, String> {
    if name.is_empty()
        || name.starts_with('.')
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(format!("無效的對話圖片檔名：{}", name));
    }
    Ok(name)
}

/// 依 MIME 提示與檔案標頭判定最終 `(mime, ext)`。
pub(crate) fn mime_and_ext_for_image(mime_hint: &str, bytes: &[u8]) -> (&'static str, &'static str) {
    let hint = mime_hint.trim().to_ascii_lowercase();
    match hint.as_str() {
        "image/png" => return ("image/png", "png"),
        "image/jpeg" | "image/jpg" => return ("image/jpeg", "jpg"),
        "image/webp" => return ("image/webp", "webp"),
        "image/gif" => return ("image/gif", "gif"),
        "image/bmp" => return ("image/bmp", "bmp"),
        _ => {}
    }

    if bytes.starts_with(&[0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n']) {
        ("image/png", "png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        ("image/jpeg", "jpg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        ("image/gif", "gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        ("image/webp", "webp")
    } else if bytes.starts_with(b"BM") {
        ("image/bmp", "bmp")
    } else {
        ("application/octet-stream", "bin")
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{:02x}", b);
    }
    out
}

fn parse_data_url_mime(data_url: &str) -> Option<&str> {
    let rest = data_url.strip_prefix("data:")?;
    let (header, _) = rest.split_once(";base64,")?;
    Some(header.trim())
}

/// 將訊息的 `images` JSON 陣列內的 `data:...;base64,...` 外部化至 `session_media_dir`。
/// 資料庫內僅保留 `mediaFile`、`mime` 與其他既有欄位（例如 `name`、`sourcePath`）。
pub(crate) fn externalize_message_images(
    images: Option<&serde_json::Value>,
    session_media_dir: &Path,
) -> Result<(Option<serde_json::Value>, HashSet<String>), String> {
    let mut referenced = HashSet::new();
    let Some(val) = images else {
        return Ok((None, referenced));
    };
    let Some(arr) = val.as_array() else {
        return Ok((Some(val.clone()), referenced));
    };
    if arr.is_empty() {
        return Ok((Some(val.clone()), referenced));
    }

    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(obj) = item.as_object() else {
            out.push(item.clone());
            continue;
        };

        if let Some(url) = obj.get("url").and_then(|v| v.as_str())
            && let Some(mime_hint) = parse_data_url_mime(url)
        {
            let bytes = decode_base64(url)?;
            let (mime, ext) = mime_and_ext_for_image(mime_hint, &bytes);
            let filename = format!("{}.{}", sha256_hex(&bytes), ext);
            let target = session_media_dir.join(&filename);
            if !target.exists() {
                fs::create_dir_all(session_media_dir)
                    .map_err(|e| format!("建立對話圖片目錄失敗：{}", e))?;
                fs::write(&target, &bytes)
                    .map_err(|e| format!("寫入對話圖片檔失敗 {}：{}", target.display(), e))?;
            }

            let mut next_obj = obj.clone();
            next_obj.remove("url");
            next_obj.insert(
                "mediaFile".to_string(),
                serde_json::Value::String(filename.clone()),
            );
            next_obj.insert("mime".to_string(), serde_json::Value::String(mime.to_string()));
            referenced.insert(filename);
            out.push(serde_json::Value::Object(next_obj));
            continue;
        }

        if let Some(file) = obj.get("mediaFile").and_then(|v| v.as_str())
            && let Ok(valid) = validate_media_filename(file)
        {
            referenced.insert(valid.to_string());
        }
        out.push(item.clone());
    }

    Ok((Some(serde_json::Value::Array(out)), referenced))
}

/// 遷移與備份還原專用：直接處理序列化後的 `images_json` 字串。
pub(crate) fn externalize_images_json(
    images_json: Option<&str>,
    session_media_dir: &Path,
) -> Result<(Option<String>, HashSet<String>), String> {
    let Some(raw) = images_json else {
        return Ok((None, HashSet::new()));
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Ok((Some(raw.to_string()), HashSet::new()));
    };
    let (ext_val, referenced) = externalize_message_images(Some(&parsed), session_media_dir)?;
    let ext_json = ext_val.and_then(|v| serde_json::to_string(&v).ok());
    Ok((ext_json, referenced))
}

/// 讀取訊息時將外部化的 `mediaFile` 還原為 `data:<mime>;base64,...` 供前端直接顯示。
/// 若磁碟檔案遺失，降級為空字串避免整筆對話無法開啟。
pub(crate) fn hydrate_message_images(
    images: Option<serde_json::Value>,
    session_media_dir: &Path,
) -> Option<serde_json::Value> {
    let val = images?;
    let serde_json::Value::Array(arr) = val else {
        return Some(val);
    };
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let serde_json::Value::Object(mut obj) = item else {
            out.push(item);
            continue;
        };
        let Some(file) = obj
            .get("mediaFile")
            .and_then(|v| v.as_str())
            .map(ToString::to_string)
        else {
            out.push(serde_json::Value::Object(obj));
            continue;
        };
        let mime = obj
            .get("mime")
            .and_then(|v| v.as_str())
            .unwrap_or("image/png")
            .to_string();
        obj.remove("mediaFile");
        obj.remove("mime");

        let url = match validate_media_filename(&file)
            .ok()
            .and_then(|valid| fs::read(session_media_dir.join(valid)).ok())
        {
            Some(bytes) => {
                let (detected_mime, _) = mime_and_ext_for_image(&mime, &bytes);
                format!("data:{};base64,{}", detected_mime, encode_base64(&bytes))
            }
            None => String::new(),
        };
        obj.insert("url".to_string(), serde_json::Value::String(url));
        out.push(serde_json::Value::Object(obj));
    }
    Some(serde_json::Value::Array(out))
}

/// 取得訊息 `images_json` 內引用的所有合法外部圖片檔名。
pub(crate) fn collect_referenced_media_files(images_json: Option<&str>) -> Vec<String> {
    let Some(raw) = images_json else {
        return Vec::new();
    };
    let Ok(serde_json::Value::Array(arr)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        if let Some(file) = item.get("mediaFile").and_then(|v| v.as_str())
            && let Ok(valid) = validate_media_filename(file)
        {
            out.push(valid.to_string());
        }
    }
    out
}

/// 清理某個對話目錄下不再被任何訊息引用的圖片檔；若全部清空則一併移除該目錄。
pub(crate) fn prune_unreferenced_session_media(session_media_dir: &Path, keep: &HashSet<String>) {
    if !session_media_dir.exists() {
        return;
    }
    if keep.is_empty() {
        remove_session_media_dir(session_media_dir);
        return;
    }
    if let Ok(entries) = fs::read_dir(session_media_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            if !keep.contains(name_str) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

pub(crate) fn copy_session_media_dir(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    let entries = fs::read_dir(src).map_err(|e| format!("讀取對話圖片目錄失敗：{}", e))?;
    let mut created = false;
    for entry in entries {
        let entry = entry.map_err(|e| format!("遍歷對話圖片目錄失敗：{}", e))?;
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if !created {
            fs::create_dir_all(dst).map_err(|e| format!("建立目標對話圖片目錄失敗：{}", e))?;
            created = true;
        }
        let target = dst.join(entry.file_name());
        if !target.exists() {
            fs::copy(&path, &target).map_err(|e| format!("複製對話圖片失敗：{}", e))?;
        }
    }
    Ok(())
}

pub(crate) fn remove_session_media_dir(dir: &Path) {
    if dir.exists() {
        let _ = fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gufo_manager::now_unix_millis;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("gufo_chat_media_{}_{}", name, now_unix_millis()))
    }

    #[test]
    fn test_validate_media_filename_rejects_traversal() {
        assert!(validate_media_filename("abcd1234.png").is_ok());
        assert!(validate_media_filename("../secret.png").is_err());
        assert!(validate_media_filename("sub/file.png").is_err());
        assert!(validate_media_filename("sub\\file.png").is_err());
        assert!(validate_media_filename(".hidden.png").is_err());
        assert!(validate_media_filename("").is_err());
        assert!(validate_media_filename("a..b.png").is_err());
    }

    #[test]
    fn test_externalize_dedup_hydrate_and_prune_roundtrip() {
        let dir = temp_dir("roundtrip");
        let png_bytes = [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', 1, 2, 3, 4];
        let jpg_bytes = [0xff, 0xd8, 0xff, 0xe0, 5, 6, 7];
        let webp_bytes = [
            b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'W', b'E', b'B', b'P', 9, 9,
        ];
        let png_url = format!("data:image/png;base64,{}", encode_base64(&png_bytes));
        let jpg_url = format!("data:image/jpeg;base64,{}", encode_base64(&jpg_bytes));
        let webp_url = format!("data:image/webp;base64,{}", encode_base64(&webp_bytes));

        let input = serde_json::json!([
            { "url": png_url, "name": "a.png", "sourcePath": "shots/a.png" },
            { "url": png_url, "name": "dup.png" },
            { "url": jpg_url, "name": "b.jpg" },
            { "url": webp_url, "name": "c.webp" }
        ]);

        let (ext, refs) = externalize_message_images(Some(&input), &dir).unwrap();
        let ext = ext.unwrap();
        // 重複 PNG 內容應共用同一個雜湊檔案，共 3 個實體檔
        assert_eq!(refs.len(), 3);
        let arr = ext.as_array().unwrap();
        assert!(arr[0].get("url").is_none());
        assert_eq!(arr[0].get("mediaFile"), arr[1].get("mediaFile"));
        assert_eq!(arr[0]["name"], "a.png");
        assert_eq!(arr[0]["sourcePath"], "shots/a.png");
        assert!(arr[0]["mediaFile"].as_str().unwrap().ends_with(".png"));
        assert!(arr[2]["mediaFile"].as_str().unwrap().ends_with(".jpg"));
        assert!(arr[3]["mediaFile"].as_str().unwrap().ends_with(".webp"));

        let hydrated = hydrate_message_images(Some(ext.clone()), &dir).unwrap();
        let h_arr = hydrated.as_array().unwrap();
        assert_eq!(h_arr[0]["url"].as_str().unwrap(), png_url);
        assert_eq!(h_arr[0]["name"], "a.png");
        assert_eq!(h_arr[0]["sourcePath"], "shots/a.png");
        assert!(h_arr[0].get("mediaFile").is_none());
        assert_eq!(h_arr[2]["url"].as_str().unwrap(), jpg_url);
        assert_eq!(h_arr[3]["url"].as_str().unwrap(), webp_url);

        // 清理未引用檔案
        let mut keep = HashSet::new();
        keep.insert(arr[0]["mediaFile"].as_str().unwrap().to_string());
        prune_unreferenced_session_media(&dir, &keep);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

        // 清空後應移除目錄
        prune_unreferenced_session_media(&dir, &HashSet::new());
        assert!(!dir.exists());
    }

    #[test]
    fn test_hydrate_missing_file_degrades_gracefully() {
        let dir = temp_dir("missing");
        let stored = serde_json::json!([
            { "mediaFile": "deadbeef.png", "mime": "image/png", "name": "gone.png" }
        ]);
        let hydrated = hydrate_message_images(Some(stored), &dir).unwrap();
        let h = &hydrated.as_array().unwrap()[0];
        assert_eq!(h["url"], "");
        assert_eq!(h["name"], "gone.png");
        assert!(h.get("mediaFile").is_none());
    }
}
