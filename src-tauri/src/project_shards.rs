//! 依專案切分的 SQLite 分片管理（`gufo-projects/<shard_key>/`）。
//! 每個專案各自擁有獨立的 `workspace.db`、`gallery.db` 與 `chat-media/` 目錄，
//! 主資料庫僅保留輕量路由索引、專案清單與跨專案共享關聯。

use crate::environment_lock::PUBLIC_ENVIRONMENT_ID;
use rusqlite::Connection;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) const PROJECT_WORKSPACE_SCHEMA_VERSION: i64 = 2;
pub(crate) const PROJECT_GALLERY_SCHEMA_VERSION: i64 = 1;
pub(crate) const PROJECTS_DIR_NAME: &str = "gufo-projects";
const WORKSPACE_DB_FILE: &str = "workspace.db";
const GALLERY_DB_FILE: &str = "gallery.db";
const CHAT_MEDIA_DIR_NAME: &str = "chat-media";
const MAX_OPEN_SHARDS: usize = 24;

pub(crate) fn projects_dir_from_db_path(db_path: &Path) -> PathBuf {
    db_path.with_file_name(PROJECTS_DIR_NAME)
}

/// 計算專案或環境「一般」空間的穩定分片名稱。
/// 命名專案直接使用其不可變 `project_id`，跨環境移動專案時不需重新命名資料夾。
pub(crate) fn shard_key(environment_id: &str, project_id: Option<&str>) -> String {
    if let Some(pid) = project_id.map(str::trim).filter(|s| !s.is_empty()) {
        return pid.to_string();
    }
    if environment_id == PUBLIC_ENVIRONMENT_ID || environment_id.trim().is_empty() {
        "_general".to_string()
    } else {
        format!("_general_{}", environment_id.trim())
    }
}

pub(crate) fn validate_shard_key(shard: &str) -> Result<(), String> {
    if shard.is_empty()
        || shard.starts_with('.')
        || shard.contains('/')
        || shard.contains('\\')
        || shard.contains("..")
        || !shard
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(format!("無效的專案分片名稱：{}", shard));
    }
    Ok(())
}

/// 版本 2：對話訊息的 Context 壓縮摘要。
/// 以欄位是否存在判斷，舊版程式開啟過新版分片（會把版本寫回 1）之後也不會重複新增。
fn add_compaction_column(conn: &Connection) -> Result<(), String> {
    let exists: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM pragma_table_info('chat_messages') WHERE name = 'compaction_json'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| format!("檢查專案資料庫欄位失敗：{}", e))?;
    if !exists {
        conn.execute_batch("ALTER TABLE chat_messages ADD COLUMN compaction_json TEXT;")
            .map_err(|e| format!("升級專案資料庫失敗：{}", e))?;
    }
    Ok(())
}

