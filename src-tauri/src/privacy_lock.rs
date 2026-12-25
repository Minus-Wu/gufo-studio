//! 隱私專案（L1 介面隱藏與統一密碼鎖）管理模組。
//!
//! 密碼以隨機鹽值搭配 PBKDF2-HMAC-SHA256 雜湊後存放於資料目錄下的
//! `gufo-privacy.json`；程式每次啟動一律處於上鎖狀態。
//! 若使用者忘記密碼，可關閉程式後手動刪除 `gufo-privacy.json` 並重新設定，
//! 資料庫內的隱私專案與內容不會遺失。

use crate::config_file;
use crate::gufo_manager::GufoManager;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const PRIVACY_FILE_NAME: &str = "gufo-privacy.json";
const PRIVACY_FILE_VERSION: u32 = 1;
const DEFAULT_ITERATIONS: u32 = 100_000;
const SALT_LEN: usize = 16;
const DERIVED_KEY_LEN: usize = 32;
const DEFAULT_AUTO_LOCK_MINUTES: u32 = 15;
const MAX_AUTO_LOCK_MINUTES: u32 = 1440;
const MIN_PASSWORD_CHARS: usize = 4;
const MAX_PASSWORD_CHARS: usize = 128;
const LOCKOUT_THRESHOLD: u32 = 5;

fn default_version() -> u32 {
    PRIVACY_FILE_VERSION
}

fn default_iterations() -> u32 {
    DEFAULT_ITERATIONS
}

fn default_auto_lock_minutes() -> u32 {
    DEFAULT_AUTO_LOCK_MINUTES
}

fn default_lock_on_minimize() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct PrivacyLockFile {
    #[serde(default = "default_version")]
    version: u32,
    salt_hex: String,
    hash_hex: String,
    #[serde(default = "default_iterations")]
    iterations: u32,
    #[serde(default = "default_auto_lock_minutes")]
    auto_lock_minutes: u32,
    #[serde(default = "default_lock_on_minimize")]
    lock_on_minimize: bool,
}

impl Default for PrivacyLockFile {
    fn default() -> Self {
        Self {
            version: default_version(),
            salt_hex: String::new(),
            hash_hex: String::new(),
            iterations: default_iterations(),
            auto_lock_minutes: default_auto_lock_minutes(),
            lock_on_minimize: default_lock_on_minimize(),
        }
    }
}

impl PrivacyLockFile {
    fn is_configured(&self) -> bool {
        !self.salt_hex.is_empty() && !self.hash_hex.is_empty() && self.iterations > 0
    }
}

/// 回傳給前端的隱私鎖狀態。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrivacyStatus {
    pub configured: bool,
    pub unlocked: bool,
    pub has_private_projects: bool,
    pub auto_lock_minutes: u32,
    pub lock_on_minimize: bool,
}

struct PrivacyLockInner {
    file: Option<PrivacyLockFile>,
    unlocked: bool,
    failed_attempts: u32,
    locked_until: Option<Instant>,
}

/// 統一管理隱私專案的解鎖狀態、密碼驗證與自動上鎖設定。
pub struct PrivacyLockManager {
    path: PathBuf,
    inner: Mutex<PrivacyLockInner>,
}

impl Default for PrivacyLockManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PrivacyLockManager {
    pub fn new() -> Self {
        Self::with_file_path(GufoManager::app_base_dir().join(PRIVACY_FILE_NAME))
    }

    pub fn with_file_path(path: PathBuf) -> Self {
        let file = config_file::load::<PrivacyLockFile>(&path).filter(|f| f.is_configured());
        Self {
            path,
            inner: Mutex::new(PrivacyLockInner {
                file,
                // 每次啟動預設一律上鎖，即使尚未設定密碼或刪檔重設期間亦同
                unlocked: false,
                failed_attempts: 0,
                locked_until: None,
            }),
        }
    }

    pub fn is_unlocked(&self) -> bool {
        self.inner.lock().map(|g| g.unlocked).unwrap_or(false)
    }

