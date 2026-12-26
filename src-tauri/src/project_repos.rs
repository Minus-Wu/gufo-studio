//! 專案底下的多 Git 儲存庫管理模組。
//!
//! 設計原則：
//! - 受控（`managed`）儲存庫實體存放在 `<app_data_dir>/gufo-repos/<repo_id>/`，
//!   目錄名稱使用不可變的內部 ID，不隨遠端名稱或 `display_name` 改變，因此天然支援遠端更名與搬遷。
//! - 外部連結（`linked`）儲存庫僅記錄本機目錄，刪除紀錄或專案時絕不會刪除外部磁碟目錄。
//! - 所有 Git 子程序固定設定 `GIT_TERMINAL_PROMPT=0` 與 `GCM_INTERACTIVE=never`，
//!   Windows 加上 `CREATE_NO_WINDOW`（不加 `CREATE_NEW_PROCESS_GROUP`），並以 `--` 分隔選項防參數注入。

use crate::chat_store::{ChatStore, next_id};
use crate::gufo_manager::now_unix_millis;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const MAX_GIT_OUTPUT_BYTES: usize = 64 * 1024;
const MAX_REMOTE_HISTORY: usize = 20;
const CLONE_TIMEOUT_SECS: u64 = 300;
const SYNC_TIMEOUT_SECS: u64 = 120;
const QUICK_TIMEOUT_SECS: u64 = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RepoStorageMode {
    Managed,
    Linked,
}

impl RepoStorageMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Managed => "managed",
            Self::Linked => "linked",
        }
    }

    fn from_db(raw: &str) -> Self {
        if raw.eq_ignore_ascii_case("managed") {
            Self::Managed
        } else {
            Self::Linked
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteUrlHistoryEntry {
    pub url: String,
    pub changed_at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepo {
    pub id: String,
    pub project_id: Option<String>,
    pub display_name: String,
    pub storage_mode: RepoStorageMode,
    pub local_path: String,
    pub remote_name: String,
    pub remote_url: String,
    pub remote_history: Vec<RemoteUrlHistoryEntry>,
    pub default_branch: String,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRemoteSyncResult {
    pub repo: ProjectRepo,
    pub action: String,
    pub branch: String,
    pub stdout: String,
    pub stderr: String,
    pub suggested_remote_url: Option<String>,
    pub suggested_display_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchListResult {
    pub current: String,
    pub local: Vec<String>,
    pub remote: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRemovalCheck {
    pub is_managed: bool,
    pub has_uncommitted: bool,
    pub dirty_count: usize,
    pub ahead_commits: usize,
}

const REPO_COLUMNS: &str = "id, project_id, display_name, storage_mode, local_path, remote_name, remote_url, remote_history_json, default_branch, created_at, updated_at";

fn map_repo(r: &Row<'_>) -> rusqlite::Result<ProjectRepo> {
    let history_raw: String = r.get(7)?;
    let remote_history: Vec<RemoteUrlHistoryEntry> =
        serde_json::from_str(&history_raw).unwrap_or_default();
    Ok(ProjectRepo {
        id: r.get(0)?,
        project_id: r.get(1)?,
        display_name: r.get(2)?,
        storage_mode: RepoStorageMode::from_db(&r.get::<_, String>(3)?),
        local_path: r.get(4)?,
        remote_name: r.get(5)?,
        remote_url: r.get(6)?,
        remote_history,
        default_branch: r.get(8)?,
        created_at: r.get::<_, i64>(9)?.max(0) as u64,
        updated_at: r.get::<_, i64>(10)?.max(0) as u64,
    })
}

fn strip_verbatim_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("\\\\?\\") {
        rest.to_string()
    } else if let Some(rest) = path.strip_prefix("//?/") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

fn display_canonical_path(path: &Path) -> Result<String, String> {
    let canon = std::fs::canonicalize(path).map_err(|e| format!("無法解析目錄路徑：{}", e))?;
    Ok(strip_verbatim_prefix(&canon.to_string_lossy()))
}

fn validate_git_token(val: &str, field: &str) -> Result<String, String> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Err(format!("{}不可為空白", field));
    }
    if trimmed.starts_with('-') {
        return Err(format!("{}不可開頭為「-」", field));
    }
    if trimmed.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err(format!("{}包含不合法的控制字元", field));
    }
    Ok(trimmed.to_string())
}

fn validate_branch_name(val: &str) -> Result<String, String> {
    let clean = validate_git_token(val, "分支名稱")?;
    if clean.contains("..") || clean.chars().any(char::is_whitespace) {
        return Err("分支名稱不可包含空白或「..」".to_string());
    }
    Ok(clean)
}

fn validate_remote_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("遠端 Git URL 不可為空白".to_string());
    }
    if trimmed.starts_with('-') {
        return Err("遠端 Git URL 不可開頭為「-」".to_string());
    }
    if trimmed.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("遠端 Git URL 包含不合法的控制字元".to_string());
    }
    let lower = trimmed.to_lowercase();
    let is_scheme = lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("ssh://")
        || lower.starts_with("git://")
        || lower.starts_with("file://")
        || lower.starts_with("git@");
    let is_local_existing = Path::new(trimmed).exists();
    if !is_scheme && !is_local_existing {
        return Err("不支援的 Git URL 格式（支援 https://、http://、ssh://、git@、file:// 或既有本機 Bare Repo 路徑）".to_string());
    }
    Ok(trimmed.to_string())
}

/// 從遠端 URL 或本機路徑推導儲存庫顯示名稱。
pub fn infer_repo_name_from_url(url: &str) -> String {
    let trimmed = url.trim().trim_end_matches(&['/', '\\'][..]);
    if trimmed.is_empty() {
        return "repo".to_string();
    }
    let segment = trimmed
        .rsplit(&['/', '\\', ':'][..])
        .next()
        .unwrap_or(trimmed);
    let stripped = segment
        .strip_suffix(".git")
        .or_else(|| segment.strip_suffix(".GIT"))
        .unwrap_or(segment)
        .trim();
    if stripped.is_empty() {
        "repo".to_string()
    } else {
        stripped.to_string()
    }
}