fn init_project_workspace_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;

         CREATE TABLE IF NOT EXISTS chat_sessions (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT,
           title TEXT NOT NULL,
           system_prompt TEXT NOT NULL DEFAULT '',
           model_name TEXT NOT NULL DEFAULT '',
           pinned INTEGER NOT NULL DEFAULT 0,
           session_kind TEXT NOT NULL DEFAULT 'chat',
           repo_id TEXT,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_ws_chat_sessions_order
           ON chat_sessions(environment_id, session_kind, pinned DESC, updated_at DESC);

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
           compaction_json TEXT,
           PRIMARY KEY (session_id, id)
         );

         CREATE INDEX IF NOT EXISTS idx_ws_chat_messages_seq
           ON chat_messages(session_id, seq);

         CREATE TABLE IF NOT EXISTS media_items (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           kind TEXT NOT NULL,
           project_id TEXT,
           prompt TEXT NOT NULL,
           format TEXT,
           details_json TEXT NOT NULL,
           elapsed_ms INTEGER NOT NULL,
           created_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_ws_media_items_kind
           ON media_items(environment_id, kind, created_at DESC);

         CREATE TABLE IF NOT EXISTS writing_works (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT,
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

         CREATE INDEX IF NOT EXISTS idx_ws_writing_works_order
           ON writing_works(environment_id, pinned DESC, updated_at DESC);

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

         CREATE INDEX IF NOT EXISTS idx_ws_writing_chapters_seq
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

         CREATE INDEX IF NOT EXISTS idx_ws_writing_lore_cat
           ON writing_lore_entries(work_id, category, seq ASC, updated_at DESC);

         CREATE TABLE IF NOT EXISTS writing_shared_lore_entries (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT,
           category TEXT NOT NULL DEFAULT 'character',
           title TEXT NOT NULL,
           aliases TEXT NOT NULL DEFAULT '',
           content TEXT NOT NULL DEFAULT '',
           seq INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_ws_shared_lore_cat
           ON writing_shared_lore_entries(environment_id, project_id, category, seq ASC);",
    )
    .map_err(|e| format!("初始化專案資料庫結構失敗：{}", e))?;
    add_compaction_column(conn)?;

    conn.pragma_update(None, "user_version", PROJECT_WORKSPACE_SCHEMA_VERSION)
        .map_err(|e| format!("更新專案資料庫版本失敗：{}", e))
}

fn init_project_gallery_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;

         CREATE TABLE IF NOT EXISTS gallery_folders (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT,
           parent_id TEXT REFERENCES gallery_folders(id) ON DELETE CASCADE,
           name TEXT NOT NULL,
           sort_order INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_pg_gallery_folders_scope
           ON gallery_folders(environment_id, project_id, parent_id, sort_order ASC, name ASC);

         CREATE TABLE IF NOT EXISTS gallery_images (
           id TEXT PRIMARY KEY,
           environment_id TEXT NOT NULL DEFAULT 'public',
           project_id TEXT,
           file_path TEXT NOT NULL,
           thumb_path TEXT,
           prompt TEXT NOT NULL,
           negative_prompt TEXT NOT NULL DEFAULT '',
           model_name TEXT NOT NULL DEFAULT '',
           mode TEXT NOT NULL DEFAULT 'generate',
           size TEXT NOT NULL DEFAULT '',
           steps INTEGER NOT NULL DEFAULT 8,
           seed INTEGER,
           guidance_scale REAL NOT NULL DEFAULT 1.0,
           strength REAL NOT NULL DEFAULT 1.0,
           background TEXT NOT NULL DEFAULT 'auto',
           loras_json TEXT,
           elapsed_ms INTEGER NOT NULL DEFAULT 0,
           favorite INTEGER NOT NULL DEFAULT 0,
           source_ref_thumb TEXT,
           refs_json TEXT,
           tags_json TEXT,
           folder_id TEXT REFERENCES gallery_folders(id) ON DELETE SET NULL,
           created_at INTEGER NOT NULL
         );

         CREATE INDEX IF NOT EXISTS idx_pg_gallery_images_created
           ON gallery_images(environment_id, project_id, created_at DESC);
         CREATE INDEX IF NOT EXISTS idx_pg_gallery_images_folder
           ON gallery_images(environment_id, project_id, folder_id, created_at DESC);
         CREATE INDEX IF NOT EXISTS idx_pg_gallery_images_fav
           ON gallery_images(favorite, created_at DESC);",
    )
    .map_err(|e| format!("初始化專案畫廊資料庫結構失敗：{}", e))?;

    conn.pragma_update(None, "user_version", PROJECT_GALLERY_SCHEMA_VERSION)
        .map_err(|e| format!("更新專案畫廊資料庫版本失敗：{}", e))
}

fn touch_lru(lru: &mut VecDeque<String>, key: &str) {
    if let Some(pos) = lru.iter().position(|k| k == key) {
        lru.remove(pos);
    }
    lru.push_back(key.to_string());
}

fn ensure_shard_open<F>(
    shards: &mut HashMap<String, Connection>,
    lru: &mut VecDeque<String>,
    db_path: PathBuf,
    key: &str,
    init: F,
    label: &str,
) -> Result<(), String>
where
    F: FnOnce(&Connection) -> Result<(), String>,
{
    validate_shard_key(key)?;
    if shards.contains_key(key) {
        touch_lru(lru, key);
        return Ok(());
    }
    while shards.len() >= MAX_OPEN_SHARDS {
        let Some(oldest) = lru.pop_front() else {
            break;
        };
        shards.remove(&oldest);
    }
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("建立{label}目錄失敗：{}", e))?;
    }
    let conn = Connection::open(&db_path).map_err(|e| format!("開啟{label}失敗：{}", e))?;
    init(&conn)?;
    shards.insert(key.to_string(), conn);
    lru.push_back(key.to_string());
    Ok(())
}

fn remove_sqlite_side_files(dir: &Path, file_name: &str) {
    for suffix in ["", "-wal", "-shm"] {
        let p = dir.join(format!("{file_name}{suffix}"));
        if p.exists() {
            let _ = fs::remove_file(p);
        }
    }
}

/// 對話、語音音樂與文本創作使用的「主索引＋專案分片」資料庫內容。
pub(crate) struct ChatDbContext {
    pub index: Connection,
    shards: HashMap<String, Connection>,
    lru: VecDeque<String>,
    projects_dir: PathBuf,
}

