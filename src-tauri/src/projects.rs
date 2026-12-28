use crate::chat_media::remove_session_media_dir;
use crate::chat_store::{
    ChatSessionSummary, ChatStore, first_project_id, lookup_owner_shard, next_id,
    relocate_session_sync,
};
use crate::environment_lock::PUBLIC_ENVIRONMENT_ID;
use crate::environments::general_tab_prefs_key;
use crate::gufo_manager::now_unix_millis;
use crate::image_gallery::ImageGalleryItem;
use crate::media_store::{MediaItem, delete_rows, relocate_media_sync, remove_files};
use crate::project_repos::{ProjectRepo, delete_project_repos_rows, safe_remove_managed_dir};
use crate::project_shards::shard_key;
use crate::writing_shared_lore::relocate_shared_lore_sync;
use crate::writing_store::{WritingWorkSummary, relocate_writing_work_sync};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

/// 專案底下的全部分頁（含「總覽」`project`）。
pub const PROJECT_TABS: [&str; 7] = [
    "project", "chat", "image", "audio", "music", "code", "writing",
];

fn default_public_env() -> String {
    PUBLIC_ENVIRONMENT_ID.to_string()
}

/// 單一專案（或「一般」）的分頁順序與隱藏設定。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProjectTabPrefs {
    #[serde(default)]
    pub order: Vec<String>,
    #[serde(default)]
    pub hidden: Vec<String>,
}

impl ProjectTabPrefs {
    /// 過濾未知／重複項、補齊缺少的分頁，並確保至少保留 1 個顯示中的分頁。
    pub fn normalized(self) -> Self {
        let mut order = Vec::with_capacity(PROJECT_TABS.len());
        let mut seen_order = HashSet::new();
        for tab in self.order {
            if PROJECT_TABS.contains(&tab.as_str()) && seen_order.insert(tab.clone()) {
                order.push(tab);
            }
        }
        for &tab in &PROJECT_TABS {
            if seen_order.insert(tab.to_string()) {
                order.push(tab.to_string());
            }
        }

        let mut hidden = Vec::new();
        let mut seen_hidden = HashSet::new();
        for tab in self.hidden {
            if PROJECT_TABS.contains(&tab.as_str()) && seen_hidden.insert(tab.clone()) {
                hidden.push(tab);
            }
        }

        // 不可隱藏全部 7 個分頁，否則畫面將沒有任何可操作項目
        if hidden.len() >= order.len()
            && let Some(first) = order.first()
        {
            hidden.retain(|item| item != first);
        }

        Self { order, hidden }
    }

    pub fn is_default(&self) -> bool {
        self.hidden.is_empty()
            && self.order.len() == PROJECT_TABS.len()
            && self
                .order
                .iter()
                .zip(PROJECT_TABS.iter())
                .all(|(a, b)| a == b)
    }
}

fn parse_tab_prefs_json(raw: &str) -> Option<ProjectTabPrefs> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed: ProjectTabPrefs = serde_json::from_str(trimmed).ok()?;
    let normalized = parsed.normalized();
    if normalized.is_default() {
        None
    } else {
        Some(normalized)
    }
}

fn serialize_tab_prefs(prefs: Option<ProjectTabPrefs>) -> (String, Option<ProjectTabPrefs>) {
    match prefs.map(ProjectTabPrefs::normalized) {
        Some(norm) if !norm.is_default() => {
            let json = serde_json::to_string(&norm).unwrap_or_default();
            (json, Some(norm))
        }
        _ => (String::new(), None),
    }
}

/// 專案：對話、圖片、語音與音樂的分組，附帶套用到其中所有對話的指示與選填程式碼工作區。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub instructions: String,
    /// 進入專案時預設開啟無痕模式。
    pub incognito_default: bool,
    /// 綁定的本機程式碼目錄（選填，完整路徑）；空字串代表未綁定。
    #[serde(default)]
    pub workspace_path: String,
    /// 該專案專屬的分頁顯示順序與隱藏設定；`None` 代表預設順序與全部顯示。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_prefs: Option<ProjectTabPrefs>,
    /// 歸屬的環境 ID；預設為 `"public"`。
    #[serde(default = "default_public_env")]
    pub environment_id: String,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInput {
    pub name: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub incognito_default: bool,
    #[serde(default)]
    pub workspace_path: String,
    #[serde(default)]
    pub tab_prefs: Option<ProjectTabPrefs>,
}

impl ProjectInput {
    fn normalized(self) -> Result<Self, String> {
        let name = self.name.trim().to_string();
        if name.is_empty() {
            return Err("專案名稱不可為空白".to_string());
        }
        Ok(Self {
            name,
            instructions: self.instructions.trim().to_string(),
            workspace_path: self.workspace_path.trim().to_string(),
            ..self
        })
    }
}

/// 專案總覽中一種內容的總數與最近幾項。
#[derive(Debug, Clone, Serialize)]
pub struct RecentItems<T> {
    pub total: usize,
    pub items: Vec<T>,
}

