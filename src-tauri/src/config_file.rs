//! 設定檔的共用讀寫，避免讀取失敗後以預設值覆寫使用者的原檔。

use crate::gufo_manager::now_unix_millis;
use serde::{Serialize, de::DeserializeOwned};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

/// 啟動時無法載入的設定檔。解析錯誤可能帶出金鑰內容，因此只記錄檔名。
#[derive(Debug, Clone, Serialize)]
pub struct ConfigFileIssue {
    #[serde(skip)]
    path: PathBuf,
    pub file_name: String,
    /// 內容損毀時，原檔改名後的檔名；`None` 表示原檔仍在原處但無法讀取，此時拒絕寫入。
    pub backup_name: Option<String>,
}

static ISSUES: Mutex<Vec<ConfigFileIssue>> = Mutex::new(Vec::new());
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn issues() -> Vec<ConfigFileIssue> {
    ISSUES.lock().map(|list| list.clone()).unwrap_or_default()
}

fn record_issue(path: &Path, backup: Option<&Path>) {
    if let Ok(mut list) = ISSUES.lock() {
        list.push(ConfigFileIssue {
            path: path.to_path_buf(),
            file_name: file_name(path),
            backup_name: backup.map(file_name),
        });
    }
}

fn is_write_blocked(path: &Path) -> bool {
    issues()
        .iter()
        .any(|issue| issue.backup_name.is_none() && issue.path == path)
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn sibling_path(path: &Path, tag: &str) -> PathBuf {
    path.with_file_name(format!("{}.{}-{}", file_name(path), tag, now_unix_millis()))
}

/// 讀取設定檔；回傳 `None` 時使用預設值。
///
/// 內容損毀時將原檔改名保留；讀不到（例如被鎖定）時不動原檔，並在本次執行期間拒絕寫入。
pub fn load<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == ErrorKind::NotFound => return None,
        Err(_) => {
            record_issue(path, None);
            return None;
        }
    };
    // 部分 Windows 編輯器會加上 UTF-8 BOM，不視為損毀
    let json = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
    if let Ok(value) = serde_json::from_slice(json) {
        return Some(value);
    }
    let backup = sibling_path(path, "corrupt");
    let renamed = fs::rename(path, &backup).is_ok();
    record_issue(path, renamed.then_some(backup.as_path()));
    None
}

/// 複製一份現有的設定檔並回傳備份檔名；檔案不存在時回傳 `None`。
pub fn backup(path: &Path) -> Result<Option<String>, String> {
    let backup = sibling_path(path, "bak");
    match fs::copy(path, &backup) {
        Ok(_) => Ok(Some(file_name(&backup))),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("備份 {} 失敗：{}", file_name(path), err)),
    }
}

/// 先寫入暫存檔並確實寫到磁碟，再改名取代原檔。
pub fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if is_write_blocked(path) {
        return Err(format!(
            "啟動時無法讀取 {}，為避免覆蓋原檔而未儲存。請確認檔案未被其他程式占用，再重新啟動 Gufo Studio",
            file_name(path)
        ));
    }
    let json = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| format!("建立設定目錄失敗 {}: {}", parent.display(), e))?;
    }
    let tmp_path = path.with_file_name(format!(
        "{}.{}.{}.tmp",
        file_name(path),
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    fs::File::create(&tmp_path)
        .and_then(|mut file| {
            file.write_all(json.as_bytes())?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&tmp_path, path))
        .map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("無法寫入設定檔 {}: {}", path.display(), e)
        })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Debug, PartialEq, Default, Serialize, Deserialize)]
    #[serde(default)]
    struct Sample {
        name: String,
        port: u16,
    }

    pub(crate) fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gufo_config_file_{}_{}_{}",
            label,
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 回傳 `path` 旁邊帶有指定標記的備份檔內容。
    pub(crate) fn backups(path: &Path, tag: &str) -> Vec<Vec<u8>> {
        let prefix = format!("{}.{}-", file_name(path), tag);
        fs::read_dir(path.parent().unwrap())
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
            .map(|entry| fs::read(entry.path()).unwrap())
            .collect()
    }

    fn issue_of(path: &Path) -> Option<ConfigFileIssue> {
        issues().into_iter().find(|issue| issue.path == path)
    }

    #[test]
    fn missing_file_uses_defaults_without_issue() {
        let dir = temp_dir("missing");
        let path = dir.join("a.json");
        assert_eq!(load::<Sample>(&path), None);
        assert!(issue_of(&path).is_none());
        write_json_atomic(&path, &Sample::default()).unwrap();
        assert_eq!(load::<Sample>(&path), Some(Sample::default()));
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn older_or_bom_prefixed_file_is_not_treated_as_corrupt() {
        let dir = temp_dir("compatible");
        let expected = Some(Sample { name: String::new(), port: 7 });
        for (name, content) in [
            ("old.json", &b"{\"port\":7,\"removed\":1}"[..]),
            ("bom.json", &b"\xEF\xBB\xBF{\"port\":7}"[..]),
        ] {
            let path = dir.join(name);
            fs::write(&path, content).unwrap();
            assert_eq!(load::<Sample>(&path), expected);
            assert!(path.exists() && issue_of(&path).is_none());
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn corrupt_file_is_kept_and_later_saves_do_not_touch_it() {
        let dir = temp_dir("corrupt");
        for (name, content) in [
            ("truncated.json", &b"{\"name\":\"a\",\"po"[..]),
            ("empty.json", &b""[..]),
            ("not_utf8.json", &b"{\"name\":\"\xFF\xFE\"}"[..]),
            ("wrong_type.json", &b"{\"port\":\"sk-secret\"}"[..]),
        ] {
            let path = dir.join(name);
            fs::write(&path, content).unwrap();
            assert_eq!(load::<Sample>(&path), None, "{name}");

            let issue = issue_of(&path).unwrap();
            assert!(issue.backup_name.is_some(), "{name}");
            assert!(!serde_json::to_string(&issue).unwrap().contains("secret"));

            write_json_atomic(&path, &Sample::default()).unwrap();
            assert_eq!(backups(&path, "corrupt"), vec![content.to_vec()], "{name}");
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn unreadable_file_is_left_alone_and_blocks_saving() {
        // 以同名目錄模擬「存在但讀不到」
        let dir = temp_dir("unreadable");
        let path = dir.join("a.json");
        fs::create_dir(&path).unwrap();
        assert_eq!(load::<Sample>(&path), None);
        assert_eq!(issue_of(&path).unwrap().backup_name, None);

        // 即使之後可以寫入，也不能蓋掉沒讀過的內容
        fs::remove_dir(&path).unwrap();
        fs::write(&path, "original").unwrap();
        assert!(write_json_atomic(&path, &Sample::default()).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "original");
        let _ = fs::remove_dir_all(dir);
    }
}