/// 正規化遠端 URL 供等價比對（移除尾斜線與 `.git`、轉小寫）。
pub fn normalize_remote_url_for_compare(url: &str) -> String {
    let mut s = url.trim().trim_end_matches(&['/', '\\'][..]).to_lowercase();
    if let Some(stripped) = s.strip_suffix(".git") {
        s = stripped.to_string();
    }
    s.trim_end_matches('/').to_string()
}

fn is_url_candidate(token: &str) -> bool {
    let lower = token.to_lowercase();
    lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("ssh://")
        || lower.starts_with("git://")
        || lower.starts_with("file://")
        || lower.starts_with("git@")
}

/// 從 Git `fetch` / `pull` 的 stderr 偵測遠端改名或搬遷的新位址。
pub fn detect_redirected_remote_url(stderr: &str) -> Option<String> {
    let mut after_github_moved = false;
    for raw_line in stderr.lines() {
        let line = raw_line.trim();
        let lower = line.to_lowercase();

        // 1. GitHub: "This repository moved. Please use the new location:" 之後行
        if lower.contains("this repository moved") || lower.contains("please use the new location") {
            after_github_moved = true;
            continue;
        }
        if after_github_moved && !line.is_empty() {
            let cleaned = line
                .trim_start_matches("remote:")
                .trim()
                .trim_matches(&['\'', '"', '`', '.'][..]);
            if is_url_candidate(cleaned) {
                return Some(cleaned.trim_end_matches('/').to_string());
            }
        }

        // 2. GitLab: "git remote set-url <remote> <new_url>"
        if let Some(idx) = lower.find("git remote set-url ") {
            let tail = &line[idx + "git remote set-url ".len()..];
            let mut parts = tail.split_whitespace();
            let _remote = parts.next();
            if let Some(new_url) = parts.next() {
                let cleaned = new_url.trim_matches(&['\'', '"', '`', '.'][..]);
                if is_url_candidate(cleaned) {
                    return Some(cleaned.trim_end_matches('/').to_string());
                }
            }
        }

        // 3. HTTP redirect: "warning: redirecting to <new_url>"
        if let Some(idx) = lower.find("redirecting to ") {
            let rest = &line[idx + "redirecting to ".len()..];
            let first = rest.split_whitespace().next().unwrap_or("");
            let cleaned = first.trim_matches(&['\'', '"', '`', '.'][..]);
            if is_url_candidate(cleaned) {
                return Some(cleaned.trim_end_matches('/').to_string());
            }
        }
    }
    None
}

async fn read_stream_capped<R: AsyncRead + Unpin>(mut stream: R, limit: usize) -> String {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let remain = limit.saturating_sub(buf.len());
                if remain > 0 {
                    buf.extend_from_slice(&chunk[..n.min(remain)]);
                }
            }
        }
    }
    String::from_utf8_lossy(&buf).to_string()
}

async fn run_git_async(
    cwd: Option<&Path>,
    args: &[&str],
    timeout_secs: u64,
) -> Result<(Option<i32>, String, String), String> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("無法啟動 git 指令（請確認已安裝 Git）：{}", e))?;
    let stdout_handle = child.stdout.take();
    let stderr_handle = child.stderr.take();

    let out_task = tokio::spawn(async move {
        match stdout_handle {
            Some(s) => read_stream_capped(s, MAX_GIT_OUTPUT_BYTES).await,
            None => String::new(),
        }
    });
    let err_task = tokio::spawn(async move {
        match stderr_handle {
            Some(s) => read_stream_capped(s, MAX_GIT_OUTPUT_BYTES).await,
            None => String::new(),
        }
    });

    let code = match tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait()).await {
        Ok(Ok(status)) => status.code(),
        Ok(Err(e)) => return Err(format!("等待 git 指令結束失敗：{}", e)),
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(format!("git 指令逾時（超過 {} 秒）", timeout_secs));
        }
    };

    let stdout = out_task.await.unwrap_or_default();
    let stderr = err_task.await.unwrap_or_default();
    Ok((code, stdout, stderr))
}

fn clear_readonly_recursive(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = entry.metadata() {
            if meta.permissions().readonly() {
                let mut perms = meta.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                let _ = std::fs::set_permissions(&path, perms);
            }
            if meta.is_dir() && !meta.file_type().is_symlink() {
                clear_readonly_recursive(&path);
            }
        }
    }
}

/// 僅在確認 `target` 嚴格位於 `repos_dir` 之內時，安全刪除受控儲存庫目錄（處理 Windows `.git` 唯讀屬性）。
pub(crate) fn safe_remove_managed_dir(repos_dir: &Path, target: &Path) {
    if !target.exists() || !repos_dir.exists() {
        return;
    }
    let Ok(canon_root) = std::fs::canonicalize(repos_dir) else {
        return;
    };
    let Ok(canon_target) = std::fs::canonicalize(target) else {
        return;
    };
    if !canon_target.starts_with(&canon_root) || canon_target == canon_root {
        return;
    }
    clear_readonly_recursive(&canon_target);
    let _ = std::fs::remove_dir_all(&canon_target);
}

fn push_remote_history(history: &mut Vec<RemoteUrlHistoryEntry>, old_url: &str, changed_at: u64) {
    let trimmed = old_url.trim();
    if trimmed.is_empty() {
        return;
    }
    let norm = normalize_remote_url_for_compare(trimmed);
    history.retain(|h| normalize_remote_url_for_compare(&h.url) != norm);
    history.insert(
        0,
        RemoteUrlHistoryEntry {
            url: trimmed.to_string(),
            changed_at,
        },
    );
    history.truncate(MAX_REMOTE_HISTORY);
}

fn get_repo_sync(conn: &Connection, repo_id: &str) -> Result<ProjectRepo, String> {
    conn.query_row(
        &format!("SELECT {} FROM project_repos WHERE id = ?1", REPO_COLUMNS),
        params![repo_id],
        map_repo,
    )
    .optional()
    .map_err(|e| format!("查詢儲存庫失敗：{}", e))?
    .ok_or_else(|| format!("找不到指定的儲存庫：{}", repo_id))
}

