//! 多環境獨立密碼鎖（L1 介面隔離與密碼驗證）管理模組。
//!
//! 每個自訂環境可獨立選擇是否啟用密碼保護，密碼以隨機鹽值搭配
//! PBKDF2-HMAC-SHA256 雜湊後存放於資料目錄下的 `gufo-environments.json`；
//! 預設「公開」環境（`id = "public"`）永不上鎖且不可刪除。
//! 程式每次啟動一律處於「公開」環境。
//! 若使用者忘記密碼，可關閉程式後手動刪除 `gufo-environments.json`，
//! 資料庫內所有環境、專案與內容都不會遺失。

use crate::config_file;
use crate::gufo_manager::GufoManager;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const PUBLIC_ENVIRONMENT_ID: &str = "public";
pub const PUBLIC_ENVIRONMENT_NAME: &str = "公開";
pub const ENVIRONMENTS_LOCK_FILE_NAME: &str = "gufo-environments.json";

const LOCK_FILE_VERSION: u32 = 1;
const DEFAULT_ITERATIONS: u32 = 100_000;
const SALT_LEN: usize = 16;
const DERIVED_KEY_LEN: usize = 32;
const DEFAULT_AUTO_LOCK_MINUTES: u32 = 15;
const MAX_AUTO_LOCK_MINUTES: u32 = 1440;
const MIN_PASSWORD_CHARS: usize = 4;
const MAX_PASSWORD_CHARS: usize = 128;
const LOCKOUT_THRESHOLD: u32 = 5;