    pub fn is_configured(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.file.as_ref().is_some_and(PrivacyLockFile::is_configured))
            .unwrap_or(false)
    }

    pub fn lock_on_minimize(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.file.as_ref().is_none_or(|f| f.lock_on_minimize))
            .unwrap_or(true)
    }

    pub fn status(&self, has_private_projects: bool) -> PrivacyStatus {
        let guard = self.inner.lock().ok();
        let (configured, unlocked, auto_lock_minutes, lock_on_minimize) = match guard {
            Some(g) => (
                g.file.as_ref().is_some_and(PrivacyLockFile::is_configured),
                g.unlocked,
                g.file
                    .as_ref()
                    .map_or(DEFAULT_AUTO_LOCK_MINUTES, |f| f.auto_lock_minutes),
                g.file.as_ref().is_none_or(|f| f.lock_on_minimize),
            ),
            None => (
                false,
                false,
                DEFAULT_AUTO_LOCK_MINUTES,
                default_lock_on_minimize(),
            ),
        };
        PrivacyStatus {
            configured,
            unlocked,
            has_private_projects,
            auto_lock_minutes,
            lock_on_minimize,
        }
    }

    pub fn setup_password(&self, password: &str) -> Result<PrivacyStatus, String> {
        let cleaned = validate_password(password)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "隱私鎖狀態鎖定失敗".to_string())?;
        if guard.file.as_ref().is_some_and(PrivacyLockFile::is_configured) {
            return Err("已設定隱私密碼，請使用「解鎖」或「變更密碼」".to_string());
        }

        let mut salt = [0u8; SALT_LEN];
        fill_random_bytes(&mut salt)?;
        let hash = pbkdf2_hmac_sha256(cleaned.as_bytes(), &salt, DEFAULT_ITERATIONS);
        let file = PrivacyLockFile {
            version: PRIVACY_FILE_VERSION,
            salt_hex: encode_hex(&salt),
            hash_hex: encode_hex(&hash),
            iterations: DEFAULT_ITERATIONS,
            auto_lock_minutes: DEFAULT_AUTO_LOCK_MINUTES,
            lock_on_minimize: true,
        };
        config_file::write_json_atomic(&self.path, &file)?;

        let auto_lock_minutes = file.auto_lock_minutes;
        let lock_on_minimize = file.lock_on_minimize;
        guard.file = Some(file);
        guard.unlocked = true;
        guard.failed_attempts = 0;
        guard.locked_until = None;

        Ok(PrivacyStatus {
            configured: true,
            unlocked: true,
            has_private_projects: false,
            auto_lock_minutes,
            lock_on_minimize,
        })
    }

    pub fn unlock(&self, password: &str) -> Result<PrivacyStatus, String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "隱私鎖狀態鎖定失敗".to_string())?;
        check_cooldown(&guard)?;

        let file = guard
            .file
            .as_ref()
            .filter(|f| f.is_configured())
            .ok_or_else(|| "尚未設定隱私密碼，請先設定主密碼".to_string())?;

        if !verify_password(password.trim(), file) {
            record_failure(&mut guard);
            if let Some(until) = guard.locked_until {
                let wait = remaining_secs(until);
                return Err(format!("密碼錯誤次數過多，請在 {} 秒後再試", wait));
            }
            return Err("密碼錯誤".to_string());
        }

        let auto_lock_minutes = file.auto_lock_minutes;
        let lock_on_minimize = file.lock_on_minimize;
        guard.unlocked = true;
        guard.failed_attempts = 0;
        guard.locked_until = None;
        Ok(PrivacyStatus {
            configured: true,
            unlocked: true,
            has_private_projects: false,
            auto_lock_minutes,
            lock_on_minimize,
        })
    }

    /// 立即上鎖，回傳先前是否處於已解鎖狀態。
    pub fn lock(&self) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        let was_unlocked = guard.unlocked;
        guard.unlocked = false;
        was_unlocked
    }

    pub fn change_password(&self, old_password: &str, new_password: &str) -> Result<(), String> {
        let cleaned_new = validate_password(new_password)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "隱私鎖狀態鎖定失敗".to_string())?;
        check_cooldown(&guard)?;

        let mut next_file = guard
            .file
            .clone()
            .filter(PrivacyLockFile::is_configured)
            .ok_or_else(|| "尚未設定隱私密碼".to_string())?;

        if !verify_password(old_password.trim(), &next_file) {
            record_failure(&mut guard);
            if let Some(until) = guard.locked_until {
                let wait = remaining_secs(until);
                return Err(format!("目前密碼錯誤次數過多，請在 {} 秒後再試", wait));
            }
            return Err("目前密碼錯誤".to_string());
        }

        let mut salt = [0u8; SALT_LEN];
        fill_random_bytes(&mut salt)?;
        let hash = pbkdf2_hmac_sha256(cleaned_new.as_bytes(), &salt, DEFAULT_ITERATIONS);
        next_file.salt_hex = encode_hex(&salt);
        next_file.hash_hex = encode_hex(&hash);
        next_file.iterations = DEFAULT_ITERATIONS;
        config_file::write_json_atomic(&self.path, &next_file)?;

        guard.file = Some(next_file);
        guard.failed_attempts = 0;
        guard.locked_until = None;
        Ok(())
    }

    pub fn update_settings(
        &self,
        auto_lock_minutes: u32,
        lock_on_minimize: bool,
    ) -> Result<PrivacyStatus, String> {
        let clamped_minutes = auto_lock_minutes.min(MAX_AUTO_LOCK_MINUTES);
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "隱私鎖狀態鎖定失敗".to_string())?;
        if !guard.unlocked {
            return Err("隱私空間已鎖定，請先解鎖再調整設定".to_string());
        }

        let mut next_file = guard
            .file
            .clone()
            .filter(PrivacyLockFile::is_configured)
            .ok_or_else(|| "尚未設定隱私密碼".to_string())?;

        next_file.auto_lock_minutes = clamped_minutes;
        next_file.lock_on_minimize = lock_on_minimize;
        config_file::write_json_atomic(&self.path, &next_file)?;
        guard.file = Some(next_file);

        Ok(PrivacyStatus {
            configured: true,
            unlocked: true,
            has_private_projects: false,
            auto_lock_minutes: clamped_minutes,
            lock_on_minimize,
        })
    }
}