/// 刪除指定專案底下的 `project_repos` 紀錄，並回傳需要一併清理的受控（`managed`）目錄路徑。
/// 外部連結（`linked`）紀錄只刪資料列，絕不回傳磁碟路徑。
pub(crate) fn delete_project_repos_rows(
    conn: &Connection,
    project_id: &str,
) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "DELETE FROM project_repos WHERE project_id = ?1 RETURNING storage_mode, local_path",
        )
        .map_err(|e| format!("刪除專案儲存庫紀錄失敗：{}", e))?;
    let rows = stmt
        .query_map(params![project_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .and_then(|it| it.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("讀取已刪除儲存庫紀錄失敗：{}", e))?;
    Ok(rows
        .into_iter()
        .filter(|(mode, _)| mode.eq_ignore_ascii_case("managed"))
        .map(|(_, path)| path)
        .collect())
}

async fn detect_current_branch(dir: &Path) -> String {
    match run_git_async(Some(dir), &["rev-parse", "--abbrev-ref", "HEAD"], QUICK_TIMEOUT_SECS).await
    {
        Ok((Some(0), out, _)) => {
            let b = out.trim();
            if b.is_empty() || b == "HEAD" {
                String::new()
            } else {
                b.to_string()
            }
        }
        _ => String::new(),
    }
}

async fn read_git_remote_url(dir: &Path, remote_name: &str) -> Option<String> {
    let (code, out, _) = run_git_async(
        Some(dir),
        &["remote", "get-url", remote_name],
        QUICK_TIMEOUT_SECS,
    )
    .await
    .ok()?;
    if code == Some(0) {
        let u = out.trim().to_string();
        if !u.is_empty() {
            return Some(u);
        }
    }
    None
}

impl ChatStore {
    pub async fn list_repos(
        &self,
        environment_id: String,
        project_id: Option<String>,
    ) -> Result<Vec<ProjectRepo>, String> {
        self.run_db(move |conn| {
            let sql = match project_id {
                Some(_) => format!(
                    "SELECT {} FROM project_repos WHERE environment_id = ?1 AND project_id = ?2 ORDER BY updated_at DESC, display_name ASC",
                    REPO_COLUMNS
                ),
                None => format!(
                    "SELECT {} FROM project_repos WHERE environment_id = ?1 AND project_id IS NULL ORDER BY updated_at DESC, display_name ASC",
                    REPO_COLUMNS
                ),
            };
            let mut stmt = conn
                .prepare(&sql)
                .map_err(|e| format!("查詢儲存庫列表失敗：{}", e))?;
            let rows = match project_id {
                Some(ref pid) => stmt.query_map(params![&environment_id, pid], map_repo),
                None => stmt.query_map(params![&environment_id], map_repo),
            }
            .and_then(|it| it.collect::<Result<Vec<_>, _>>())
            .map_err(|e| format!("讀取儲存庫列表失敗：{}", e))?;
            Ok(rows)
        })
        .await
    }

    pub async fn get_repo(&self, repo_id: String) -> Result<ProjectRepo, String> {
        self.run_db(move |conn| get_repo_sync(conn, &repo_id)).await
    }

    pub async fn clone_repo(
        &self,
        environment_id: String,
        project_id: Option<String>,
        remote_url: String,
        display_name: Option<String>,
        branch: Option<String>,
    ) -> Result<ProjectRepo, String> {
        let verified_project = self
            .existing_project(environment_id.clone(), project_id)
            .await?;
        let clean_url = validate_remote_url(&remote_url)?;
        let clean_branch = match branch.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(b) => Some(validate_branch_name(b)?),
            None => None,
        };
        let name = display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| infer_repo_name_from_url(&clean_url));

        let repo_id = next_id("repo");
        let repos_root = self.repos_dir();
        let target_dir = repos_root.join(&repo_id);
        std::fs::create_dir_all(&repos_root)
            .map_err(|e| format!("建立受控儲存庫根目錄失敗：{}", e))?;

        let target_str = target_dir.to_string_lossy().to_string();
        let mut args: Vec<&str> = vec!["clone"];
        if let Some(ref b) = clean_branch {
            args.push("--branch");
            args.push(b);
        }
        args.push("--");
        args.push(&clean_url);
        args.push(&target_str);

        let (code, _out, err) = match run_git_async(None, &args, CLONE_TIMEOUT_SECS).await {
            Ok(res) => res,
            Err(e) => {
                safe_remove_managed_dir(&repos_root, &target_dir);
                return Err(e);
            }
        };
        if code != Some(0) {
            safe_remove_managed_dir(&repos_root, &target_dir);
            return Err(format!(
                "git clone 失敗：{}",
                err.trim()
            ));
        }

        let local_path = display_canonical_path(&target_dir)?;
        let detected_branch = detect_current_branch(&target_dir).await;
        let final_branch = if detected_branch.is_empty() {
            clean_branch.unwrap_or_default()
        } else {
            detected_branch
        };

        self.run_db(move |conn| {
            let now = now_unix_millis();
            let repo = ProjectRepo {
                id: repo_id,
                project_id: verified_project,
                display_name: name,
                storage_mode: RepoStorageMode::Managed,
                local_path,
                remote_name: "origin".to_string(),
                remote_url: clean_url,
                remote_history: Vec::new(),
                default_branch: final_branch,
                created_at: now,
                updated_at: now,
            };
            conn.execute(
                "INSERT INTO project_repos (
                   id, environment_id, project_id, display_name, storage_mode, local_path,
                   remote_name, remote_url, remote_history_json, default_branch,
                   created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '[]', ?9, ?10, ?10)",
                params![
                    repo.id,
                    environment_id,
                    repo.project_id,
                    repo.display_name,
                    repo.storage_mode.as_str(),
                    repo.local_path,
                    repo.remote_name,
                    repo.remote_url,
                    repo.default_branch,
                    now as i64,
                ],
            )
            .map_err(|e| format!("儲存 Repo 紀錄失敗：{}", e))?;
            Ok(repo)
        })
        .await
    }

    pub async fn init_repo(
        &self,
        environment_id: String,
        project_id: Option<String>,
        display_name: String,
        remote_url: Option<String>,
        default_branch: Option<String>,
    ) -> Result<ProjectRepo, String> {
        let verified_project = self
            .existing_project(environment_id.clone(), project_id)
            .await?;
        let name = display_name.trim().to_string();
        if name.is_empty() {
            return Err("儲存庫名稱不可為空白".to_string());
        }
        let clean_url = match remote_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(u) => validate_remote_url(u)?,
            None => String::new(),
        };
        let clean_branch = match default_branch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(b) => validate_branch_name(b)?,
            None => "main".to_string(),
        };

        let repo_id = next_id("repo");
        let repos_root = self.repos_dir();
        let target_dir = repos_root.join(&repo_id);
        std::fs::create_dir_all(&target_dir)
            .map_err(|e| format!("建立受控儲存庫目錄失敗：{}", e))?;

        let init_res = run_git_async(Some(&target_dir), &["init", "-b", &clean_branch], QUICK_TIMEOUT_SECS).await;
        let ok = matches!(init_res, Ok((Some(0), _, _)));
        if !ok {
            let (code, _, err) = match run_git_async(Some(&target_dir), &["init"], QUICK_TIMEOUT_SECS).await {
                Ok(res) => res,
                Err(e) => {
                    safe_remove_managed_dir(&repos_root, &target_dir);
                    return Err(e);
                }
            };
            if code != Some(0) {
                safe_remove_managed_dir(&repos_root, &target_dir);
                return Err(format!("git init 失敗：{}", err.trim()));
            }
        }

        if !clean_url.is_empty() {
            let (code, _, err) = run_git_async(
                Some(&target_dir),
                &["remote", "add", "origin", "--", &clean_url],
                QUICK_TIMEOUT_SECS,
            )
            .await?;
            if code != Some(0) {
                safe_remove_managed_dir(&repos_root, &target_dir);
                return Err(format!("設定遠端 origin 失敗：{}", err.trim()));
            }
        }

        let local_path = display_canonical_path(&target_dir)?;
        self.run_db(move |conn| {
            let now = now_unix_millis();
            let repo = ProjectRepo {
                id: repo_id,
                project_id: verified_project,
                display_name: name,
                storage_mode: RepoStorageMode::Managed,
                local_path,
                remote_name: "origin".to_string(),
                remote_url: clean_url,
                remote_history: Vec::new(),
                default_branch: clean_branch,
                created_at: now,
                updated_at: now,
            };
            conn.execute(
                "INSERT INTO project_repos (
                   id, environment_id, project_id, display_name, storage_mode, local_path,
                   remote_name, remote_url, remote_history_json, default_branch,
                   created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '[]', ?9, ?10, ?10)",
                params![
                    repo.id,
                    environment_id,
                    repo.project_id,
                    repo.display_name,
                    repo.storage_mode.as_str(),
                    repo.local_path,
                    repo.remote_name,
                    repo.remote_url,
                    repo.default_branch,
                    now as i64,
                ],
            )
            .map_err(|e| format!("儲存 Repo 紀錄失敗：{}", e))?;
            Ok(repo)
        })
        .await
    }

    pub async fn link_local_repo(
        &self,
        environment_id: String,
        project_id: Option<String>,
        local_path: String,
        display_name: Option<String>,
    ) -> Result<ProjectRepo, String> {
        let verified_project = self
            .existing_project(environment_id.clone(), project_id)
            .await?;
        let trimmed = local_path.trim();
        if trimmed.is_empty() {
            return Err("資料夾路徑不可為空白".to_string());
        }
        let target = Path::new(trimmed);
        if !target.is_dir() {
            return Err(format!("找不到資料夾：{}", trimmed));
        }
        let clean_path = display_canonical_path(target)?;
        let default_name = Path::new(&clean_path)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("workspace")
            .to_string();
        let name = display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or(default_name);

        let detected_remote = read_git_remote_url(Path::new(&clean_path), "origin")
            .await
            .unwrap_or_default();
        let detected_branch = detect_current_branch(Path::new(&clean_path)).await;

        self.run_db(move |conn| {
            let duplicate: i64 = match verified_project {
                Some(ref pid) => conn.query_row(
                    "SELECT COUNT(*) FROM project_repos WHERE project_id = ?1 AND lower(local_path) = lower(?2)",
                    params![pid, &clean_path],
                    |r| r.get(0),
                ),
                None => conn.query_row(
                    "SELECT COUNT(*) FROM project_repos WHERE project_id IS NULL AND lower(local_path) = lower(?1)",
                    params![&clean_path],
                    |r| r.get(0),
                ),
            }
            .map_err(|e| format!("檢查重複儲存庫失敗：{}", e))?;
            if duplicate > 0 {
                return Err("此專案已連結相同的本機目錄".to_string());
            }

            let now = now_unix_millis();
            let repo = ProjectRepo {
                id: next_id("repo"),
                project_id: verified_project,
                display_name: name,
                storage_mode: RepoStorageMode::Linked,
                local_path: clean_path,
                remote_name: "origin".to_string(),
                remote_url: detected_remote,
                remote_history: Vec::new(),
                default_branch: detected_branch,
                created_at: now,
                updated_at: now,
            };
            conn.execute(
                "INSERT INTO project_repos (
                   id, environment_id, project_id, display_name, storage_mode, local_path,
                   remote_name, remote_url, remote_history_json, default_branch,
                   created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, '[]', ?9, ?10, ?10)",
                params![
                    repo.id,
                    environment_id,
                    repo.project_id,
                    repo.display_name,
                    repo.storage_mode.as_str(),
                    repo.local_path,
                    repo.remote_name,
                    repo.remote_url,
                    repo.default_branch,
                    now as i64,
                ],
            )
            .map_err(|e| format!("連結本機目錄失敗：{}", e))?;
            Ok(repo)
        })
        .await
    }

    pub async fn update_repo_metadata(
        &self,
        repo_id: String,
        display_name: Option<String>,
        remote_name: Option<String>,
        remote_url: Option<String>,
        apply_git_remote: bool,
    ) -> Result<ProjectRepo, String> {
        let current = self.get_repo(repo_id.clone()).await?;
        let next_name = match display_name {
            Some(ref s) => {
                let t = s.trim();
                if t.is_empty() {
                    return Err("儲存庫名稱不可為空白".to_string());
                }
                t.to_string()
            }
            None => current.display_name.clone(),
        };
        let next_remote_name = match remote_name {
            Some(ref s) => validate_git_token(s, "遠端名稱")?,
            None => current.remote_name.clone(),
        };
        let next_remote_url = match remote_url {
            Some(ref s) => {
                let t = s.trim();
                if t.is_empty() {
                    String::new()
                } else {
                    validate_remote_url(t)?
                }
            }
            None => current.remote_url.clone(),
        };

        let url_changed =
            normalize_remote_url_for_compare(&next_remote_url) != normalize_remote_url_for_compare(&current.remote_url)
            || next_remote_url != current.remote_url;

        if apply_git_remote && (url_changed || next_remote_name != current.remote_name) {
            let repo_dir = Path::new(&current.local_path);
            if repo_dir.join(".git").exists() {
                let has_remote = read_git_remote_url(repo_dir, &next_remote_name).await.is_some();
                if next_remote_url.is_empty() {
                    if has_remote {
                        let _ = run_git_async(
                            Some(repo_dir),
                            &["remote", "remove", &next_remote_name],
                            QUICK_TIMEOUT_SECS,
                        )
                        .await;
                    }
                } else if has_remote {
                    let (code, _, err) = run_git_async(
                        Some(repo_dir),
                        &["remote", "set-url", &next_remote_name, "--", &next_remote_url],
                        QUICK_TIMEOUT_SECS,
                    )
                    .await?;
                    if code != Some(0) {
                        return Err(format!("更新 git remote URL 失敗：{}", err.trim()));
                    }
                } else {
                    let (code, _, err) = run_git_async(
                        Some(repo_dir),
                        &["remote", "add", &next_remote_name, "--", &next_remote_url],
                        QUICK_TIMEOUT_SECS,
                    )
                    .await?;
                    if code != Some(0) {
                        return Err(format!("新增 git remote 失敗：{}", err.trim()));
                    }
                }
            }
        }

        self.run_db(move |conn| {
            let now = now_unix_millis();
            let mut history = current.remote_history;
            if url_changed && !current.remote_url.trim().is_empty() {
                push_remote_history(&mut history, &current.remote_url, now);
            }
            let history_json =
                serde_json::to_string(&history).map_err(|e| format!("序列化遠端歷史失敗：{}", e))?;
            conn.query_row(
                &format!(
                    "UPDATE project_repos
                     SET display_name = ?1, remote_name = ?2, remote_url = ?3,
                         remote_history_json = ?4, updated_at = ?5
                     WHERE id = ?6
                     RETURNING {}",
                    REPO_COLUMNS
                ),
                params![
                    next_name,
                    next_remote_name,
                    next_remote_url,
                    history_json,
                    now as i64,
                    &repo_id,
                ],
                map_repo,
            )
            .optional()
            .map_err(|e| format!("更新儲存庫資訊失敗：{}", e))?
            .ok_or_else(|| "找不到指定的儲存庫".to_string())
        })
        .await
    }

    pub async fn sync_repo_remote_from_git(&self, repo_id: String) -> Result<ProjectRepo, String> {
        let current = self.get_repo(repo_id.clone()).await?;
        let dir = Path::new(&current.local_path);
        let detected_url = read_git_remote_url(dir, &current.remote_name)
            .await
            .unwrap_or_default();
        let detected_branch = detect_current_branch(dir).await;
        let url_changed =
            normalize_remote_url_for_compare(&detected_url) != normalize_remote_url_for_compare(&current.remote_url);

        self.run_db(move |conn| {
            let now = now_unix_millis();
            let mut history = current.remote_history;
            if url_changed && !current.remote_url.trim().is_empty() {
                push_remote_history(&mut history, &current.remote_url, now);
            }
            let history_json =
                serde_json::to_string(&history).map_err(|e| format!("序列化遠端歷史失敗：{}", e))?;
            let next_branch = if detected_branch.is_empty() {
                current.default_branch
            } else {
                detected_branch
            };
            conn.query_row(
                &format!(
                    "UPDATE project_repos
                     SET remote_url = ?1, remote_history_json = ?2, default_branch = ?3, updated_at = ?4
                     WHERE id = ?5
                     RETURNING {}",
                    REPO_COLUMNS
                ),
                params![detected_url, history_json, next_branch, now as i64, &repo_id],
                map_repo,
            )
            .optional()
            .map_err(|e| format!("同步儲存庫資訊失敗：{}", e))?
            .ok_or_else(|| "找不到指定的儲存庫".to_string())
        })
        .await
    }

    pub async fn move_repo(
        &self,
        repo_id: String,
        project_id: Option<String>,
    ) -> Result<ProjectRepo, String> {
        let env_id = self
            .get_repo_environment_id(repo_id.clone())
            .await?
            .ok_or_else(|| "找不到指定的儲存庫".to_string())?;
        let verified_project = self.existing_project(env_id, project_id).await?;
        self.run_db(move |conn| {
            conn.query_row(
                &format!(
                    "UPDATE project_repos SET project_id = ?1, updated_at = ?2 WHERE id = ?3 RETURNING {}",
                    REPO_COLUMNS
                ),
                params![verified_project, now_unix_millis() as i64, &repo_id],
                map_repo,
            )
            .optional()
            .map_err(|e| format!("移動儲存庫失敗：{}", e))?
            .ok_or_else(|| "找不到指定的儲存庫".to_string())
        })
        .await
    }

    pub async fn inspect_repo_removal(&self, repo_id: String) -> Result<RepoRemovalCheck, String> {
        let repo = self.get_repo(repo_id).await?;
        let dir = Path::new(&repo.local_path);
        let mut dirty_count = 0usize;
        let mut ahead_commits = 0usize;

        if dir.join(".git").exists() {
            if let Ok((Some(0), out, _)) =
                run_git_async(Some(dir), &["status", "--porcelain=v1", "-uall"], QUICK_TIMEOUT_SECS)
                    .await
            {
                dirty_count = out.lines().filter(|l| !l.trim().is_empty()).count();
            }
            if let Ok((Some(0), out, _)) = run_git_async(
                Some(dir),
                &["rev-list", "--count", "@{u}..HEAD"],
                QUICK_TIMEOUT_SECS,
            )
            .await
            {
                ahead_commits = out.trim().parse::<usize>().unwrap_or(0);
            }
        }

        Ok(RepoRemovalCheck {
            is_managed: repo.storage_mode == RepoStorageMode::Managed,
            has_uncommitted: dirty_count > 0,
            dirty_count,
            ahead_commits,
        })
    }

    /// 移除 Repo 紀錄；僅當 `storage_mode == Managed` 且 `delete_files == true` 時刪除受控目錄並回傳路徑。
    pub async fn remove_repo(
        &self,
        repo_id: String,
        delete_files: bool,
    ) -> Result<Option<String>, String> {
        let repos_root = self.repos_dir();
        let removed_path = self
            .run_db(move |conn| {
                let row: Option<(String, String)> = conn
                    .query_row(
                        "DELETE FROM project_repos WHERE id = ?1 RETURNING storage_mode, local_path",
                        params![&repo_id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .map_err(|e| format!("刪除儲存庫紀錄失敗：{}", e))?;
                let Some((mode, path)) = row else {
                    return Err(format!("找不到指定的儲存庫：{}", repo_id));
                };
                if delete_files && mode.eq_ignore_ascii_case("managed") {
                    Ok(Some(path))
                } else {
                    Ok(None)
                }
            })
            .await?;

        if let Some(ref path) = removed_path {
            safe_remove_managed_dir(&repos_root, Path::new(path));
        }
        Ok(removed_path)
    }

    pub async fn fetch_repo(&self, repo_id: String) -> Result<GitRemoteSyncResult, String> {
        let repo = self.get_repo(repo_id).await?;
        let dir = Path::new(&repo.local_path);
        let (code, stdout, stderr) = run_git_async(
            Some(dir),
            &["fetch", "--prune", "--", &repo.remote_name],
            SYNC_TIMEOUT_SECS,
        )
        .await?;
        if code != Some(0) {
            return Err(format!(
                "git fetch 失敗：{}",
                if stderr.trim().is_empty() {
                    stdout.trim()
                } else {
                    stderr.trim()
                }
            ));
        }
        let branch = detect_current_branch(dir).await;
        let suggested_remote_url = detect_redirected_remote_url(&stderr).filter(|u| {
            normalize_remote_url_for_compare(u)
                != normalize_remote_url_for_compare(&repo.remote_url)
        });
        let suggested_display_name = suggested_remote_url
            .as_deref()
            .map(infer_repo_name_from_url);

        Ok(GitRemoteSyncResult {
            repo,
            action: "fetch".to_string(),
            branch,
            stdout,
            stderr,
            suggested_remote_url,
            suggested_display_name,
        })
    }

    pub async fn pull_repo(&self, repo_id: String) -> Result<GitRemoteSyncResult, String> {
        let repo = self.get_repo(repo_id.clone()).await?;
        let dir = Path::new(&repo.local_path);
        let (code, stdout, stderr) = run_git_async(
            Some(dir),
            &["pull", "--no-edit", "--", &repo.remote_name],
            SYNC_TIMEOUT_SECS,
        )
        .await?;
        if code != Some(0) {
            return Err(format!(
                "git pull 失敗：{}",
                if stderr.trim().is_empty() {
                    stdout.trim()
                } else {
                    stderr.trim()
                }
            ));
        }
        let branch = detect_current_branch(dir).await;
        let updated_repo = if !branch.is_empty() && branch != repo.default_branch {
            let b_clone = branch.clone();
            self.run_db(move |conn| {
                conn.query_row(
                    &format!(
                        "UPDATE project_repos SET default_branch = ?1, updated_at = ?2 WHERE id = ?3 RETURNING {}",
                        REPO_COLUMNS
                    ),
                    params![b_clone, now_unix_millis() as i64, &repo_id],
                    map_repo,
                )
                .map_err(|e| format!("更新預設分支失敗：{}", e))
            })
            .await?
        } else {
            repo
        };
        let suggested_remote_url = detect_redirected_remote_url(&stderr).filter(|u| {
            normalize_remote_url_for_compare(u)
                != normalize_remote_url_for_compare(&updated_repo.remote_url)
        });
        let suggested_display_name = suggested_remote_url
            .as_deref()
            .map(infer_repo_name_from_url);

        Ok(GitRemoteSyncResult {
            repo: updated_repo,
            action: "pull".to_string(),
            branch,
            stdout,
            stderr,
            suggested_remote_url,
            suggested_display_name,
        })
    }

    pub async fn list_branches(&self, repo_id: String) -> Result<GitBranchListResult, String> {
        let repo = self.get_repo(repo_id).await?;
        let dir = Path::new(&repo.local_path);
        let current = detect_current_branch(dir).await;
        let (_, local_out, _) = run_git_async(
            Some(dir),
            &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
            QUICK_TIMEOUT_SECS,
        )
        .await?;
        let (_, remote_out, _) = run_git_async(
            Some(dir),
            &["for-each-ref", "--format=%(refname:short)", "refs/remotes"],
            QUICK_TIMEOUT_SECS,
        )
        .await?;
        let local: Vec<String> = local_out
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .collect();
        let remote: Vec<String> = remote_out
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.ends_with("/HEAD"))
            .map(ToString::to_string)
            .collect();
        Ok(GitBranchListResult {
            current,
            local,
            remote,
        })
    }

    pub async fn checkout_branch(
        &self,
        repo_id: String,
        branch: String,
        create_new: bool,
    ) -> Result<GitRemoteSyncResult, String> {
        let clean_branch = validate_branch_name(&branch)?;
        let repo = self.get_repo(repo_id.clone()).await?;
        let dir = Path::new(&repo.local_path);
        let remote_prefix = format!("{}/", repo.remote_name);

        let (code, stdout, stderr) = if create_new {
            run_git_async(
                Some(dir),
                &["checkout", "-b", &clean_branch],
                QUICK_TIMEOUT_SECS,
            )
            .await?
        } else if clean_branch.starts_with(&remote_prefix) {
            run_git_async(
                Some(dir),
                &["checkout", "--track", &clean_branch],
                QUICK_TIMEOUT_SECS,
            )
            .await?
        } else {
            run_git_async(
                Some(dir),
                &["checkout", &clean_branch],
                QUICK_TIMEOUT_SECS,
            )
            .await?
        };
        if code != Some(0) {
            return Err(format!(
                "切換分支失敗：{}",
                if stderr.trim().is_empty() {
                    stdout.trim()
                } else {
                    stderr.trim()
                }
            ));
        }

        let current = detect_current_branch(dir).await;
        let updated_repo = self
            .run_db(move |conn| {
                conn.query_row(
                    &format!(
                        "UPDATE project_repos SET default_branch = ?1, updated_at = ?2 WHERE id = ?3 RETURNING {}",
                        REPO_COLUMNS
                    ),
                    params![&current, now_unix_millis() as i64, &repo_id],
                    map_repo,
                )
                .map_err(|e| format!("更新目前分支失敗：{}", e))
            })
            .await?;

        Ok(GitRemoteSyncResult {
            branch: updated_repo.default_branch.clone(),
            repo: updated_repo,
            action: "checkout".to_string(),
            stdout,
            stderr,
            suggested_remote_url: None,
            suggested_display_name: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ProjectInput;
    use std::path::PathBuf;

    fn temp_store(name: &str) -> (ChatStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "gufo_repos_test_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        (ChatStore::with_db_path(dir.join("chat.db")), dir)
    }

    async fn setup_git_user(dir: &Path) {
        let _ = run_git_async(Some(dir), &["config", "user.name", "Gufo Test"], 15).await;
        let _ = run_git_async(Some(dir), &["config", "user.email", "test@gufo.local"], 15).await;
    }

    async fn create_bare_with_commit(base: &Path, name: &str) -> PathBuf {
        let bare = base.join(format!("{}.git", name));
        let seed = base.join(format!("{}-seed", name));
        std::fs::create_dir_all(&bare).unwrap();
        std::fs::create_dir_all(&seed).unwrap();

        let (c, _, e) = run_git_async(Some(&bare), &["init", "--bare", "-b", "main"], 15)
            .await
            .unwrap();
        if c != Some(0) {
            let (c2, _, e2) = run_git_async(Some(&bare), &["init", "--bare"], 15).await.unwrap();
            assert_eq!(c2, Some(0), "bare init failed: {} / {}", e, e2);
        }

        let (c, _, _) = run_git_async(Some(&seed), &["init", "-b", "main"], 15)
            .await
            .unwrap();
        if c != Some(0) {
            let _ = run_git_async(Some(&seed), &["init"], 15).await;
        }
        setup_git_user(&seed).await;
        std::fs::write(seed.join("README.md"), "# initial\n").unwrap();
        run_git_async(Some(&seed), &["add", "."], 15).await.unwrap();
        let (c, _, e) = run_git_async(Some(&seed), &["commit", "-m", "init"], 15)
            .await
            .unwrap();
        assert_eq!(c, Some(0), "commit failed: {}", e);
        let bare_str = bare.to_string_lossy().to_string();
        run_git_async(Some(&seed), &["remote", "add", "origin", "--", &bare_str], 15)
            .await
            .unwrap();
        let branch = detect_current_branch(&seed).await;
        let (c, _, e) = run_git_async(Some(&seed), &["push", "-u", "origin", &branch], 15)
            .await
            .unwrap();
        assert_eq!(c, Some(0), "push failed: {}", e);
        bare
    }

    #[test]
    fn test_infer_repo_name_and_redirect_detection() {
        assert_eq!(
            infer_repo_name_from_url("https://github.com/org/my-app.git"),
            "my-app"
        );
        assert_eq!(
            infer_repo_name_from_url("git@github.com:org/renamed-app.git/"),
            "renamed-app"
        );
        assert_eq!(
            infer_repo_name_from_url("C:\\bare\\demo.git"),
            "demo"
        );

        let gh_err = "\
remote: This repository moved. Please use the new location:
remote:   https://github.com/org/new-name.git
";
        assert_eq!(
            detect_redirected_remote_url(gh_err).as_deref(),
            Some("https://github.com/org/new-name.git")
        );

        let gl_err = "warning: git remote set-url origin https://gitlab.com/team/next.git";
        assert_eq!(
            detect_redirected_remote_url(gl_err).as_deref(),
            Some("https://gitlab.com/team/next.git")
        );

        let http_err = "warning: redirecting to https://example.com/org/moved/";
        assert_eq!(
            detect_redirected_remote_url(http_err).as_deref(),
            Some("https://example.com/org/moved")
        );
    }

    #[tokio::test]
    async fn test_managed_clone_rename_remote_and_sync_with_local_bare_repo() {
        let (store, dir) = temp_store("rename");
        let bare_a = create_bare_with_commit(&dir, "origin-old").await;
        let proj = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "MultiRepo".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();

        let cloned = store
            .clone_repo(
                "public".into(),
                Some(proj.id.clone()),
                bare_a.to_string_lossy().to_string(),
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(cloned.storage_mode, RepoStorageMode::Managed);
        assert_eq!(cloned.display_name, "origin-old");
        let stable_local_path = cloned.local_path.clone();
        assert!(Path::new(&stable_local_path).join("README.md").is_file());

        // 模擬遠端 Repo 更名（搬移到 origin-new.git）
        let bare_b = dir.join("origin-new.git");
        std::fs::rename(&bare_a, &bare_b).unwrap();

        let updated = store
            .update_repo_metadata(
                cloned.id.clone(),
                Some("origin-new".into()),
                Some("origin".into()),
                Some(bare_b.to_string_lossy().to_string()),
                true,
            )
            .await
            .unwrap();
        assert_eq!(updated.local_path, stable_local_path);
        assert_eq!(updated.display_name, "origin-new");
        assert_eq!(updated.remote_history.len(), 1);
        assert_eq!(updated.remote_history[0].url, bare_a.to_string_lossy());

        // 向新遠端推送一筆 commit，確認改址後 fetch / pull 順利運作
        let pusher = dir.join("pusher");
        let (c, _, _) = run_git_async(
            None,
            &["clone", "--", &bare_b.to_string_lossy(), &pusher.to_string_lossy()],
            15,
        )
        .await
        .unwrap();
        assert_eq!(c, Some(0));
        setup_git_user(&pusher).await;
        std::fs::write(pusher.join("CHANGELOG.md"), "renamed!\n").unwrap();
        run_git_async(Some(&pusher), &["add", "."], 15).await.unwrap();
        run_git_async(Some(&pusher), &["commit", "-m", "after rename"], 15)
            .await
            .unwrap();
        let (c, _, e) = run_git_async(Some(&pusher), &["push"], 15).await.unwrap();
        assert_eq!(c, Some(0), "push to renamed remote failed: {}", e);

        let fetched = store.fetch_repo(cloned.id.clone()).await.unwrap();
        assert_eq!(fetched.action, "fetch");
        let pulled = store.pull_repo(cloned.id.clone()).await.unwrap();
        assert_eq!(pulled.action, "pull");
        assert!(Path::new(&stable_local_path).join("CHANGELOG.md").is_file());

        drop(store);
        clear_readonly_recursive(&dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_init_link_branches_and_checkout() {
        let (store, dir) = temp_store("branches");
        let external = dir.join("external-dir");
        std::fs::create_dir_all(&external).unwrap();

        let proj = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "Branches".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();

        let inited = store
            .init_repo(
                "public".into(),
                Some(proj.id.clone()),
                "my-lib".into(),
                None,
                Some("main".into()),
            )
            .await
            .unwrap();
        let repo_path = Path::new(&inited.local_path);
        setup_git_user(repo_path).await;
        std::fs::write(repo_path.join("lib.rs"), "pub fn hi() {}\n").unwrap();
        run_git_async(Some(repo_path), &["add", "."], 15).await.unwrap();
        run_git_async(Some(repo_path), &["commit", "-m", "initial"], 15)
            .await
            .unwrap();

        let switched = store
            .checkout_branch(inited.id.clone(), "feat/demo".into(), true)
            .await
            .unwrap();
        assert_eq!(switched.branch, "feat/demo");
        let branches = store.list_branches(inited.id.clone()).await.unwrap();
        assert_eq!(branches.current, "feat/demo");
        assert!(branches.local.contains(&"feat/demo".to_string()));

        // 未提交變更檢查
        std::fs::write(repo_path.join("dirty.txt"), "x").unwrap();
        let check = store.inspect_repo_removal(inited.id.clone()).await.unwrap();
        assert!(check.is_managed);
        assert!(check.has_uncommitted);
        assert_eq!(check.dirty_count, 1);

        // 外部連結與解除連結不刪外部檔案
        let linked = store
            .link_local_repo(
                "public".into(),
                Some(proj.id.clone()),
                external.to_string_lossy().to_string(),
                Some("ext".into()),
            )
            .await
            .unwrap();
        assert_eq!(linked.storage_mode, RepoStorageMode::Linked);
        let removed_dir = store.remove_repo(linked.id, true).await.unwrap();
        assert!(removed_dir.is_none());
        assert!(external.is_dir());

        // 受控 repo 移除時確實刪除受控目錄
        let deleted_managed = store.remove_repo(inited.id, true).await.unwrap();
        assert!(deleted_managed.is_some());
        assert!(!repo_path.exists());

        drop(store);
        clear_readonly_recursive(&dir);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_project_delete_and_schema_v3_to_v4_migration() {
        let dir = std::env::temp_dir().join(format!(
            "gufo_v3_v4_{}_{}",
            std::process::id(),
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let ext_dir = dir.join("legacy-ws");
        std::fs::create_dir_all(&ext_dir).unwrap();
        let db_path = dir.join("chat.db");

        // 模擬 v3 資料庫與既有 projects.workspace_path
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   instructions TEXT NOT NULL DEFAULT '',
                   incognito_default INTEGER NOT NULL DEFAULT 0,
                   workspace_path TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 PRAGMA user_version = 3;",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projects (id, name, instructions, incognito_default, workspace_path, created_at, updated_at)
                 VALUES ('p_legacy', 'Legacy', '', 0, ?1, 1, 1)",
                params![ext_dir.to_string_lossy().to_string()],
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let migrated = store
            .list_repos("public".into(), Some("p_legacy".into()))
            .await
            .unwrap();
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0].storage_mode, RepoStorageMode::Linked);
        assert_eq!(migrated[0].display_name, "legacy-ws");

        // 再加入一個受控 repo，刪除專案（delete_contents = true）時只刪受控目錄，保留外部目錄
        let managed = store
            .init_repo(
                "public".into(),
                Some("p_legacy".into()),
                "managed-sub".into(),
                None,
                Some("main".into()),
            )
            .await
            .unwrap();
        let managed_path = PathBuf::from(&managed.local_path);
        assert!(managed_path.is_dir());

        store.delete_project("p_legacy".into(), true).await.unwrap();
        assert!(!managed_path.exists());
        assert!(ext_dir.is_dir());

        drop(store);
        clear_readonly_recursive(&dir);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
