use crate::gufo_manager::{GufoManager, now_unix_millis};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

pub(crate) fn next_id(prefix: &str) -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{}-{}", prefix, now_unix_millis(), seq)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredChatMessage {
    pub id: String,
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachments: Option<serde_json::Value>,
    pub timestamp: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_from_context: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rag_hits: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rag_warning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rag_elapsed_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_hits: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_provider_used: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_warning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_elapsed_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_traces: Option<serde_json::Value>,
}

pub(crate) fn default_session_kind() -> String {
    "chat".to_string()
}

pub(crate) fn normalize_session_kind(raw: Option<&str>) -> &'static str {
    if raw.is_some_and(|s| s.trim().eq_ignore_ascii_case("code")) {
        "code"
    } else {
        "chat"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionSummary {
    pub id: String,
    pub title: String,
    pub system_prompt: String,
    pub model_name: String,
    pub pinned: bool,
    pub message_count: usize,
    pub preview: String,
    #[serde(default)]
    pub project_ids: Vec<Option<String>>,
    #[serde(default = "default_session_kind")]
    pub session_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_id: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSessionDetail {
    pub id: String,
    pub title: String,
    pub system_prompt: String,
    pub model_name: String,
    pub pinned: bool,
    #[serde(default = "default_session_kind")]
    pub session_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_id: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    pub messages: Vec<StoredChatMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptTemplateRecord {
    pub id: String,
    pub name: String,
    pub description: String,
    pub content: String,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RagMetaStored {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hits: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    elapsed_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct WebMetaStored {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hits: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    provider_used: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    elapsed_ms: Option<u64>,
}

/// 以 SQLite 持久化儲存對話會話、訊息與自訂 System Prompt 範本。
pub struct ChatStore {
    db_path: PathBuf,
    conn: Arc<Mutex<Option<Connection>>>,
}

impl Default for ChatStore {
    fn default() -> Self {
        Self::new()
    }
}

pub(crate) fn project_key(project_id: Option<&str>) -> &str {
    project_id.unwrap_or("")
}

pub(crate) fn resolve_project_memberships(
    conn: &Connection,
    environment_id: &str,
    project_ids: Vec<Option<String>>,
) -> Result<Vec<Option<String>>, String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for raw_pid in project_ids {
        let pid = raw_pid
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let key = project_key(pid.as_deref()).to_string();
        if !seen.insert(key) {
            continue;
        }
        if let Some(ref id) = pid {
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM projects WHERE id = ?1 AND environment_id = ?2",
                    params![id, environment_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("驗證目標專案失敗：{}", e))?;
            if exists.is_none() {
                return Err(format!("找不到指定的專案：{}", id));
            }
        }
        out.push(pid);
    }
    if out.is_empty() {
        return Err("至少必須保留一個所屬專案".to_string());
    }
    Ok(out)
}

pub(crate) fn list_link_project_ids(
    conn: &Connection,
    table: &str,
    id_col: &str,
    item_id: &str,
) -> Result<Vec<Option<String>>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT project_id FROM {table} WHERE {id_col} = ?1 ORDER BY added_at ASC, project_key ASC"
        ))
        .map_err(|e| format!("查詢所屬專案失敗：{}", e))?;
    stmt.query_map(params![item_id], |r| r.get::<_, Option<String>>(0))
        .and_then(|rows| rows.collect())
        .map_err(|e| format!("讀取所屬專案失敗：{}", e))
}

fn sync_primary_project_id(
    conn: &Connection,
    main_table: &str,
    link_table: &str,
    id_col: &str,
    item_id: &str,
) -> Result<(), String> {
    let next_pid: Option<String> = conn
        .query_row(
            &format!(
                "SELECT project_id FROM {link_table} WHERE {id_col} = ?1 ORDER BY added_at ASC, project_key ASC LIMIT 1"
            ),
            params![item_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("查詢主要所屬專案失敗：{}", e))?
        .flatten();
    conn.execute(
        &format!("UPDATE {main_table} SET project_id = ?1 WHERE id = ?2"),
        params![next_pid, item_id],
    )
    .map_err(|e| format!("同步主要所屬專案失敗：{}", e))?;
    Ok(())
}

pub(crate) fn insert_project_link(
    conn: &Connection,
    link_table: &str,
    id_col: &str,
    item_id: &str,
    project_id: Option<&str>,
    now: i64,
) -> Result<(), String> {
    conn.execute(
        &format!(
            "INSERT OR IGNORE INTO {link_table} ({id_col}, project_key, project_id, added_at)
             VALUES (?1, ?2, ?3, ?4)"
        ),
        params![item_id, project_key(project_id), project_id, now],
    )
    .map_err(|e| format!("寫入專案關聯失敗：{}", e))?;
    Ok(())
}

impl ChatStore {
    pub fn new() -> Self {
        let db_path = GufoManager::app_base_dir().join("gufo-studio-chat.db");
        Self::with_db_path(db_path)
    }

    pub fn with_db_path(db_path: PathBuf) -> Self {
        Self {
            db_path,
            conn: Arc::new(Mutex::new(None)),
        }
    }

    /// 語音與音樂的音訊檔；與資料庫放在同一個資料目錄，搬移程式時一起帶走。
    pub(crate) fn audio_dir(&self) -> PathBuf {
        self.db_path.with_file_name("gufo-audio")
    }

    /// 外部對話匯入的內嵌圖片；與資料庫放在同一個資料目錄，刪除對話時一併清理。
    pub(crate) fn agent_media_dir(&self) -> PathBuf {
        self.db_path.with_file_name("gufo-agent-media")
    }

    /// 受專案管理的 Git Repo 實體目錄；目錄名稱使用不可變內部 ID，遠端更名時不必搬移檔案。
    pub(crate) fn repos_dir(&self) -> PathBuf {
        self.db_path.with_file_name("gufo-repos")
    }

    pub(crate) async fn run_db<F, T>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut Connection) -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        let db_path = self.db_path.clone();
        let conn_arc = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = conn_arc
                .lock()
                .map_err(|_| "對話資料庫鎖定失敗".to_string())?;
            if guard.is_none() {
                if let Some(parent) = db_path.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("建立資料庫目錄失敗：{}", e))?;
                }
                let conn = Connection::open(&db_path)
                    .map_err(|e| format!("開啟對話資料庫失敗：{}", e))?;
                init_schema(&conn)?;
                *guard = Some(conn);
            }
            let conn = guard.as_mut().expect("connection initialized above");
            f(conn)
        })
        .await
        .map_err(|e| format!("資料庫工作執行緒異常：{}", e))?
    }

    pub async fn list_sessions(
        &self,
        environment_id: String,
        project_id: Option<String>,
        query: Option<String>,
    ) -> Result<Vec<ChatSessionSummary>, String> {
        self.list_sessions_by_kind(environment_id, project_id, query, None)
            .await
    }

    pub async fn list_sessions_by_kind(
        &self,
        environment_id: String,
        project_id: Option<String>,
        query: Option<String>,
        session_kind: Option<String>,
    ) -> Result<Vec<ChatSessionSummary>, String> {
        self.run_db(move |conn| {
            list_sessions_sync(
                conn,
                &environment_id,
                project_id.as_deref(),
                query.as_deref(),
                session_kind.as_deref(),
            )
        })
        .await
    }

    pub async fn get_session(&self, session_id: String) -> Result<ChatSessionDetail, String> {
        self.run_db(move |conn| get_session_sync(conn, &session_id))
            .await
    }

    pub async fn create_session(
        &self,
        environment_id: String,
        project_id: Option<String>,
        title: Option<String>,
        system_prompt: Option<String>,
        model_name: Option<String>,
    ) -> Result<ChatSessionDetail, String> {
        self.create_session_with_meta(
            environment_id,
            project_id,
            title,
            system_prompt,
            model_name,
            None,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_session_with_meta(
        &self,
        environment_id: String,
        project_id: Option<String>,
        title: Option<String>,
        system_prompt: Option<String>,
        model_name: Option<String>,
        session_kind: Option<String>,
        repo_id: Option<String>,
    ) -> Result<ChatSessionDetail, String> {
        self.run_db(move |conn| {
            let now = now_unix_millis();
            let id = next_id("sess");
            let clean_title = title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("新對話")
                .to_string();
            let clean_prompt = system_prompt.unwrap_or_default();
            let clean_model = model_name.unwrap_or_default();
            let clean_kind = normalize_session_kind(session_kind.as_deref()).to_string();
            let clean_repo = repo_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);

            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            tx.execute(
                "INSERT INTO chat_sessions (id, environment_id, project_id, title, system_prompt, model_name, pinned, session_kind, repo_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?9)",
                params![id, environment_id, project_id, clean_title, clean_prompt, clean_model, clean_kind, clean_repo, now as i64],
            )
            .map_err(|e| format!("建立對話會話失敗：{}", e))?;
            insert_project_link(
                &tx,
                "chat_session_projects",
                "session_id",
                &id,
                project_id.as_deref(),
                now as i64,
            )?;
            tx.commit()
                .map_err(|e| format!("提交建立對話會話失敗：{}", e))?;

            Ok(ChatSessionDetail {
                id,
                title: clean_title,
                system_prompt: clean_prompt,
                model_name: clean_model,
                pinned: false,
                session_kind: clean_kind,
                repo_id: clean_repo,
                created_at: now,
                updated_at: now,
                messages: Vec::new(),
            })
        })
        .await
    }

    pub async fn update_session(
        &self,
        session_id: String,
        title: Option<String>,
        system_prompt: Option<String>,
        pinned: Option<bool>,
    ) -> Result<ChatSessionSummary, String> {
        self.run_db(move |conn| {
            let exists: Option<(String, String, i64)> = conn
                .query_row(
                    "SELECT title, system_prompt, pinned FROM chat_sessions WHERE id = ?1",
                    params![&session_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(|e| format!("查詢對話會話失敗：{}", e))?;

            let (cur_title, cur_prompt, cur_pinned) =
                exists.ok_or_else(|| format!("找不到對話會話：{}", session_id))?;

            let next_title = title
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or(cur_title);
            let next_prompt = system_prompt.unwrap_or(cur_prompt);
            let next_pinned = pinned.map(i64::from).unwrap_or(cur_pinned);
            let now = now_unix_millis();

            conn.execute(
                "UPDATE chat_sessions SET title = ?1, system_prompt = ?2, pinned = ?3, updated_at = ?4 WHERE id = ?5",
                params![next_title, next_prompt, next_pinned, now as i64, &session_id],
            )
            .map_err(|e| format!("更新對話會話失敗：{}", e))?;

            get_session_summary_sync(conn, &session_id)
        })
        .await
    }

    /// 移到其他專案；`None` 代表移出專案。不改變更新時間，以免打亂排序。
    pub async fn move_session(
        &self,
        session_id: String,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.move_session_from(session_id, None, project_id).await
    }

    /// 若指定 `from_project_key`（`""` 代表一般），僅移除該專案關聯並加入目標專案，保留其他專案關聯。
    pub async fn move_session_from(
        &self,
        session_id: String,
        from_project_key: Option<String>,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟移動對話交易失敗：{}", e))?;
            let env_id: Option<String> = tx
                .query_row(
                    "SELECT environment_id FROM chat_sessions WHERE id = ?1",
                    params![&session_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢對話會話失敗：{}", e))?;
            let env_id = env_id.ok_or_else(|| format!("找不到對話會話：{}", session_id))?;
            let resolved = resolve_project_memberships(&tx, &env_id, vec![project_id])?;
            let target_pid = resolved.into_iter().next().flatten();
            let now = now_unix_millis() as i64;

            if let Some(from_key) = from_project_key {
                tx.execute(
                    "DELETE FROM chat_session_projects WHERE session_id = ?1 AND project_key = ?2",
                    params![&session_id, &from_key],
                )
                .map_err(|e| format!("移除原專案關聯失敗：{}", e))?;
            } else {
                tx.execute(
                    "DELETE FROM chat_session_projects WHERE session_id = ?1",
                    params![&session_id],
                )
                .map_err(|e| format!("清除原專案關聯失敗：{}", e))?;
            }

            insert_project_link(
                &tx,
                "chat_session_projects",
                "session_id",
                &session_id,
                target_pid.as_deref(),
                now,
            )?;
            sync_primary_project_id(
                &tx,
                "chat_sessions",
                "chat_session_projects",
                "session_id",
                &session_id,
            )?;
            tx.commit()
                .map_err(|e| format!("提交移動對話交易失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    /// 更新對話所屬的多個專案（不複製實體資料、不變更 `updated_at`）。
    pub async fn set_session_projects(
        &self,
        session_id: String,
        project_ids: Vec<Option<String>>,
    ) -> Result<Vec<Option<String>>, String> {
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟更新對話專案交易失敗：{}", e))?;
            let env_id: Option<String> = tx
                .query_row(
                    "SELECT environment_id FROM chat_sessions WHERE id = ?1",
                    params![&session_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢對話會話失敗：{}", e))?;
            let env_id = env_id.ok_or_else(|| format!("找不到對話會話：{}", session_id))?;
            let resolved = resolve_project_memberships(&tx, &env_id, project_ids)?;
            let keep_keys: std::collections::HashSet<String> = resolved
                .iter()
                .map(|p| project_key(p.as_deref()).to_string())
                .collect();

            let existing = list_link_project_ids(&tx, "chat_session_projects", "session_id", &session_id)?;
            for pid in existing {
                let key = project_key(pid.as_deref());
                if !keep_keys.contains(key) {
                    tx.execute(
                        "DELETE FROM chat_session_projects WHERE session_id = ?1 AND project_key = ?2",
                        params![&session_id, key],
                    )
                    .map_err(|e| format!("移除對話專案關聯失敗：{}", e))?;
                }
            }

            let now = now_unix_millis() as i64;
            for pid in &resolved {
                insert_project_link(
                    &tx,
                    "chat_session_projects",
                    "session_id",
                    &session_id,
                    pid.as_deref(),
                    now,
                )?;
            }
            sync_primary_project_id(
                &tx,
                "chat_sessions",
                "chat_session_projects",
                "session_id",
                &session_id,
            )?;
            let final_ids =
                list_link_project_ids(&tx, "chat_session_projects", "session_id", &session_id)?;
            tx.commit()
                .map_err(|e| format!("提交更新對話專案交易失敗：{}", e))?;
            Ok(final_ids)
        })
        .await
    }

    /// 僅從指定專案移除對話關聯；若只剩下這一個專案則拒絕操作。
    pub async fn remove_session_from_project(
        &self,
        session_id: String,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟移除對話關聯交易失敗：{}", e))?;
            let key = project_key(project_id.as_deref());
            let other_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM chat_session_projects WHERE session_id = ?1 AND project_key != ?2",
                    params![&session_id, key],
                    |r| r.get(0),
                )
                .map_err(|e| format!("檢查對話所屬專案失敗：{}", e))?;
            if other_count == 0 {
                return Err("此項目僅屬於目前專案，無法只移除關聯".to_string());
            }
            tx.execute(
                "DELETE FROM chat_session_projects WHERE session_id = ?1 AND project_key = ?2",
                params![&session_id, key],
            )
            .map_err(|e| format!("移除對話專案關聯失敗：{}", e))?;
            sync_primary_project_id(
                &tx,
                "chat_sessions",
                "chat_session_projects",
                "session_id",
                &session_id,
            )?;
            tx.commit()
                .map_err(|e| format!("提交移除對話關聯交易失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    /// 完整複製對話與所有訊息到指定專案（`None` 代表「一般」），產生全新獨立副本。
    pub async fn copy_session(
        &self,
        session_id: String,
        project_id: Option<String>,
    ) -> Result<ChatSessionSummary, String> {
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟複製對話交易失敗：{}", e))?;
            #[allow(clippy::type_complexity)]
            let source: Option<(String, String, String, String, String, Option<String>)> = tx
                .query_row(
                    "SELECT environment_id, title, system_prompt, model_name, session_kind, repo_id
                     FROM chat_sessions WHERE id = ?1",
                    params![&session_id],
                    |r| {
                        Ok((
                            r.get(0)?,
                            r.get(1)?,
                            r.get(2)?,
                            r.get(3)?,
                            r.get(4)?,
                            r.get(5)?,
                        ))
                    },
                )
                .optional()
                .map_err(|e| format!("查詢原對話會話失敗：{}", e))?;
            let (environment_id, title, system_prompt, model_name, session_kind, repo_id) =
                source.ok_or_else(|| format!("找不到對話會話：{}", session_id))?;

            let new_id = next_id("sess");
            let now = now_unix_millis() as i64;
            tx.execute(
                "INSERT INTO chat_sessions (id, environment_id, project_id, title, system_prompt, model_name, pinned, session_kind, repo_id, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9, ?9)",
                params![&new_id, environment_id, project_id, title, system_prompt, model_name, session_kind, repo_id, now],
            )
            .map_err(|e| format!("建立對話副本失敗：{}", e))?;
            insert_project_link(
                &tx,
                "chat_session_projects",
                "session_id",
                &new_id,
                project_id.as_deref(),
                now,
            )?;

            tx.execute(
                "INSERT INTO chat_messages (
                   id, session_id, seq, role, content, reasoning, reasoning_duration_ms,
                   images_json, attachments_json, metrics_json, rag_meta_json,
                   web_meta_json, tool_traces_json, is_error, exclude_from_context, timestamp
                 )
                 SELECT
                   id, ?1, seq, role, content, reasoning, reasoning_duration_ms,
                   images_json, attachments_json, metrics_json, rag_meta_json,
                   web_meta_json, tool_traces_json, is_error, exclude_from_context, timestamp
                 FROM chat_messages
                 WHERE session_id = ?2
                 ORDER BY seq ASC",
                params![&new_id, &session_id],
            )
            .map_err(|e| format!("複製對話訊息失敗：{}", e))?;

            tx.commit()
                .map_err(|e| format!("提交複製對話交易失敗：{}", e))?;
            get_session_summary_sync(conn, &new_id)
        })
        .await
    }

    pub async fn delete_session(&self, session_id: String) -> Result<(), String> {
        self.run_db(move |conn| {
            conn.execute("DELETE FROM chat_sessions WHERE id = ?1", params![&session_id])
                .map_err(|e| format!("刪除對話會話失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    pub async fn save_messages(
        &self,
        session_id: String,
        messages: Vec<StoredChatMessage>,
        title_override: Option<String>,
        model_name: Option<String>,
    ) -> Result<ChatSessionSummary, String> {
        self.run_db(move |conn| {
            save_messages_sync(conn, &session_id, &messages, title_override.as_deref(), model_name.as_deref())
        })
        .await
    }

    pub async fn list_prompt_templates(&self) -> Result<Vec<PromptTemplateRecord>, String> {
        self.run_db(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, description, content, created_at, updated_at
                     FROM prompt_templates
                     ORDER BY updated_at DESC, name ASC",
                )
                .map_err(|e| format!("讀取範本失敗：{}", e))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(PromptTemplateRecord {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        description: r.get(2)?,
                        content: r.get(3)?,
                        created_at: r.get::<_, i64>(4)?.max(0) as u64,
                        updated_at: r.get::<_, i64>(5)?.max(0) as u64,
                    })
                })
                .map_err(|e| format!("查詢範本失敗：{}", e))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("解析範本資料失敗：{}", e))?);
            }
            Ok(out)
        })
        .await
    }

    pub async fn upsert_prompt_template(
        &self,
        id: Option<String>,
        name: String,
        description: String,
        content: String,
    ) -> Result<PromptTemplateRecord, String> {
        self.run_db(move |conn| {
            let clean_name = name.trim().to_string();
            let clean_content = content.trim().to_string();
            if clean_name.is_empty() {
                return Err("範本名稱不可為空白".to_string());
            }
            if clean_content.is_empty() {
                return Err("範本提示詞內容不可為空白".to_string());
            }
            let clean_desc = description.trim().to_string();
            let now = now_unix_millis();

            let target_id = id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);

            if let Some(existing_id) = target_id {
                let existing_created: Option<i64> = conn
                    .query_row(
                        "SELECT created_at FROM prompt_templates WHERE id = ?1",
                        params![&existing_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("查詢範本失敗：{}", e))?;

                if let Some(created_at) = existing_created {
                    conn.execute(
                        "UPDATE prompt_templates SET name = ?1, description = ?2, content = ?3, updated_at = ?4 WHERE id = ?5",
                        params![clean_name, clean_desc, clean_content, now as i64, &existing_id],
                    )
                    .map_err(|e| format!("更新範本失敗：{}", e))?;
                    return Ok(PromptTemplateRecord {
                        id: existing_id,
                        name: clean_name,
                        description: clean_desc,
                        content: clean_content,
                        created_at: created_at.max(0) as u64,
                        updated_at: now,
                    });
                }
            }

            let new_id = next_id("tpl");
            conn.execute(
                "INSERT INTO prompt_templates (id, name, description, content, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![new_id, clean_name, clean_desc, clean_content, now as i64, now as i64],
            )
            .map_err(|e| format!("新增範本失敗：{}", e))?;

            Ok(PromptTemplateRecord {
                id: new_id,
                name: clean_name,
                description: clean_desc,
                content: clean_content,
                created_at: now,
                updated_at: now,
            })
        })
        .await
    }

    pub async fn delete_prompt_template(&self, id: String) -> Result<(), String> {
        self.run_db(move |conn| {
            conn.execute("DELETE FROM prompt_templates WHERE id = ?1", params![&id])
                .map_err(|e| format!("刪除範本失敗：{}", e))?;
            Ok(())
        })
        .await
    }
}

/// 目前的資料表版本。0 是加入專案之前的結構；之後變更結構時必須遷移資料，不可刪除重建。
pub(crate) const SCHEMA_VERSION: i64 = 15;

fn init_schema(conn: &Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("讀取對話資料庫版本失敗：{}", e))?;
    if version == 0 {
        // 不保留加入專案之前的對話；提示詞範本的結構沒有改變，予以保留
        conn.execute_batch(
            "DROP TABLE IF EXISTS chat_messages;
             DROP TABLE IF EXISTS chat_sessions;",
        )
        .map_err(|e| format!("移除舊版對話資料表失敗：{}", e))?;
    }

    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;

         CREATE TABLE IF NOT EXISTS environments (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           sort_order INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         INSERT OR IGNORE INTO environments (id, name, sort_order, created_at, updated_at)
           VALUES ('public', '公開', 0, 0, 0);

         CREATE TABLE IF NOT EXISTS projects (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           name TEXT NOT NULL,
           instructions TEXT NOT NULL DEFAULT '',
           incognito_default INTEGER NOT NULL DEFAULT 0,
           workspace_path TEXT NOT NULL DEFAULT '',
           tab_prefs_json TEXT NOT NULL DEFAULT '',
           is_private INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         -- 版本 6 新增：存放不屬於命名專案的工作區設定（例如「一般」的分頁順序與顯示）
         CREATE TABLE IF NOT EXISTS workspace_settings (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL DEFAULT '',
           updated_at INTEGER NOT NULL
         );

         CREATE TABLE IF NOT EXISTS chat_sessions (
           id TEXT PRIMARY KEY,
           project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
           title TEXT NOT NULL,
           system_prompt TEXT NOT NULL DEFAULT '',
           model_name TEXT NOT NULL DEFAULT '',
           pinned INTEGER NOT NULL DEFAULT 0,
           session_kind TEXT NOT NULL DEFAULT 'chat',
           repo_id TEXT REFERENCES project_repos(id) ON DELETE SET NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_chat_sessions_project
           ON chat_sessions(project_id, pinned DESC, updated_at DESC);

         CREATE TABLE IF NOT EXISTS chat_messages (
           id TEXT NOT NULL,
           session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
           seq INTEGER NOT NULL,
           role TEXT NOT NULL,
           content TEXT NOT NULL,
           reasoning TEXT,
           reasoning_duration_ms INTEGER,
           images_json TEXT,
           attachments_json TEXT,
           metrics_json TEXT,
           rag_meta_json TEXT,
           web_meta_json TEXT,
           tool_traces_json TEXT,
           is_error INTEGER NOT NULL DEFAULT 0,
           exclude_from_context INTEGER NOT NULL DEFAULT 0,
           timestamp INTEGER NOT NULL,
           PRIMARY KEY (session_id, id)
         );

         CREATE INDEX IF NOT EXISTS idx_chat_messages_session_seq
           ON chat_messages(session_id, seq);

         -- 版本 2 新增；其他資料表沒有改變，不需要遷移
         CREATE TABLE IF NOT EXISTS media_items (
           id TEXT PRIMARY KEY,
           kind TEXT NOT NULL,
           project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
           prompt TEXT NOT NULL,
           format TEXT,
           details_json TEXT NOT NULL,
           elapsed_ms INTEGER NOT NULL,
           created_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_media_items_project
           ON media_items(project_id, kind, created_at DESC);

         CREATE TABLE IF NOT EXISTS prompt_templates (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           description TEXT NOT NULL DEFAULT '',
           content TEXT NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         -- 版本 4 新增：專案底下的受控／連結 Git 儲存庫
         CREATE TABLE IF NOT EXISTS project_repos (
           id TEXT PRIMARY KEY,
           project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
           display_name TEXT NOT NULL,
           storage_mode TEXT NOT NULL,
           local_path TEXT NOT NULL,
           remote_name TEXT NOT NULL DEFAULT 'origin',
           remote_url TEXT NOT NULL DEFAULT '',
           remote_history_json TEXT NOT NULL DEFAULT '[]',
           default_branch TEXT NOT NULL DEFAULT '',
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_project_repos_project
           ON project_repos(project_id, updated_at DESC);

         -- 版本 5 新增：文本創作管理（作品、章節、設定集）
         CREATE TABLE IF NOT EXISTS writing_works (
           id TEXT PRIMARY KEY,
           project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
           title TEXT NOT NULL,
           kind TEXT NOT NULL DEFAULT 'book',
           format TEXT NOT NULL DEFAULT 'prose',
           summary TEXT NOT NULL DEFAULT '',
           style_prompt TEXT NOT NULL DEFAULT '',
           tags_json TEXT NOT NULL DEFAULT '[]',
           status TEXT NOT NULL DEFAULT 'draft',
           pinned INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_writing_works_project
           ON writing_works(project_id, pinned DESC, updated_at DESC);

         CREATE TABLE IF NOT EXISTS writing_chapters (
           id TEXT PRIMARY KEY,
           work_id TEXT NOT NULL REFERENCES writing_works(id) ON DELETE CASCADE,
           title TEXT NOT NULL,
           content TEXT NOT NULL DEFAULT '',
           synopsis TEXT NOT NULL DEFAULT '',
           status TEXT NOT NULL DEFAULT 'draft',
           seq INTEGER NOT NULL,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_writing_chapters_work_seq
           ON writing_chapters(work_id, seq ASC, created_at ASC);

         CREATE TABLE IF NOT EXISTS writing_lore_entries (
           id TEXT PRIMARY KEY,
           work_id TEXT NOT NULL REFERENCES writing_works(id) ON DELETE CASCADE,
           category TEXT NOT NULL DEFAULT 'character',
           title TEXT NOT NULL,
           aliases TEXT NOT NULL DEFAULT '',
           content TEXT NOT NULL DEFAULT '',
           seq INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_writing_lore_work
           ON writing_lore_entries(work_id, category, seq ASC, updated_at DESC);

         -- 版本 13 新增：同專案所有作品共用的設定集；其他資料表沒有改變，不需要遷移
         CREATE TABLE IF NOT EXISTS writing_shared_lore_entries (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
           category TEXT NOT NULL DEFAULT 'character',
           title TEXT NOT NULL,
           aliases TEXT NOT NULL DEFAULT '',
           content TEXT NOT NULL DEFAULT '',
           seq INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_writing_shared_lore_env_project
           ON writing_shared_lore_entries(environment_id, project_id, category, seq ASC);

         -- 版本 14 新增：多專案共享關聯表（以空字串 '' 代表「一般」，避免 NULL 在 PK 無法去重）
         CREATE TABLE IF NOT EXISTS chat_session_projects (
           session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
           project_key TEXT NOT NULL,
           project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
           added_at INTEGER NOT NULL,
           PRIMARY KEY (session_id, project_key)
         );

         CREATE INDEX IF NOT EXISTS idx_chat_session_projects_proj
           ON chat_session_projects(project_key, session_id);

         CREATE TABLE IF NOT EXISTS media_item_projects (
           media_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
           project_key TEXT NOT NULL,
           project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
           added_at INTEGER NOT NULL,
           PRIMARY KEY (media_id, project_key)
         );

         CREATE INDEX IF NOT EXISTS idx_media_item_projects_proj
           ON media_item_projects(project_key, media_id);

         CREATE TABLE IF NOT EXISTS writing_work_projects (
           work_id TEXT NOT NULL REFERENCES writing_works(id) ON DELETE CASCADE,
           project_key TEXT NOT NULL,
           project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
           added_at INTEGER NOT NULL,
           PRIMARY KEY (work_id, project_key)
         );

         CREATE INDEX IF NOT EXISTS idx_writing_work_projects_proj
           ON writing_work_projects(project_key, work_id);

         -- 版本 9 新增：外部對話的樹狀分類資料夾
         CREATE TABLE IF NOT EXISTS agent_folders (
           id TEXT PRIMARY KEY,
           parent_id TEXT REFERENCES agent_folders(id) ON DELETE CASCADE,
           name TEXT NOT NULL,
           sort_order INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_agent_folders_parent
           ON agent_folders(parent_id, sort_order ASC, name ASC);

         -- 版本 8 新增：匯入的外部代理（Antigravity）對話紀錄；其他資料表沒有改變，不需要遷移
         CREATE TABLE IF NOT EXISTS agent_conversations (
           id TEXT PRIMARY KEY,
           source TEXT NOT NULL,
           source_id TEXT NOT NULL,
           title TEXT NOT NULL,
           preview TEXT NOT NULL DEFAULT '',
           workspace_paths_json TEXT NOT NULL DEFAULT '[]',
           parent_source_id TEXT NOT NULL DEFAULT '',
           message_count INTEGER NOT NULL DEFAULT 0,
           source_step_count INTEGER NOT NULL DEFAULT 0,
           source_size INTEGER NOT NULL DEFAULT 0,
           started_at INTEGER NOT NULL,
           last_activity_at INTEGER NOT NULL,
           imported_at INTEGER NOT NULL,
           messages_json TEXT NOT NULL DEFAULT '[]',
           handoff_summary TEXT NOT NULL DEFAULT '',
           repo_id TEXT REFERENCES project_repos(id) ON DELETE SET NULL,
           linked_at INTEGER,
           continued_session_id TEXT REFERENCES chat_sessions(id) ON DELETE SET NULL,
           folder_id TEXT REFERENCES agent_folders(id) ON DELETE SET NULL,
           UNIQUE(source, source_id)
         );

         CREATE INDEX IF NOT EXISTS idx_agent_conversations_activity
           ON agent_conversations(last_activity_at DESC);

         CREATE INDEX IF NOT EXISTS idx_agent_conversations_repo
           ON agent_conversations(repo_id);",
    )
    .map_err(|e| format!("初始化對話資料庫結構失敗：{}", e))?;

    // 版本 3 遷移：為既有 projects 表補上 workspace_path 欄位，不清除任何既有資料
    if version > 0 && version < 3 {
        let mut has_workspace_path = false;
        let mut stmt = conn
            .prepare("PRAGMA table_info(projects)")
            .map_err(|e| format!("檢查專案資料表欄位失敗：{}", e))?;
        let col_names = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| format!("讀取專案資料表欄位失敗：{}", e))?;
        for col in col_names {
            if col.map_err(|e| format!("解析專案欄位名稱失敗：{}", e))? == "workspace_path" {
                has_workspace_path = true;
                break;
            }
        }
        drop(stmt);
        if !has_workspace_path {
            conn.execute(
                "ALTER TABLE projects ADD COLUMN workspace_path TEXT NOT NULL DEFAULT ''",
                [],
            )
            .map_err(|e| format!("遷移專案工作區欄位失敗：{}", e))?;
        }
    }

    // 版本 4 遷移：將既有 projects.workspace_path 無損轉為 project_repos 的 linked 紀錄
    if version > 0 && version < 4 {
        let legacy_rows: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT id, workspace_path FROM projects WHERE TRIM(workspace_path) != ''",
                )
                .map_err(|e| format!("讀取舊版專案工作區路徑失敗：{}", e))?;
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .and_then(|rows| rows.collect())
                .map_err(|e| format!("解析舊版專案工作區路徑失敗：{}", e))?
        };
        let now = now_unix_millis() as i64;
        for (project_id, raw_path) in legacy_rows {
            let clean_path = raw_path.trim().to_string();
            if clean_path.is_empty() {
                continue;
            }
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM project_repos WHERE project_id = ?1 AND local_path = ?2",
                    params![&project_id, &clean_path],
                    |r| r.get(0),
                )
                .map_err(|e| format!("檢查專案儲存庫紀錄失敗：{}", e))?;
            if exists > 0 {
                continue;
            }
            let display_name = clean_path
                .trim_end_matches(&['/', '\\'][..])
                .rsplit(&['/', '\\'][..])
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or("workspace")
                .to_string();
            conn.execute(
                "INSERT INTO project_repos (
                   id, project_id, display_name, storage_mode, local_path,
                   remote_name, remote_url, remote_history_json, default_branch,
                   created_at, updated_at
                 ) VALUES (?1, ?2, ?3, 'linked', ?4, 'origin', '', '[]', '', ?5, ?5)",
                params![next_id("repo"), &project_id, &display_name, &clean_path, now],
            )
            .map_err(|e| format!("遷移專案工作區至儲存庫失敗：{}", e))?;
        }
    }

    // 版本 6 遷移：為既有 projects 表補上 tab_prefs_json 欄位，不清除任何既有資料
    if version > 0 && version < 6 {
        let mut has_tab_prefs = false;
        let mut stmt = conn
            .prepare("PRAGMA table_info(projects)")
            .map_err(|e| format!("檢查專案資料表欄位失敗：{}", e))?;
        let col_names = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| format!("讀取專案資料表欄位失敗：{}", e))?;
        for col in col_names {
            if col.map_err(|e| format!("解析專案欄位名稱失敗：{}", e))? == "tab_prefs_json" {
                has_tab_prefs = true;
                break;
            }
        }
        drop(stmt);
        if !has_tab_prefs {
            conn.execute(
                "ALTER TABLE projects ADD COLUMN tab_prefs_json TEXT NOT NULL DEFAULT ''",
                [],
            )
            .map_err(|e| format!("遷移專案分頁設定欄位失敗：{}", e))?;
        }
    }

    // 版本 7 遷移：為既有 writing_works 表補上 style_prompt（AI 寫作風格／創作指示），不清除任何既有資料
    if version > 0 && version < 7 {
        let mut has_style_prompt = false;
        let mut stmt = conn
            .prepare("PRAGMA table_info(writing_works)")
            .map_err(|e| format!("檢查文本作品資料表欄位失敗：{}", e))?;
        let col_names = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| format!("讀取文本作品資料表欄位失敗：{}", e))?;
        for col in col_names {
            if col.map_err(|e| format!("解析文本作品欄位名稱失敗：{}", e))? == "style_prompt" {
                has_style_prompt = true;
                break;
            }
        }
        drop(stmt);
        if !has_style_prompt {
            conn.execute(
                "ALTER TABLE writing_works ADD COLUMN style_prompt TEXT NOT NULL DEFAULT ''",
                [],
            )
            .map_err(|e| format!("遷移文本作品風格欄位失敗：{}", e))?;
        }
    }

    // 版本 9 遷移：為既有 agent_conversations 表補上 folder_id 欄位，並建立索引，不清除任何既有資料
    if version > 0 && version < 9 {
        let mut has_folder_id = false;
        let mut stmt = conn
            .prepare("PRAGMA table_info(agent_conversations)")
            .map_err(|e| format!("檢查外部對話資料表欄位失敗：{}", e))?;
        let col_names = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| format!("讀取外部對話資料表欄位失敗：{}", e))?;
        for col in col_names {
            if col.map_err(|e| format!("解析外部對話欄位名稱失敗：{}", e))? == "folder_id" {
                has_folder_id = true;
                break;
            }
        }
        drop(stmt);
        if !has_folder_id {
            conn.execute(
                "ALTER TABLE agent_conversations ADD COLUMN folder_id TEXT REFERENCES agent_folders(id) ON DELETE SET NULL",
                [],
            )
            .map_err(|e| format!("遷移外部對話資料夾欄位失敗：{}", e))?;
        }
    }

    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_agent_conversations_folder
           ON agent_conversations(folder_id)",
        [],
    )
    .map_err(|e| format!("建立外部對話資料夾索引失敗：{}", e))?;

    // 版本 10 遷移：為既有 projects 表補上 is_private 欄位（預設 0），不清除任何既有資料
    if version > 0 && version < 10 {
        let mut has_is_private = false;
        let mut stmt = conn
            .prepare("PRAGMA table_info(projects)")
            .map_err(|e| format!("檢查專案資料表欄位失敗：{}", e))?;
        let col_names = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| format!("讀取專案資料表欄位失敗：{}", e))?;
        for col in col_names {
            if col.map_err(|e| format!("解析專案欄位名稱失敗：{}", e))? == "is_private" {
                has_is_private = true;
                break;
            }
        }
        drop(stmt);
        if !has_is_private {
            conn.execute(
                "ALTER TABLE projects ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0",
                [],
            )
            .map_err(|e| format!("遷移專案隱私欄位失敗：{}", e))?;
        }
    }

    // 版本 11 遷移：引入「環境」階層，現有所有專案與內容無損歸入預設 'public' 環境
    conn.execute(
        "INSERT OR IGNORE INTO environments (id, name, sort_order, created_at, updated_at)
         VALUES ('public', '公開', 0, 0, 0)",
        [],
    )
    .map_err(|e| format!("初始化預設公開環境失敗：{}", e))?;

    for table in [
        "projects",
        "chat_sessions",
        "media_items",
        "writing_works",
        "project_repos",
    ] {
        let has_col = {
            let mut stmt = conn
                .prepare(&format!("PRAGMA table_info({table})"))
                .map_err(|e| format!("檢查 {table} 欄位失敗：{}", e))?;
            stmt
                .query_map([], |r| r.get::<_, String>(1))
                .map_err(|e| format!("讀取 {table} 欄位失敗：{}", e))?
                .any(|c| matches!(c, Ok(ref name) if name == "environment_id"))
        };
        if !has_col {
            conn.execute(
                &format!(
                    "ALTER TABLE {table} ADD COLUMN environment_id TEXT NOT NULL DEFAULT 'public'"
                ),
                [],
            )
            .map_err(|e| format!("遷移 {table}.environment_id 失敗：{}", e))?;
        }
    }

    // 版本 12 遷移：為既有 writing_works 表補上 format（作品格式），既有作品都視為一般文稿
    if version > 0 && version < 12 {
        let has_format = {
            let mut stmt = conn
                .prepare("PRAGMA table_info(writing_works)")
                .map_err(|e| format!("檢查文本作品資料表欄位失敗：{}", e))?;
            stmt.query_map([], |r| r.get::<_, String>(1))
                .map_err(|e| format!("讀取文本作品資料表欄位失敗：{}", e))?
                .any(|c| matches!(c, Ok(ref name) if name == "format"))
        };
        if !has_format {
            conn.execute(
                "ALTER TABLE writing_works ADD COLUMN format TEXT NOT NULL DEFAULT 'prose'",
                [],
            )
            .map_err(|e| format!("遷移文本作品格式欄位失敗：{}", e))?;
        }
    }

    if version > 0 && version < 11 {
        conn.execute("UPDATE projects SET is_private = 0 WHERE is_private != 0", [])
            .map_err(|e| format!("重設舊版專案隱私旗標失敗：{}", e))?;
    }

    // 版本 14 遷移：回填既有單一專案歸屬至多專案關聯表，絕不清除既有資料
    if version > 0 && version < 14 {
        conn.execute_batch(
            "INSERT OR IGNORE INTO chat_session_projects (session_id, project_key, project_id, added_at)
             SELECT id, COALESCE(project_id, ''), project_id, created_at FROM chat_sessions;
             INSERT OR IGNORE INTO media_item_projects (media_id, project_key, project_id, added_at)
             SELECT id, COALESCE(project_id, ''), project_id, created_at FROM media_items;
             INSERT OR IGNORE INTO writing_work_projects (work_id, project_key, project_id, added_at)
             SELECT id, COALESCE(project_id, ''), project_id, created_at FROM writing_works;",
        )
        .map_err(|e| format!("遷移多專案關聯表失敗：{}", e))?;
    }

    // 版本 15 遷移：為 chat_sessions 補上 session_kind（chat/code）與 repo_id，讓程式開發有獨立工作階段
    if version > 0 && version < 15 {
        let existing_cols: Vec<String> = {
            let mut stmt = conn
                .prepare("PRAGMA table_info(chat_sessions)")
                .map_err(|e| format!("檢查 chat_sessions 欄位失敗：{}", e))?;
            stmt.query_map([], |r| r.get::<_, String>(1))
                .map_err(|e| format!("讀取 chat_sessions 欄位失敗：{}", e))?
                .filter_map(Result::ok)
                .collect()
        };
        if !existing_cols.iter().any(|c| c == "session_kind") {
            conn.execute(
                "ALTER TABLE chat_sessions ADD COLUMN session_kind TEXT NOT NULL DEFAULT 'chat'",
                [],
            )
            .map_err(|e| format!("遷移 chat_sessions.session_kind 失敗：{}", e))?;
        }
        if !existing_cols.iter().any(|c| c == "repo_id") {
            conn.execute(
                "ALTER TABLE chat_sessions ADD COLUMN repo_id TEXT REFERENCES project_repos(id) ON DELETE SET NULL",
                [],
            )
            .map_err(|e| format!("遷移 chat_sessions.repo_id 失敗：{}", e))?;
        }
    }

    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_projects_env
           ON projects(environment_id, created_at ASC);
         CREATE INDEX IF NOT EXISTS idx_chat_sessions_env_project
           ON chat_sessions(environment_id, project_id, pinned DESC, updated_at DESC);
         CREATE INDEX IF NOT EXISTS idx_chat_sessions_kind
           ON chat_sessions(environment_id, session_kind, pinned DESC, updated_at DESC);
         CREATE INDEX IF NOT EXISTS idx_media_items_env_project
           ON media_items(environment_id, project_id, kind, created_at DESC);
         CREATE INDEX IF NOT EXISTS idx_writing_works_env_project
           ON writing_works(environment_id, project_id, pinned DESC, updated_at DESC);
         CREATE INDEX IF NOT EXISTS idx_project_repos_env_project
           ON project_repos(environment_id, project_id, updated_at DESC);",
    )
    .map_err(|e| format!("建立環境欄位索引失敗：{}", e))?;

    conn.pragma_update(None, "user_version", SCHEMA_VERSION)
        .map_err(|e| format!("更新對話資料庫版本失敗：{}", e))
}

pub(crate) fn compact_preview(content: &str) -> String {
    let flat = content.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = flat.chars();
    let taken: String = chars.by_ref().take(80).collect();
    if chars.next().is_some() {
        format!("{}...", taken)
    } else {
        taken
    }
}

fn get_session_summary_sync(conn: &Connection, session_id: &str) -> Result<ChatSessionSummary, String> {
    let mut stmt = conn
        .prepare(
            "SELECT
               s.id,
               s.title,
               s.system_prompt,
               s.model_name,
               s.pinned,
               s.created_at,
               s.updated_at,
               (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS msg_count,
               COALESCE(
                 (SELECT m.content FROM chat_messages m
                  WHERE m.session_id = s.id AND TRIM(m.content) != ''
                  ORDER BY m.seq DESC LIMIT 1),
                 ''
               ) AS last_preview,
               s.session_kind,
               s.repo_id
             FROM chat_sessions s
             WHERE s.id = ?1",
        )
        .map_err(|e| format!("查詢對話摘要失敗：{}", e))?;

    let mut summary = stmt
        .query_row(params![session_id], map_session_summary)
        .map_err(|e| format!("讀取對話摘要失敗：{}", e))?;
    summary.project_ids =
        list_link_project_ids(conn, "chat_session_projects", "session_id", &summary.id)?;
    Ok(summary)
}

fn map_session_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<ChatSessionSummary> {
    let last_preview: String = r.get(8)?;
    let raw_kind: String = r.get(9)?;
    let repo_id: Option<String> = r.get(10)?;
    Ok(ChatSessionSummary {
        id: r.get(0)?,
        title: r.get(1)?,
        system_prompt: r.get(2)?,
        model_name: r.get(3)?,
        pinned: r.get::<_, i64>(4)? != 0,
        created_at: r.get::<_, i64>(5)?.max(0) as u64,
        updated_at: r.get::<_, i64>(6)?.max(0) as u64,
        message_count: r.get::<_, i64>(7)?.max(0) as usize,
        preview: compact_preview(&last_preview),
        project_ids: Vec::new(),
        session_kind: normalize_session_kind(Some(&raw_kind)).to_string(),
        repo_id,
    })
}

/// 只列出屬於 `environment_id` 與 `project_id` 的對話；`project_id` 為 `None` 代表該環境的「一般」。
fn list_sessions_sync(
    conn: &Connection,
    environment_id: &str,
    project_id: Option<&str>,
    query: Option<&str>,
    session_kind: Option<&str>,
) -> Result<Vec<ChatSessionSummary>, String> {
    let pattern = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|q| format!("%{}%", q.to_lowercase()));
    let kind_filter = session_kind
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|k| normalize_session_kind(Some(k)));
    let key = project_key(project_id);

    let mut stmt = conn
        .prepare(
            "SELECT
               s.id,
               s.title,
               s.system_prompt,
               s.model_name,
               s.pinned,
               s.created_at,
               s.updated_at,
               (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS msg_count,
               COALESCE(
                 (SELECT m.content FROM chat_messages m
                  WHERE m.session_id = s.id AND TRIM(m.content) != ''
                  ORDER BY m.seq DESC LIMIT 1),
                 ''
               ) AS last_preview,
               s.session_kind,
               s.repo_id
             FROM chat_sessions s
             INNER JOIN chat_session_projects p ON p.session_id = s.id
             WHERE s.environment_id = ?1
               AND p.project_key = ?2
               AND (?3 IS NULL OR s.session_kind = ?3)
               AND (
                 ?4 IS NULL
                 OR LOWER(s.title) LIKE ?4
                 OR LOWER(s.system_prompt) LIKE ?4
                 OR EXISTS (
                   SELECT 1 FROM chat_messages m
                   WHERE m.session_id = s.id AND LOWER(m.content) LIKE ?4
                 )
               )
             ORDER BY s.pinned DESC, s.updated_at DESC",
        )
        .map_err(|e| format!("查詢對話列表失敗：{}", e))?;

    let rows = stmt
        .query_map(
            params![environment_id, key, kind_filter, pattern],
            map_session_summary,
        )
        .map_err(|e| format!("讀取對話列表失敗：{}", e))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| format!("解析對話摘要失敗：{}", e))?);
    }
    for s in &mut out {
        s.project_ids = list_link_project_ids(conn, "chat_session_projects", "session_id", &s.id)?;
    }
    Ok(out)
}