fn validate_password(password: &str) -> Result<&str, String> {
    let trimmed = password.trim();
    let count = trimmed.chars().count();
    if count < MIN_PASSWORD_CHARS {
        return Err(format!("密碼長度至少需要 {} 個字元", MIN_PASSWORD_CHARS));
    }
    if count > MAX_PASSWORD_CHARS {
        return Err(format!("密碼長度不可超過 {} 個字元", MAX_PASSWORD_CHARS));
    }
    Ok(trimmed)
}

fn verify_password(password: &str, file: &PrivacyLockFile) -> bool {
    let (Some(salt), Some(expected)) = (decode_hex(&file.salt_hex), decode_hex(&file.hash_hex))
    else {
        return false;
    };
    if expected.len() != DERIVED_KEY_LEN || file.iterations == 0 {
        return false;
    }
    let actual = pbkdf2_hmac_sha256(password.as_bytes(), &salt, file.iterations);
    constant_time_eq(&actual, &expected)
}

fn check_cooldown(inner: &PrivacyLockInner) -> Result<(), String> {
    if let Some(until) = inner.locked_until {
        let now = Instant::now();
        if now < until {
            let wait = (until - now).as_secs().max(1);
            return Err(format!("嘗試次數過多，請在 {} 秒後再試", wait));
        }
    }
    Ok(())
}

fn remaining_secs(until: Instant) -> u64 {
    until.saturating_duration_since(Instant::now()).as_secs().max(1)
}

