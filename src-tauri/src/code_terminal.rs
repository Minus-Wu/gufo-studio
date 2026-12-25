//! 工作區互動式串流終端與背景任務管理器。
//!
//! 設計原則：
//! - 所有任務限定在使用者綁定的 `workspace_root` 內執行。
//! - 僅管理並終止本管理器自己啟動的子程序（透過 `child.kill()`），絕不依映像名稱終止。
//! - Windows 啟動時加上 `CREATE_NO_WINDOW`，不加 `CREATE_NEW_PROCESS_GROUP`。
//! - 輸出緩衝有行數與位元組上限，並透過 Tauri 事件即時串流至前端。

use crate::code_workspace::canonicalize_workspace_root;
use crate::gufo_manager::now_unix_millis;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{Mutex, Notify, oneshot};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const MAX_RUNNING_TASKS: usize = 6;
pub const MAX_STORED_TASKS: usize = 12;
pub const MAX_TASK_OUTPUT_LINES: usize = 2000;
pub const MAX_TASK_OUTPUT_BYTES: usize = 512 * 1024;
const PIPE_DRAIN_TIMEOUT_MS: u64 = 1500;
const STOP_WAIT_TIMEOUT_MS: u64 = 3500;

pub const EVENT_CODE_TASK_OUTPUT: &str = "code-task-output";
pub const EVENT_CODE_TASK_EXIT: &str = "code-task-exit";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeTaskSummary {
    pub task_id: String,
    pub label: String,
    pub command: String,
    pub workspace_root: String,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub stopped_by_user: bool,
    pub started_at_ms: u64,
    pub ended_at_ms: Option<u64>,
    pub elapsed_ms: u64,
    pub line_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeTaskLine {
    pub seq: u64,
    pub stream: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeTaskOutputPage {
    pub task_id: String,
    pub lines: Vec<CodeTaskLine>,
    pub next_seq: u64,
    pub truncated: bool,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub stopped_by_user: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CodeTaskOutputEvent {
    task_id: String,
    seq: u64,
    stream: String,
    text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CodeTaskExitEvent {
    task_id: String,
    exit_code: Option<i32>,
    stopped_by_user: bool,
    elapsed_ms: u64,
}

struct TaskBuffer {
    summary: CodeTaskSummary,
    lines: VecDeque<CodeTaskLine>,
    total_bytes: usize,
    next_seq: u64,
    truncated: bool,
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    stop_tx: Option<oneshot::Sender<()>>,
    done_notify: Arc<Notify>,
}

impl TaskBuffer {
    fn push_line(&mut self, stream: &str, raw_text: &str) -> CodeTaskLine {
        let cleaned = strip_ansi_codes(raw_text);
        let seq = self.next_seq;
        self.next_seq += 1;
        self.total_bytes += cleaned.len();
        let line = CodeTaskLine {
            seq,
            stream: stream.to_string(),
            text: cleaned,
        };
        self.lines.push_back(line.clone());

        while self.lines.len() > MAX_TASK_OUTPUT_LINES || self.total_bytes > MAX_TASK_OUTPUT_BYTES {
            if let Some(removed) = self.lines.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(removed.text.len());
                self.truncated = true;
            } else {
                break;
            }
        }
        self.summary.line_count = self.lines.len();
        line
    }
}

#[derive(Default)]
struct TerminalInner {
    tasks: HashMap<String, TaskBuffer>,
    order: Vec<String>,
    seq_counter: u64,
}

/// 管理所有執行中與最近完成的互動式背景終端任務。
pub struct CodeTerminalManager {
    inner: Arc<Mutex<TerminalInner>>,
}

impl Default for CodeTerminalManager {
    fn default() -> Self {
        Self::new()
    }
}

impl CodeTerminalManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(TerminalInner::default())),
        }
    }

    pub async fn start_task(
        &self,
        app: Option<AppHandle>,
        workspace_root: &str,
        command: &str,
        label: Option<&str>,
    ) -> Result<CodeTaskSummary, String> {
        let trimmed_cmd = command.trim();
        if trimmed_cmd.is_empty() {
            return Err("終端指令不可為空白".to_string());
        }
        let root = canonicalize_workspace_root(workspace_root)?;
        let root_str = root.to_string_lossy().to_string();
        let display_label = label
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| truncate_label(trimmed_cmd, 28));

        let task_id = {
            let mut inner = self.inner.lock().await;
            let running_count = inner.tasks.values().filter(|t| t.summary.running).count();
            if running_count >= MAX_RUNNING_TASKS {
                return Err(format!(
                    "同時執行的背景終端任務已達上限（{} 個），請先停止部分任務",
                    MAX_RUNNING_TASKS
                ));
            }
            // 若總數達上限，移除最早的已結束任務
            while inner.order.len() >= MAX_STORED_TASKS {
                if let Some(pos) = inner
                    .order
                    .iter()
                    .position(|id| inner.tasks.get(id).is_some_and(|t| !t.summary.running))
                {
                    let old_id = inner.order.remove(pos);
                    inner.tasks.remove(&old_id);
                } else {
                    break;
                }
            }
            inner.seq_counter += 1;
            format!("task-{}-{}", now_unix_millis(), inner.seq_counter)
        };

        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("powershell");
            // 強制以 UTF-8 處理管線輸出入，避免中文訊息亂碼
            let wrapped = format!(
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; [Console]::InputEncoding = [System.Text.Encoding]::UTF8; {}",
                trimmed_cmd
            );
            c.args(["-NoProfile", "-Command", &wrapped]);
            c.creation_flags(CREATE_NO_WINDOW);
            c
        };

        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("sh");
            c.args(["-c", trimmed_cmd]);
            c
        };

        cmd.current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("啟動背景終端任務失敗：{}", e))?;
        let stdin_handle = child.stdin.take().map(|s| Arc::new(Mutex::new(s)));
        let stdout_handle = child.stdout.take();
        let stderr_handle = child.stderr.take();

        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let done_notify = Arc::new(Notify::new());
        let started_at_ms = now_unix_millis();
        let started_instant = Instant::now();

        let summary = CodeTaskSummary {
            task_id: task_id.clone(),
            label: display_label,
            command: trimmed_cmd.to_string(),
            workspace_root: root_str,
            running: true,
            exit_code: None,
            stopped_by_user: false,
            started_at_ms,
            ended_at_ms: None,
            elapsed_ms: 0,
            line_count: 0,
        };

        {
            let mut inner = self.inner.lock().await;
            inner.order.push(task_id.clone());
            inner.tasks.insert(
                task_id.clone(),
                TaskBuffer {
                    summary: summary.clone(),
                    lines: VecDeque::new(),
                    total_bytes: 0,
                    next_seq: 1,
                    truncated: false,
                    stdin: stdin_handle,
                    stop_tx: Some(stop_tx),
                    done_notify: done_notify.clone(),
                },
            );
        }

        let inner_ref = self.inner.clone();
        let stdout_task = stdout_handle.map(|stdout| {
            let inner = inner_ref.clone();
            let app_c = app.clone();
            let tid = task_id.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    record_and_emit_line(&inner, app_c.as_ref(), &tid, "stdout", &line).await;
                }
            })
        });

        let stderr_task = stderr_handle.map(|stderr| {
            let inner = inner_ref.clone();
            let app_c = app.clone();
            let tid = task_id.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    record_and_emit_line(&inner, app_c.as_ref(), &tid, "stderr", &line).await;
                }
            })
        });

        let inner_wait = self.inner.clone();
        let tid_wait = task_id.clone();
        tokio::spawn(async move {
            let mut stopped_by_user = false;
            let exit_code = tokio::select! {
                _ = stop_rx => {
                    stopped_by_user = true;
                    let _ = child.kill().await;
                    child.wait().await.ok().and_then(|s| s.code())
                }
                status = child.wait() => {
                    status.ok().and_then(|s| s.code())
                }
            };

            if let Some(t) = stdout_task {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(PIPE_DRAIN_TIMEOUT_MS),
                    t,
                )
                .await;
            }
            if let Some(t) = stderr_task {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(PIPE_DRAIN_TIMEOUT_MS),
                    t,
                )
                .await;
            }

            let elapsed_ms = started_instant.elapsed().as_millis() as u64;
            let ended_at_ms = now_unix_millis();

            let final_stopped = {
                let mut inner = inner_wait.lock().await;
                if let Some(task) = inner.tasks.get_mut(&tid_wait) {
                    task.stdin = None;
                    task.stop_tx = None;
                    let marked_stop = stopped_by_user || task.summary.stopped_by_user;
                    task.summary.running = false;
                    task.summary.exit_code = exit_code;
                    task.summary.stopped_by_user = marked_stop;
                    task.summary.ended_at_ms = Some(ended_at_ms);
                    task.summary.elapsed_ms = elapsed_ms;
                    Some(marked_stop)
                } else {
                    None
                }
            };

            if let Some(marked_stop) = final_stopped {
                let sys_msg = if marked_stop {
                    format!("[系統] 任務已由使用者停止（耗時 {}ms）", elapsed_ms)
                } else {
                    format!(
                        "[系統] 任務已結束（exit code: {}，耗時 {}ms）",
                        exit_code
                            .map(|c| c.to_string())
                            .unwrap_or_else(|| "null".to_string()),
                        elapsed_ms
                    )
                };
                record_and_emit_line(&inner_wait, app.as_ref(), &tid_wait, "system", &sys_msg)
                    .await;

                if let Some(handle) = app.as_ref() {
                    let _ = handle.emit(
                        EVENT_CODE_TASK_EXIT,
                        CodeTaskExitEvent {
                            task_id: tid_wait,
                            exit_code,
                            stopped_by_user: marked_stop,
                            elapsed_ms,
                        },
                    );
                }
            }
            done_notify.notify_waiters();
        });

        Ok(summary)
    }

    pub async fn send_input(
        &self,
        app: Option<&AppHandle>,
        task_id: &str,
        input: &str,
    ) -> Result<(), String> {
        let stdin_arc = {
            let inner = self.inner.lock().await;
            let task = inner
                .tasks
                .get(task_id)
                .ok_or_else(|| format!("找不到終端任務：{}", task_id))?;
            if !task.summary.running {
                return Err("該終端任務已結束，無法再輸入資料".to_string());
            }
            task.stdin
                .clone()
                .ok_or_else(|| "該終端任務不支援標準輸入".to_string())?
        };

        let payload = if input.ends_with('\n') {
            input.to_string()
        } else {
            format!("{}\n", input)
        };
        {
            let mut stdin = stdin_arc.lock().await;
            stdin
                .write_all(payload.as_bytes())
                .await
                .map_err(|e| format!("寫入標準輸入失敗：{}", e))?;
            stdin
                .flush()
                .await
                .map_err(|e| format!("送出標準輸入失敗：{}", e))?;
        }

        let echo = input.trim_end_matches(&['\r', '\n'][..]);
        record_and_emit_line(&self.inner, app, task_id, "stdin", echo).await;
        Ok(())
    }

    pub async fn stop_task(&self, task_id: &str) -> Result<CodeTaskSummary, String> {
        let (stop_tx, done_notify, initial_summary) = {
            let mut inner = self.inner.lock().await;
            let task = inner
                .tasks
                .get_mut(task_id)
                .ok_or_else(|| format!("找不到終端任務：{}", task_id))?;
            if !task.summary.running {
                return Ok(task.summary.clone());
            }
            task.summary.stopped_by_user = true;
            let tx = task.stop_tx.take();
            (tx, task.done_notify.clone(), task.summary.clone())
        };

        if let Some(tx) = stop_tx {
            let _ = tx.send(());
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(STOP_WAIT_TIMEOUT_MS),
                done_notify.notified(),
            )
            .await;
        }

        let inner = self.inner.lock().await;
        Ok(inner
            .tasks
            .get(task_id)
            .map(|t| t.summary.clone())
            .unwrap_or(initial_summary))
    }

    pub async fn list_tasks(&self, workspace_root: Option<&str>) -> Vec<CodeTaskSummary> {
        let filter_root = workspace_root
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|r| canonicalize_workspace_root(r).ok())
            .map(|p| p.to_string_lossy().to_string());

        let inner = self.inner.lock().await;
        inner
            .order
            .iter()
            .filter_map(|id| inner.tasks.get(id))
            .filter(|t| match &filter_root {
                Some(root) => t.summary.workspace_root == *root,
                None => true,
            })
            .map(|t| t.summary.clone())
            .collect()
    }

    pub async fn read_output(
        &self,
        task_id: &str,
        since_seq: Option<u64>,
    ) -> Result<CodeTaskOutputPage, String> {
        let threshold = since_seq.unwrap_or(0);
        let inner = self.inner.lock().await;
        let task = inner
            .tasks
            .get(task_id)
            .ok_or_else(|| format!("找不到終端任務：{}", task_id))?;
        let lines = task
            .lines
            .iter()
            .filter(|line| line.seq > threshold)
            .cloned()
            .collect();

        Ok(CodeTaskOutputPage {
            task_id: task_id.to_string(),
            lines,
            next_seq: task.next_seq,
            truncated: task.truncated,
            running: task.summary.running,
            exit_code: task.summary.exit_code,
            stopped_by_user: task.summary.stopped_by_user,
        })
    }

    pub async fn remove_task(&self, task_id: &str) -> Result<(), String> {
        let mut inner = self.inner.lock().await;
        let Some(task) = inner.tasks.get(task_id) else {
            return Ok(());
        };
        if task.summary.running {
            return Err("任務仍在執行中，請先停止後再移除".to_string());
        }
        inner.tasks.remove(task_id);
        inner.order.retain(|id| id != task_id);
        Ok(())
    }

    pub async fn stop_tasks_for_workspace(&self, workspace_root: &str) {
        let normalized_raw = workspace_root.trim().trim_end_matches(&['/', '\\'][..]);
        let canonical = canonicalize_workspace_root(workspace_root)
            .ok()
            .map(|p| p.to_string_lossy().to_string());

        let pending: Vec<(oneshot::Sender<()>, Arc<Notify>)> = {
            let mut inner = self.inner.lock().await;
            inner
                .tasks
                .values_mut()
                .filter_map(|task| {
                    if !task.summary.running {
                        return None;
                    }
                    let task_root = task
                        .summary
                        .workspace_root
                        .trim()
                        .trim_end_matches(&['/', '\\'][..]);
                    let matched = match canonical.as_deref() {
                        Some(canon) => {
                            let c_trim = canon.trim_end_matches(&['/', '\\'][..]);
                            task_root.eq_ignore_ascii_case(c_trim)
                                || task_root.eq_ignore_ascii_case(normalized_raw)
                        }
                        None => task_root.eq_ignore_ascii_case(normalized_raw),
                    };
                    if !matched {
                        return None;
                    }
                    task.summary.stopped_by_user = true;
                    task.stop_tx.take().map(|tx| (tx, task.done_notify.clone()))
                })
                .collect()
        };

        let mut notifies = Vec::with_capacity(pending.len());
        for (tx, notify) in pending {
            let _ = tx.send(());
            notifies.push(notify);
        }
        for notify in notifies {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(STOP_WAIT_TIMEOUT_MS),
                notify.notified(),
            )
            .await;
        }
    }

    pub async fn stop_all(&self) {
        let pending: Vec<(oneshot::Sender<()>, Arc<Notify>)> = {
            let mut inner = self.inner.lock().await;
            inner
                .tasks
                .values_mut()
                .filter_map(|task| {
                    if !task.summary.running {
                        return None;
                    }
                    task.summary.stopped_by_user = true;
                    task.stop_tx.take().map(|tx| (tx, task.done_notify.clone()))
                })
                .collect()
        };

        let mut notifies = Vec::with_capacity(pending.len());
        for (tx, notify) in pending {
            let _ = tx.send(());
            notifies.push(notify);
        }
        for notify in notifies {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(STOP_WAIT_TIMEOUT_MS),
                notify.notified(),
            )
            .await;
        }
    }
}

