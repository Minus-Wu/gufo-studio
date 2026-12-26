use crate::chat_store::{ChatSessionSummary, ChatStore, next_id};
use crate::gufo_manager::now_unix_millis;
use crate::image_gallery::ImageGalleryItem;
use crate::media_store::{MediaItem, delete_rows, remove_files};
use crate::project_repos::{ProjectRepo, delete_project_repos_rows, safe_remove_managed_dir};
use crate::writing_store::WritingWorkSummary;
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

/// 專案底下的全部分頁（含「總覽」`project`）。
pub const PROJECT_TABS: [&str; 7] = [
    "project", "chat", "image", "audio", "music", "code", "writing",
];
const GENERAL_TAB_PREFS_KEY: &str = "general_tab_prefs";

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
    /// 是否為隱私專案（L1 介面隱藏與密碼鎖保護）。
    #[serde(default)]
    pub is_private: bool,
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
    /// `None` 時於更新操作保留原本的隱私設定，建立時預設為 `false`。
    #[serde(default)]
    pub is_private: Option<bool>,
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
        is_private: r.get::<_, i64>(6)? != 0,
        created_at: r.get::<_, i64>(7)?.max(0) as u64,
        updated_at: r.get::<_, i64>(8)?.max(0) as u64,
    })
}

/// 專案與對話存在同一個資料庫，刪除專案時才能在同一筆交易中處理其中的對話。
impl ChatStore {
    pub async fn list_projects(&self, include_private: bool) -> Result<Vec<Project>, String> {
        self.run_db(move |conn| {
            let sql = if include_private {
                "SELECT id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at
                 FROM projects ORDER BY created_at ASC, id ASC"
            } else {
                "SELECT id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at
                 FROM projects WHERE is_private = 0 ORDER BY created_at ASC, id ASC"
            };
            let mut stmt = conn
                .prepare(sql)
                .map_err(|e| format!("查詢專案失敗：{}", e))?;
            stmt.query_map([], map_project)
                .and_then(|rows| rows.collect())
                .map_err(|e| format!("讀取專案失敗：{}", e))
        })
        .await
    }

    pub async fn create_project(&self, input: ProjectInput) -> Result<Project, String> {
        let input = input.normalized()?;
        self.run_db(move |conn| {
            let now = now_unix_millis();
            let (tab_prefs_json, tab_prefs) = serialize_tab_prefs(input.tab_prefs);
            let is_private = input.is_private.unwrap_or(false);
            let project = Project {
                id: next_id("proj"),
                name: input.name,
                instructions: input.instructions,
                incognito_default: input.incognito_default,
                workspace_path: input.workspace_path,
                tab_prefs,
                is_private,
                created_at: now,
                updated_at: now,
            };
            conn.execute(
                "INSERT INTO projects (id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)",
                params![
                    project.id,
                    project.name,
                    project.instructions,
                    i64::from(project.incognito_default),
                    project.workspace_path,
                    tab_prefs_json,
                    i64::from(project.is_private),
                    now as i64,
                ],
            )
            .map_err(|e| format!("建立專案失敗：{}", e))?;
            Ok(project)
        })
        .await
    }