impl ChatDbContext {
    pub(crate) fn new(index: Connection, projects_dir: PathBuf) -> Self {
        Self {
            index,
            shards: HashMap::new(),
            lru: VecDeque::new(),
            projects_dir,
        }
    }

    #[allow(dead_code)]
    pub(crate) fn projects_dir(&self) -> &Path {
        &self.projects_dir
    }

    pub(crate) fn shard_dir(&self, shard: &str) -> PathBuf {
        self.projects_dir.join(shard)
    }

    pub(crate) fn shard_db_path(&self, shard: &str) -> PathBuf {
        self.shard_dir(shard).join(WORKSPACE_DB_FILE)
    }

    pub(crate) fn chat_media_root(&self, shard: &str) -> PathBuf {
        self.shard_dir(shard).join(CHAT_MEDIA_DIR_NAME)
    }

    pub(crate) fn session_media_dir(&self, shard: &str, session_id: &str) -> PathBuf {
        self.chat_media_root(shard).join(session_id)
    }

    pub(crate) fn open_shard(&mut self, shard: &str) -> Result<&mut Connection, String> {
        let db_path = self.shard_db_path(shard);
        ensure_shard_open(
            &mut self.shards,
            &mut self.lru,
            db_path,
            shard,
            init_project_workspace_schema,
            "專案資料庫",
        )?;
        Ok(self.shards.get_mut(shard).expect("shard opened above"))
    }

    pub(crate) fn index_and_shard(
        &mut self,
        shard: &str,
    ) -> Result<(&mut Connection, &mut Connection), String> {
        let db_path = self.shard_db_path(shard);
        ensure_shard_open(
            &mut self.shards,
            &mut self.lru,
            db_path,
            shard,
            init_project_workspace_schema,
            "專案資料庫",
        )?;
        Ok((
            &mut self.index,
            self.shards.get_mut(shard).expect("shard opened above"),
        ))
    }

    /// 同時借用兩個不同專案分片連線（供跨分片搬移與複製使用）。
    pub(crate) fn index_and_two_shards(
        &mut self,
        first: &str,
        second: &str,
    ) -> Result<(&mut Connection, &mut Connection, &mut Connection), String> {
        if first == second {
            return Err("來源與目標分片相同".to_string());
        }
        let first_path = self.shard_db_path(first);
        let second_path = self.shard_db_path(second);
        ensure_shard_open(
            &mut self.shards,
            &mut self.lru,
            first_path,
            first,
            init_project_workspace_schema,
            "專案資料庫",
        )?;
        ensure_shard_open(
            &mut self.shards,
            &mut self.lru,
            second_path,
            second,
            init_project_workspace_schema,
            "專案資料庫",
        )?;
        let [Some(a), Some(b)] = self.shards.get_disjoint_mut([first, second]) else {
            return Err("取得跨專案分片連線失敗".to_string());
        };
        Ok((&mut self.index, a, b))
    }

    pub(crate) fn close_shard(&mut self, shard: &str) {
        self.shards.remove(shard);
        if let Some(pos) = self.lru.iter().position(|k| k == shard) {
            self.lru.remove(pos);
        }
    }

    /// 關閉並刪除某專案分片專屬的 `workspace.db*` 與 `chat-media/`。
    /// 使用非遞迴 `remove_dir`，避免誤刪另一端仍開啟中的 `gallery.db`。
    pub(crate) fn remove_workspace_shard(&mut self, shard: &str) {
        if validate_shard_key(shard).is_err() {
            return;
        }
        self.close_shard(shard);
        let dir = self.shard_dir(shard);
        remove_sqlite_side_files(&dir, WORKSPACE_DB_FILE);
        let media = self.chat_media_root(shard);
        if media.exists() {
            let _ = fs::remove_dir_all(media);
        }
        let _ = fs::remove_dir(&dir);
    }
}

/// 圖片畫廊使用的「主索引＋專案分片」資料庫內容。
pub(crate) struct GalleryDbContext {
    pub index: Connection,
    shards: HashMap<String, Connection>,
    lru: VecDeque<String>,
    projects_dir: PathBuf,
    pub default_output_dir: PathBuf,
}

impl GalleryDbContext {
    pub(crate) fn new(index: Connection, projects_dir: PathBuf, default_output_dir: PathBuf) -> Self {
        Self {
            index,
            shards: HashMap::new(),
            lru: VecDeque::new(),
            projects_dir,
            default_output_dir,
        }
    }

    #[allow(dead_code)]
    #[allow(dead_code)]
    pub(crate) fn projects_dir(&self) -> &Path {
        &self.projects_dir
    }

    pub(crate) fn shard_dir(&self, shard: &str) -> PathBuf {
        self.projects_dir.join(shard)
    }