fn parse_optional_json(raw: Option<String>) -> Option<serde_json::Value> {
    raw.and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
}

fn get_session_sync(conn: &Connection, session_id: &str) -> Result<ChatSessionDetail, String> {
    #[allow(clippy::type_complexity)]
    let header: Option<(String, String, String, String, i64, i64, i64, String, Option<String>)> =
        conn.query_row(
            "SELECT id, title, system_prompt, model_name, pinned, created_at, updated_at, session_kind, repo_id
             FROM chat_sessions WHERE id = ?1",
            params![session_id],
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
                ))
            },
        )
        .optional()
        .map_err(|e| format!("讀取對話會話失敗：{}", e))?;

    let (id, title, system_prompt, model_name, pinned, created_at, updated_at, session_kind, repo_id) =
        header.ok_or_else(|| format!("找不到對話會話：{}", session_id))?;

    let mut stmt = conn
        .prepare(
            "SELECT id, role, content, reasoning, reasoning_duration_ms,
                    images_json, attachments_json, metrics_json,
                    rag_meta_json, web_meta_json, tool_traces_json,
                    is_error, exclude_from_context, timestamp
             FROM chat_messages
             WHERE session_id = ?1
             ORDER BY seq ASC",
        )
        .map_err(|e| format!("讀取對話訊息失敗：{}", e))?;

    let rows = stmt
        .query_map(params![session_id], |r| {
            let rag_raw: Option<String> = r.get(8)?;
            let web_raw: Option<String> = r.get(9)?;
            let rag_meta = rag_raw
                .and_then(|s| serde_json::from_str::<RagMetaStored>(&s).ok())
                .unwrap_or_default();
            let web_meta = web_raw
                .and_then(|s| serde_json::from_str::<WebMetaStored>(&s).ok())
                .unwrap_or_default();
            let tool_traces = parse_optional_json(r.get(10)?);
            let is_error = r.get::<_, i64>(11)? != 0;
            let exclude = r.get::<_, i64>(12)? != 0;

            Ok(StoredChatMessage {
                id: r.get(0)?,
                role: r.get(1)?,
                content: r.get(2)?,
                reasoning: r.get(3)?,
                reasoning_duration_ms: r.get::<_, Option<i64>>(4)?.map(|v| v.max(0) as u64),
                images: parse_optional_json(r.get(5)?),
                attachments: parse_optional_json(r.get(6)?),
                metrics: parse_optional_json(r.get(7)?),
                rag_hits: rag_meta.hits,
                rag_warning: rag_meta.warning,
                rag_elapsed_ms: rag_meta.elapsed_ms,
                web_hits: web_meta.hits,
                web_provider_used: web_meta.provider_used,
                web_warning: web_meta.warning,
                web_elapsed_ms: web_meta.elapsed_ms,
                tool_traces,
                is_error: is_error.then_some(true),
                exclude_from_context: exclude.then_some(true),
                timestamp: r.get::<_, i64>(13)?.max(0) as u64,
            })
        })
        .map_err(|e| format!("查詢對話訊息失敗：{}", e))?;

    let mut messages = Vec::new();
    for r in rows {
        messages.push(r.map_err(|e| format!("解析訊息資料失敗：{}", e))?);
    }

    Ok(ChatSessionDetail {
        id,
        title,
        system_prompt,
        model_name,
        pinned: pinned != 0,
        session_kind: normalize_session_kind(Some(&session_kind)).to_string(),
        repo_id,
        created_at: created_at.max(0) as u64,
        updated_at: updated_at.max(0) as u64,
        messages,
    })
}