    pub async fn update_project(&self, id: String, input: ProjectInput) -> Result<Project, String> {
        let input = input.normalized()?;
        self.run_db(move |conn| {
            let now = now_unix_millis() as i64;
            let keep_or_update_private = input.is_private.map(i64::from);
            if let Some(prefs) = input.tab_prefs {
                let (tab_prefs_json, _) = serialize_tab_prefs(Some(prefs));
                conn.query_row(
                    "UPDATE projects
                     SET name = ?1, instructions = ?2, incognito_default = ?3, workspace_path = ?4, tab_prefs_json = ?5,
                         is_private = COALESCE(?6, is_private), updated_at = ?7
                     WHERE id = ?8
                     RETURNING id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at",
                    params![
                        input.name,
                        input.instructions,
                        i64::from(input.incognito_default),
                        input.workspace_path,
                        tab_prefs_json,
                        keep_or_update_private,
                        now,
                        &id,
                    ],
                    map_project,
                )
            } else {
                // 未傳入 tab_prefs / is_private 時保留既有設定，避免只改名稱或工作區路徑時覆寫
                conn.query_row(
                    "UPDATE projects
                     SET name = ?1, instructions = ?2, incognito_default = ?3, workspace_path = ?4,
                         is_private = COALESCE(?5, is_private), updated_at = ?6
                     WHERE id = ?7
                     RETURNING id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at",
                    params![
                        input.name,
                        input.instructions,
                        i64::from(input.incognito_default),
                        input.workspace_path,
                        keep_or_update_private,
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

    /// 讀取「一般」（未歸屬專案）的分頁顯示順序與隱藏設定。
    pub async fn get_general_tab_prefs(&self) -> Result<Option<ProjectTabPrefs>, String> {
        self.run_db(|conn| {
            let raw: Option<String> = conn
                .query_row(
                    "SELECT value FROM workspace_settings WHERE key = ?1",
                    params![GENERAL_TAB_PREFS_KEY],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("讀取一般專案分頁設定失敗：{}", e))?;
            Ok(raw.as_deref().and_then(parse_tab_prefs_json))
        })
        .await
    }

    /// 更新指定專案（或 `None` 代表「一般」）的分頁顯示順序與隱藏設定。
    pub async fn set_project_tab_prefs(
        &self,
        project_id: Option<String>,
        tab_prefs: Option<ProjectTabPrefs>,
    ) -> Result<Option<ProjectTabPrefs>, String> {
        self.run_db(move |conn| {
            let (json, normalized) = serialize_tab_prefs(tab_prefs);
            let now = now_unix_millis() as i64;
            if let Some(pid) = project_id {
                let affected = conn
                    .execute(
                        "UPDATE projects SET tab_prefs_json = ?1, updated_at = ?2 WHERE id = ?3",
                        params![json, now, pid],
                    )
                    .map_err(|e| format!("儲存專案分頁設定失敗：{}", e))?;
                if affected == 0 {
                    return Err("找不到指定的專案".to_string());
                }
            } else {
                conn.execute(
                    "INSERT INTO workspace_settings (key, value, updated_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    params![GENERAL_TAB_PREFS_KEY, json, now],
                )
                .map_err(|e| format!("儲存一般專案分頁設定失敗：{}", e))?;
            }
            Ok(normalized)
        })
        .await
    }

    /// 刪除專案。未指定 `delete_contents` 時，其中的對話、語音、音樂與儲存庫改為不屬於任何專案。
    pub async fn delete_project(&self, id: String, delete_contents: bool) -> Result<(), String> {
        let audio_dir = self.audio_dir();
        let repos_dir = self.repos_dir();
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            let mut audio_files = Vec::new();
            let mut managed_repo_dirs = Vec::new();
            if delete_contents {
                tx.execute("DELETE FROM chat_sessions WHERE project_id = ?1", params![&id])
                    .map_err(|e| format!("刪除專案內的對話失敗：{}", e))?;
                tx.execute("DELETE FROM writing_works WHERE project_id = ?1", params![&id])
                    .map_err(|e| format!("刪除專案內的文本創作失敗：{}", e))?;
                audio_files = delete_rows(&tx, "project_id = ?1", &id)?;
                managed_repo_dirs = delete_project_repos_rows(&tx, &id)?;
            }
            tx.execute("DELETE FROM projects WHERE id = ?1", params![&id])
                .map_err(|e| format!("刪除專案失敗：{}", e))?;
            tx.commit()
                .map_err(|e| format!("提交刪除專案失敗：{}", e))?;
            remove_files(&audio_dir, &audio_files);
            for repo_path in managed_repo_dirs {
                safe_remove_managed_dir(&repos_dir, Path::new(&repo_path));
            }
            Ok(())
        })
        .await
    }

    /// 專案已不存在時回傳 `None`。圖庫在另一個資料庫，無法以外鍵檢查；
    /// 若生成途中專案被刪除，圖片要歸到「一般」，否則不會出現在任何地方。
    pub async fn existing_project(&self, id: Option<String>) -> Result<Option<String>, String> {
        let Some(id) = id else { return Ok(None) };
        self.run_db(move |conn| {
            conn.query_row("SELECT id FROM projects WHERE id = ?1", params![&id], |r| r.get(0))
                .optional()
                .map_err(|e| format!("查詢專案失敗：{}", e))
        })
        .await
    }

    pub async fn has_private_projects(&self) -> Result<bool, String> {
        self.run_db(|conn| {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM projects WHERE is_private = 1",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| format!("查詢隱私專案狀態失敗：{}", e))?;
            Ok(count > 0)
        })
        .await
    }

    pub async fn is_project_private(&self, id: String) -> Result<bool, String> {
        self.run_db(move |conn| {
            let flag: Option<i64> = conn
                .query_row(
                    "SELECT is_private FROM projects WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢專案隱私狀態失敗：{}", e))?;
            Ok(flag.unwrap_or(0) != 0)
        })
        .await
    }

    pub async fn list_private_project_ids(&self) -> Result<HashSet<String>, String> {
        self.run_db(|conn| {
            let mut stmt = conn
                .prepare("SELECT id FROM projects WHERE is_private = 1")
                .map_err(|e| format!("查詢隱私專案清單失敗：{}", e))?;
            let rows = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .and_then(|iter| iter.collect::<Result<HashSet<_>, _>>())
                .map_err(|e| format!("讀取隱私專案清單失敗：{}", e))?;
            Ok(rows)
        })
        .await
    }

    pub async fn list_private_managed_repo_paths(&self) -> Result<Vec<String>, String> {
        self.run_db(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT r.local_path
                     FROM project_repos r
                     INNER JOIN projects p ON p.id = r.project_id
                     WHERE p.is_private = 1 AND r.storage_mode = 'managed'",
                )
                .map_err(|e| format!("查詢隱私儲存庫路徑失敗：{}", e))?;
            stmt.query_map([], |r| r.get::<_, String>(0))
                .and_then(|iter| iter.collect())
                .map_err(|e| format!("讀取隱私儲存庫路徑失敗：{}", e))
        })
        .await
    }

    pub async fn is_session_in_private_project(&self, session_id: String) -> Result<bool, String> {
        self.run_db(move |conn| {
            let flag: Option<i64> = conn
                .query_row(
                    "SELECT p.is_private
                     FROM chat_sessions s
                     LEFT JOIN projects p ON p.id = s.project_id
                     WHERE s.id = ?1",
                    params![&session_id],
                    |r| r.get::<_, Option<i64>>(0).map(|v| v.unwrap_or(0)),
                )
                .optional()
                .map_err(|e| format!("查詢對話隱私歸屬失敗：{}", e))?;
            Ok(flag.unwrap_or(0) != 0)
        })
        .await
    }

    pub async fn is_media_in_private_project(&self, id: String) -> Result<bool, String> {
        self.run_db(move |conn| {
            let flag: Option<i64> = conn
                .query_row(
                    "SELECT p.is_private
                     FROM media_items m
                     LEFT JOIN projects p ON p.id = m.project_id
                     WHERE m.id = ?1",
                    params![&id],
                    |r| r.get::<_, Option<i64>>(0).map(|v| v.unwrap_or(0)),
                )
                .optional()
                .map_err(|e| format!("查詢作品隱私歸屬失敗：{}", e))?;
            Ok(flag.unwrap_or(0) != 0)
        })
        .await
    }

    pub async fn any_media_in_private_project(&self, ids: Vec<String>) -> Result<bool, String> {
        if ids.is_empty() {
            return Ok(false);
        }
        self.run_db(move |conn| {
            let placeholders = std::iter::repeat_n("?", ids.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT COUNT(*)
                 FROM media_items m
                 INNER JOIN projects p ON p.id = m.project_id
                 WHERE p.is_private = 1 AND m.id IN ({placeholders})"
            );
            let params_vec: Vec<&dyn rusqlite::ToSql> =
                ids.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
            let count: i64 = conn
                .query_row(&sql, params_vec.as_slice(), |r| r.get(0))
                .map_err(|e| format!("查詢作品批次隱私歸屬失敗：{}", e))?;
            Ok(count > 0)
        })
        .await
    }

    pub async fn is_repo_in_private_project(&self, repo_id: String) -> Result<bool, String> {
        self.run_db(move |conn| {
            let flag: Option<i64> = conn
                .query_row(
                    "SELECT p.is_private
                     FROM project_repos r
                     LEFT JOIN projects p ON p.id = r.project_id
                     WHERE r.id = ?1",
                    params![&repo_id],
                    |r| r.get::<_, Option<i64>>(0).map(|v| v.unwrap_or(0)),
                )
                .optional()
                .map_err(|e| format!("查詢儲存庫隱私歸屬失敗：{}", e))?;
            Ok(flag.unwrap_or(0) != 0)
        })
        .await
    }

    pub async fn is_writing_work_in_private_project(&self, work_id: String) -> Result<bool, String> {
        self.run_db(move |conn| {
            let flag: Option<i64> = conn
                .query_row(
                    "SELECT p.is_private
                     FROM writing_works w
                     LEFT JOIN projects p ON p.id = w.project_id
                     WHERE w.id = ?1",
                    params![&work_id],
                    |r| r.get::<_, Option<i64>>(0).map(|v| v.unwrap_or(0)),
                )
                .optional()
                .map_err(|e| format!("查詢作品隱私歸屬失敗：{}", e))?;
            Ok(flag.unwrap_or(0) != 0)
        })
        .await
    }

    pub async fn is_writing_chapter_in_private_project(
        &self,
        chapter_id: String,
    ) -> Result<bool, String> {
        self.run_db(move |conn| {
            let flag: Option<i64> = conn
                .query_row(
                    "SELECT p.is_private
                     FROM writing_chapters c
                     INNER JOIN writing_works w ON w.id = c.work_id
                     LEFT JOIN projects p ON p.id = w.project_id
                     WHERE c.id = ?1",
                    params![&chapter_id],
                    |r| r.get::<_, Option<i64>>(0).map(|v| v.unwrap_or(0)),
                )
                .optional()
                .map_err(|e| format!("查詢章節隱私歸屬失敗：{}", e))?;
            Ok(flag.unwrap_or(0) != 0)
        })
        .await
    }

    pub async fn is_writing_lore_in_private_project(&self, lore_id: String) -> Result<bool, String> {
        self.run_db(move |conn| {
            let flag: Option<i64> = conn
                .query_row(
                    "SELECT p.is_private
                     FROM writing_lore_entries l
                     INNER JOIN writing_works w ON w.id = l.work_id
                     LEFT JOIN projects p ON p.id = w.project_id
                     WHERE l.id = ?1",
                    params![&lore_id],
                    |r| r.get::<_, Option<i64>>(0).map(|v| v.unwrap_or(0)),
                )
                .optional()
                .map_err(|e| format!("查詢設定條目隱私歸屬失敗：{}", e))?;
            Ok(flag.unwrap_or(0) != 0)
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
            is_private: None,
        }
    }

    fn temp_store(name: &str) -> (ChatStore, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("gufo_projects_{}_{}", name, now_unix_millis()));
        (ChatStore::with_db_path(dir.join("chat.db")), dir)
    }

    #[tokio::test]
    async fn test_project_crud() {
        let (store, dir) = temp_store("crud");
        assert!(store.create_project(input("  ")).await.is_err());

        let created = store
            .create_project(ProjectInput {
                name: " 小說 ".into(),
                instructions: " 用第一人稱 ".into(),
                incognito_default: true,
                workspace_path: " D:\\Code\\Demo ".into(),
                tab_prefs: None,
                is_private: None,
            })
            .await
            .unwrap();
        assert_eq!((created.name.as_str(), created.instructions.as_str()), ("小說", "用第一人稱"));
        assert!(created.incognito_default);
        assert_eq!(created.workspace_path, "D:\\Code\\Demo");
        assert!(!created.is_private);
        assert_eq!(store.list_projects(true).await.unwrap(), vec![created.clone()]);

        let updated = store
            .update_project(
                created.id.clone(),
                ProjectInput {
                    name: "散文".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: " D:\\Code\\Updated ".into(),
                    tab_prefs: None,
                    is_private: None,
                },
            )
            .await
            .unwrap();
        assert_eq!((updated.name.as_str(), updated.instructions.as_str()), ("散文", ""));
        assert!(!updated.incognito_default);
        assert_eq!(updated.workspace_path, "D:\\Code\\Updated");
        assert!(store.update_project("missing".into(), input("x")).await.is_err());

        let id = Some(created.id.clone());
        assert_eq!(store.existing_project(id.clone()).await.unwrap(), id);
        store.delete_project(created.id, false).await.unwrap();
        assert_eq!(store.existing_project(id).await.unwrap(), None);
        assert!(store.list_projects(true).await.unwrap().is_empty());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_sessions_are_scoped_to_projects() {
        let (store, dir) = temp_store("scope");
        let a = store.create_project(input("A")).await.unwrap().id;
        let b = store.create_project(input("B")).await.unwrap().id;
        let create = |project: Option<&String>, title: &str| {
            store.create_session(project.cloned(), Some(title.to_string()), None, None)
        };
        let titles = async |project: Option<&String>, query: Option<&str>| {
            store
                .list_sessions(project.cloned(), query.map(Into::into))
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
    async fn test_project_tab_prefs_scoped_per_project_and_general() {
        let (store, dir) = temp_store("tab_prefs");
        let a = store.create_project(input("A")).await.unwrap().id;
        let b = store.create_project(input("B")).await.unwrap().id;

        // 專案 A 隱藏「總覽」與「音樂」，將「文本」移到首位
        let prefs_a = store
            .set_project_tab_prefs(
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
        let projects = store.list_projects(true).await.unwrap();
        assert_eq!(projects.iter().find(|p| p.id == a).unwrap().tab_prefs, Some(prefs_a.clone()));
        assert_eq!(projects.iter().find(|p| p.id == b).unwrap().tab_prefs, None);
        assert_eq!(store.get_general_tab_prefs().await.unwrap(), None);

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
                    is_private: None,
                },
            )
            .await
            .unwrap();
        assert_eq!(updated_a.tab_prefs, Some(prefs_a));

        // 嘗試隱藏全部 7 項時，自動保留第一個分頁
        let guard_general = store
            .set_project_tab_prefs(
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
        assert_eq!(store.get_general_tab_prefs().await.unwrap(), Some(guard_general));

        // 還原專案 B / 一般 為預設後應回傳 None
        assert_eq!(store.set_project_tab_prefs(None, None).await.unwrap(), None);
        assert_eq!(store.get_general_tab_prefs().await.unwrap(), None);
        assert!(store.set_project_tab_prefs(Some("missing".into()), None).await.is_err());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_private_project_filtering_and_ownership_checks() {
        let (store, dir) = temp_store("private");
        let pub_proj = store
            .create_project(ProjectInput {
                name: "公開專案".into(),
                instructions: String::new(),
                incognito_default: false,
                workspace_path: String::new(),
                tab_prefs: None,
                is_private: Some(false),
            })
            .await
            .unwrap();
        let priv_proj = store
            .create_project(ProjectInput {
                name: "隱私專案".into(),
                instructions: String::new(),
                incognito_default: false,
                workspace_path: String::new(),
                tab_prefs: None,
                is_private: Some(true),
            })
            .await
            .unwrap();

        assert!(store.has_private_projects().await.unwrap());
        assert!(!store.is_project_private(pub_proj.id.clone()).await.unwrap());
        assert!(store.is_project_private(priv_proj.id.clone()).await.unwrap());
        assert_eq!(
            store.list_projects(false).await.unwrap().into_iter().map(|p| p.id).collect::<Vec<_>>(),
            vec![pub_proj.id.clone()]
        );
        assert_eq!(store.list_projects(true).await.unwrap().len(), 2);

        // update_project 未傳 is_private 時保留原本的隱私狀態
        let updated = store
            .update_project(
                priv_proj.id.clone(),
                ProjectInput {
                    name: "隱私專案改名".into(),
                    instructions: "保留隱私".into(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                    is_private: None,
                },
            )
            .await
            .unwrap();
        assert!(updated.is_private);
        assert!(store.is_project_private(priv_proj.id.clone()).await.unwrap());

        // 建立對話並檢查歸屬
        let priv_sess = store
            .create_session(Some(priv_proj.id.clone()), Some("秘密對話".into()), None, None)
            .await
            .unwrap();
        let pub_sess = store
            .create_session(Some(pub_proj.id.clone()), Some("公開對話".into()), None, None)
            .await
            .unwrap();
        assert!(store.is_session_in_private_project(priv_sess.id).await.unwrap());
        assert!(!store.is_session_in_private_project(pub_sess.id).await.unwrap());

        // 建立作品與預設第一章，並檢查歸屬
        let priv_work = store
            .create_writing_work(crate::writing_store::WritingWorkInput {
                project_id: Some(priv_proj.id.clone()),
                title: "秘密文稿".into(),
                kind: crate::writing_store::WritingWorkKind::Book,
                summary: String::new(),
                style_prompt: String::new(),
                tags: Vec::new(),
                status: crate::writing_store::WritingStatus::Draft,
                initial_content: None,
            })
            .await
            .unwrap();
        let chapter_id = priv_work.chapters[0].id.clone();
        let lore = store
            .create_writing_lore(crate::writing_store::WritingLoreInput {
                work_id: priv_work.work.id.clone(),
                category: crate::writing_store::LoreCategory::Note,
                title: "設定".into(),
                aliases: String::new(),
                content: "內容".into(),
            })
            .await
            .unwrap();
        assert!(store.is_writing_work_in_private_project(priv_work.work.id).await.unwrap());
        assert!(store.is_writing_chapter_in_private_project(chapter_id).await.unwrap());
        assert!(store.is_writing_lore_in_private_project(lore.id).await.unwrap());

        // 刪除隱私專案後狀態歸零
        store.delete_project(priv_proj.id, true).await.unwrap();
        assert!(!store.has_private_projects().await.unwrap());
        assert_eq!(store.list_projects(true).await.unwrap().len(), 1);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_converting_public_project_to_private_preserves_all_contents() {
        let (store, dir) = temp_store("convert_private");
        let prefs = ProjectTabPrefs {
            order: vec!["writing".into(), "chat".into()],
            hidden: vec!["music".into()],
        };
        let proj = store
            .create_project(ProjectInput {
                name: "原有專案".into(),
                instructions: "原有指示".into(),
                incognito_default: true,
                workspace_path: "D:\\Code\\Demo".into(),
                tab_prefs: Some(prefs.clone()),
                is_private: Some(false),
            })
            .await
            .unwrap();

        let sess = store
            .create_session(Some(proj.id.clone()), Some("既有對話".into()), None, None)
            .await
            .unwrap();
        let media = store
            .save_media(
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
            .create_writing_work(crate::writing_store::WritingWorkInput {
                project_id: Some(proj.id.clone()),
                title: "既有作品".into(),
                kind: crate::writing_store::WritingWorkKind::Book,
                summary: String::new(),
                style_prompt: String::new(),
                tags: Vec::new(),
                status: crate::writing_store::WritingStatus::Draft,
                initial_content: None,
            })
            .await
            .unwrap();
        let repo_dir = dir.join("linked-repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let repo = store
            .link_local_repo(
                Some(proj.id.clone()),
                repo_dir.to_string_lossy().to_string(),
                Some("既有Repo".into()),
            )
            .await
            .unwrap();

        // 轉為隱私專案（同時保留原本 incognito_default）
        let updated = store
            .update_project(
                proj.id.clone(),
                ProjectInput {
                    name: proj.name.clone(),
                    instructions: proj.instructions.clone(),
                    incognito_default: true,
                    workspace_path: proj.workspace_path.clone(),
                    tab_prefs: None,
                    is_private: Some(true),
                },
            )
            .await
            .unwrap();
        assert!(updated.is_private);
        assert!(updated.incognito_default);
        assert_eq!(updated.tab_prefs.as_ref().unwrap().order[0], "writing");
        assert_eq!(updated.tab_prefs.as_ref().unwrap().hidden, vec!["music"]);

        // 所有關聯資料都完整保留
        assert_eq!(
            store.list_sessions(Some(proj.id.clone()), None).await.unwrap()[0].id,
            sess.id
        );
        assert_eq!(
            store
                .list_media(Some(proj.id.clone()), crate::media_store::MediaKind::Speech)
                .await
                .unwrap()[0]
                .id,
            media.id
        );
        assert_eq!(
            store.list_writing_works(Some(proj.id.clone()), None).await.unwrap()[0].id,
            work.work.id
        );
        assert_eq!(store.list_repos(Some(proj.id.clone())).await.unwrap()[0].id, repo.id);

        // 未解鎖清單隱藏，已解鎖清單完整回傳
        assert!(store.list_projects(false).await.unwrap().is_empty());
        assert_eq!(store.list_projects(true).await.unwrap()[0].id, proj.id);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