impl<T> RecentItems<T> {
    pub fn newest(mut items: Vec<T>, limit: usize) -> Self {
        let total = items.len();
        items.truncate(limit);
        Self { total, items }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ProjectOverview {
    pub chat: RecentItems<ChatSessionSummary>,
    pub image: RecentItems<ImageGalleryItem>,
    pub speech: RecentItems<MediaItem>,
    pub music: RecentItems<MediaItem>,
    pub repos: RecentItems<ProjectRepo>,
    pub writings: RecentItems<WritingWorkSummary>,
    /// 共用設定卡的數量。
    pub shared_lore: usize,
}

fn map_project(r: &Row<'_>) -> rusqlite::Result<Project> {
    let tab_prefs_raw: String = r.get(5)?;
    Ok(Project {
        id: r.get(0)?,
        name: r.get(1)?,
        instructions: r.get(2)?,
        incognito_default: r.get::<_, i64>(3)? != 0,
        workspace_path: r.get(4)?,
        tab_prefs: parse_tab_prefs_json(&tab_prefs_raw),
        environment_id: r.get(6)?,
        created_at: r.get::<_, i64>(7)?.max(0) as u64,
        updated_at: r.get::<_, i64>(8)?.max(0) as u64,
    })
}

/// 專案與對話存在同一個資料庫，刪除專案時才能在同一筆交易中處理其中的對話。
impl ChatStore {
    pub async fn list_projects(&self, environment_id: String) -> Result<Vec<Project>, String> {
        self.run_db(move |conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, instructions, incognito_default, workspace_path, tab_prefs_json, environment_id, created_at, updated_at
                     FROM projects WHERE environment_id = ?1 ORDER BY created_at ASC, id ASC",
                )
                .map_err(|e| format!("查詢專案失敗：{}", e))?;
            stmt.query_map(params![environment_id], map_project)
                .and_then(|rows| rows.collect())
                .map_err(|e| format!("讀取專案失敗：{}", e))
        })
        .await
    }

    pub async fn create_project(
        &self,
        environment_id: String,
        input: ProjectInput,
    ) -> Result<Project, String> {
        let input = input.normalized()?;
        self.run_ctx(move |ctx| {
            let now = now_unix_millis();
            let (tab_prefs_json, tab_prefs) = serialize_tab_prefs(input.tab_prefs);
            let project = Project {
                id: next_id("proj"),
                name: input.name,
                instructions: input.instructions,
                incognito_default: input.incognito_default,
                workspace_path: input.workspace_path,
                tab_prefs,
                environment_id,
                created_at: now,
                updated_at: now,
            };
            ctx.index.execute(
                "INSERT INTO projects (id, environment_id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?8)",
                params![
                    project.id,
                    project.environment_id,
                    project.name,
                    project.instructions,
                    i64::from(project.incognito_default),
                    project.workspace_path,
                    tab_prefs_json,
                    now as i64,
                ],
            )
            .map_err(|e| format!("建立專案失敗：{}", e))?;
            // 預先初始化此專案專屬的 workspace.db，讓目錄結構立即可見
            let _ = ctx.open_shard(&project.id)?;
            Ok(project)
        })
        .await
    }

    pub async fn update_project(&self, id: String, input: ProjectInput) -> Result<Project, String> {
        let input = input.normalized()?;
        self.run_db(move |conn| {
            let now = now_unix_millis() as i64;
            if let Some(prefs) = input.tab_prefs {
                let (tab_prefs_json, _) = serialize_tab_prefs(Some(prefs));
                conn.query_row(
                    "UPDATE projects
                     SET name = ?1, instructions = ?2, incognito_default = ?3, workspace_path = ?4, tab_prefs_json = ?5, updated_at = ?6
                     WHERE id = ?7
                     RETURNING id, name, instructions, incognito_default, workspace_path, tab_prefs_json, environment_id, created_at, updated_at",
                    params![
                        input.name,
                        input.instructions,
                        i64::from(input.incognito_default),
                        input.workspace_path,
                        tab_prefs_json,
                        now,
                        &id,
                    ],
                    map_project,
                )
            } else {
                conn.query_row(
                    "UPDATE projects
                     SET name = ?1, instructions = ?2, incognito_default = ?3, workspace_path = ?4, updated_at = ?5
                     WHERE id = ?6
                     RETURNING id, name, instructions, incognito_default, workspace_path, tab_prefs_json, environment_id, created_at, updated_at",
                    params![
                        input.name,
                        input.instructions,
                        i64::from(input.incognito_default),
                        input.workspace_path,
                        now,
                        &id,
                    ],
                    map_project,
                )
            }
            .optional()
            .map_err(|e| format!("更新專案失敗：{}", e))?
            .ok_or_else(|| "找不到指定的專案".to_string())
        })
        .await
    }

    /// 讀取指定環境中「一般」（未歸屬專案）的分頁顯示順序與隱藏設定。
    pub async fn get_general_tab_prefs(
        &self,
        environment_id: String,
    ) -> Result<Option<ProjectTabPrefs>, String> {
        self.run_db(move |conn| {
            let key = general_tab_prefs_key(&environment_id);
            let raw: Option<String> = conn
                .query_row(
                    "SELECT value FROM workspace_settings WHERE key = ?1",
                    params![key],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("讀取一般專案分頁設定失敗：{}", e))?;
            Ok(raw.as_deref().and_then(parse_tab_prefs_json))
        })
        .await
    }