pub(crate) fn save_messages_sync(
    conn: &mut Connection,
    session_id: &str,
    messages: &[StoredChatMessage],
    title_override: Option<&str>,
    model_name: Option<&str>,
) -> Result<ChatSessionSummary, String> {
    let existing: Option<(String, String)> = conn
        .query_row(
            "SELECT title, model_name FROM chat_sessions WHERE id = ?1",
            params![session_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| format!("查詢對話會話失敗：{}", e))?;

    let (cur_title, cur_model) =
        existing.ok_or_else(|| format!("找不到對話會話：{}", session_id))?;

    let next_title = title_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&cur_title)
        .to_string();
    let next_model = model_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&cur_model)
        .to_string();
    let now = now_unix_millis();

    let tx = conn
        .transaction()
        .map_err(|e| format!("開啟交易失敗：{}", e))?;

    tx.execute(
        "DELETE FROM chat_messages WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(|e| format!("清除舊訊息失敗：{}", e))?;

    let filtered: Vec<&StoredChatMessage> = messages.iter().filter(|m| m.id != "welcome").collect();

    for (seq, msg) in filtered.iter().enumerate() {
        let images_json = msg
            .images
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok());
        let attachments_json = msg
            .attachments
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok());
        let metrics_json = msg
            .metrics
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok());

        let has_rag =
            msg.rag_hits.is_some() || msg.rag_warning.is_some() || msg.rag_elapsed_ms.is_some();
        let rag_meta_json = if has_rag {
            serde_json::to_string(&RagMetaStored {
                hits: msg.rag_hits.clone(),
                warning: msg.rag_warning.clone(),
                elapsed_ms: msg.rag_elapsed_ms,
            })
            .ok()
        } else {
            None
        };

        let has_web = msg.web_hits.is_some()
            || msg.web_provider_used.is_some()
            || msg.web_warning.is_some()
            || msg.web_elapsed_ms.is_some();
        let web_meta_json = if has_web {
            serde_json::to_string(&WebMetaStored {
                hits: msg.web_hits.clone(),
                provider_used: msg.web_provider_used.clone(),
                warning: msg.web_warning.clone(),
                elapsed_ms: msg.web_elapsed_ms,
            })
            .ok()
        } else {
            None
        };

        let tool_traces_json = msg
            .tool_traces
            .as_ref()
            .and_then(|v| serde_json::to_string(v).ok());

        tx.execute(
            "INSERT INTO chat_messages (
               id, session_id, seq, role, content, reasoning, reasoning_duration_ms,
               images_json, attachments_json, metrics_json, rag_meta_json, web_meta_json,
               tool_traces_json, is_error, exclude_from_context, timestamp
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
            params![
                msg.id,
                session_id,
                seq as i64,
                msg.role,
                msg.content,
                msg.reasoning,
                msg.reasoning_duration_ms.map(|v| v as i64),
                images_json,
                attachments_json,
                metrics_json,
                rag_meta_json,
                web_meta_json,
                tool_traces_json,
                i64::from(msg.is_error.unwrap_or(false)),
                i64::from(msg.exclude_from_context.unwrap_or(false)),
                msg.timestamp as i64,
            ],
        )
        .map_err(|e| format!("寫入對話訊息失敗：{}", e))?;
    }

    tx.execute(
        "UPDATE chat_sessions SET title = ?1, model_name = ?2, updated_at = ?3 WHERE id = ?4",
        params![next_title, next_model, now as i64, session_id],
    )
    .map_err(|e| format!("更新對話時間失敗：{}", e))?;

    tx.commit()
        .map_err(|e| format!("提交對話儲存交易失敗：{}", e))?;

    get_session_summary_sync(conn, session_id)
}