fn record_failure(inner: &mut PrivacyLockInner) {
    inner.failed_attempts = inner.failed_attempts.saturating_add(1);
    if inner.failed_attempts >= LOCKOUT_THRESHOLD {
        let exp = (inner.failed_attempts - LOCKOUT_THRESHOLD).min(4);
        let secs = (5u64 << exp).min(60);
        inner.locked_until = Some(Instant::now() + Duration::from_secs(secs));
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex(raw: &str) -> Option<Vec<u8>> {
    let bytes = raw.as_bytes();
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let nibble = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for &[hi, lo] in bytes.as_chunks::<2>().0 {
        out.push((nibble(hi)? << 4) | nibble(lo)?);
    }
    Some(out)
}

#[cfg(windows)]
fn fill_random_bytes(buf: &mut [u8]) -> Result<(), String> {
    use windows_sys::Win32::Security::Cryptography::{
        BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
    };
    let len = u32::try_from(buf.len()).map_err(|_| "隨機數長度溢位".to_string())?;
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            len,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        return Err(format!("產生隨機鹽值失敗 (0x{:08x})", status as u32));
    }
    Ok(())
}

#[cfg(not(windows))]
fn fill_random_bytes(buf: &mut [u8]) -> Result<(), String> {
    use std::io::Read;
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(buf))
        .map_err(|e| format!("產生隨機鹽值失敗：{}", e))
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

/// 標準 PBKDF2-HMAC-SHA256（單一 32-byte block 輸出）。
fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; DERIVED_KEY_LEN] {
    let mut salt_with_idx = Vec::with_capacity(salt.len() + 4);
    salt_with_idx.extend_from_slice(salt);
    salt_with_idx.extend_from_slice(&1u32.to_be_bytes());

    let mut u = hmac_sha256(password, &salt_with_idx);
    let mut t = u;
    for _ in 1..iterations {
        u = hmac_sha256(password, &u);
        for (ti, ui) in t.iter_mut().zip(u.iter()) {
            *ti ^= *ui;
        }
    }
    t
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_privacy_path(label: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "gufo_privacy_{}_{}_{}",
            label,
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(PRIVACY_FILE_NAME);
        (dir, path)
    }

    #[test]
    fn test_pbkdf2_hmac_sha256_known_vectors() {
        // RFC 7914 / standard PBKDF2-HMAC-SHA256 test vectors
        let dk1 = pbkdf2_hmac_sha256(b"password", b"salt", 1);
        assert_eq!(
            encode_hex(&dk1),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
        );
        let dk2 = pbkdf2_hmac_sha256(b"password", b"salt", 2);
        assert_eq!(
            encode_hex(&dk2),
            "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43"
        );
        let dk3 = pbkdf2_hmac_sha256(b"password", b"salt", 4096);
        assert_eq!(
            encode_hex(&dk3),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"
        );
    }

    #[test]
    fn test_setup_unlock_lock_change_and_persist() {
        let (dir, path) = temp_privacy_path("lifecycle");
        let mgr = PrivacyLockManager::with_file_path(path.clone());
        let st = mgr.status(false);
        assert!(!st.configured);
        assert!(!st.unlocked);
        assert_eq!(st.auto_lock_minutes, 15);
        assert!(st.lock_on_minimize);

        // 過短密碼與未設定時不可解鎖或改設定
        assert!(mgr.setup_password("123").is_err());
        assert!(mgr.unlock("1234").is_err());
        assert!(mgr.update_settings(5, false).is_err());

        // 設定密碼成功後自動解鎖
        let st = mgr.setup_password("my-secret").unwrap();
        assert!(st.configured);
        assert!(st.unlocked);
        assert!(path.exists());
        assert!(mgr.setup_password("another").is_err());

        // 儲存的檔案不可包含明文密碼
        let raw = fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("my-secret"));

        // 更新設定
        let updated = mgr.update_settings(30, false).unwrap();
        assert_eq!(updated.auto_lock_minutes, 30);
        assert!(!updated.lock_on_minimize);

        // 手動上鎖
        assert!(mgr.lock());
        assert!(!mgr.is_unlocked());
        assert!(!mgr.lock());
        assert!(mgr.update_settings(5, true).is_err());

        // 密碼錯誤不可解鎖
        assert!(mgr.unlock("wrong-pass").is_err());
        assert!(!mgr.is_unlocked());

        // 模擬重新啟動：一律為上鎖，但設定保留
        let restarted = PrivacyLockManager::with_file_path(path.clone());
        let st_restart = restarted.status(true);
        assert!(st_restart.configured);
        assert!(!st_restart.unlocked);
        assert!(st_restart.has_private_projects);
        assert_eq!(st_restart.auto_lock_minutes, 30);
        assert!(!st_restart.lock_on_minimize);

        // 解鎖並變更密碼
        assert!(restarted.unlock("my-secret").is_ok());
        assert!(restarted.change_password("wrong", "new-secret").is_err());
        restarted.change_password("my-secret", "new-secret").unwrap();
        restarted.lock();
        assert!(restarted.unlock("my-secret").is_err());
        assert!(restarted.unlock("new-secret").is_ok());

        // 刪除檔案模擬忘記密碼重設：重開後回到未設定且維持上鎖
        fs::remove_file(&path).unwrap();
        let after_delete = PrivacyLockManager::with_file_path(path);
        let st_deleted = after_delete.status(true);
        assert!(!st_deleted.configured);
        assert!(!st_deleted.unlocked);
        assert!(st_deleted.has_private_projects);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn test_unlock_cooldown_after_repeated_failures() {
        let (dir, path) = temp_privacy_path("cooldown");
        let mgr = PrivacyLockManager::with_file_path(path);
        mgr.setup_password("correct-pass").unwrap();
        mgr.lock();

        for i in 1..LOCKOUT_THRESHOLD {
            let err = mgr.unlock("bad-pass").unwrap_err();
            assert_eq!(err, "密碼錯誤", "attempt {i}");
        }
        let err = mgr.unlock("bad-pass").unwrap_err();
        assert!(err.contains("秒後再試"), "got: {err}");

        // 冷卻期間連正確密碼也被暫時拒絕
        let blocked = mgr.unlock("correct-pass").unwrap_err();
        assert!(blocked.contains("秒後再試"), "got: {blocked}");

        let _ = fs::remove_dir_all(dir);
    }
}