    /// 更新指定專案（或 `None` 代表該環境的「一般」）的分頁顯示順序與隱藏設定。
    pub async fn set_project_tab_prefs(
        &self,
        environment_id: String,
        project_id: Option<String>,
        tab_prefs: Option<ProjectTabPrefs>,
    ) -> Result<Option<ProjectTabPrefs>, String> {
        self.run_db(move |conn| {
            let (json, normalized) = serialize_tab_prefs(tab_prefs);
            let now = now_unix_millis() as i64;
            if let Some(pid) = project_id {
                let affected = conn
                    .execute(
                        "UPDATE projects SET tab_prefs_json = ?1, updated_at = ?2 WHERE id = ?3 AND environment_id = ?4",
                        params![json, now, pid, environment_id],
                    )
                    .map_err(|e| format!("儲存專案分頁設定失敗：{}", e))?;
                if affected == 0 {
                    return Err("找不到指定的專案".to_string());
                }
            } else {
                let key = general_tab_prefs_key(&environment_id);
                conn.execute(
                    "INSERT INTO workspace_settings (key, value, updated_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    params![key, json, now],
                )
                .map_err(|e| format!("儲存一般專案分頁設定失敗：{}", e))?;
            }
            Ok(normalized)
        })
        .await
    }

    /// 刪除專案。未指定 `delete_contents` 時，其中的對話、語音、音樂、文本與共用設定集改移入該環境「一般」。
    /// 若某項目同時也屬於其他專案，僅解除此專案關聯，並於需要時將實體搬移至剩餘專案分片。
    pub async fn delete_project(&self, id: String, delete_contents: bool) -> Result<(), String> {
        let audio_dir = self.audio_dir();
        let repos_dir = self.repos_dir();
        self.run_ctx(move |ctx| {
            let Some(env_id): Option<String> = ctx
                .index
                .query_row(
                    "SELECT environment_id FROM projects WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢專案環境歸屬失敗：{}", e))?
            else {
                return Ok(());
            };
            let general_shard = shard_key(&env_id, None);
            let now = now_unix_millis() as i64;
            let mut audio_files = Vec::new();
            let mut chat_media_to_remove = Vec::new();

            // 1. 處理對話、文本作品、語音音樂關聯與實體歸屬
            let detach_links = |index: &mut rusqlite::Connection,
                                link_table: &str,
                                id_col: &str,
                                proj_id: &str|
             -> Result<(Vec<String>, Vec<String>), String> {
                let item_ids: Vec<String> = {
                    let mut stmt = index
                        .prepare(&format!(
                            "SELECT {id_col} FROM {link_table} WHERE project_key = ?1"
                        ))
                        .map_err(|e| format!("查詢專案內容關聯失敗：{}", e))?;
                    stmt.query_map(params![proj_id], |r| r.get::<_, String>(0))
                        .and_then(|rows| rows.collect())
                        .map_err(|e| format!("讀取專案內容關聯失敗：{}", e))?
                };
                index
                    .execute(
                        &format!("DELETE FROM {link_table} WHERE project_key = ?1"),
                        params![proj_id],
                    )
                    .map_err(|e| format!("解除專案內容關聯失敗：{}", e))?;

                let mut has_remaining = Vec::new();
                let mut orphans = Vec::new();
                for item_id in item_ids {
                    let remaining = first_project_id(index, link_table, id_col, &item_id)?;
                    let cnt: i64 = index
                        .query_row(
                            &format!("SELECT COUNT(*) FROM {link_table} WHERE {id_col} = ?1"),
                            params![&item_id],
                            |r| r.get(0),
                        )
                        .map_err(|e| format!("檢查剩餘專案關聯失敗：{}", e))?;
                    if cnt > 0 {
                        let _ = remaining;
                        has_remaining.push(item_id);
                    } else {
                        orphans.push(item_id);
                    }
                }
                Ok((has_remaining, orphans))
            };

            let (shared_chats, orphan_chats) =
                detach_links(&mut ctx.index, "chat_session_projects", "session_id", &id)?;
            let (shared_works, orphan_works) =
                detach_links(&mut ctx.index, "writing_work_projects", "work_id", &id)?;
            let (shared_media, orphan_media) =
                detach_links(&mut ctx.index, "media_item_projects", "media_id", &id)?;

            for sid in shared_chats {
                if let Some((owner, item_env)) =
                    lookup_owner_shard(&ctx.index, "chat_session_index", "session_id", &sid)?
                    && owner == id
                {
                    let next_pid =
                        first_project_id(&ctx.index, "chat_session_projects", "session_id", &sid)?;
                    let dst = shard_key(&item_env, next_pid.as_deref());
                    relocate_session_sync(ctx, &sid, &owner, &dst, next_pid.as_deref(), &item_env)?;
                }
            }
            for wid in shared_works {
                if let Some((owner, item_env)) =
                    lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &wid)?
                    && owner == id
                {
                    let next_pid =
                        first_project_id(&ctx.index, "writing_work_projects", "work_id", &wid)?;
                    let dst = shard_key(&item_env, next_pid.as_deref());
                    relocate_writing_work_sync(ctx, &wid, &owner, &dst, next_pid.as_deref(), &item_env)?;
                }
            }
            for mid in shared_media {
                if let Some((owner, item_env)) =
                    lookup_owner_shard(&ctx.index, "media_item_index", "media_id", &mid)?
                    && owner == id
                {
                    let next_pid =
                        first_project_id(&ctx.index, "media_item_projects", "media_id", &mid)?;
                    let dst = shard_key(&item_env, next_pid.as_deref());
                    relocate_media_sync(ctx, &mid, &owner, &dst, next_pid.as_deref(), &item_env)?;
                }
            }

            if delete_contents {
                for sid in orphan_chats {
                    if let Some((owner, _)) =
                        lookup_owner_shard(&ctx.index, "chat_session_index", "session_id", &sid)?
                    {
                        chat_media_to_remove.push(ctx.session_media_dir(&owner, &sid));
                        let (index, shard) = ctx.index_and_shard(&owner)?;
                        let _ = shard.execute("DELETE FROM chat_sessions WHERE id = ?1", params![&sid]);
                        let _ = index.execute(
                            "DELETE FROM chat_session_index WHERE session_id = ?1",
                            params![&sid],
                        );
                    }
                }
                for wid in orphan_works {
                    if let Some((owner, _)) =
                        lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &wid)?
                    {
                        let (index, shard) = ctx.index_and_shard(&owner)?;
                        let _ = shard.execute("DELETE FROM writing_works WHERE id = ?1", params![&wid]);
                        let _ = index.execute(
                            "DELETE FROM writing_work_index WHERE work_id = ?1",
                            params![&wid],
                        );
                    }
                }
                for mid in orphan_media {
                    if let Some((owner, _)) =
                        lookup_owner_shard(&ctx.index, "media_item_index", "media_id", &mid)?
                    {
                        let (index, shard) = ctx.index_and_shard(&owner)?;
                        audio_files.extend(delete_rows(shard, "id = ?1", &mid)?);
                        let _ = index.execute(
                            "DELETE FROM media_item_index WHERE media_id = ?1",
                            params![&mid],
                        );
                    }
                }
            } else {
                for sid in orphan_chats {
                    ctx.index
                        .execute(
                            "INSERT OR IGNORE INTO chat_session_projects (session_id, project_key, project_id, added_at)
                             VALUES (?1, '', NULL, ?2)",
                            params![&sid, now],
                        )
                        .map_err(|e| format!("將對話移入一般失敗：{}", e))?;
                    if let Some((owner, _)) =
                        lookup_owner_shard(&ctx.index, "chat_session_index", "session_id", &sid)?
                    {
                        relocate_session_sync(ctx, &sid, &owner, &general_shard, None, &env_id)?;
                    }
                }
                for wid in orphan_works {
                    ctx.index
                        .execute(
                            "INSERT OR IGNORE INTO writing_work_projects (work_id, project_key, project_id, added_at)
                             VALUES (?1, '', NULL, ?2)",
                            params![&wid, now],
                        )
                        .map_err(|e| format!("將文本創作移入一般失敗：{}", e))?;
                    if let Some((owner, _)) =
                        lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &wid)?
                    {
                        relocate_writing_work_sync(ctx, &wid, &owner, &general_shard, None, &env_id)?;
                    }
                }
                for mid in orphan_media {
                    ctx.index
                        .execute(
                            "INSERT OR IGNORE INTO media_item_projects (media_id, project_key, project_id, added_at)
                             VALUES (?1, '', NULL, ?2)",
                            params![&mid, now],
                        )
                        .map_err(|e| format!("將語音音樂移入一般失敗：{}", e))?;
                    if let Some((owner, _)) =
                        lookup_owner_shard(&ctx.index, "media_item_index", "media_id", &mid)?
                    {
                        relocate_media_sync(ctx, &mid, &owner, &general_shard, None, &env_id)?;
                    }
                }
            }

            // 2. 處理該專案分片內的共用設定集
            let shared_lore_ids: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT lore_id FROM writing_shared_lore_index WHERE owner_shard = ?1",
                    )
                    .map_err(|e| format!("查詢專案共用設定集索引失敗：{}", e))?;
                stmt.query_map(params![&id], |r| r.get::<_, String>(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取專案共用設定集索引失敗：{}", e))?
            };
            if delete_contents {
                ctx.index
                    .execute(
                        "DELETE FROM writing_shared_lore_index WHERE owner_shard = ?1",
                        params![&id],
                    )
                    .map_err(|e| format!("刪除專案共用設定集索引失敗：{}", e))?;
            } else {
                for slid in shared_lore_ids {
                    relocate_shared_lore_sync(ctx, &slid, &id, &general_shard, None, &env_id)?;
                }
            }

            // 3. 處理 project_repos 與主索引專案列
            let managed_repo_dirs = {
                let tx = ctx
                    .index
                    .transaction()
                    .map_err(|e| format!("開啟刪除專案交易失敗：{}", e))?;
                let dirs = if delete_contents {
                    delete_project_repos_rows(&tx, &id)?
                } else {
                    Vec::new()
                };
                tx.execute("DELETE FROM projects WHERE id = ?1", params![&id])
                    .map_err(|e| format!("刪除專案失敗：{}", e))?;
                tx.commit()
                    .map_err(|e| format!("提交刪除專案失敗：{}", e))?;
                dirs
            };

            // 4. 關閉並移除該專案的 workspace.db* 與 chat-media/
            ctx.remove_workspace_shard(&id);
            for media_dir in chat_media_to_remove {
                remove_session_media_dir(&media_dir);
            }
            remove_files(&audio_dir, &audio_files);
            for repo_path in managed_repo_dirs {
                safe_remove_managed_dir(&repos_dir, Path::new(&repo_path));
            }
            Ok(())
        })
        .await
    }

    /// 專案已不存在或不屬於目前環境時回傳 `None`。
    pub async fn existing_project(
        &self,
        environment_id: String,
        id: Option<String>,
    ) -> Result<Option<String>, String> {
        let Some(id) = id else { return Ok(None) };
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT id FROM projects WHERE id = ?1 AND environment_id = ?2",
                params![&id, &environment_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢專案失敗：{}", e))
        })
        .await
    }

    pub async fn get_project_environment_id(&self, id: String) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT environment_id FROM projects WHERE id = ?1",
                params![&id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢專案環境歸屬失敗：{}", e))
        })
        .await
    }

    pub async fn list_environment_managed_repo_paths(
        &self,
        environment_id: String,
    ) -> Result<Vec<String>, String> {
        self.run_db(move |conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT local_path FROM project_repos
                     WHERE environment_id = ?1 AND storage_mode = 'managed'",
                )
                .map_err(|e| format!("查詢環境儲存庫路徑失敗：{}", e))?;
            stmt.query_map(params![environment_id], |r| r.get::<_, String>(0))
                .and_then(|iter| iter.collect())
                .map_err(|e| format!("讀取環境儲存庫路徑失敗：{}", e))
        })
        .await
    }

    pub async fn get_session_environment_id(
        &self,
        session_id: String,
    ) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT environment_id FROM chat_session_index WHERE session_id = ?1",
                params![&session_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢對話環境歸屬失敗：{}", e))
        })
        .await
    }

    pub async fn get_media_environment_id(&self, id: String) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT environment_id FROM media_item_index WHERE media_id = ?1",
                params![&id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢作品環境歸屬失敗：{}", e))
        })
        .await
    }

    pub async fn all_media_in_environment(
        &self,
        ids: Vec<String>,
        environment_id: String,
    ) -> Result<bool, String> {
        if ids.is_empty() {
            return Ok(true);
        }
        self.run_db(move |conn| {
            let placeholders = std::iter::repeat_n("?", ids.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT COUNT(*) FROM media_item_index
                 WHERE media_id IN ({placeholders}) AND environment_id != ?{}",
                ids.len() + 1
            );
            let mut params_vec: Vec<&dyn rusqlite::ToSql> =
                ids.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
            params_vec.push(&environment_id);
            let count: i64 = conn
                .query_row(&sql, params_vec.as_slice(), |r| r.get(0))
                .map_err(|e| format!("查詢作品批次環境歸屬失敗：{}", e))?;
            Ok(count == 0)
        })
        .await
    }

    pub async fn get_repo_environment_id(&self, repo_id: String) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT environment_id FROM project_repos WHERE id = ?1",
                params![&repo_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢儲存庫環境歸屬失敗：{}", e))
        })
        .await
    }

    pub async fn get_writing_work_environment_id(
        &self,
        work_id: String,
    ) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT environment_id FROM writing_work_index WHERE work_id = ?1",
                params![&work_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢文本作品環境歸屬失敗：{}", e))
        })
        .await
    }

    pub async fn get_writing_chapter_environment_id(
        &self,
        chapter_id: String,
    ) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT w.environment_id
                 FROM writing_chapter_index c
                 INNER JOIN writing_work_index w ON w.work_id = c.work_id
                 WHERE c.chapter_id = ?1",
                params![&chapter_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢章節環境歸屬失敗：{}", e))
        })
        .await
    }

    pub async fn get_writing_lore_environment_id(
        &self,
        lore_id: String,
    ) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT w.environment_id
                 FROM writing_lore_index l
                 INNER JOIN writing_work_index w ON w.work_id = l.work_id
                 WHERE l.lore_id = ?1",
                params![&lore_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢設定條目環境歸屬失敗：{}", e))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(name: &str) -> ProjectInput {
        ProjectInput {
            name: name.to_string(),
            instructions: String::new(),
            incognito_default: false,
            workspace_path: String::new(),
            tab_prefs: None,
        }
    }

    fn temp_store(name: &str) -> (ChatStore, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("gufo_projects_{}_{}", name, now_unix_millis()));
        (ChatStore::with_db_path(dir.join("chat.db")), dir)
    }

    #[tokio::test]
    async fn test_project_crud() {
        let (store, dir) = temp_store("crud");
        assert!(store.create_project("public".into(), input("  ")).await.is_err());

        let created = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: " 小說 ".into(),
                    instructions: " 用第一人稱 ".into(),
                    incognito_default: true,
                    workspace_path: " D:\\Code\\Demo ".into(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        assert_eq!((created.name.as_str(), created.instructions.as_str()), ("小說", "用第一人稱"));
        assert!(created.incognito_default);
        assert_eq!(created.workspace_path, "D:\\Code\\Demo");
        assert_eq!(created.environment_id, "public");
        assert_eq!(store.list_projects("public".into()).await.unwrap(), vec![created.clone()]);

        let updated = store
            .update_project(
                created.id.clone(),
                ProjectInput {
                    name: "散文".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: " D:\\Code\\Updated ".into(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        assert_eq!((updated.name.as_str(), updated.instructions.as_str()), ("散文", ""));
        assert!(!updated.incognito_default);
        assert_eq!(updated.workspace_path, "D:\\Code\\Updated");
        assert!(store.update_project("missing".into(), input("x")).await.is_err());

        let id = Some(created.id.clone());
        assert_eq!(store.existing_project("public".into(), id.clone()).await.unwrap(), id);
        store.delete_project(created.id, false).await.unwrap();
        assert_eq!(store.existing_project("public".into(), id).await.unwrap(), None);
        assert!(store.list_projects("public".into()).await.unwrap().is_empty());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_sessions_are_scoped_to_projects() {
        let (store, dir) = temp_store("scope");
        let a = store.create_project("public".into(), input("A")).await.unwrap().id;
        let b = store.create_project("public".into(), input("B")).await.unwrap().id;
        let create = |project: Option<&String>, title: &str| {
            store.create_session("public".into(), project.cloned(), Some(title.to_string()), None, None)
        };
        let titles = async |project: Option<&String>, query: Option<&str>| {
            store
                .list_sessions("public".into(), project.cloned(), query.map(Into::into))
                .await
                .unwrap()
                .into_iter()
                .map(|s| s.title)
                .collect::<Vec<_>>()
        };
        create(None, "一般對話").await.unwrap();
        let in_a = create(Some(&a), "A 對話").await.unwrap();
        create(Some(&b), "B 對話").await.unwrap();
        assert!(create(Some(&"missing".to_string()), "x").await.is_err());

        assert_eq!(titles(None, None).await, ["一般對話"]);
        assert_eq!(titles(Some(&a), None).await, ["A 對話"]);
        // 搜尋也只限於該專案
        assert_eq!(titles(Some(&a), Some("對話")).await, ["A 對話"]);

        store.move_session(in_a.id.clone(), Some(b.clone())).await.unwrap();
        assert!(titles(Some(&a), None).await.is_empty());
        assert_eq!(titles(Some(&b), None).await.len(), 2);
        assert!(store.move_session("missing".into(), None).await.is_err());

        // 保留內容時，對話移到「一般」
        store.move_session(in_a.id, Some(a.clone())).await.unwrap();
        store.delete_project(a, false).await.unwrap();
        assert_eq!(titles(None, None).await.len(), 2);

        // 一併刪除時，只刪除該專案的對話
        store.delete_project(b, true).await.unwrap();
        let mut left = titles(None, None).await;
        left.sort();
        assert_eq!(left, ["A 對話", "一般對話"]);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_delete_project_preserves_shared_items() {
        let (store, dir) = temp_store("delete_shared");
        let a = store.create_project("public".into(), input("A")).await.unwrap().id;
        let b = store.create_project("public".into(), input("B")).await.unwrap().id;
        let c = store.create_project("public".into(), input("C")).await.unwrap().id;

        let shared = store
            .create_session("public".into(), Some(a.clone()), Some("共享對話".into()), None, None)
            .await
            .unwrap();
        store
            .set_session_projects(shared.id.clone(), vec![Some(a.clone()), Some(b.clone())])
            .await
            .unwrap();
        let exclusive_a = store
            .create_session("public".into(), Some(a.clone()), Some("A 獨佔".into()), None, None)
            .await
            .unwrap();

        // delete_project(a, true)：A 獨佔刪除，共享對話留在 B
        store.delete_project(a, true).await.unwrap();
        assert!(store.list_sessions("public".into(), None, None).await.unwrap().is_empty());
        assert_eq!(store.list_sessions("public".into(), Some(b.clone()), None).await.unwrap().len(), 1);
        assert!(store.get_session(exclusive_a.id).await.is_err());

        // 共享至 C 後 delete_project(b, false)：共享對話留在 C，不重複進「一般」
        store
            .set_session_projects(shared.id.clone(), vec![Some(b.clone()), Some(c.clone())])
            .await
            .unwrap();
        store.delete_project(b, false).await.unwrap();
        assert!(store.list_sessions("public".into(), None, None).await.unwrap().is_empty());
        assert_eq!(store.list_sessions("public".into(), Some(c), None).await.unwrap()[0].id, shared.id);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_project_tab_prefs_scoped_per_project_and_general() {
        let (store, dir) = temp_store("tab_prefs");
        let a = store.create_project("public".into(), input("A")).await.unwrap().id;
        let b = store.create_project("public".into(), input("B")).await.unwrap().id;

        // 專案 A 隱藏「總覽」與「音樂」，將「文本」移到首位
        let prefs_a = store
            .set_project_tab_prefs(
                "public".into(),
                Some(a.clone()),
                Some(ProjectTabPrefs {
                    order: vec!["writing".into(), "chat".into(), "invalid".into()],
                    hidden: vec!["project".into(), "music".into(), "music".into()],
                }),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(prefs_a.order[0], "writing");
        assert_eq!(prefs_a.order.len(), PROJECT_TABS.len());
        assert_eq!(prefs_a.hidden, vec!["project", "music"]);

        // 專案 B 與「一般」不受影響
        let projects = store.list_projects("public".into()).await.unwrap();
        assert_eq!(projects.iter().find(|p| p.id == a).unwrap().tab_prefs, Some(prefs_a.clone()));
        assert_eq!(projects.iter().find(|p| p.id == b).unwrap().tab_prefs, None);
        assert_eq!(store.get_general_tab_prefs("public".into()).await.unwrap(), None);

        // update_project 未傳 tab_prefs 時保留既有設定
        let updated_a = store
            .update_project(
                a.clone(),
                ProjectInput {
                    name: "A2".into(),
                    instructions: "保留分頁設定".into(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(updated_a.tab_prefs, Some(prefs_a));

        // 嘗試隱藏全部 7 項時，自動保留第一個分頁
        let guard_general = store
            .set_project_tab_prefs(
                "public".into(),
                None,
                Some(ProjectTabPrefs {
                    order: vec!["code".into()],
                    hidden: PROJECT_TABS.iter().map(|s| s.to_string()).collect(),
                }),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(guard_general.order[0], "code");
        assert!(!guard_general.hidden.contains(&"code".to_string()));
        assert_eq!(guard_general.hidden.len(), PROJECT_TABS.len() - 1);
        assert_eq!(store.get_general_tab_prefs("public".into()).await.unwrap(), Some(guard_general));

        // 還原專案 B / 一般 為預設後應回傳 None
        assert_eq!(store.set_project_tab_prefs("public".into(), None, None).await.unwrap(), None);
        assert_eq!(store.get_general_tab_prefs("public".into()).await.unwrap(), None);
        assert!(store.set_project_tab_prefs("public".into(), Some("missing".into()), None).await.is_err());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_environment_scoping_and_ownership_checks() {
        let (store, dir) = temp_store("env_scope");
        let work_env = store.create_environment("工作".into()).await.unwrap();
        let pub_proj = store
            .create_project("public".into(), input("公開專案"))
            .await
            .unwrap();
        let work_proj = store
            .create_project(work_env.id.clone(), input("工作專案"))
            .await
            .unwrap();

        assert_eq!(
            store.get_project_environment_id(pub_proj.id.clone()).await.unwrap().as_deref(),
            Some("public")
        );
        assert_eq!(
            store.get_project_environment_id(work_proj.id.clone()).await.unwrap().as_deref(),
            Some(work_env.id.as_str())
        );
        assert_eq!(
            store.list_projects("public".into()).await.unwrap().into_iter().map(|p| p.id).collect::<Vec<_>>(),
            vec![pub_proj.id.clone()]
        );
        assert_eq!(
            store.list_projects(work_env.id.clone()).await.unwrap().into_iter().map(|p| p.id).collect::<Vec<_>>(),
            vec![work_proj.id.clone()]
        );
        assert_eq!(store.existing_project("public".into(), Some(work_proj.id.clone())).await.unwrap(), None);

        // 各環境有獨立的「一般」分頁設定
        store
            .set_project_tab_prefs(
                work_env.id.clone(),
                None,
                Some(ProjectTabPrefs {
                    order: vec!["code".into(), "chat".into()],
                    hidden: vec!["music".into()],
                }),
            )
            .await
            .unwrap();
        assert_eq!(store.get_general_tab_prefs("public".into()).await.unwrap(), None);
        assert!(store.get_general_tab_prefs(work_env.id.clone()).await.unwrap().is_some());

        // 建立對話並檢查環境歸屬
        let work_sess = store
            .create_session(work_env.id.clone(), Some(work_proj.id.clone()), Some("工作對話".into()), None, None)
            .await
            .unwrap();
        let pub_sess = store
            .create_session("public".into(), Some(pub_proj.id.clone()), Some("公開對話".into()), None, None)
            .await
            .unwrap();
        assert_eq!(
            store.get_session_environment_id(work_sess.id).await.unwrap().as_deref(),
            Some(work_env.id.as_str())
        );
        assert_eq!(
            store.get_session_environment_id(pub_sess.id).await.unwrap().as_deref(),
            Some("public")
        );

        // 建立作品與預設第一章，並檢查環境歸屬
        let work_writing = store
            .create_writing_work(
                work_env.id.clone(),
                crate::writing_store::WritingWorkInput {
                    project_id: Some(work_proj.id.clone()),
                    title: "工作文稿".into(),
                    kind: crate::writing_store::WritingWorkKind::Book,
                    format: Default::default(),
                    summary: String::new(),
                    style_prompt: String::new(),
                    tags: Vec::new(),
                    status: crate::writing_store::WritingStatus::Draft,
                    initial_content: None,
                },
            )
            .await
            .unwrap();
        let chapter_id = work_writing.chapters[0].id.clone();
        let lore = store
            .create_writing_lore(crate::writing_store::WritingLoreInput {
                work_id: work_writing.work.id.clone(),
                category: crate::writing_store::LoreCategory::Note,
                title: "設定".into(),
                aliases: String::new(),
                content: "內容".into(),
            })
            .await
            .unwrap();
        assert_eq!(
            store.get_writing_work_environment_id(work_writing.work.id).await.unwrap().as_deref(),
            Some(work_env.id.as_str())
        );
        assert_eq!(
            store.get_writing_chapter_environment_id(chapter_id).await.unwrap().as_deref(),
            Some(work_env.id.as_str())
        );
        assert_eq!(
            store.get_writing_lore_environment_id(lore.id).await.unwrap().as_deref(),
            Some(work_env.id.as_str())
        );

        // 刪除工作專案後工作環境專案歸零
        store.delete_project(work_proj.id, true).await.unwrap();
        assert!(store.list_projects(work_env.id).await.unwrap().is_empty());
        assert_eq!(store.list_projects("public".into()).await.unwrap().len(), 1);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_moving_project_between_environments_preserves_all_contents() {
        let (store, dir) = temp_store("move_env");
        let work_env = store.create_environment("工作".into()).await.unwrap();
        let prefs = ProjectTabPrefs {
            order: vec!["writing".into(), "chat".into()],
            hidden: vec!["music".into()],
        };
        let proj = store
            .create_project(
                "public".into(),
                ProjectInput {
                    name: "原有專案".into(),
                    instructions: "原有指示".into(),
                    incognito_default: true,
                    workspace_path: "D:\\Code\\Demo".into(),
                    tab_prefs: Some(prefs.clone()),
                },
            )
            .await
            .unwrap();

        let sess = store
            .create_session("public".into(), Some(proj.id.clone()), Some("既有對話".into()), None, None)
            .await
            .unwrap();
        let media = store
            .save_media(
                "public".into(),
                crate::media_store::MediaInput {
                    kind: crate::media_store::MediaKind::Speech,
                    project_id: Some(proj.id.clone()),
                    prompt: "既有語音".into(),
                    format: None,
                    details: serde_json::Map::new(),
                    elapsed_ms: 100,
                },
                Vec::new(),
            )
            .await
            .unwrap();
        let work = store
            .create_writing_work(
                "public".into(),
                crate::writing_store::WritingWorkInput {
                    project_id: Some(proj.id.clone()),
                    title: "既有作品".into(),
                    kind: crate::writing_store::WritingWorkKind::Book,
                    format: Default::default(),
                    summary: String::new(),
                    style_prompt: String::new(),
                    tags: Vec::new(),
                    status: crate::writing_store::WritingStatus::Draft,
                    initial_content: None,
                },
            )
            .await
            .unwrap();
        let repo_dir = dir.join("linked-repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let repo = store
            .link_local_repo(
                "public".into(),
                Some(proj.id.clone()),
                repo_dir.to_string_lossy().to_string(),
                Some("既有Repo".into()),
            )
            .await
            .unwrap();

        // 移動整個專案到工作環境
        let managed_paths = store
            .move_project_to_environment(proj.id.clone(), work_env.id.clone())
            .await
            .unwrap();
        assert!(managed_paths.is_empty());
        let moved_projects = store.list_projects(work_env.id.clone()).await.unwrap();
        assert_eq!(moved_projects.len(), 1);
        let moved = &moved_projects[0];
        assert_eq!(moved.id, proj.id);
        assert_eq!(moved.environment_id, work_env.id);
        assert!(moved.incognito_default);
        assert_eq!(moved.tab_prefs.as_ref().unwrap().order[0], "writing");
        assert_eq!(moved.tab_prefs.as_ref().unwrap().hidden, vec!["music"]);

        // 所有關聯資料都在工作環境中完整保留
        assert_eq!(
            store.list_sessions(work_env.id.clone(), Some(proj.id.clone()), None).await.unwrap()[0].id,
            sess.id
        );
        assert_eq!(
            store
                .list_media(work_env.id.clone(), Some(proj.id.clone()), crate::media_store::MediaKind::Speech)
                .await
                .unwrap()[0]
                .id,
            media.id
        );
        assert_eq!(
            store.list_writing_works(work_env.id.clone(), Some(proj.id.clone()), None).await.unwrap()[0].id,
            work.work.id
        );
        assert_eq!(store.list_repos(work_env.id.clone(), Some(proj.id.clone())).await.unwrap()[0].id, repo.id);

        // 公開環境清單不再包含此專案，工作環境包含
        assert!(store.list_projects("public".into()).await.unwrap().is_empty());
        assert_eq!(store.list_projects(work_env.id).await.unwrap()[0].id, proj.id);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
