//! 工作區真實互動式 PTY 終端機管理器（Windows 使用 ConPTY，Unix 使用 PTY）。
//!
//! 設計原則：
//! - 每個工作階段皆限定在使用者綁定的 `workspace_root` 目錄啟動。
//! - 支援偵測多種 Shell 類型（PowerShell 7、Windows PowerShell、CMD、Git Bash、WSL 等）。
//! - 僅透過 `child.clone_killer().kill()` 終止自己啟動的終端機程序，絕不依映像名稱終止。
//! - 使用 `Utf8StreamDecoder` 處理跨讀取緩衝區被切斷的多位元組 UTF-8（繁體中文不亂碼）。
//! - 透過 Tauri 事件即時串流 ANSI 原始輸出與結束狀態給前端 xterm.js。

use crate::code_workspace::canonicalize_workspace_root;
use crate::gufo_manager::now_unix_millis;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

pub const MAX_PTY_SESSIONS: usize = 8;
pub const MAX_REPLAY_BYTES: usize = 256 * 1024;
const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;

pub const EVENT_CODE_PTY_OUTPUT: &str = "code-pty-output";
pub const EVENT_CODE_PTY_EXIT: &str = "code-pty-exit";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalShellProfile {
    pub id: String,
    pub label: String,
    pub program: String,
    pub args: Vec<String>,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PtySessionSummary {
    pub session_id: String,
    pub shell_id: String,
    pub shell_label: String,
    pub workspace_root: String,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub started_at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyOutputEvent {
    session_id: String,
    data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyExitEvent {
    session_id: String,
    exit_code: Option<i32>,
}

/// 跨 `read()` 緩衝區安全解碼 UTF-8，避免繁體中文等多位元組字元在邊界被切斷成亂碼。
#[derive(Default)]
struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    fn decode(&mut self, chunk: &[u8]) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        let mut combined;
        let bytes: &[u8] = if self.pending.is_empty() {
            chunk
        } else {
            combined = std::mem::take(&mut self.pending);
            combined.extend_from_slice(chunk);
            &combined
        };

        let mut out = String::new();
        let mut start = 0usize;
        while start < bytes.len() {
            match std::str::from_utf8(&bytes[start..]) {
                Ok(valid) => {
                    out.push_str(valid);
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        if let Ok(valid) =
                            std::str::from_utf8(&bytes[start..start + valid_up_to])
                        {
                            out.push_str(valid);
                        }
                        start += valid_up_to;
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            out.push('\u{FFFD}');
                            start += invalid_len;
                        }
                        None => {
                            // 尾端為尚未收齊的合法 UTF-8 位元組序列，保留至下一次讀取
                            self.pending.extend_from_slice(&bytes[start..]);
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    fn flush(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let bytes = std::mem::take(&mut self.pending);
        String::from_utf8_lossy(&bytes).into_owned()
    }
}

fn find_in_path(exe_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn push_profile_if_exists(
    out: &mut Vec<TerminalShellProfile>,
    id: &str,
    label: &str,
    candidates: Vec<PathBuf>,
    args: Vec<&str>,
) {
    let Some(found) = candidates.into_iter().find(|p| p.is_file()) else {
        return;
    };
    let is_default = out.is_empty();
    out.push(TerminalShellProfile {
        id: id.to_string(),
        label: label.to_string(),
        program: found.to_string_lossy().to_string(),
        args: args.into_iter().map(ToOwned::to_owned).collect(),
        is_default,
    });
}

#[cfg(windows)]
pub fn detect_shell_profiles() -> Vec<TerminalShellProfile> {
    let mut profiles = Vec::new();
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);

    // 1. PowerShell 7 (pwsh)
    let mut pwsh_candidates = Vec::new();
    if let Some(p) = find_in_path("pwsh.exe") {
        pwsh_candidates.push(p);
    }
    pwsh_candidates.push(PathBuf::from(r"C:\Program Files\PowerShell\7\pwsh.exe"));
    if let Some(ref lad) = local_app_data {
        pwsh_candidates.push(lad.join(r"Microsoft\WindowsApps\pwsh.exe"));
    }
    push_profile_if_exists(
        &mut profiles,
        "pwsh",
        "PowerShell 7",
        pwsh_candidates,
        vec!["-NoLogo"],
    );

    // 2. Windows PowerShell 5.1
    let mut ps_candidates = Vec::new();
    if let Some(p) = find_in_path("powershell.exe") {
        ps_candidates.push(p);
    }
    ps_candidates.push(PathBuf::from(
        r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
    ));
    push_profile_if_exists(
        &mut profiles,
        "powershell",
        "Windows PowerShell",
        ps_candidates,
        vec![
            "-NoLogo",
            "-NoExit",
            "-Command",
            "[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); chcp 65001 > $null",
        ],
    );

    // 3. Command Prompt (CMD)
    let mut cmd_candidates = Vec::new();
    if let Some(comspec) = std::env::var_os("COMSPEC") {
        cmd_candidates.push(PathBuf::from(comspec));
    }
    cmd_candidates.push(PathBuf::from(r"C:\Windows\System32\cmd.exe"));
    push_profile_if_exists(
        &mut profiles,
        "cmd",
        "Command Prompt (CMD)",
        cmd_candidates,
        vec!["/K", "chcp 65001 > nul"],
    );

    // 4. Git Bash
    let mut git_bash_candidates = vec![
        PathBuf::from(r"C:\Program Files\Git\bin\bash.exe"),
        PathBuf::from(r"C:\Program Files (x86)\Git\bin\bash.exe"),
    ];
    if let Some(ref lad) = local_app_data {
        git_bash_candidates.push(lad.join(r"Programs\Git\bin\bash.exe"));
    }
    if let Some(git_exe) = find_in_path("git.exe")
        && let Some(parent) = git_exe.parent()
    {
        git_bash_candidates.push(parent.join("..").join("bin").join("bash.exe"));
        git_bash_candidates.push(parent.join("..").join("..").join("bin").join("bash.exe"));
    }
    push_profile_if_exists(
        &mut profiles,
        "git-bash",
        "Git Bash",
        git_bash_candidates,
        vec!["--login", "-i"],
    );

    // 5. WSL
    let mut wsl_candidates = Vec::new();
    if let Some(p) = find_in_path("wsl.exe") {
        wsl_candidates.push(p);
    }
    wsl_candidates.push(PathBuf::from(r"C:\Windows\System32\wsl.exe"));
    push_profile_if_exists(&mut profiles, "wsl", "WSL", wsl_candidates, vec![]);

    profiles
}

#[cfg(not(windows))]
pub fn detect_shell_profiles() -> Vec<TerminalShellProfile> {
    let mut profiles = Vec::new();
    let mut seen_programs = std::collections::HashSet::new();

    if let Some(env_shell) = std::env::var_os("SHELL") {
        let p = PathBuf::from(env_shell);
        if p.is_file() {
            let name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("shell")
                .to_string();
            let prog = p.to_string_lossy().to_string();
            seen_programs.insert(prog.clone());
            profiles.push(TerminalShellProfile {
                id: name.clone(),
                label: name,
                program: prog,
                args: vec!["-l".to_string()],
                is_default: true,
            });
        }
    }

    for (id, label, path) in [
        ("zsh", "Zsh", "/bin/zsh"),
        ("bash", "Bash", "/bin/bash"),
        ("sh", "sh", "/bin/sh"),
    ] {
        let p = PathBuf::from(path);
        if p.is_file() && seen_programs.insert(path.to_string()) {
            let is_default = profiles.is_empty();
            profiles.push(TerminalShellProfile {
                id: id.to_string(),
                label: label.to_string(),
                program: path.to_string(),
                args: if id == "sh" {
                    Vec::new()
                } else {
                    vec!["-l".to_string()]
                },
                is_default,
            });
        }
    }

    profiles
}

/// 移除終端機裝置查詢控制碼（如 DSR `\x1b[6n`、DA `\x1b[c`），
/// 避免重播歷史輸出時讓 xterm.js 重複回應游標位置（如 `[3;3R`）到 shell stdin。
fn sanitize_replay_chunk(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            let mut j = i + 2;
            if j < bytes.len() && bytes[j] == b'>' {
                j += 1;
            }
            let param_start = j;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                j += 1;
            }
            let param = &text[param_start..j];
            let has_gt = bytes.get(i + 2) == Some(&b'>');
            if j < bytes.len() {
                let end = bytes[j];
                let is_dsr = !has_gt && end == b'n' && matches!(param, "5" | "6");
                let is_da = end == b'c' && matches!(param, "" | "0");
                if is_dsr || is_da {
                    i = j + 1;
                    continue;
                }
            }
        }
        let ch = text[i..].chars().next().expect("valid utf-8 char boundary");
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn append_replay(replay: &mut VecDeque<u8>, data: &str) {
    replay.extend(data.as_bytes());
    while replay.len() > MAX_REPLAY_BYTES {
        replay.pop_front();
    }
    // 確保緩衝開頭不落在 UTF-8 續行位元組（10xxxxxx）上
    while let Some(&b) = replay.front() {
        if (b & 0b1100_0000) == 0b1000_0000 {
            replay.pop_front();
        } else {
            break;
        }
    }
}

fn strip_verbatim_prefix(path: &std::path::Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if let Some(stripped) = raw.strip_prefix(r"\\?\")
        && stripped.len() >= 2
        && stripped.as_bytes()[1] == b':'
    {
        return PathBuf::from(stripped);
    }
    path.to_path_buf()
}

fn normalize_workspace_key(path: &str) -> String {
    let trimmed = path.trim().trim_end_matches(&['/', '\\'][..]);
    if let Ok(canon) = canonicalize_workspace_root(trimmed) {
        return canon
            .to_string_lossy()
            .trim_end_matches(&['/', '\\'][..])
            .to_string();
    }
    trimmed.to_string()
}

struct PtySessionEntry {
    summary: PtySessionSummary,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    replay: VecDeque<u8>,
}

#[derive(Default)]
struct PtyManagerInner {
    sessions: HashMap<String, PtySessionEntry>,
    order: Vec<String>,
    seq_counter: u64,
}

/// 管理所有真實互動式 PTY 終端機工作階段。
pub struct CodePtyManager {
    inner: Arc<Mutex<PtyManagerInner>>,
}

impl Default for CodePtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl CodePtyManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(PtyManagerInner::default())),
        }
    }

    pub fn list_profiles(&self) -> Vec<TerminalShellProfile> {
        detect_shell_profiles()
    }

    pub fn create_session(
        &self,
        app: Option<AppHandle>,
        workspace_root: &str,
        shell_id: Option<&str>,
        cols: u16,
        rows: u16,
    ) -> Result<PtySessionSummary, String> {
        let root = canonicalize_workspace_root(workspace_root)?;
        let spawn_cwd = strip_verbatim_prefix(&root);
        let root_str = root.to_string_lossy().to_string();

        let profiles = detect_shell_profiles();
        if profiles.is_empty() {
            return Err("系統上找不到可用的終端機 Shell 程式".to_string());
        }
        let profile = shell_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|wanted| profiles.iter().find(|p| p.id == wanted))
            .or_else(|| profiles.iter().find(|p| p.is_default))
            .unwrap_or(&profiles[0])
            .clone();

        let safe_cols = if cols == 0 {
            DEFAULT_COLS
        } else {
            cols.clamp(20, 500)
        };
        let safe_rows = if rows == 0 {
            DEFAULT_ROWS
        } else {
            rows.clamp(5, 200)
        };

        let session_id = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "終端機管理器鎖定失敗".to_string())?;
            let running_count = inner.sessions.values().filter(|s| s.summary.running).count();
            if running_count >= MAX_PTY_SESSIONS {
                return Err(format!(
                    "同時開啟的終端機數量已達上限（{} 個），請先關閉部分分頁",
                    MAX_PTY_SESSIONS
                ));
            }
            // 若總數達上限，優先移除最早已結束的工作階段
            while inner.order.len() >= MAX_PTY_SESSIONS * 2 {
                if let Some(pos) = inner
                    .order
                    .iter()
                    .position(|id| inner.sessions.get(id).is_some_and(|s| !s.summary.running))
                {
                    let old_id = inner.order.remove(pos);
                    inner.sessions.remove(&old_id);
                } else {
                    break;
                }
            }
            inner.seq_counter += 1;
            format!("pty-{}-{}", now_unix_millis(), inner.seq_counter)
        };

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: safe_rows,
                cols: safe_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("建立 PTY 終端機失敗：{}", e))?;

        let mut cmd = CommandBuilder::new(&profile.program);
        for arg in &profile.args {
            cmd.arg(arg);
        }
        cmd.cwd(&spawn_cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("PYTHONIOENCODING", "utf-8");
        if profile.id == "git-bash" {
            cmd.env("CHERE_INVOKING", "1");
            cmd.env("MSYSTEM", "MINGW64");
            cmd.env("LANG", "C.UTF-8");
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("啟動終端機 {} 失敗：{}", profile.label, e))?;
        // Windows ConPTY 必須立即釋放 slave，子程序結束時 master read 才會收到 EOF
        drop(pair.slave);

        let killer = child.clone_killer();
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("取得終端機輸出串流失敗：{}", e))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("取得終端機輸入串流失敗：{}", e))?;

        let summary = PtySessionSummary {
            session_id: session_id.clone(),
            shell_id: profile.id,
            shell_label: profile.label,
            workspace_root: root_str,
            cols: safe_cols,
            rows: safe_rows,
            running: true,
            exit_code: None,
            started_at_ms: now_unix_millis(),
        };

        {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "終端機管理器鎖定失敗".to_string())?;
            inner.order.push(session_id.clone());
            inner.sessions.insert(
                session_id.clone(),
                PtySessionEntry {
                    summary: summary.clone(),
                    master: pair.master,
                    writer,
                    killer,
                    replay: VecDeque::new(),
                },
            );
        }

        let inner_reader = self.inner.clone();
        let sid_reader = session_id.clone();
        let app_reader = app.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut decoder = Utf8StreamDecoder::default();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = decoder.decode(&buf[..n]);
                        if !text.is_empty() {
                            record_and_emit_pty_output(
                                &inner_reader,
                                app_reader.as_ref(),
                                &sid_reader,
                                &text,
                            );
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            let tail = decoder.flush();
            if !tail.is_empty() {
                record_and_emit_pty_output(
                    &inner_reader,
                    app_reader.as_ref(),
                    &sid_reader,
                    &tail,
                );
            }
        });

        let inner_waiter = self.inner.clone();
        let sid_waiter = session_id.clone();
        std::thread::spawn(move || {
            let exit_code = child.wait().ok().map(|s| s.exit_code() as i32);
            let exists = {
                if let Ok(mut inner) = inner_waiter.lock() {
                    if let Some(entry) = inner.sessions.get_mut(&sid_waiter) {
                        entry.summary.running = false;
                        entry.summary.exit_code = exit_code;
                        true
                    } else {
                        false
                    }
                } else {
                    false
                }
            };
            if exists && let Some(handle) = app.as_ref() {
                let _ = handle.emit(
                    EVENT_CODE_PTY_EXIT,
                    PtyExitEvent {
                        session_id: sid_waiter,
                        exit_code,
                    },
                );
            }
        });

        Ok(summary)
    }

    pub fn write_input(&self, session_id: &str, data: &str) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "終端機管理器鎖定失敗".to_string())?;
        let entry = inner
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| format!("找不到終端機工作階段：{}", session_id))?;
        if !entry.summary.running {
            return Err("終端機工作階段已結束".to_string());
        }
        entry
            .writer
            .write_all(data.as_bytes())
            .map_err(|e| format!("寫入終端機輸入失敗：{}", e))?;
        entry
            .writer
            .flush()
            .map_err(|e| format!("送出終端機輸入失敗：{}", e))?;
        Ok(())
    }

    pub fn resize(&self, session_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let safe_cols = cols.clamp(20, 500);
        let safe_rows = rows.clamp(5, 200);
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "終端機管理器鎖定失敗".to_string())?;
        let entry = inner
            .sessions
            .get_mut(session_id)
            .ok_or_else(|| format!("找不到終端機工作階段：{}", session_id))?;
        if !entry.summary.running {
            return Ok(());
        }
        entry
            .master
            .resize(PtySize {
                rows: safe_rows,
                cols: safe_cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("調整終端機尺寸失敗：{}", e))?;
        entry.summary.cols = safe_cols;
        entry.summary.rows = safe_rows;
        Ok(())
    }

    pub fn close_session(&self, session_id: &str) -> Result<(), String> {
        let removed = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| "終端機管理器鎖定失敗".to_string())?;
            inner.order.retain(|id| id != session_id);
            inner.sessions.remove(session_id)
        };
        if let Some(mut entry) = removed {
            let _ = entry.killer.kill();
            drop(entry.writer);
            drop(entry.master);
        }
        Ok(())
    }

    pub fn list_sessions(&self, workspace_root: Option<&str>) -> Vec<PtySessionSummary> {
        let filter_key = workspace_root
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(normalize_workspace_key);
        let Ok(inner) = self.inner.lock() else {
            return Vec::new();
        };
        inner
            .order
            .iter()
            .filter_map(|id| inner.sessions.get(id))
            .filter(|entry| match &filter_key {
                Some(key) => entry
                    .summary
                    .workspace_root
                    .trim_end_matches(&['/', '\\'][..])
                    .eq_ignore_ascii_case(key),
                None => true,
            })
            .map(|entry| entry.summary.clone())
            .collect()
    }

    pub fn read_replay(&self, session_id: &str) -> Result<String, String> {
        let inner = self
            .inner
            .lock()
            .map_err(|_| "終端機管理器鎖定失敗".to_string())?;
        let entry = inner
            .sessions
            .get(session_id)
            .ok_or_else(|| format!("找不到終端機工作階段：{}", session_id))?;
        let bytes: Vec<u8> = entry.replay.iter().copied().collect();
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    pub fn close_sessions_for_workspace(&self, workspace_root: &str) {
        let key = normalize_workspace_key(workspace_root);
        let removed: Vec<PtySessionEntry> = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let target_ids: Vec<String> = inner
                .sessions
                .iter()
                .filter(|(_, entry)| {
                    entry
                        .summary
                        .workspace_root
                        .trim_end_matches(&['/', '\\'][..])
                        .eq_ignore_ascii_case(&key)
                })
                .map(|(id, _)| id.clone())
                .collect();
            inner.order.retain(|id| !target_ids.contains(id));
            target_ids
                .into_iter()
                .filter_map(|id| inner.sessions.remove(&id))
                .collect()
        };
        for mut entry in removed {
            let _ = entry.killer.kill();
            drop(entry.writer);
            drop(entry.master);
        }
    }

    pub fn close_all(&self) {
        let removed: Vec<PtySessionEntry> = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            inner.order.clear();
            inner.sessions.drain().map(|(_, v)| v).collect()
        };
        for mut entry in removed {
            let _ = entry.killer.kill();
            drop(entry.writer);
            drop(entry.master);
        }
    }
}