fn default_version() -> u32 {
    LOCK_FILE_VERSION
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
struct EnvironmentLockEntry {
    salt_hex: String,
    hash_hex: String,
    #[serde(default = "default_iterations")]
    iterations: u32,
}

impl Default for EnvironmentLockEntry {
    fn default() -> Self {
        Self {
            salt_hex: String::new(),
            hash_hex: String::new(),
            iterations: default_iterations(),
        }
    }
}

impl EnvironmentLockEntry {
    fn is_configured(&self) -> bool {
        !self.salt_hex.is_empty() && !self.hash_hex.is_empty() && self.iterations > 0
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct EnvironmentLockFile {
    #[serde(default = "default_version")]
    version: u32,
    locks: HashMap<String, EnvironmentLockEntry>,
    #[serde(default = "default_auto_lock_minutes")]
    auto_lock_minutes: u32,
    #[serde(default = "default_lock_on_minimize")]
    lock_on_minimize: bool,
}

impl Default for EnvironmentLockFile {
    fn default() -> Self {
        Self {
            version: default_version(),
            locks: HashMap::new(),
            auto_lock_minutes: default_auto_lock_minutes(),
            lock_on_minimize: default_lock_on_minimize(),
        }
    }
}

#[derive(Debug, Default)]
struct AttemptState {
    failed_attempts: u32,
    locked_until: Option<Instant>,
}

struct EnvironmentLockInner {
    file: EnvironmentLockFile,
    active_environment_id: String,
    attempts: HashMap<String, AttemptState>,
    /// 前端回報目前環境有生成工作進行中；此時關閉環境會中斷工作並遺失結果。
    busy: bool,
    /// 目前環境仍開啟，但介面以密碼畫面遮住，輸入密碼後才能繼續使用。
    covered: bool,
}

impl EnvironmentLockInner {
    fn active_has_password(&self) -> bool {
        self.active_environment_id != PUBLIC_ENVIRONMENT_ID
            && self
                .file
                .locks
                .get(&self.active_environment_id)
                .is_some_and(EnvironmentLockEntry::is_configured)
    }

    /// 退回「公開」並回傳先前的環境 ID；離開環境後不再需要遮住畫面。
    fn close_to_public(&mut self) -> String {
        self.covered = false;
        std::mem::replace(
            &mut self.active_environment_id,
            PUBLIC_ENVIRONMENT_ID.to_string(),
        )
    }
}

/// 視窗最小化或隱藏至系統匣時，對目前環境採取的處理。
#[derive(Debug, PartialEq, Eq)]
pub enum HideLock {
    /// 不需要上鎖，或畫面已經遮住。
    None,
    /// 有工作進行中：環境維持開啟讓工作完成並存檔，介面改以密碼畫面遮住。
    Covered,
    /// 已退回「公開」，內含先前的環境 ID。
    Closed(String),
}

/// 統一管理多環境的當前作用中環境、獨立密碼驗證與自動上鎖設定。
pub struct EnvironmentManager {
    path: PathBuf,
    inner: Mutex<EnvironmentLockInner>,
}

impl Default for EnvironmentManager {
    fn default() -> Self {
        Self::new()
    }
}

impl EnvironmentManager {
    pub fn new() -> Self {
        Self::with_file_path(GufoManager::app_base_dir().join(ENVIRONMENTS_LOCK_FILE_NAME))
    }

    pub fn with_file_path(path: PathBuf) -> Self {
        let mut file = config_file::load::<EnvironmentLockFile>(&path).unwrap_or_default();
        file.locks.remove(PUBLIC_ENVIRONMENT_ID);
        file.locks.retain(|_, entry| entry.is_configured());
        file.auto_lock_minutes = file.auto_lock_minutes.min(MAX_AUTO_LOCK_MINUTES);
        Self {
            path,
            inner: Mutex::new(EnvironmentLockInner {
                file,
                // 程式每次啟動一律位於預設「公開」環境
                active_environment_id: PUBLIC_ENVIRONMENT_ID.to_string(),
                attempts: HashMap::new(),
                busy: false,
                covered: false,
            }),
        }
    }

    pub fn active_environment_id(&self) -> String {
        self.inner
            .lock()
            .map(|g| g.active_environment_id.clone())
            .unwrap_or_else(|_| PUBLIC_ENVIRONMENT_ID.to_string())
    }

    pub fn has_password(&self, env_id: &str) -> bool {
        if env_id == PUBLIC_ENVIRONMENT_ID {
            return false;
        }
        self.inner
            .lock()
            .map(|g| {
                g.file
                    .locks
                    .get(env_id)
                    .is_some_and(EnvironmentLockEntry::is_configured)
            })
            .unwrap_or(false)
    }

    pub fn active_has_password(&self) -> bool {
        self.inner.lock().is_ok_and(|g| g.active_has_password())
    }

    /// 目前環境是否以密碼畫面遮住。
    pub fn is_covered(&self) -> bool {
        self.inner.lock().is_ok_and(|g| g.covered)
    }

    /// 由前端回報是否有生成工作進行中。
    pub fn set_busy(&self, busy: bool) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.busy = busy;
        }
    }

    /// 視窗最小化或隱藏時，依設定保護目前環境。
    pub fn lock_on_hide(&self) -> HideLock {
        let Ok(mut guard) = self.inner.lock() else {
            return HideLock::None;
        };
        // 已遮住時維持原狀：工作可能剛完成，此時退回「公開」會捨棄尚未存檔的結果
        if guard.covered || !guard.file.lock_on_minimize || !guard.active_has_password() {
            return HideLock::None;
        }
        if guard.busy {
            guard.covered = true;
            return HideLock::Covered;
        }
        HideLock::Closed(guard.close_to_public())
    }

    /// 閒置逾時但仍有工作進行中時，由前端要求遮住目前環境。
    pub fn cover(&self) {
        if let Ok(mut guard) = self.inner.lock()
            && guard.active_has_password()
        {
            guard.covered = true;
        }
    }

    /// 驗證目前環境的密碼並移除遮住的畫面。不經過 `switch_to`，
    /// 因為它會先退回「公開」，使進行中的工作中斷。密碼錯誤時維持遮住。
    pub fn uncover(&self, password: &str) -> Result<(), String> {
        let env_id = self.active_environment_id();
        self.verify_password_for(&env_id, password)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "環境鎖狀態鎖定失敗".to_string())?;
        if guard.active_environment_id != env_id {
            return Err("目前環境已變更，請重新切換環境".to_string());
        }
        guard.covered = false;
        Ok(())
    }

    pub fn auto_lock_minutes(&self) -> u32 {
        self.inner
            .lock()
            .map(|g| g.file.auto_lock_minutes)
            .unwrap_or(DEFAULT_AUTO_LOCK_MINUTES)
    }

    pub fn lock_on_minimize(&self) -> bool {
        self.inner
            .lock()
            .map(|g| g.file.lock_on_minimize)
            .unwrap_or_else(|_| default_lock_on_minimize())
    }

    /// 立刻關閉當前環境並退回「公開」環境，回傳被關閉的前一個環境 ID。
    pub fn close_to_public(&self) -> String {
        self.inner
            .lock()
            .map(|mut g| g.close_to_public())
            .unwrap_or_else(|_| PUBLIC_ENVIRONMENT_ID.to_string())
    }

    /// 切換至目標環境。會**先關閉當前環境並退回公開**；
    /// 若目標環境有密碼保護，驗證失敗時維持退回「公開」環境。
    /// 回傳先前作用中的環境 ID。
    pub fn switch_to(&self, target_id: &str, password: Option<&str>) -> Result<String, String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "環境鎖狀態鎖定失敗".to_string())?;
        let prev = guard.close_to_public();

        if target_id == PUBLIC_ENVIRONMENT_ID {
            return Ok(prev);
        }

        let Some(entry) = guard
            .file
            .locks
            .get(target_id)
            .filter(|e| e.is_configured())
            .cloned()
        else {
            guard.active_environment_id = target_id.to_string();
            return Ok(prev);
        };

        let attempt = guard.attempts.entry(target_id.to_string()).or_default();
        check_cooldown(attempt)?;

        let provided = password.unwrap_or("").trim();
        if provided.is_empty() {
            return Err("此環境受密碼保護，請輸入密碼".to_string());
        }
        if !verify_password(provided, &entry) {
            record_failure(attempt);
            if let Some(until) = attempt.locked_until {
                return Err(format!("密碼錯誤次數過多，請在 {} 秒後再試", remaining_secs(until)));
            }
            return Err("密碼錯誤".to_string());
        }

        attempt.failed_attempts = 0;
        attempt.locked_until = None;
        guard.active_environment_id = target_id.to_string();
        Ok(prev)
    }

    pub fn set_password(&self, env_id: &str, password: &str) -> Result<(), String> {
        if env_id == PUBLIC_ENVIRONMENT_ID {
            return Err("預設「公開」環境不可設定密碼".to_string());
        }
        let cleaned = validate_password(password)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "環境鎖狀態鎖定失敗".to_string())?;
        if guard
            .file
            .locks
            .get(env_id)
            .is_some_and(EnvironmentLockEntry::is_configured)
        {
            return Err("此環境已設定密碼，請使用「變更密碼」".to_string());
        }

        let entry = build_lock_entry(cleaned)?;
        let mut next_file = guard.file.clone();
        next_file.locks.insert(env_id.to_string(), entry);
        config_file::write_json_atomic(&self.path, &next_file)?;
        guard.file = next_file;
        guard.attempts.remove(env_id);
        Ok(())
    }

    pub fn verify_password_for(&self, env_id: &str, password: &str) -> Result<(), String> {
        if env_id == PUBLIC_ENVIRONMENT_ID {
            return Ok(());
        }
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "環境鎖狀態鎖定失敗".to_string())?;
        let Some(entry) = guard
            .file
            .locks
            .get(env_id)
            .filter(|e| e.is_configured())
            .cloned()
        else {
            return Ok(());
        };
        let attempt = guard.attempts.entry(env_id.to_string()).or_default();
        check_cooldown(attempt)?;
        if !verify_password(password.trim(), &entry) {
            record_failure(attempt);
            if let Some(until) = attempt.locked_until {
                return Err(format!("密碼錯誤次數過多，請在 {} 秒後再試", remaining_secs(until)));
            }
            return Err("密碼錯誤".to_string());
        }
        attempt.failed_attempts = 0;
        attempt.locked_until = None;
        Ok(())
    }

    pub fn change_password(
        &self,
        env_id: &str,
        old_password: &str,
        new_password: &str,
    ) -> Result<(), String> {
        if env_id == PUBLIC_ENVIRONMENT_ID {
            return Err("預設「公開」環境不可設定密碼".to_string());
        }
        let cleaned_new = validate_password(new_password)?;
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "環境鎖狀態鎖定失敗".to_string())?;
        let entry = guard
            .file
            .locks
            .get(env_id)
            .filter(|e| e.is_configured())
            .cloned()
            .ok_or_else(|| "此環境尚未設定密碼".to_string())?;

        let attempt = guard.attempts.entry(env_id.to_string()).or_default();
        check_cooldown(attempt)?;
        if !verify_password(old_password.trim(), &entry) {
            record_failure(attempt);
            if let Some(until) = attempt.locked_until {
                return Err(format!("目前密碼錯誤次數過多，請在 {} 秒後再試", remaining_secs(until)));
            }
            return Err("目前密碼錯誤".to_string());
        }

        let new_entry = build_lock_entry(cleaned_new)?;
        let mut next_file = guard.file.clone();
        next_file.locks.insert(env_id.to_string(), new_entry);
        config_file::write_json_atomic(&self.path, &next_file)?;
        guard.file = next_file;
        guard.attempts.remove(env_id);
        Ok(())
    }

    pub fn remove_password(&self, env_id: &str, password: &str) -> Result<(), String> {
        if env_id == PUBLIC_ENVIRONMENT_ID {
            return Err("預設「公開」環境不可變更密碼設定".to_string());
        }
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "環境鎖狀態鎖定失敗".to_string())?;
        let Some(entry) = guard
            .file
            .locks
            .get(env_id)
            .filter(|e| e.is_configured())
            .cloned()
        else {
            return Ok(());
        };
        let attempt = guard.attempts.entry(env_id.to_string()).or_default();
        check_cooldown(attempt)?;
        if !verify_password(password.trim(), &entry) {
            record_failure(attempt);
            if let Some(until) = attempt.locked_until {
                return Err(format!("密碼錯誤次數過多，請在 {} 秒後再試", remaining_secs(until)));
            }
            return Err("密碼錯誤".to_string());
        }

        let mut next_file = guard.file.clone();
        next_file.locks.remove(env_id);
        config_file::write_json_atomic(&self.path, &next_file)?;
        guard.file = next_file;
        guard.attempts.remove(env_id);
        Ok(())
    }

    /// 刪除環境成功後，移除對應的密碼設定與冷卻狀態。
    pub fn remove_lock_entry_force(&self, env_id: &str) -> Result<(), String> {
        if env_id == PUBLIC_ENVIRONMENT_ID {
            return Ok(());
        }
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "環境鎖狀態鎖定失敗".to_string())?;
        guard.attempts.remove(env_id);
        if guard.file.locks.contains_key(env_id) {
            let mut next_file = guard.file.clone();
            next_file.locks.remove(env_id);
            config_file::write_json_atomic(&self.path, &next_file)?;
            guard.file = next_file;
        }
        Ok(())
    }

    pub fn update_lock_settings(
        &self,
        auto_lock_minutes: u32,
        lock_on_minimize: bool,
    ) -> Result<(), String> {
        let clamped_minutes = auto_lock_minutes.min(MAX_AUTO_LOCK_MINUTES);
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "環境鎖狀態鎖定失敗".to_string())?;
        let mut next_file = guard.file.clone();
        next_file.auto_lock_minutes = clamped_minutes;
        next_file.lock_on_minimize = lock_on_minimize;
        config_file::write_json_atomic(&self.path, &next_file)?;
        guard.file = next_file;
        Ok(())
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

