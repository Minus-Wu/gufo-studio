use crate::chat_store::{ChatSessionSummary, ChatStore, next_id};
use crate::gufo_manager::now_unix_millis;
use crate::image_gallery::ImageGalleryItem;
use crate::media_store::{MediaItem, delete_rows, remove_files};
use crate::project_repos::{ProjectRepo, delete_project_repos_rows, safe_remove_managed_dir};
use crate::writing_store::WritingWorkSummary;
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::path::Path;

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
    Ok(Project {
        id: r.get(0)?,
        name: r.get(1)?,
        instructions: r.get(2)?,
        incognito_default: r.get::<_, i64>(3)? != 0,
        workspace_path: r.get(4)?,
        created_at: r.get::<_, i64>(5)?.max(0) as u64,
        updated_at: r.get::<_, i64>(6)?.max(0) as u64,
    })
}

/// 專案與對話存在同一個資料庫，刪除專案時才能在同一筆交易中處理其中的對話。
impl ChatStore {
    pub async fn list_projects(&self) -> Result<Vec<Project>, String> {
        self.run_db(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, instructions, incognito_default, workspace_path, created_at, updated_at
                     FROM projects ORDER BY created_at ASC, id ASC",
                )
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
            let project = Project {
                id: next_id("proj"),
                name: input.name,
                instructions: input.instructions,
                incognito_default: input.incognito_default,
                workspace_path: input.workspace_path,
                created_at: now,
                updated_at: now,
            };
            conn.execute(
                "INSERT INTO projects (id, name, instructions, incognito_default, workspace_path, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                params![
                    project.id,
                    project.name,
                    project.instructions,
                    i64::from(project.incognito_default),
                    project.workspace_path,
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
            conn.query_row(
                "UPDATE projects
                 SET name = ?1, instructions = ?2, incognito_default = ?3, workspace_path = ?4, updated_at = ?5
                 WHERE id = ?6
                 RETURNING id, name, instructions, incognito_default, workspace_path, created_at, updated_at",
                params![
                    input.name,
                    input.instructions,
                    i64::from(input.incognito_default),
                    input.workspace_path,
                    now_unix_millis() as i64,
                    &id,
                ],
                map_project,
            )
            .optional()
            .map_err(|e| format!("更新專案失敗：{}", e))?
            .ok_or_else(|| "找不到指定的專案".to_string())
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
            })
            .await
            .unwrap();
        assert_eq!((created.name.as_str(), created.instructions.as_str()), ("小說", "用第一人稱"));
        assert!(created.incognito_default);
        assert_eq!(created.workspace_path, "D:\\Code\\Demo");
        assert_eq!(store.list_projects().await.unwrap(), vec![created.clone()]);

        let updated = store
            .update_project(
                created.id.clone(),
                ProjectInput {
                    name: "散文".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: " D:\\Code\\Updated ".into(),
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
        assert!(store.list_projects().await.unwrap().is_empty());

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
}