/// 將 UNIX 毫秒時間戳格式化為 `YYYY-MM-DD HH:MM:SS UTC`。
pub(crate) fn format_unix_ms_utc(ms: u64) -> String {
    let total_secs = (ms / 1000) as i64;
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant civil_from_days
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02} UTC",
        year, m, d, hour, minute, second
    )
}

pub fn sanitize_export_filename(title: &str, ext: &str) -> String {
    let invalid = ['<', '>', ':', '"', '/', '\\', '|', '?', '*'];
    let cleaned: String = title
        .trim()
        .chars()
        .filter(|c| !c.is_control() && !invalid.contains(c))
        .take(60)
        .collect();
    let stem = cleaned.trim().trim_matches('.');
    let final_stem = if stem.is_empty() { "chat-export" } else { stem };
    format!("{}.{}", final_stem, ext.trim_start_matches('.'))
}

pub fn format_session_markdown(session: &ChatSessionDetail) -> String {
    let mut out = String::new();
    out.push_str(&format!("# {}\n\n", session.title));
    if !session.model_name.trim().is_empty() {
        out.push_str(&format!("- 模型：{}\n", session.model_name.trim()));
    }
    out.push_str(&format!(
        "- 更新時間：{}\n\n",
        format_unix_ms_utc(session.updated_at)
    ));

    if !session.system_prompt.trim().is_empty() {
        out.push_str("## System Prompt\n\n");
        out.push_str(session.system_prompt.trim());
        out.push_str("\n\n---\n\n");
    }

    for msg in &session.messages {
        let role_label = match msg.role.as_str() {
            "user" => "使用者",
            "assistant" => "助理",
            "system" => "系統",
            other => other,
        };
        out.push_str(&format!(
            "### {} ({})\n\n",
            role_label,
            format_unix_ms_utc(msg.timestamp)
        ));

        if let Some(serde_json::Value::Array(atts)) = &msg.attachments && !atts.is_empty() {
            for att in atts {
                let name = att.get("name").and_then(|v| v.as_str()).unwrap_or("attachment");
                let size = att.get("size").and_then(|v| v.as_u64()).unwrap_or(0);
                out.push_str(&format!("- 附件：`{}` ({} bytes)\n", name, size));
            }
            out.push('\n');
        }

        if let Some(reasoning) = &msg.reasoning && !reasoning.trim().is_empty() {
            let duration_suffix = msg
                .reasoning_duration_ms
                .map(|ms| format!(" ({:.1}s)", ms as f64 / 1000.0))
                .unwrap_or_default();
            out.push_str(&format!(
                "<details>\n<summary>思考過程{}</summary>\n\n{}\n\n</details>\n\n",
                duration_suffix,
                reasoning.trim()
            ));
        }

        if !msg.content.trim().is_empty() {
            out.push_str(msg.content.trim());
            out.push_str("\n\n");
        }
    }

    out
}