fn record_and_emit_pty_output(
    inner: &Arc<Mutex<PtyManagerInner>>,
    app: Option<&AppHandle>,
    session_id: &str,
    text: &str,
) {
    let sanitized = sanitize_replay_chunk(text);
    let exists = {
        if let Ok(mut guard) = inner.lock() {
            if let Some(entry) = guard.sessions.get_mut(session_id) {
                if !sanitized.is_empty() {
                    append_replay(&mut entry.replay, &sanitized);
                }
                true
            } else {
                false
            }
        } else {
            false
        }
    };
    if exists && let Some(handle) = app {
        let _ = handle.emit(
            EVENT_CODE_PTY_OUTPUT,
            PtyOutputEvent {
                session_id: session_id.to_string(),
                data: text.to_string(),
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn test_utf8_stream_decoder_handles_split_cjk_and_invalid_bytes() {
        let text = "繁體中文終端測試✓";
        let bytes = text.as_bytes();
        let mut decoder = Utf8StreamDecoder::default();
        let mut rebuilt = String::new();
        // 逐位元組餵入，確認多位元組 CJK 字元不會被切斷
        for b in bytes {
            rebuilt.push_str(&decoder.decode(&[*b]));
        }
        rebuilt.push_str(&decoder.flush());
        assert_eq!(rebuilt, text);

        let mut decoder2 = Utf8StreamDecoder::default();
        let out = decoder2.decode(&[b'A', 0xFF, b'B']);
        assert_eq!(out, "A\u{FFFD}B");
    }

    #[test]
    fn test_detect_shell_profiles_finds_at_least_one_default() {
        let profiles = detect_shell_profiles();
        assert!(!profiles.is_empty(), "should detect at least one shell");
        assert_eq!(profiles.iter().filter(|p| p.is_default).count(), 1);
        for p in &profiles {
            assert!(
                std::path::Path::new(&p.program).is_file(),
                "shell must exist: {}",
                p.program
            );
        }
    }

    #[test]
    fn test_sanitize_replay_chunk_strips_terminal_queries() {
        let input = "\x1b[6n\x1b[32mhello\x1b[0m\x1b[5n\x1b[c\x1b[0c\x1b[>c\x1b[>0c world\x1b[1;1H";
        assert_eq!(sanitize_replay_chunk(input), "\x1b[32mhello\x1b[0m world\x1b[1;1H");
        assert_eq!(sanitize_replay_chunk("繁體中文✓"), "繁體中文✓");
    }

    #[test]
    fn test_pty_session_spawn_write_read_and_close() {
        let dir = std::env::temp_dir().join(format!("gufo_pty_test_{}", now_unix_millis()));
        std::fs::create_dir_all(&dir).unwrap();
        let manager = CodePtyManager::new();
        let root_str = dir.to_string_lossy().to_string();

        let summary = manager
            .create_session(None, &root_str, None, 100, 30)
            .expect("spawn PTY session");
        assert!(summary.running);
        assert_eq!(summary.cols, 100);
        assert_eq!(summary.rows, 30);

        // Windows ConPTY / PowerShell 7 啟動時會送出 DSR (\x1b[6n) 詢問游標位置，
        // 由於 replay 已過濾查詢控制碼，測試於啟動後主動模擬 xterm.js 回應 \x1b[1;1R。
        std::thread::sleep(Duration::from_millis(200));
        let _ = manager.write_input(&summary.session_id, "\x1b[1;1R");
        let _ = manager.write_input(&summary.session_id, "echo GUFO_PTY_OK\r");

        let deadline = Instant::now() + Duration::from_secs(12);
        let mut saw_marker = false;
        let mut last_replay = String::new();
        while Instant::now() < deadline {
            last_replay = manager
                .read_replay(&summary.session_id)
                .unwrap_or_default();
            let plain = crate::code_terminal::strip_ansi_codes(&last_replay);
            if plain.contains("GUFO_PTY_OK") {
                saw_marker = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let session_state = manager.list_sessions(Some(&root_str));
        assert!(
            saw_marker,
            "PTY replay should contain GUFO_PTY_OK marker (shell={}, state={:?}, replay={:?})",
            summary.shell_label, session_state, last_replay
        );

        manager.resize(&summary.session_id, 120, 40).unwrap();
        let sessions = manager.list_sessions(Some(&root_str));
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].cols, 120);
        assert_eq!(sessions[0].rows, 40);

        manager.close_session(&summary.session_id).unwrap();
        assert!(manager.list_sessions(Some(&root_str)).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