    pub(crate) fn shard_db_path(&self, shard: &str) -> PathBuf {
        self.shard_dir(shard).join(GALLERY_DB_FILE)
    }

    pub(crate) fn open_shard(&mut self, shard: &str) -> Result<&mut Connection, String> {
        let db_path = self.shard_db_path(shard);
        ensure_shard_open(
            &mut self.shards,
            &mut self.lru,
            db_path,
            shard,
            init_project_gallery_schema,
            "專案畫廊資料庫",
        )?;
        Ok(self.shards.get_mut(shard).expect("shard opened above"))
    }

    pub(crate) fn index_and_shard(
        &mut self,
        shard: &str,
    ) -> Result<(&mut Connection, &mut Connection), String> {
        let db_path = self.shard_db_path(shard);
        ensure_shard_open(
            &mut self.shards,
            &mut self.lru,
            db_path,
            shard,
            init_project_gallery_schema,
            "專案畫廊資料庫",
        )?;
        Ok((
            &mut self.index,
            self.shards.get_mut(shard).expect("shard opened above"),
        ))
    }

    pub(crate) fn index_and_two_shards(
        &mut self,
        first: &str,
        second: &str,
    ) -> Result<(&mut Connection, &mut Connection, &mut Connection), String> {
        if first == second {
            return Err("來源與目標分片相同".to_string());
        }
        let first_path = self.shard_db_path(first);
        let second_path = self.shard_db_path(second);
        ensure_shard_open(
            &mut self.shards,
            &mut self.lru,
            first_path,
            first,
            init_project_gallery_schema,
            "專案畫廊資料庫",
        )?;
        ensure_shard_open(
            &mut self.shards,
            &mut self.lru,
            second_path,
            second,
            init_project_gallery_schema,
            "專案畫廊資料庫",
        )?;
        let [Some(a), Some(b)] = self.shards.get_disjoint_mut([first, second]) else {
            return Err("取得跨專案畫廊分片連線失敗".to_string());
        };
        Ok((&mut self.index, a, b))
    }

    pub(crate) fn close_shard(&mut self, shard: &str) {
        self.shards.remove(shard);
        if let Some(pos) = self.lru.iter().position(|k| k == shard) {
            self.lru.remove(pos);
        }
    }

    /// 關閉並刪除某專案分片專屬的 `gallery.db*`。
    pub(crate) fn remove_gallery_shard(&mut self, shard: &str) {
        if validate_shard_key(shard).is_err() {
            return;
        }
        self.close_shard(shard);
        let dir = self.shard_dir(shard);
        remove_sqlite_side_files(&dir, GALLERY_DB_FILE);
        let _ = fs::remove_dir(&dir);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_shard_key_and_validation() {
        assert_eq!(shard_key("public", None), "_general");
        assert_eq!(shard_key("public", Some("")), "_general");
        assert_eq!(shard_key("env_work", None), "_general_env_work");
        assert_eq!(shard_key("public", Some("proj-123")), "proj-123");
        assert_eq!(shard_key("env_work", Some("proj-123")), "proj-123");
        assert!(validate_shard_key("_general").is_ok());
        assert!(validate_shard_key("proj-1_a").is_ok());
        assert!(validate_shard_key("../evil").is_err());
        assert!(validate_shard_key("a/b").is_err());
        assert!(validate_shard_key(".hidden").is_err());
    }

    #[test]
    fn test_workspace_v1_gains_compaction_column_without_data_loss() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE chat_messages (
               id TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
               role TEXT NOT NULL, content TEXT NOT NULL, reasoning TEXT,
               reasoning_duration_ms INTEGER, images_json TEXT, attachments_json TEXT,
               metrics_json TEXT, rag_meta_json TEXT, web_meta_json TEXT, tool_traces_json TEXT,
               is_error INTEGER NOT NULL DEFAULT 0, exclude_from_context INTEGER NOT NULL DEFAULT 0,
               timestamp INTEGER NOT NULL, PRIMARY KEY (session_id, id)
             );
             INSERT INTO chat_messages (id, session_id, seq, role, content, timestamp)
               VALUES ('m1', 's1', 0, 'user', '原有訊息', 1);
             PRAGMA user_version = 1;",
        )
        .unwrap();

        // 執行兩次：舊版程式開啟後版本會回到 1，不可因重複新增欄位而失敗
        add_compaction_column(&conn).unwrap();
        add_compaction_column(&conn).unwrap();

        let (content, compaction): (String, Option<String>) = conn
            .query_row(
                "SELECT content, compaction_json FROM chat_messages WHERE id = 'm1'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(content, "原有訊息");
        assert!(compaction.is_none());
    }
}