fn build_lock_entry(cleaned_password: &str) -> Result<EnvironmentLockEntry, String> {
    let mut salt = [0u8; SALT_LEN];
    fill_random_bytes(&mut salt)?;
    let hash = pbkdf2_hmac_sha256(cleaned_password.as_bytes(), &salt, DEFAULT_ITERATIONS);
    Ok(EnvironmentLockEntry {
        salt_hex: encode_hex(&salt),
        hash_hex: encode_hex(&hash),
        iterations: DEFAULT_ITERATIONS,
    })
}

fn verify_password(password: &str, entry: &EnvironmentLockEntry) -> bool {
    let (Some(salt), Some(expected)) = (decode_hex(&entry.salt_hex), decode_hex(&entry.hash_hex))
    else {
        return false;
    };
    if expected.len() != DERIVED_KEY_LEN || entry.iterations == 0 {
        return false;
    }
    let actual = pbkdf2_hmac_sha256(password.as_bytes(), &salt, entry.iterations);
    constant_time_eq(&actual, &expected)
}

fn check_cooldown(state: &AttemptState) -> Result<(), String> {
    if let Some(until) = state.locked_until {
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

fn record_failure(state: &mut AttemptState) {
    state.failed_attempts = state.failed_attempts.saturating_add(1);
    if state.failed_attempts >= LOCKOUT_THRESHOLD {
        let exp = (state.failed_attempts - LOCKOUT_THRESHOLD).min(4);
        let secs = (30u64 << exp).min(300);
        state.locked_until = Some(Instant::now() + Duration::from_secs(secs));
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

    fn temp_env_lock_path(label: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "gufo_env_lock_{}_{}_{}",
            label,
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(ENVIRONMENTS_LOCK_FILE_NAME);
        (dir, path)
    }

    #[test]
    fn test_pbkdf2_hmac_sha256_known_vectors() {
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
    }

    #[test]
    fn test_hide_covers_busy_environment_instead_of_closing_it() {
        let (dir, path) = temp_env_lock_path("cover");
        let mgr = EnvironmentManager::with_file_path(path);
        mgr.set_password("env_work", "work-pass").unwrap();

        // 「公開」與沒有密碼的環境不受影響
        mgr.set_busy(true);
        assert_eq!(mgr.lock_on_hide(), HideLock::None);
        mgr.switch_to("env_open", None).unwrap();
        assert_eq!(mgr.lock_on_hide(), HideLock::None);
        assert!(!mgr.is_covered());

        // 有工作進行中：環境維持開啟，只遮住畫面
        mgr.switch_to("env_work", Some("work-pass")).unwrap();
        assert_eq!(mgr.lock_on_hide(), HideLock::Covered);
        assert_eq!(mgr.active_environment_id(), "env_work");
        assert!(mgr.is_covered());

        // 工作完成後再次最小化仍維持遮住，不可捨棄尚未存檔的結果
        mgr.set_busy(false);
        assert_eq!(mgr.lock_on_hide(), HideLock::None);
        assert_eq!(mgr.active_environment_id(), "env_work");

        // 密碼錯誤時維持遮住，也不會離開目前環境；多次錯誤會進入冷卻
        assert!(mgr.uncover("").is_err());
        assert!(mgr.uncover("wrong").is_err());
        assert!(mgr.is_covered());
        assert_eq!(mgr.active_environment_id(), "env_work");
        mgr.uncover("work-pass").unwrap();
        assert!(!mgr.is_covered());
        assert_eq!(mgr.active_environment_id(), "env_work");
        for _ in 0..LOCKOUT_THRESHOLD {
            assert!(mgr.uncover("wrong").is_err());
        }
        assert!(mgr.uncover("work-pass").is_err());

        // 沒有工作時照舊退回「公開」
        assert_eq!(mgr.lock_on_hide(), HideLock::Closed("env_work".into()));
        assert_eq!(mgr.active_environment_id(), PUBLIC_ENVIRONMENT_ID);

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn test_leaving_environment_clears_cover_and_setting_is_respected() {
        let (dir, path) = temp_env_lock_path("cover_leave");
        let mgr = EnvironmentManager::with_file_path(path);
        mgr.set_password("env_work", "work-pass").unwrap();
        mgr.set_busy(true);

        mgr.switch_to("env_work", Some("work-pass")).unwrap();
        assert_eq!(mgr.lock_on_hide(), HideLock::Covered);
        assert_eq!(mgr.close_to_public(), "env_work");
        assert!(!mgr.is_covered());

        mgr.switch_to("env_work", Some("work-pass")).unwrap();
        assert_eq!(mgr.lock_on_hide(), HideLock::Covered);
        mgr.switch_to("env_open", None).unwrap();
        assert!(!mgr.is_covered());

        // 沒有密碼就無法解除，不可遮住
        mgr.cover();
        assert!(!mgr.is_covered());

        // 使用者關閉「最小化自動上鎖」時不處理，閒置逾時仍可遮住
        mgr.update_lock_settings(15, false).unwrap();
        mgr.switch_to("env_work", Some("work-pass")).unwrap();
        assert_eq!(mgr.lock_on_hide(), HideLock::None);
        assert_eq!(mgr.active_environment_id(), "env_work");
        mgr.cover();
        assert!(mgr.is_covered());

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn test_multi_env_independent_passwords_and_switch_fallback() {
        let (dir, path) = temp_env_lock_path("multi");
        let mgr = EnvironmentManager::with_file_path(path.clone());
        assert_eq!(mgr.active_environment_id(), PUBLIC_ENVIRONMENT_ID);
        assert!(!mgr.active_has_password());

        // public 不可設密碼
        assert!(mgr.set_password(PUBLIC_ENVIRONMENT_ID, "1234").is_err());

        // 設定兩個獨立密碼與一個無密碼環境
        mgr.set_password("env_work", "work-pass").unwrap();
        mgr.set_password("env_secret", "secret-pass").unwrap();
        assert!(mgr.has_password("env_work"));
        assert!(mgr.has_password("env_secret"));
        assert!(!mgr.has_password("env_open"));
        assert!(mgr.set_password("env_work", "dup-pass").is_err());

        let raw = fs::read_to_string(&path).unwrap();
        assert!(!raw.contains("work-pass"));
        assert!(!raw.contains("secret-pass"));

        // 切換到無密碼環境直接成功
        assert_eq!(mgr.switch_to("env_open", None).unwrap(), PUBLIC_ENVIRONMENT_ID);
        assert_eq!(mgr.active_environment_id(), "env_open");
        assert!(!mgr.active_has_password());

        // 切換到有密碼環境失敗時，必須先關閉前環境並退回 public
        assert!(mgr.switch_to("env_work", Some("wrong")).is_err());
        assert_eq!(mgr.active_environment_id(), PUBLIC_ENVIRONMENT_ID);

        // 用正確密碼進入 work，再用錯密碼嘗試切 secret，應退回 public
        mgr.switch_to("env_work", Some("work-pass")).unwrap();
        assert_eq!(mgr.active_environment_id(), "env_work");
        assert!(mgr.active_has_password());
        assert!(mgr.switch_to("env_secret", Some("work-pass")).is_err());
        assert_eq!(mgr.active_environment_id(), PUBLIC_ENVIRONMENT_ID);

        // secret 正確密碼可進入，且持久化後重開預設回 public
        mgr.switch_to("env_secret", Some("secret-pass")).unwrap();
        assert_eq!(mgr.active_environment_id(), "env_secret");
        mgr.update_lock_settings(30, false).unwrap();

        let restarted = EnvironmentManager::with_file_path(path.clone());
        assert_eq!(restarted.active_environment_id(), PUBLIC_ENVIRONMENT_ID);
        assert!(restarted.has_password("env_work"));
        assert!(restarted.has_password("env_secret"));
        assert_eq!(restarted.auto_lock_minutes(), 30);
        assert!(!restarted.lock_on_minimize());

        // 變更與移除密碼
        assert!(restarted.change_password("env_work", "bad", "new-work").is_err());
        restarted.change_password("env_work", "work-pass", "new-work").unwrap();
        assert!(restarted.switch_to("env_work", Some("work-pass")).is_err());
        assert!(restarted.switch_to("env_work", Some("new-work")).is_ok());

        assert!(restarted.remove_password("env_work", "wrong").is_err());
        restarted.remove_password("env_work", "new-work").unwrap();
        assert!(!restarted.has_password("env_work"));

        // 刪檔模擬忘記密碼重設：所有環境回歸無密碼且預設位於 public
        fs::remove_file(&path).unwrap();
        let after_delete = EnvironmentManager::with_file_path(path);
        assert_eq!(after_delete.active_environment_id(), PUBLIC_ENVIRONMENT_ID);
        assert!(!after_delete.has_password("env_secret"));

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn test_per_environment_cooldown_isolation() {
        let (dir, path) = temp_env_lock_path("cooldown");
        let mgr = EnvironmentManager::with_file_path(path);
        mgr.set_password("env_a", "pass-a").unwrap();
        mgr.set_password("env_b", "pass-b").unwrap();

        for i in 1..LOCKOUT_THRESHOLD {
            assert_eq!(
                mgr.switch_to("env_a", Some("wrong")).unwrap_err(),
                "密碼錯誤",
                "attempt {i}"
            );
        }
        let cooled = mgr.switch_to("env_a", Some("wrong")).unwrap_err();
        assert!(cooled.contains("秒後再試"), "got: {cooled}");
        assert!(mgr.switch_to("env_a", Some("pass-a")).unwrap_err().contains("秒後再試"));

        // env_a 冷卻不影響 env_b
        assert!(mgr.switch_to("env_b", Some("pass-b")).is_ok());
        assert_eq!(mgr.active_environment_id(), "env_b");

        let _ = fs::remove_dir_all(dir);
    }
}