async fn record_and_emit_line(
    inner: &Arc<Mutex<TerminalInner>>,
    app: Option<&AppHandle>,
    task_id: &str,
    stream: &str,
    text: &str,
) {
    let line = {
        let mut guard = inner.lock().await;
        let Some(task) = guard.tasks.get_mut(task_id) else {
            return;
        };
        task.push_line(stream, text)
    };
    if let Some(handle) = app {
        let _ = handle.emit(
            EVENT_CODE_TASK_OUTPUT,
            CodeTaskOutputEvent {
                task_id: task_id.to_string(),
                seq: line.seq,
                stream: line.stream,
                text: line.text,
            },
        );
    }
}

fn truncate_label(text: &str, max_chars: usize) -> String {
    let mut iter = text.chars();
    let collected: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{}…", collected)
    } else {
        collected
    }
}

/// 移除文字中的 ANSI 控制序列（CSI / OSC）與多餘的 `\r`。
pub fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'[' => {
                    // CSI: ESC [ [0-?]* [ -/]* [@-~]
                    i += 2;
                    while i < bytes.len() && (0x20..=0x3f).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() && (0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    continue;
                }
                b']' => {
                    // OSC: ESC ] ... (BEL or ESC \)
                    i += 2;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
                _ => {
                    i += 2;
                    continue;
                }
            }
        }
        if bytes[i] == b'\r' {
            i += 1;
            continue;
        }
        let ch_slice = &input[i..];
        let ch = ch_slice.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_workspace(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gufo_code_term_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn wait_for_finish(mgr: &CodeTerminalManager, task_id: &str) -> CodeTaskOutputPage {
        for _ in 0..100 {
            let page = mgr.read_output(task_id, Some(0)).await.unwrap();
            if !page.running {
                return page;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        panic!("任務未在預期時間內結束: {}", task_id);
    }

    #[test]
    fn strip_ansi_removes_csi_osc_and_cr() {
        let raw = "\x1b[31merror\x1b[0m: bad\r\n\x1b]0;title\x07ok";
        assert_eq!(strip_ansi_codes(raw), "error: bad\nok");
    }

    #[tokio::test]
    async fn start_streams_output_and_records_exit_code() {
        let dir = temp_workspace("stream");
        let mgr = CodeTerminalManager::new();
        #[cfg(windows)]
        let cmd = "Write-Output 'alpha'; Write-Output 'beta'; exit 7";
        #[cfg(not(windows))]
        let cmd = "echo alpha; echo beta; exit 7";

        let summary = mgr
            .start_task(None, &dir.to_string_lossy(), cmd, Some("test-echo"))
            .await
            .unwrap();
        assert!(summary.running);
        assert_eq!(summary.label, "test-echo");

        let page = wait_for_finish(&mgr, &summary.task_id).await;
        assert_eq!(page.exit_code, Some(7));
        assert!(!page.stopped_by_user);
        let combined: Vec<&str> = page
            .lines
            .iter()
            .filter(|l| l.stream == "stdout")
            .map(|l| l.text.trim())
            .collect();
        assert!(combined.contains(&"alpha"));
        assert!(combined.contains(&"beta"));

        mgr.remove_task(&summary.task_id).await.unwrap();
        assert!(mgr.list_tasks(None).await.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn interactive_stdin_roundtrip() {
        let dir = temp_workspace("stdin");
        let mgr = CodeTerminalManager::new();
        #[cfg(windows)]
        let cmd = "$v = [Console]::In.ReadLine(); Write-Output \"GOT:$v\"";
        #[cfg(not(windows))]
        let cmd = "read v; echo GOT:$v";

        let summary = mgr
            .start_task(None, &dir.to_string_lossy(), cmd, Some("stdin-test"))
            .await
            .unwrap();
        mgr.send_input(None, &summary.task_id, "gufo-ping")
            .await
            .unwrap();

        let page = wait_for_finish(&mgr, &summary.task_id).await;
        assert_eq!(page.exit_code, Some(0));
        assert!(
            page.lines
                .iter()
                .any(|l| l.stream == "stdout" && l.text.contains("GOT:gufo-ping"))
        );
        assert!(
            page.lines
                .iter()
                .any(|l| l.stream == "stdin" && l.text == "gufo-ping")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn stop_terminates_long_running_task_cleanly() {
        let dir = temp_workspace("stop");
        let mgr = CodeTerminalManager::new();
        #[cfg(windows)]
        let cmd = "Start-Sleep -Seconds 30";
        #[cfg(not(windows))]
        let cmd = "sleep 30";

        let summary = mgr
            .start_task(None, &dir.to_string_lossy(), cmd, Some("sleep-test"))
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let stopped = mgr.stop_task(&summary.task_id).await.unwrap();
        assert!(!stopped.running);
        assert!(stopped.stopped_by_user);

        // 確認已結束任務不可再接受輸入
        assert!(mgr.send_input(None, &summary.task_id, "hi").await.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
