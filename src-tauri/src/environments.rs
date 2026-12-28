use crate::chat_store::{ChatStore, first_project_id, lookup_owner_shard, next_id, relocate_session_sync};
use crate::environment_lock::{PUBLIC_ENVIRONMENT_ID, PUBLIC_ENVIRONMENT_NAME};
use crate::gufo_manager::now_unix_millis;
use crate::media_store::{delete_rows, relocate_media_sync, remove_files};
use crate::project_repos::safe_remove_managed_dir;
use crate::project_shards::shard_key;
use crate::writing_shared_lore::relocate_shared_lore_sync;
use crate::writing_store::relocate_writing_work_sync;
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::path::Path;

/// `workspace_settings` 中用來儲存各環境「一般」空間分頁設定的鍵名。
/// 預設公開環境沿用舊鍵名 `general_tab_prefs` 以保持完全相容。
pub fn general_tab_prefs_key(environment_id: &str) -> String {
    if environment_id == PUBLIC_ENVIRONMENT_ID {
        "general_tab_prefs".to_string()
    } else {
        format!("general_tab_prefs:{}", environment_id)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentRow {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentSummary {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub has_password: bool,
    pub project_count: usize,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentState {
    pub active_environment_id: String,
    pub environments: Vec<EnvironmentSummary>,
    pub auto_lock_minutes: u32,
    pub lock_on_minimize: bool,
    /// 目前環境以密碼畫面遮住；重新載入介面時據此恢復遮住的狀態。
    pub covered: bool,
}

fn map_env_row(r: &Row<'_>) -> rusqlite::Result<EnvironmentRow> {
    Ok(EnvironmentRow {
        id: r.get(0)?,
        name: r.get(1)?,
        sort_order: r.get(2)?,
        created_at: r.get::<_, i64>(3)?.max(0) as u64,
        updated_at: r.get::<_, i64>(4)?.max(0) as u64,
    })
}

fn validate_env_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("環境名稱不可為空白".to_string());
    }
    Ok(trimmed.to_string())
}

impl ChatStore {
    pub async fn list_environments(&self) -> Result<Vec<(EnvironmentRow, usize)>, String> {
        self.run_db(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT e.id, e.name, e.sort_order, e.created_at, e.updated_at,
                            (SELECT COUNT(*) FROM projects p WHERE p.environment_id = e.id)
                     FROM environments e
                     ORDER BY CASE WHEN e.id = ?1 THEN 0 ELSE 1 END,
                              e.sort_order ASC,
                              e.created_at ASC,
                              e.id ASC",
                )
                .map_err(|e| format!("查詢環境清單失敗：{}", e))?;
            stmt.query_map(params![PUBLIC_ENVIRONMENT_ID], |r| {
                let row = map_env_row(r)?;
                let count = r.get::<_, i64>(5)?.max(0) as usize;
                Ok((row, count))
            })
            .and_then(|rows| rows.collect())
            .map_err(|e| format!("讀取環境清單失敗：{}", e))
        })
        .await
    }

    pub async fn get_environment_name(&self, id: String) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT name FROM environments WHERE id = ?1",
                params![&id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢環境名稱失敗：{}", e))
        })
        .await
    }

    pub async fn environment_exists(&self, id: String) -> Result<bool, String> {
        if id == PUBLIC_ENVIRONMENT_ID {
            return Ok(true);
        }
        self.run_db(move |conn| {
            let found: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM environments WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("檢查環境是否存在失敗：{}", e))?;
            Ok(found.is_some())
        })
        .await
    }

    pub async fn create_environment(&self, name: String) -> Result<EnvironmentRow, String> {
        let clean_name = validate_env_name(&name)?;
        self.run_db(move |conn| {
            let now = now_unix_millis();
            let max_order: i64 = conn
                .query_row("SELECT COALESCE(MAX(sort_order), 0) FROM environments", [], |r| r.get(0))
                .unwrap_or(0);
            let row = EnvironmentRow {
                id: next_id("env"),
                name: clean_name,
                sort_order: max_order + 1,
                created_at: now,
                updated_at: now,
            };
            conn.execute(
                "INSERT INTO environments (id, name, sort_order, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?4)",
                params![row.id, row.name, row.sort_order, now as i64],
            )
            .map_err(|e| format!("建立環境失敗：{}", e))?;
            Ok(row)
        })
        .await
    }

    pub async fn rename_environment(&self, id: String, name: String) -> Result<EnvironmentRow, String> {
        if id == PUBLIC_ENVIRONMENT_ID {
            return Err(format!("預設「{}」環境不可更名", PUBLIC_ENVIRONMENT_NAME));
        }
        let clean_name = validate_env_name(&name)?;
        self.run_db(move |conn| {
            let now = now_unix_millis() as i64;
            conn.query_row(
                "UPDATE environments SET name = ?1, updated_at = ?2 WHERE id = ?3
                 RETURNING id, name, sort_order, created_at, updated_at",
                params![clean_name, now, &id],
                map_env_row,
            )
            .optional()
            .map_err(|e| format!("更新環境名稱失敗：{}", e))?
            .ok_or_else(|| "找不到指定的環境".to_string())
        })
        .await
    }

    /// 刪除指定環境。若 `delete_contents` 為 true，一併刪除該環境下所有專案、對話、
    /// 語音音樂、文本創作與受控 Git Repo；否則全部遷移回「公開」環境。
    /// 回傳受影響的 managed repo 實體路徑，供呼叫端停止終端機任務。
    pub async fn delete_environment(
        &self,
        id: String,
        delete_contents: bool,
    ) -> Result<Vec<String>, String> {
        if id == PUBLIC_ENVIRONMENT_ID {
            return Err(format!("預設「{}」環境不可刪除", PUBLIC_ENVIRONMENT_NAME));
        }
        let audio_dir = self.audio_dir();
        let repos_dir = self.repos_dir();
        self.run_ctx(move |ctx| {
            let exists: Option<i64> = ctx
                .index
                .query_row(
                    "SELECT 1 FROM environments WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("檢查環境失敗：{}", e))?;
            if exists.is_none() {
                return Err("找不到指定的環境".to_string());
            }

            let managed_repo_paths: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT local_path FROM project_repos
                         WHERE environment_id = ?1 AND storage_mode = 'managed'",
                    )
                    .map_err(|e| format!("查詢環境儲存庫失敗：{}", e))?;
                stmt.query_map(params![&id], |r| r.get::<_, String>(0))
                    .and_then(|iter| iter.collect())
                    .map_err(|e| format!("讀取環境儲存庫失敗：{}", e))?
            };

            let project_ids: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare("SELECT id FROM projects WHERE environment_id = ?1")
                    .map_err(|e| format!("查詢環境專案清單失敗：{}", e))?;
                stmt.query_map(params![&id], |r| r.get::<_, String>(0))
                    .and_then(|iter| iter.collect())
                    .map_err(|e| format!("讀取環境專案清單失敗：{}", e))?
            };
            let env_general_shard = shard_key(&id, None);
            let public_general_shard = shard_key(PUBLIC_ENVIRONMENT_ID, None);

            let mut audio_files = Vec::new();
            let mut dirs_to_remove = Vec::new();

            if delete_contents {
                let media_entries: Vec<(String, String)> = {
                    let mut stmt = ctx
                        .index
                        .prepare(
                            "SELECT media_id, owner_shard FROM media_item_index WHERE environment_id = ?1",
                        )
                        .map_err(|e| format!("查詢環境語音音樂失敗：{}", e))?;
                    stmt.query_map(params![&id], |r| Ok((r.get(0)?, r.get(1)?)))
                        .and_then(|iter| iter.collect())
                        .map_err(|e| format!("讀取環境語音音樂失敗：{}", e))?
                };
                for (mid, owner) in media_entries {
                    let shard = ctx.open_shard(&owner)?;
                    audio_files.extend(delete_rows(shard, "id = ?1", &mid)?);
                }

                let tx = ctx
                    .index
                    .transaction()
                    .map_err(|e| format!("開啟刪除環境交易失敗：{}", e))?;
                for table in [
                    "chat_session_index",
                    "media_item_index",
                    "writing_work_index",
                    "writing_shared_lore_index",
                    "project_repos",
                    "projects",
                ] {
                    tx.execute(
                        &format!("DELETE FROM {table} WHERE environment_id = ?1"),
                        params![&id],
                    )
                    .map_err(|e| format!("刪除環境資料失敗 ({table})：{e}"))?;
                }
                tx.execute(
                    "DELETE FROM workspace_settings WHERE key = ?1",
                    params![general_tab_prefs_key(&id)],
                )
                .map_err(|e| format!("清除環境分頁設定失敗：{}", e))?;
                tx.execute("DELETE FROM environments WHERE id = ?1", params![&id])
                    .map_err(|e| format!("刪除環境失敗：{}", e))?;
                tx.commit()
                    .map_err(|e| format!("提交刪除環境交易失敗：{}", e))?;

                for pid in project_ids {
                    ctx.remove_workspace_shard(&pid);
                }
                ctx.remove_workspace_shard(&env_general_shard);
                dirs_to_remove = managed_repo_paths.clone();
            } else {
                // 將該環境底下所有「一般」分片的項目搬移至公開環境的 _general 分片
                let gen_sessions: Vec<String> = {
                    let mut stmt = ctx
                        .index
                        .prepare(
                            "SELECT session_id FROM chat_session_index WHERE owner_shard = ?1",
                        )
                        .map_err(|e| format!("查詢環境對話失敗：{}", e))?;
                    stmt.query_map(params![&env_general_shard], |r| r.get(0))
                        .and_then(|iter| iter.collect())
                        .map_err(|e| format!("讀取環境對話失敗：{}", e))?
                };
                for sid in gen_sessions {
                    relocate_session_sync(
                        ctx,
                        &sid,
                        &env_general_shard,
                        &public_general_shard,
                        None,
                        PUBLIC_ENVIRONMENT_ID,
                    )?;
                }

                let gen_media: Vec<String> = {
                    let mut stmt = ctx
                        .index
                        .prepare("SELECT media_id FROM media_item_index WHERE owner_shard = ?1")
                        .map_err(|e| format!("查詢環境語音音樂失敗：{}", e))?;
                    stmt.query_map(params![&env_general_shard], |r| r.get(0))
                        .and_then(|iter| iter.collect())
                        .map_err(|e| format!("讀取環境語音音樂失敗：{}", e))?
                };
                for mid in gen_media {
                    relocate_media_sync(
                        ctx,
                        &mid,
                        &env_general_shard,
                        &public_general_shard,
                        None,
                        PUBLIC_ENVIRONMENT_ID,
                    )?;
                }

                let gen_works: Vec<String> = {
                    let mut stmt = ctx
                        .index
                        .prepare("SELECT work_id FROM writing_work_index WHERE owner_shard = ?1")
                        .map_err(|e| format!("查詢環境文本作品失敗：{}", e))?;
                    stmt.query_map(params![&env_general_shard], |r| r.get(0))
                        .and_then(|iter| iter.collect())
                        .map_err(|e| format!("讀取環境文本作品失敗：{}", e))?
                };
                for wid in gen_works {
                    relocate_writing_work_sync(
                        ctx,
                        &wid,
                        &env_general_shard,
                        &public_general_shard,
                        None,
                        PUBLIC_ENVIRONMENT_ID,
                    )?;
                }

                let gen_shared: Vec<String> = {
                    let mut stmt = ctx
                        .index
                        .prepare(
                            "SELECT lore_id FROM writing_shared_lore_index WHERE owner_shard = ?1",
                        )
                        .map_err(|e| format!("查詢環境共用設定集失敗：{}", e))?;
                    stmt.query_map(params![&env_general_shard], |r| r.get(0))
                        .and_then(|iter| iter.collect())
                        .map_err(|e| format!("讀取環境共用設定集失敗：{}", e))?
                };
                for slid in gen_shared {
                    relocate_shared_lore_sync(
                        ctx,
                        &slid,
                        &env_general_shard,
                        &public_general_shard,
                        None,
                        PUBLIC_ENVIRONMENT_ID,
                    )?;
                }

                // 命名專案分片不需要搬移資料夾，只需更新 environment_id
                for pid in &project_ids {
                    let shard = ctx.open_shard(pid)?;
                    for table in [
                        "chat_sessions",
                        "media_items",
                        "writing_works",
                        "writing_shared_lore_entries",
                    ] {
                        shard
                            .execute(
                                &format!("UPDATE {table} SET environment_id = ?1 WHERE environment_id = ?2"),
                                params![PUBLIC_ENVIRONMENT_ID, &id],
                            )
                            .map_err(|e| format!("更新專案分片環境歸屬失敗 ({table})：{e}"))?;
                    }
                }

                let tx = ctx
                    .index
                    .transaction()
                    .map_err(|e| format!("開啟遷移環境交易失敗：{}", e))?;
                for table in [
                    "projects",
                    "project_repos",
                    "chat_session_index",
                    "media_item_index",
                    "writing_work_index",
                    "writing_shared_lore_index",
                ] {
                    tx.execute(
                        &format!(
                            "UPDATE {table} SET environment_id = ?1 WHERE environment_id = ?2"
                        ),
                        params![PUBLIC_ENVIRONMENT_ID, &id],
                    )
                    .map_err(|e| format!("將環境資料移回公開環境失敗 ({table})：{e}"))?;
                }
                tx.execute(
                    "DELETE FROM workspace_settings WHERE key = ?1",
                    params![general_tab_prefs_key(&id)],
                )
                .map_err(|e| format!("清除環境分頁設定失敗：{}", e))?;
                tx.execute("DELETE FROM environments WHERE id = ?1", params![&id])
                    .map_err(|e| format!("刪除環境失敗：{}", e))?;
                tx.commit()
                    .map_err(|e| format!("提交刪除環境交易失敗：{}", e))?;

                ctx.remove_workspace_shard(&env_general_shard);
            }

            if !audio_files.is_empty() {
                remove_files(&audio_dir, &audio_files);
            }
            for repo_path in dirs_to_remove {
                safe_remove_managed_dir(&repos_dir, Path::new(&repo_path));
            }

            Ok(managed_repo_paths)
        })
        .await
    }

    /// 將單一專案及其底下所有對話、語音音樂、文本創作與 Repo 移至目標環境。
    /// 回傳該專案底下的 managed repo 實體路徑，供呼叫端停止終端機任務。
    pub async fn move_project_to_environment(
        &self,
        project_id: String,
        target_env_id: String,
    ) -> Result<Vec<String>, String> {
        self.run_ctx(move |ctx| {
            let target_exists: Option<i64> = ctx
                .index
                .query_row(
                    "SELECT 1 FROM environments WHERE id = ?1",
                    params![&target_env_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢目標環境失敗：{}", e))?;
            if target_exists.is_none() {
                return Err("找不到指定的目標環境".to_string());
            }

            let proj_exists: Option<i64> = ctx
                .index
                .query_row(
                    "SELECT 1 FROM projects WHERE id = ?1",
                    params![&project_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢來源專案失敗：{}", e))?;
            if proj_exists.is_none() {
                return Err("找不到指定的專案".to_string());
            }

            let managed_repo_paths: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT local_path FROM project_repos
                         WHERE project_id = ?1 AND storage_mode = 'managed'",
                    )
                    .map_err(|e| format!("查詢專案儲存庫失敗：{}", e))?;
                stmt.query_map(params![&project_id], |r| r.get::<_, String>(0))
                    .and_then(|iter| iter.collect())
                    .map_err(|e| format!("讀取專案儲存庫失敗：{}", e))?
            };

            let now = now_unix_millis() as i64;
            ctx.index
                .execute(
                    "UPDATE projects SET environment_id = ?1, updated_at = ?2 WHERE id = ?3",
                    params![&target_env_id, now, &project_id],
                )
                .map_err(|e| format!("移動專案環境歸屬失敗：{}", e))?;

            // 多專案共享的內容留在原環境，只解除移出專案的關聯；獨佔內容才隨專案移動到新環境
            let split_linked = |index: &mut rusqlite::Connection,
                                link_table: &str,
                                id_col: &str,
                                pid: &str|
             -> Result<(Vec<String>, Vec<String>), String> {
                let linked_ids: Vec<String> = {
                    let mut stmt = index
                        .prepare(&format!(
                            "SELECT {id_col} FROM {link_table} WHERE project_key = ?1"
                        ))
                        .map_err(|e| format!("查詢專案內容關聯失敗：{e}"))?;
                    stmt.query_map(params![pid], |r| r.get::<_, String>(0))
                        .and_then(|rows| rows.collect())
                        .map_err(|e| format!("讀取專案內容關聯失敗：{e}"))?
                };
                let mut shared = Vec::new();
                let mut exclusive = Vec::new();
                for item_id in linked_ids {
                    let other_count: i64 = index
                        .query_row(
                            &format!(
                                "SELECT COUNT(*) FROM {link_table}
                                 WHERE {id_col} = ?1 AND project_key != ?2"
                            ),
                            params![&item_id, pid],
                            |r| r.get(0),
                        )
                        .map_err(|e| format!("檢查共享關聯失敗：{e}"))?;
                    if other_count > 0 {
                        index
                            .execute(
                                &format!(
                                    "DELETE FROM {link_table} WHERE {id_col} = ?1 AND project_key = ?2"
                                ),
                                params![&item_id, pid],
                            )
                            .map_err(|e| format!("解除跨環境共享關聯失敗：{e}"))?;
                        shared.push(item_id);
                    } else {
                        exclusive.push(item_id);
                    }
                }
                Ok((shared, exclusive))
            };

            let (shared_chats, excl_chats) =
                split_linked(&mut ctx.index, "chat_session_projects", "session_id", &project_id)?;
            let (shared_media, excl_media) =
                split_linked(&mut ctx.index, "media_item_projects", "media_id", &project_id)?;
            let (shared_works, excl_works) =
                split_linked(&mut ctx.index, "writing_work_projects", "work_id", &project_id)?;

            for sid in shared_chats {
                if let Some((owner, old_env)) =
                    lookup_owner_shard(&ctx.index, "chat_session_index", "session_id", &sid)?
                    && owner == project_id
                {
                    let next_pid =
                        first_project_id(&ctx.index, "chat_session_projects", "session_id", &sid)?;
                    let dst = shard_key(&old_env, next_pid.as_deref());
                    relocate_session_sync(ctx, &sid, &owner, &dst, next_pid.as_deref(), &old_env)?;
                }
            }
            for sid in excl_chats {
                if let Some((owner, _)) =
                    lookup_owner_shard(&ctx.index, "chat_session_index", "session_id", &sid)?
                {
                    relocate_session_sync(
                        ctx,
                        &sid,
                        &owner,
                        &project_id,
                        Some(&project_id),
                        &target_env_id,
                    )?;
                }
            }

            for mid in shared_media {
                if let Some((owner, old_env)) =
                    lookup_owner_shard(&ctx.index, "media_item_index", "media_id", &mid)?
                    && owner == project_id
                {
                    let next_pid =
                        first_project_id(&ctx.index, "media_item_projects", "media_id", &mid)?;
                    let dst = shard_key(&old_env, next_pid.as_deref());
                    relocate_media_sync(ctx, &mid, &owner, &dst, next_pid.as_deref(), &old_env)?;
                }
            }
            for mid in excl_media {
                if let Some((owner, _)) =
                    lookup_owner_shard(&ctx.index, "media_item_index", "media_id", &mid)?
                {
                    relocate_media_sync(
                        ctx,
                        &mid,
                        &owner,
                        &project_id,
                        Some(&project_id),
                        &target_env_id,
                    )?;
                }
            }

            for wid in shared_works {
                if let Some((owner, old_env)) =
                    lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &wid)?
                    && owner == project_id
                {
                    let next_pid =
                        first_project_id(&ctx.index, "writing_work_projects", "work_id", &wid)?;
                    let dst = shard_key(&old_env, next_pid.as_deref());
                    relocate_writing_work_sync(ctx, &wid, &owner, &dst, next_pid.as_deref(), &old_env)?;
                }
            }
            for wid in excl_works {
                if let Some((owner, _)) =
                    lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &wid)?
                {
                    relocate_writing_work_sync(
                        ctx,
                        &wid,
                        &owner,
                        &project_id,
                        Some(&project_id),
                        &target_env_id,
                    )?;
                }
            }

            let shared_lore_ids: Vec<String> = {
                let mut stmt = ctx
                    .index
                    .prepare(
                        "SELECT lore_id FROM writing_shared_lore_index WHERE owner_shard = ?1",
                    )
                    .map_err(|e| format!("查詢專案共用設定集索引失敗：{}", e))?;
                stmt.query_map(params![&project_id], |r| r.get(0))
                    .and_then(|rows| rows.collect())
                    .map_err(|e| format!("讀取專案共用設定集索引失敗：{}", e))?
            };
            for slid in shared_lore_ids {
                relocate_shared_lore_sync(
                    ctx,
                    &slid,
                    &project_id,
                    &project_id,
                    Some(&project_id),
                    &target_env_id,
                )?;
            }

            ctx.index
                .execute(
                    "UPDATE project_repos SET environment_id = ?1 WHERE project_id = ?2",
                    params![&target_env_id, &project_id],
                )
                .map_err(|e| format!("同步移動專案儲存庫失敗：{}", e))?;

            Ok(managed_repo_paths)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ProjectInput;

    fn temp_store(name: &str) -> (ChatStore, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "gufo_envs_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        (ChatStore::with_db_path(dir.join("chat.db")), dir)
    }

    #[tokio::test]
    async fn test_environment_crud_move_project_and_delete() {
        let (store, dir) = temp_store("crud");
        let list = store.list_environments().await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].0.id, PUBLIC_ENVIRONMENT_ID);
        assert!(store.rename_environment(PUBLIC_ENVIRONMENT_ID.into(), "X".into()).await.is_err());
        assert!(store.delete_environment(PUBLIC_ENVIRONMENT_ID.into(), false).await.is_err());

        let work = store.create_environment(" 工作 ".into()).await.unwrap();
        assert_eq!(work.name, "工作");
        let personal = store.create_environment("私人".into()).await.unwrap();
        let renamed = store
            .rename_environment(personal.id.clone(), "私人空間".into())
            .await
            .unwrap();
        assert_eq!(renamed.name, "私人空間");

        // 在公開環境建立專案並新增對話
        let proj = store
            .create_project(
                PUBLIC_ENVIRONMENT_ID.into(),
                ProjectInput {
                    name: "秘密專案".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        let ses = store
            .create_session(
                PUBLIC_ENVIRONMENT_ID.into(),
                Some(proj.id.clone()),
                Some("Hi".into()),
                None,
                None,
            )
            .await
            .unwrap();

        // 移動專案到「工作」環境
        store
            .move_project_to_environment(proj.id.clone(), work.id.clone())
            .await
            .unwrap();
        assert!(store.list_projects(PUBLIC_ENVIRONMENT_ID.into()).await.unwrap().is_empty());
        assert_eq!(store.list_projects(work.id.clone()).await.unwrap().len(), 1);
        assert!(store.list_sessions(PUBLIC_ENVIRONMENT_ID.into(), Some(proj.id.clone()), None).await.unwrap().is_empty());
        assert_eq!(store.list_sessions(work.id.clone(), Some(proj.id.clone()), None).await.unwrap()[0].id, ses.id);

        // 刪除環境並保留內容 -> 退回 public
        store.delete_environment(work.id.clone(), false).await.unwrap();
        assert_eq!(store.list_projects(PUBLIC_ENVIRONMENT_ID.into()).await.unwrap().len(), 1);
        assert_eq!(
            store.list_sessions(PUBLIC_ENVIRONMENT_ID.into(), Some(proj.id.clone()), None).await.unwrap().len(),
            1
        );

        // 再次移到私人空間後一併刪除
        store
            .move_project_to_environment(proj.id.clone(), personal.id.clone())
            .await
            .unwrap();
        store.delete_environment(personal.id, true).await.unwrap();
        assert!(store.list_projects(PUBLIC_ENVIRONMENT_ID.into()).await.unwrap().is_empty());
        assert!(store.list_sessions(PUBLIC_ENVIRONMENT_ID.into(), Some(proj.id), None).await.unwrap().is_empty());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_move_project_to_environment_keeps_shared_item_in_source_env() {
        let (store, dir) = temp_store("shared_env_move");
        let work = store.create_environment("工作".into()).await.unwrap();
        let p1 = store
            .create_project(
                PUBLIC_ENVIRONMENT_ID.into(),
                ProjectInput {
                    name: "P1".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        let p2 = store
            .create_project(
                PUBLIC_ENVIRONMENT_ID.into(),
                ProjectInput {
                    name: "P2".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        let ses = store
            .create_session(
                PUBLIC_ENVIRONMENT_ID.into(),
                Some(p1.id.clone()),
                Some("跨專案對話".into()),
                None,
                None,
            )
            .await
            .unwrap();
        store
            .set_session_projects(ses.id.clone(), vec![Some(p1.id.clone()), Some(p2.id.clone())])
            .await
            .unwrap();

        // 移動 P1 到「工作」環境時，共享對話留在公開環境的 P2，只解除 P1 關聯
        store
            .move_project_to_environment(p1.id.clone(), work.id.clone())
            .await
            .unwrap();
        assert_eq!(
            store.get_session_environment_id(ses.id.clone()).await.unwrap().as_deref(),
            Some(PUBLIC_ENVIRONMENT_ID)
        );
        assert!(store.list_sessions(work.id, Some(p1.id), None).await.unwrap().is_empty());
        assert_eq!(
            store.list_sessions(PUBLIC_ENVIRONMENT_ID.into(), Some(p2.id), None).await.unwrap()[0].id,
            ses.id
        );

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