pub fn format_session_json(session: &ChatSessionDetail) -> Result<String, String> {
    serde_json::to_string_pretty(session).map_err(|e| format!("序列化對話 JSON 失敗：{}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_db_path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gufo_chat_store_test_{}_{}",
            name,
            now_unix_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("chat.db")
    }

    fn make_msg(id: &str, role: &str, content: &str, ts: u64) -> StoredChatMessage {
        StoredChatMessage {
            id: id.to_string(),
            role: role.to_string(),
            content: content.to_string(),
            reasoning: None,
            reasoning_duration_ms: None,
            images: None,
            attachments: None,
            timestamp: ts,
            exclude_from_context: None,
            is_error: None,
            metrics: None,
            rag_hits: None,
            rag_warning: None,
            rag_elapsed_ms: None,
            web_hits: None,
            web_provider_used: None,
            web_warning: None,
            web_elapsed_ms: None,
            tool_traces: None,
        }
    }

    #[tokio::test]
    async fn test_session_crud_search_pin_and_reopen_persistence() {
        let db_path = temp_db_path("crud");
        let dir = db_path.parent().unwrap().to_path_buf();

        let store = ChatStore::with_db_path(db_path.clone());
        let s1 = store
            .create_session("public".into(), None, Some("Rust 效能除錯".into()), Some("你是一位專家".into()), Some("qwen3.8".into()))
            .await
            .unwrap();
        let s2 = store
            .create_session("public".into(), None, Some("日常筆記".into()), None, None)
            .await
            .unwrap();

        let mut asst = make_msg("m2", "assistant", "請檢查 tokio::spawn_blocking 用法。", 2000);
        asst.reasoning = Some("先思考阻斷執行緒的問題".into());
        asst.reasoning_duration_ms = Some(3450);
        asst.attachments = Some(serde_json::json!([{
            "id": "a1",
            "name": "main.rs",
            "mimeType": "text/plain",
            "size": 128,
            "content": "fn main() {}"
        }]));

        let welcome = make_msg("welcome", "assistant", "ignored welcome", 500);
        let user = make_msg("m1", "user", "為什麼事件迴圈卡住了？", 1000);

        store
            .save_messages(s1.id.clone(), vec![welcome, user, asst], None, None)
            .await
            .unwrap();

        // 釘選 s2，排序應把 s2 排在最前
        store
            .update_session(s2.id.clone(), Some("釘選對話".into()), None, Some(true))
            .await
            .unwrap();

        let all = store.list_sessions("public".into(), None, None).await.unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, s2.id);
        assert!(all[0].pinned);
        assert_eq!(all[1].message_count, 2); // welcome 被過濾

        // 搜尋訊息內文
        let matched = store.list_sessions("public".into(), None, Some("spawn_blocking".into())).await.unwrap();
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].id, s1.id);

        // 模擬重新啟動後以全新 ChatStore 實例開啟同一 SQLite
        drop(store);
        let reopened = ChatStore::with_db_path(db_path);
        let detail = reopened.get_session(s1.id.clone()).await.unwrap();
        assert_eq!(detail.title, "Rust 效能除錯");
        assert_eq!(detail.system_prompt, "你是一位專家");
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[1].reasoning_duration_ms, Some(3450));
        assert!(detail.messages[1].attachments.is_some());

        // 刪除 s1，應級聯清除訊息
        reopened.delete_session(s1.id.clone()).await.unwrap();
        assert!(reopened.get_session(s1.id).await.is_err());

        drop(reopened);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_prompt_templates_crud() {
        let db_path = temp_db_path("tpl");
        let dir = db_path.parent().unwrap().to_path_buf();
        let store = ChatStore::with_db_path(db_path);

        assert!(store
            .upsert_prompt_template(None, "".into(), "".into(), "hi".into())
            .await
            .is_err());

        let created = store
            .upsert_prompt_template(
                None,
                "程式碼審查".into(),
                "嚴格檢查".into(),
                "請檢查安全性與邊界條件".into(),
            )
            .await
            .unwrap();

        let list = store.list_prompt_templates().await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "程式碼審查");

        let updated = store
            .upsert_prompt_template(
                Some(created.id.clone()),
                "程式碼審查 v2".into(),
                "嚴格檢查".into(),
                "更新後的審查指示".into(),
            )
            .await
            .unwrap();
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.name, "程式碼審查 v2");

        store.delete_prompt_template(created.id).await.unwrap();
        assert!(store.list_prompt_templates().await.unwrap().is_empty());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn test_export_formatting_and_filename_sanitization() {
        let mut msg = make_msg("m1", "assistant", "這是結果。", 1_700_000_000_000);
        msg.reasoning = Some("步驟 A -> 步驟 B".into());
        msg.reasoning_duration_ms = Some(2100);
        msg.attachments = Some(serde_json::json!([
            {"name": "spec.md", "size": 42}
        ]));

        let detail = ChatSessionDetail {
            id: "s1".into(),
            title: "架構:設計/討論?".into(),
            system_prompt: "用繁體中文回答。".into(),
            model_name: "qwen3.8-flash".into(),
            pinned: false,
            session_kind: default_session_kind(),
            repo_id: None,
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_000_000,
            messages: vec![msg],
        };

        let md = format_session_markdown(&detail);
        assert!(md.contains("# 架構:設計/討論?"));
        assert!(md.contains("## System Prompt"));
        assert!(md.contains("<summary>思考過程 (2.1s)</summary>"));
        assert!(md.contains("- 附件：`spec.md` (42 bytes)"));
        assert!(md.contains("這是結果。"));

        let json_str = format_session_json(&detail).unwrap();
        assert!(json_str.contains("\"systemPrompt\": \"用繁體中文回答。\""));

        assert_eq!(
            sanitize_export_filename("架構:設計/討論?", "md"),
            "架構設計討論.md"
        );
        assert_eq!(sanitize_export_filename("///", "json"), "chat-export.json");
    }

    #[tokio::test]
    async fn test_tool_traces_roundtrip() {
        let db_path = temp_db_path("traces");
        let dir = db_path.parent().unwrap().to_path_buf();
        let store = ChatStore::with_db_path(db_path);
        let session = store
            .create_session("public".into(), None, Some("Tool Test".into()), None, None)
            .await
            .unwrap();
        let mut msg = make_msg("m1", "assistant", "已查詢時間", 1_700_000_000_001);
        msg.tool_traces = Some(serde_json::json!([{
            "id": "call_1",
            "name": "get_current_time",
            "source": "builtin",
            "argumentsJson": "{}",
            "result": "2026-12-19",
            "status": "completed",
            "elapsedMs": 1
        }]));
        store.save_messages(session.id.clone(), vec![msg], None, None).await.unwrap();
        let loaded = store.get_session(session.id).await.unwrap();
        assert_eq!(loaded.messages.len(), 1);
        assert_eq!(
            loaded.messages[0].tool_traces.as_ref().unwrap()[0]["name"],
            "get_current_time"
        );

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_pre_project_database_drops_chats_but_keeps_templates() {
        let db_path = temp_db_path("legacy");
        let dir = db_path.parent().unwrap().to_path_buf();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE chat_sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL);
                 CREATE TABLE chat_messages (
                   id TEXT NOT NULL,
                   session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE
                 );
                 CREATE TABLE prompt_templates (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   description TEXT NOT NULL DEFAULT '',
                   content TEXT NOT NULL,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 INSERT INTO chat_sessions VALUES ('old', '舊對話');
                 INSERT INTO chat_messages VALUES ('m1', 'old');
                 INSERT INTO prompt_templates VALUES ('t1', '範本', '', '內容', 1, 1);",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path.clone());
        assert!(store.list_sessions("public".into(), None, None).await.unwrap().is_empty());
        assert_eq!(store.list_prompt_templates().await.unwrap().len(), 1);
        store
            .create_session("public".into(), None, Some("新對話".into()), None, None)
            .await
            .unwrap();

        // 升級後再次開啟不可再清除
        drop(store);
        let reopened = ChatStore::with_db_path(db_path);
        assert_eq!(reopened.list_sessions("public".into(), None, None).await.unwrap().len(), 1);

        drop(reopened);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_migrate_v2_to_v3_preserves_data_and_adds_workspace_path() {
        let db_path = temp_db_path("migrate_v2_v3");
        let dir = db_path.parent().unwrap().to_path_buf();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   instructions TEXT NOT NULL DEFAULT '',
                   incognito_default INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE chat_sessions (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   title TEXT NOT NULL,
                   system_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 INSERT INTO projects VALUES ('p1', '既有專案', '說明', 0, 100, 100);
                 INSERT INTO chat_sessions VALUES ('s1', 'p1', '既有對話', '', '', 0, 100, 100);
                 PRAGMA user_version = 2;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let projects = store.list_projects("public".into()).await.unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].id, "p1");
        assert_eq!(projects[0].name, "既有專案");
        assert_eq!(projects[0].workspace_path, "");

        let sessions = store.list_sessions("public".into(), Some("p1".into()), None).await.unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].title, "既有對話");

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_migrate_v4_to_v5_preserves_data_and_adds_writing_tables() {
        let db_path = temp_db_path("migrate_v4_v5");
        let dir = db_path.parent().unwrap().to_path_buf();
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
                 CREATE TABLE chat_sessions (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   title TEXT NOT NULL,
                   system_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE project_repos (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   display_name TEXT NOT NULL,
                   storage_mode TEXT NOT NULL,
                   local_path TEXT NOT NULL,
                   remote_name TEXT NOT NULL DEFAULT 'origin',
                   remote_url TEXT NOT NULL DEFAULT '',
                   remote_history_json TEXT NOT NULL DEFAULT '[]',
                   default_branch TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 INSERT INTO projects VALUES ('p1', '創作專案', '保持連貫', 0, '', 100, 100);
                 INSERT INTO chat_sessions VALUES ('s1', 'p1', '既有對話', '', '', 0, 100, 100);
                 INSERT INTO project_repos VALUES ('r1', 'p1', 'demo-repo', 'linked', 'D:\\Code\\Demo', 'origin', '', '[]', 'main', 100, 100);
                 PRAGMA user_version = 4;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        assert_eq!(store.list_projects("public".into()).await.unwrap().len(), 1);
        assert_eq!(store.list_sessions("public".into(), Some("p1".into()), None).await.unwrap().len(), 1);
        assert_eq!(store.list_repos("public".into(), Some("p1".into())).await.unwrap().len(), 1);
        assert!(store.list_writing_works("public".into(), Some("p1".into()), None).await.unwrap().is_empty());

        let created = store
            .create_writing_work(
                "public".into(),
                crate::writing_store::WritingWorkInput {
                    project_id: Some("p1".into()),
                    title: "遷移後作品".into(),
                    kind: crate::writing_store::WritingWorkKind::Book,
                    format: Default::default(),
                    summary: String::new(),
                    style_prompt: String::new(),
                    tags: vec![],
                    status: crate::writing_store::WritingStatus::Draft,
                    initial_content: Some("第一章內容".into()),
                },
            )
            .await
            .unwrap();
        assert_eq!(created.work.title, "遷移後作品");
        assert_eq!(store.list_writing_works("public".into(), Some("p1".into()), None).await.unwrap().len(), 1);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_migrate_v5_to_v6_preserves_data_and_adds_tab_prefs() {
        let db_path = temp_db_path("migrate_v5_v6");
        let dir = db_path.parent().unwrap().to_path_buf();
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
                 CREATE TABLE chat_sessions (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   title TEXT NOT NULL,
                   system_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 INSERT INTO projects VALUES ('p1', '小說專案', '繁體中文', 0, '', 100, 100);
                 INSERT INTO chat_sessions VALUES ('s1', 'p1', '既有對話', '', '', 0, 100, 100);
                 PRAGMA user_version = 5;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let projects = store.list_projects("public".into()).await.unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].name, "小說專案");
        assert_eq!(projects[0].tab_prefs, None);
        assert_eq!(store.list_sessions("public".into(), Some("p1".into()), None).await.unwrap().len(), 1);
        assert_eq!(store.get_general_tab_prefs("public".into()).await.unwrap(), None);

        let prefs = crate::projects::ProjectTabPrefs {
            order: vec!["writing".into(), "chat".into()],
            hidden: vec!["project".into(), "music".into()],
        };
        let saved = store
            .set_project_tab_prefs("public".into(), Some("p1".into()), Some(prefs.clone()))
            .await
            .unwrap()
            .unwrap();
        assert!(saved.hidden.contains(&"project".to_string()));
        assert_eq!(saved.order[0], "writing");
        assert_eq!(store.list_projects("public".into()).await.unwrap()[0].tab_prefs, Some(saved.clone()));

        let gen_saved = store
            .set_project_tab_prefs("public".into(), None, Some(prefs))
            .await
            .unwrap();
        assert_eq!(store.get_general_tab_prefs("public".into()).await.unwrap(), gen_saved);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_migrate_v6_to_v7_preserves_data_and_adds_style_prompt() {
        let db_path = temp_db_path("migrate_v6_v7");
        let dir = db_path.parent().unwrap().to_path_buf();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   instructions TEXT NOT NULL DEFAULT '',
                   incognito_default INTEGER NOT NULL DEFAULT 0,
                   workspace_path TEXT NOT NULL DEFAULT '',
                   tab_prefs_json TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE writing_works (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   title TEXT NOT NULL,
                   kind TEXT NOT NULL DEFAULT 'book',
                   summary TEXT NOT NULL DEFAULT '',
                   tags_json TEXT NOT NULL DEFAULT '[]',
                   status TEXT NOT NULL DEFAULT 'draft',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE writing_chapters (
                   id TEXT PRIMARY KEY,
                   work_id TEXT NOT NULL REFERENCES writing_works(id) ON DELETE CASCADE,
                   title TEXT NOT NULL,
                   content TEXT NOT NULL DEFAULT '',
                   synopsis TEXT NOT NULL DEFAULT '',
                   status TEXT NOT NULL DEFAULT 'draft',
                   seq INTEGER NOT NULL,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 INSERT INTO writing_works VALUES ('w1', NULL, '既有長篇', 'book', '簡介', '[]', 'draft', 0, 100, 100);
                 INSERT INTO writing_chapters VALUES ('c1', 'w1', '第一章', '正文', '', 'draft', 0, 100, 100);
                 PRAGMA user_version = 6;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let list = store.list_writing_works("public".into(), None, None).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].title, "既有長篇");
        assert_eq!(list[0].style_prompt, "");

        let updated = store
            .update_writing_work(
                "w1".into(),
                crate::writing_store::WritingWorkUpdateInput {
                    style_prompt: Some("第三人稱限知視角，節奏明快。".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(updated.style_prompt, "第三人稱限知視角，節奏明快。");

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_schema_v9_to_v10_adds_is_private_without_data_loss() {
        let db_path = temp_db_path("migrate_v9_v10");
        let dir = db_path.parent().unwrap().to_path_buf();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   instructions TEXT NOT NULL DEFAULT '',
                   incognito_default INTEGER NOT NULL DEFAULT 0,
                   workspace_path TEXT NOT NULL DEFAULT '',
                   tab_prefs_json TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 INSERT INTO projects VALUES ('p1', '既有專案', '指示', 0, '', '', 100, 100);
                 PRAGMA user_version = 9;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path.clone());
        let projects = store.list_projects("public".into()).await.unwrap();
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].id, "p1");
        assert_eq!(projects[0].name, "既有專案");
        assert_eq!(projects[0].environment_id, "public");

        let version: i64 = store
            .run_db(|conn| {
                conn.query_row("PRAGMA user_version", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_schema_v10_to_v11_migrates_all_projects_to_public_without_data_loss() {
        let db_path = temp_db_path("migrate_v10_v11");
        let dir = db_path.parent().unwrap().to_path_buf();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY,
                   name TEXT NOT NULL,
                   instructions TEXT NOT NULL DEFAULT '',
                   incognito_default INTEGER NOT NULL DEFAULT 0,
                   workspace_path TEXT NOT NULL DEFAULT '',
                   tab_prefs_json TEXT NOT NULL DEFAULT '',
                   is_private INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE chat_sessions (
                   id TEXT PRIMARY KEY,
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   title TEXT NOT NULL,
                   system_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 INSERT INTO projects VALUES ('p_pub', '公開專案', '', 0, '', '', 0, 100, 100);
                 INSERT INTO projects VALUES ('p_priv', '舊隱私專案', '秘密指示', 1, '', '', 1, 101, 101);
                 INSERT INTO chat_sessions VALUES ('s_priv', 'p_priv', '舊秘密對話', '', '', 0, 102, 102);
                 PRAGMA user_version = 10;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let envs = store.list_environments().await.unwrap();
        assert_eq!(envs.len(), 1);
        assert_eq!(envs[0].0.id, "public");
        assert_eq!(envs[0].0.name, "公開");

        let projects = store.list_projects("public".into()).await.unwrap();
        assert_eq!(projects.len(), 2);
        assert!(projects.iter().all(|p| p.environment_id == "public"));
        let priv_proj = projects.iter().find(|p| p.id == "p_priv").unwrap();
        assert_eq!(priv_proj.name, "舊隱私專案");
        assert_eq!(priv_proj.instructions, "秘密指示");
        assert!(priv_proj.incognito_default);

        let sessions = store
            .list_sessions("public".into(), Some("p_priv".into()), None)
            .await
            .unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "s_priv");

        let is_private_val: i64 = store
            .run_db(|conn| {
                conn.query_row(
                    "SELECT is_private FROM projects WHERE id = 'p_priv'",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(is_private_val, 0);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_schema_v11_to_v12_adds_work_format_without_data_loss() {
        let db_path = temp_db_path("migrate_v11_v12");
        let dir = db_path.parent().unwrap().to_path_buf();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE writing_works (
                   id TEXT PRIMARY KEY,
                   project_id TEXT,
                   title TEXT NOT NULL,
                   kind TEXT NOT NULL DEFAULT 'book',
                   summary TEXT NOT NULL DEFAULT '',
                   style_prompt TEXT NOT NULL DEFAULT '',
                   tags_json TEXT NOT NULL DEFAULT '[]',
                   status TEXT NOT NULL DEFAULT 'draft',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL,
                   environment_id TEXT NOT NULL DEFAULT 'public'
                 );
                 INSERT INTO writing_works VALUES ('w1', NULL, '既有作品', 'book', '簡介', '第一人稱', '[]', 'draft', 1, 100, 200, 'public');
                 PRAGMA user_version = 11;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let works = store.list_writing_works("public".into(), None, None).await.unwrap();
        assert_eq!(works.len(), 1);
        assert_eq!(works[0].title, "既有作品");
        assert_eq!(works[0].style_prompt, "第一人稱");
        assert!(works[0].pinned);
        assert_eq!(works[0].updated_at, 200);
        assert_eq!(works[0].format, crate::writing_store::WritingWorkFormat::Prose);

        let version: i64 = store
            .run_db(|conn| {
                conn.query_row("PRAGMA user_version", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_schema_v12_to_v13_adds_shared_lore_without_data_loss() {
        use crate::writing_store::{
            LoreCategory, WritingFullLoreInput, WritingFullWorkInput, WritingStatus,
            WritingWorkFormat, WritingWorkKind,
        };
        let db_path = temp_db_path("migrate_v12_v13");
        let dir = db_path.parent().unwrap().to_path_buf();
        let store = ChatStore::with_db_path(db_path.clone());
        let work = store
            .save_full_writing_work(
                "public".into(),
                WritingFullWorkInput {
                    project_id: None,
                    title: "馬超傳".into(),
                    kind: WritingWorkKind::Book,
                    format: WritingWorkFormat::GameScript,
                    summary: String::new(),
                    style_prompt: String::new(),
                    tags: vec![],
                    status: WritingStatus::Draft,
                    pinned: false,
                    chapters: vec![],
                    lore: vec![WritingFullLoreInput {
                        category: LoreCategory::Character,
                        title: "馬超".into(),
                        aliases: "孟起".into(),
                        content: "西涼".into(),
                    }],
                },
            )
            .await
            .unwrap();
        // 還原成版本 12：沒有共用設定集資料表
        store
            .run_db(|conn| {
                conn.execute_batch(
                    "DROP TABLE writing_shared_lore_entries; PRAGMA user_version = 12;",
                )
                .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        drop(store);

        let store = ChatStore::with_db_path(db_path);
        assert_eq!(store.get_writing_work(work.work.id.clone()).await.unwrap(), work);
        assert!(store.list_writing_shared_lore("public".into(), None).await.unwrap().is_empty());
        let shared = store.share_writing_lore(work.lore[0].id.clone()).await.unwrap();
        assert_eq!(shared.title, "馬超");

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_copy_session_duplicates_messages_independently() {
        let db_path = temp_db_path("copy_session");
        let dir = db_path.parent().unwrap().to_path_buf();
        let store = ChatStore::with_db_path(db_path);
        let p1 = store
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "P1".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;
        let p2 = store
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "P2".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;

        let orig = store
            .create_session("public".into(), Some(p1.clone()), Some("原對話".into()), Some("系統提示".into()), Some("qwen".into()))
            .await
            .unwrap();
        store
            .update_session(orig.id.clone(), None, None, Some(true))
            .await
            .unwrap();
        let msgs = vec![
            StoredChatMessage {
                id: "m1".into(),
                role: "user".into(),
                content: "你好".into(),
                reasoning: None,
                reasoning_duration_ms: None,
                images: None,
                attachments: Some(serde_json::json!([{"name": "a.txt"}])),
                timestamp: 100,
                exclude_from_context: None,
                is_error: None,
                metrics: None,
                rag_hits: None,
                rag_warning: None,
                rag_elapsed_ms: None,
                web_hits: None,
                web_provider_used: None,
                web_warning: None,
                web_elapsed_ms: None,
                tool_traces: None,
            },
            StoredChatMessage {
                id: "m2".into(),
                role: "assistant".into(),
                content: "嗨！".into(),
                reasoning: Some("思考內容".into()),
                reasoning_duration_ms: Some(120),
                images: None,
                attachments: None,
                timestamp: 101,
                exclude_from_context: None,
                is_error: None,
                metrics: None,
                rag_hits: None,
                rag_warning: None,
                rag_elapsed_ms: None,
                web_hits: None,
                web_provider_used: None,
                web_warning: None,
                web_elapsed_ms: None,
                tool_traces: Some(serde_json::json!([{"name": "calc"}])),
            },
        ];
        store
            .save_messages(orig.id.clone(), msgs, None, None)
            .await
            .unwrap();

        let copied = store
            .copy_session(orig.id.clone(), Some(p2.clone()))
            .await
            .unwrap();
        assert_ne!(copied.id, orig.id);
        assert_eq!(copied.title, "原對話");
        assert_eq!(copied.system_prompt, "系統提示");
        assert_eq!(copied.model_name, "qwen");
        assert!(!copied.pinned);
        assert_eq!(copied.message_count, 2);

        // 刪除原對話不影響副本與訊息內容
        store.delete_session(orig.id).await.unwrap();
        assert!(store.list_sessions("public".into(), Some(p1), None).await.unwrap().is_empty());
        let detail = store.get_session(copied.id).await.unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert!(detail.messages[0].attachments.is_some());
        assert_eq!(detail.messages[1].reasoning.as_deref(), Some("思考內容"));
        assert!(detail.messages[1].tool_traces.is_some());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_shared_sessions_across_projects_and_v13_migration() {
        let db_path = temp_db_path("shared_sessions");
        let dir = db_path.parent().unwrap().to_path_buf();
        let store = ChatStore::with_db_path(db_path.clone());
        let p1 = store
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "P1".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;
        let p2 = store
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "P2".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;
        let p3 = store
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "P3".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;

        let s = store
            .create_session("public".into(), Some(p1.clone()), Some("共用對話".into()), None, None)
            .await
            .unwrap();

        // 加入 P2 與一般（None），確認只有 1 筆實體對話紀錄
        let members = store
            .set_session_projects(s.id.clone(), vec![Some(p1.clone()), Some(p2.clone()), None])
            .await
            .unwrap();
        assert_eq!(members.len(), 3);
        let row_count: i64 = store
            .run_db(|conn| {
                conn.query_row("SELECT COUNT(*) FROM chat_sessions", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(row_count, 1);

        // 編輯標題後，三個專案都看到同一個更新後的實體
        store
            .update_session(s.id.clone(), Some("共用對話（已改）".into()), None, None)
            .await
            .unwrap();
        assert_eq!(
            store.list_sessions("public".into(), Some(p2.clone()), None).await.unwrap()[0].title,
            "共用對話（已改）"
        );
        assert_eq!(
            store.list_sessions("public".into(), None, None).await.unwrap()[0].title,
            "共用對話（已改）"
        );

        // move_session_from 只移動指定來源專案，保留其他專案關聯
        store
            .move_session_from(s.id.clone(), Some(p1.clone()), Some(p3.clone()))
            .await
            .unwrap();
        assert!(store.list_sessions("public".into(), Some(p1.clone()), None).await.unwrap().is_empty());
        assert_eq!(store.list_sessions("public".into(), Some(p2.clone()), None).await.unwrap().len(), 1);
        assert_eq!(store.list_sessions("public".into(), Some(p3.clone()), None).await.unwrap().len(), 1);
        assert_eq!(store.list_sessions("public".into(), None, None).await.unwrap().len(), 1);

        // 逐一解除，最後一個專案必須拒絕移除
        store.remove_session_from_project(s.id.clone(), Some(p2)).await.unwrap();
        store.remove_session_from_project(s.id.clone(), None).await.unwrap();
        assert!(store.remove_session_from_project(s.id.clone(), Some(p3.clone())).await.is_err());
        assert!(store.set_session_projects(s.id.clone(), vec![]).await.is_err());

        // 模擬 v13 舊庫升級至 v14，確認無損回填關聯表
        drop(store);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "DELETE FROM chat_session_projects;
                 DELETE FROM media_item_projects;
                 DELETE FROM writing_work_projects;
                 PRAGMA user_version = 13;",
            )
            .unwrap();
        }
        let upgraded = ChatStore::with_db_path(db_path);
        let list_p3 = upgraded
            .list_sessions("public".into(), Some(p3), None)
            .await
            .unwrap();
        assert_eq!(list_p3.len(), 1);
        assert_eq!(list_p3[0].id, s.id);

        drop(upgraded);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_session_kind_isolation_repo_binding_and_v14_migration() {
        let db_path = temp_db_path("session_kind_v15");
        let dir = db_path.parent().unwrap().to_path_buf();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY,
                   environment_id TEXT NOT NULL DEFAULT 'public',
                   name TEXT NOT NULL,
                   instructions TEXT NOT NULL DEFAULT '',
                   incognito_default INTEGER NOT NULL DEFAULT 0,
                   workspace_path TEXT NOT NULL DEFAULT '',
                   tab_prefs_json TEXT NOT NULL DEFAULT '',
                   is_private INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE project_repos (
                   id TEXT PRIMARY KEY,
                   environment_id TEXT NOT NULL DEFAULT 'public',
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   display_name TEXT NOT NULL,
                   storage_mode TEXT NOT NULL,
                   local_path TEXT NOT NULL,
                   remote_name TEXT NOT NULL DEFAULT 'origin',
                   remote_url TEXT NOT NULL DEFAULT '',
                   remote_history_json TEXT NOT NULL DEFAULT '[]',
                   default_branch TEXT NOT NULL DEFAULT '',
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE chat_sessions (
                   id TEXT PRIMARY KEY,
                   environment_id TEXT NOT NULL DEFAULT 'public',
                   project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                   title TEXT NOT NULL,
                   system_prompt TEXT NOT NULL DEFAULT '',
                   model_name TEXT NOT NULL DEFAULT '',
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   updated_at INTEGER NOT NULL
                 );
                 CREATE TABLE chat_session_projects (
                   session_id TEXT NOT NULL,
                   project_key TEXT NOT NULL,
                   project_id TEXT,
                   added_at INTEGER NOT NULL,
                   PRIMARY KEY (session_id, project_key)
                 );
                 INSERT INTO projects VALUES ('p1', 'public', 'P1', '', 0, '', '', 0, 100, 100);
                 INSERT INTO project_repos VALUES ('repo_1', 'public', 'p1', 'demo', 'linked', 'D:\\Code\\Demo', 'origin', '', '[]', 'main', 100, 100);
                 INSERT INTO chat_sessions VALUES ('s_legacy', 'public', 'p1', '舊對話', '', '', 0, 100, 100);
                 INSERT INTO chat_session_projects VALUES ('s_legacy', 'p1', 'p1', 100);
                 PRAGMA user_version = 14;",
            )
            .unwrap();
        }

        let store = ChatStore::with_db_path(db_path);
        let chats = store
            .list_sessions_by_kind("public".into(), Some("p1".into()), None, Some("chat".into()))
            .await
            .unwrap();
        assert_eq!(chats.len(), 1);
        assert_eq!(chats[0].id, "s_legacy");
        assert_eq!(chats[0].session_kind, "chat");
        assert_eq!(chats[0].repo_id, None);

        let codes_before = store
            .list_sessions_by_kind("public".into(), Some("p1".into()), None, Some("code".into()))
            .await
            .unwrap();
        assert!(codes_before.is_empty());

        let code_ses = store
            .create_session_with_meta(
                "public".into(),
                Some("p1".into()),
                Some("程式對話".into()),
                None,
                Some("qwen".into()),
                Some("code".into()),
                Some("repo_1".into()),
            )
            .await
            .unwrap();
        assert_eq!(code_ses.session_kind, "code");
        assert_eq!(code_ses.repo_id.as_deref(), Some("repo_1"));

        // 確認一般對話與程式對話彼此隔離
        let chat_list = store
            .list_sessions_by_kind("public".into(), Some("p1".into()), None, Some("chat".into()))
            .await
            .unwrap();
        assert_eq!(chat_list.len(), 1);
        assert_eq!(chat_list[0].id, "s_legacy");

        let code_list = store
            .list_sessions_by_kind("public".into(), Some("p1".into()), None, Some("code".into()))
            .await
            .unwrap();
        assert_eq!(code_list.len(), 1);
        assert_eq!(code_list[0].id, code_ses.id);
        assert_eq!(code_list[0].repo_id.as_deref(), Some("repo_1"));

        // 複製程式對話應保留 session_kind 與 repo_id
        let copied = store
            .copy_session(code_ses.id.clone(), Some("p1".into()))
            .await
            .unwrap();
        assert_eq!(copied.session_kind, "code");
        assert_eq!(copied.repo_id.as_deref(), Some("repo_1"));

        let version: i64 = store
            .run_db(|conn| {
                conn.query_row("PRAGMA user_version", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_embedded_images_persist_in_chat_independent_of_source_path() {
        let db_path = temp_db_path("embedded_images");
        let dir = db_path.parent().unwrap().to_path_buf();
        let store = ChatStore::with_db_path(db_path.clone());
        let ses = store
            .create_session_with_meta(
                "public".into(),
                None,
                Some("圖片內嵌測試".into()),
                None,
                None,
                Some("code".into()),
                None,
            )
            .await
            .unwrap();

        let data_url = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/";
        let mut msg = make_msg("m1", "assistant", "已貼出截圖", 1_700_000_000_010);
        msg.images = Some(serde_json::json!([{
            "url": data_url,
            "name": "p.jpg",
            "sourcePath": "shots/p.jpg"
        }]));
        store
            .save_messages(ses.id.clone(), vec![msg], None, None)
            .await
            .unwrap();

        // 重新開啟資料庫後，圖片內容仍直接保存在對話內（無須原始檔存在）
        drop(store);
        let reopened = ChatStore::with_db_path(db_path);
        let loaded = reopened.get_session(ses.id.clone()).await.unwrap();
        let imgs = loaded.messages[0].images.as_ref().unwrap().as_array().unwrap();
        assert_eq!(imgs.len(), 1);
        assert_eq!(imgs[0]["url"], data_url);
        assert_eq!(imgs[0]["name"], "p.jpg");
        assert_eq!(imgs[0]["sourcePath"], "shots/p.jpg");

        // 複製對話也會保留完整內嵌圖片
        let copied = reopened.copy_session(ses.id, None).await.unwrap();
        let copied_detail = reopened.get_session(copied.id).await.unwrap();
        assert_eq!(
            copied_detail.messages[0].images.as_ref().unwrap()[0]["url"],
            data_url
        );

        drop(reopened);
        let _ = std::fs::remove_dir_all(dir);
    }
}
