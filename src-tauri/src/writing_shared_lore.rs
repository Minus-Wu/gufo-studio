//! 共用設定集：屬於專案（或「一般」）而非單一作品的設定卡，同專案的所有文本作品都能參考。
//! 與作品設定卡分開存放，作品的設定卡數量、匯出與複製都不受影響。

use crate::chat_store::{ChatStore, lookup_owner_shard, next_id};
use crate::gufo_manager::now_unix_millis;
use crate::project_shards::{ChatDbContext, shard_key};
use crate::writing_store::{LoreCategory, WritingLoreUpdateInput, WritingSearchHit, extract_snippet_ci};
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WritingSharedLoreEntry {
    pub id: String,
    /// `None` 代表「一般」。
    pub project_id: Option<String>,
    pub category: LoreCategory,
    pub title: String,
    pub aliases: String,
    pub content: String,
    pub seq: i64,
    pub created_at: u64,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WritingSharedLoreInput {
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub category: LoreCategory,
    pub title: String,
    #[serde(default)]
    pub aliases: String,
    #[serde(default)]
    pub content: String,
}

fn map_shared_lore(r: &Row<'_>) -> rusqlite::Result<WritingSharedLoreEntry> {
    Ok(WritingSharedLoreEntry {
        id: r.get(0)?,
        project_id: r.get(1)?,
        category: LoreCategory::from_db(&r.get::<_, String>(2)?),
        title: r.get(3)?,
        aliases: r.get(4)?,
        content: r.get(5)?,
        seq: r.get(6)?,
        created_at: r.get::<_, i64>(7)?.max(0) as u64,
        updated_at: r.get::<_, i64>(8)?.max(0) as u64,
    })
}

fn list_shared_lore_sync(
    conn: &Connection,
    environment_id: &str,
    project_id: Option<&str>,
) -> Result<Vec<WritingSharedLoreEntry>, String> {
    // `IS` 讓 NULL（一般）與專案 ID 可用同一句查詢
    let mut stmt = conn
        .prepare(
            "SELECT id, project_id, category, title, aliases, content, seq, created_at, updated_at
             FROM writing_shared_lore_entries
             WHERE environment_id = ?1 AND project_id IS ?2
             ORDER BY category ASC, seq ASC, updated_at DESC, id ASC",
        )
        .map_err(|e| format!("查詢共用設定集失敗：{}", e))?;
    stmt.query_map(params![environment_id, project_id], map_shared_lore)
        .and_then(|rows| rows.collect())
        .map_err(|e| format!("讀取共用設定集失敗：{}", e))
}

fn get_shared_lore_sync(conn: &Connection, id: &str) -> Result<WritingSharedLoreEntry, String> {
    conn.query_row(
        "SELECT id, project_id, category, title, aliases, content, seq, created_at, updated_at
         FROM writing_shared_lore_entries WHERE id = ?1",
        params![id],
        map_shared_lore,
    )
    .optional()
    .map_err(|e| format!("查詢共用設定卡失敗：{}", e))?
    .ok_or_else(|| format!("找不到共用設定卡：{}", id))
}

fn insert_shared_lore_sync(
    conn: &Connection,
    environment_id: &str,
    input: WritingSharedLoreInput,
) -> Result<WritingSharedLoreEntry, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("設定卡標題不可為空白".to_string());
    }
    let max_seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(seq), -1) FROM writing_shared_lore_entries
             WHERE environment_id = ?1 AND project_id IS ?2",
            params![environment_id, input.project_id],
            |r| r.get(0),
        )
        .map_err(|e| format!("讀取共用設定集順序失敗：{}", e))?;
    let id = next_id("slore");
    let now = now_unix_millis() as i64;
    conn.execute(
        "INSERT INTO writing_shared_lore_entries
           (id, environment_id, project_id, category, title, aliases, content, seq, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
        params![
            &id,
            environment_id,
            input.project_id,
            input.category.as_str(),
            title,
            input.aliases.trim(),
            &input.content,
            max_seq + 1,
            now,
        ],
    )
    .map_err(|e| format!("建立共用設定卡失敗：{}", e))?;
    get_shared_lore_sync(conn, &id)
}

/// 加入命中的共用設定卡；它們不屬於任何作品，因此沒有作品 ID。
pub(crate) fn push_shared_lore_hits(
    conn: &Connection,
    environment_id: &str,
    project_id: Option<&str>,
    needle_lower: &str,
    hits: &mut Vec<WritingSearchHit>,
) -> Result<(), String> {
    for lore in list_shared_lore_sync(conn, environment_id, project_id)? {
        if let Some(snippet) = extract_snippet_ci(&lore.content, needle_lower)
            .or_else(|| extract_snippet_ci(&lore.aliases, needle_lower))
            .or_else(|| extract_snippet_ci(&lore.title, needle_lower))
        {
            hits.push(WritingSearchHit {
                work_id: None,
                work_title: String::new(),
                work_kind: None,
                target_kind: "shared_lore".to_string(),
                target_id: lore.id,
                target_title: lore.title,
                lore_category: Some(lore.category),
                snippet,
                updated_at: lore.updated_at,
            });
        }
    }
    Ok(())
}

pub(crate) fn relocate_shared_lore_sync(
    ctx: &mut ChatDbContext,
    lore_id: &str,
    from_shard: &str,
    to_shard: &str,
    new_project_id: Option<&str>,
    new_env_id: &str,
) -> Result<(), String> {
    if from_shard == to_shard {
        let (index, shard) = ctx.index_and_shard(from_shard)?;
        shard
            .execute(
                "UPDATE writing_shared_lore_entries SET project_id = ?1, environment_id = ?2 WHERE id = ?3",
                params![new_project_id, new_env_id, lore_id],
            )
            .map_err(|e| format!("更新共用設定卡歸屬失敗：{}", e))?;
        index
            .execute(
                "UPDATE writing_shared_lore_index SET environment_id = ?1 WHERE lore_id = ?2",
                params![new_env_id, lore_id],
            )
            .map_err(|e| format!("更新共用設定卡索引失敗：{}", e))?;
        return Ok(());
    }

    let (index, src_conn, dst_conn) = ctx.index_and_two_shards(from_shard, to_shard)?;
    let row = src_conn
        .query_row(
            "SELECT category, title, aliases, content, seq, created_at, updated_at
             FROM writing_shared_lore_entries WHERE id = ?1",
            params![lore_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?,
                    r.get::<_, i64>(5)?,
                    r.get::<_, i64>(6)?,
                ))
            },
        )
        .optional()
        .map_err(|e| format!("讀取要搬移的共用設定卡失敗：{}", e))?;
    let Some((category, title, aliases, content, seq, created_at, updated_at)) = row else {
        return Err(format!("找不到要搬移的共用設定卡：{}", lore_id));
    };

    dst_conn
        .execute(
            "INSERT OR REPLACE INTO writing_shared_lore_entries
               (id, environment_id, project_id, category, title, aliases, content, seq, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                lore_id,
                new_env_id,
                new_project_id,
                category,
                title,
                aliases,
                content,
                seq,
                created_at,
                updated_at,
            ],
        )
        .map_err(|e| format!("搬移共用設定卡至目標分片失敗：{}", e))?;
    index
        .execute(
            "UPDATE writing_shared_lore_index SET owner_shard = ?1, environment_id = ?2 WHERE lore_id = ?3",
            params![to_shard, new_env_id, lore_id],
        )
        .map_err(|e| format!("更新共用設定卡分片索引失敗：{}", e))?;
    src_conn
        .execute(
            "DELETE FROM writing_shared_lore_entries WHERE id = ?1",
            params![lore_id],
        )
        .map_err(|e| format!("刪除來源分片舊共用設定卡失敗：{}", e))?;
    Ok(())
}

impl ChatStore {
    /// `project_id` 為 `None` 代表該環境的「一般」。
    pub async fn list_writing_shared_lore(
        &self,
        environment_id: String,
        project_id: Option<String>,
    ) -> Result<Vec<WritingSharedLoreEntry>, String> {
        self.run_ctx(move |ctx| {
            let shard_name = shard_key(&environment_id, project_id.as_deref());
            let shard = ctx.open_shard(&shard_name)?;
            list_shared_lore_sync(shard, &environment_id, project_id.as_deref())
        })
        .await
    }

    pub async fn create_writing_shared_lore(
        &self,
        environment_id: String,
        input: WritingSharedLoreInput,
    ) -> Result<WritingSharedLoreEntry, String> {
        self.run_ctx(move |ctx| {
            let shard_name = shard_key(&environment_id, input.project_id.as_deref());
            let (index, shard) = ctx.index_and_shard(&shard_name)?;
            let created = insert_shared_lore_sync(shard, &environment_id, input)?;
            if let Err(err) = index.execute(
                "INSERT INTO writing_shared_lore_index (lore_id, owner_shard, environment_id)
                 VALUES (?1, ?2, ?3)",
                params![&created.id, &shard_name, &environment_id],
            ) {
                let _ = shard.execute(
                    "DELETE FROM writing_shared_lore_entries WHERE id = ?1",
                    params![&created.id],
                );
                return Err(format!("建立共用設定卡索引失敗：{}", err));
            }
            Ok(created)
        })
        .await
    }

    pub async fn update_writing_shared_lore(
        &self,
        lore_id: String,
        input: WritingLoreUpdateInput,
    ) -> Result<WritingSharedLoreEntry, String> {
        self.run_ctx(move |ctx| {
            let Some((shard_name, _)) =
                lookup_owner_shard(&ctx.index, "writing_shared_lore_index", "lore_id", &lore_id)?
            else {
                return Err(format!("找不到共用設定卡：{}", lore_id));
            };
            let shard = ctx.open_shard(&shard_name)?;
            let cur = get_shared_lore_sync(shard, &lore_id)?;
            let title = match input.title {
                Some(t) if t.trim().is_empty() => {
                    return Err("設定卡標題不可為空白".to_string());
                }
                Some(t) => t.trim().to_string(),
                None => cur.title,
            };
            shard
                .execute(
                    "UPDATE writing_shared_lore_entries
                     SET category = ?1, title = ?2, aliases = ?3, content = ?4, updated_at = ?5
                     WHERE id = ?6",
                    params![
                        input.category.unwrap_or(cur.category).as_str(),
                        title,
                        input.aliases.map_or(cur.aliases, |s| s.trim().to_string()),
                        input.content.unwrap_or(cur.content),
                        now_unix_millis() as i64,
                        &lore_id,
                    ],
                )
                .map_err(|e| format!("更新共用設定卡失敗：{}", e))?;
            get_shared_lore_sync(shard, &lore_id)
        })
        .await
    }

    pub async fn delete_writing_shared_lore(&self, lore_id: String) -> Result<(), String> {
        self.run_ctx(move |ctx| {
            let Some((shard_name, _)) =
                lookup_owner_shard(&ctx.index, "writing_shared_lore_index", "lore_id", &lore_id)?
            else {
                return Err(format!("找不到共用設定卡：{}", lore_id));
            };
            let (index, shard) = ctx.index_and_shard(&shard_name)?;
            let affected = shard
                .execute(
                    "DELETE FROM writing_shared_lore_entries WHERE id = ?1",
                    params![&lore_id],
                )
                .map_err(|e| format!("刪除共用設定卡失敗：{}", e))?;
            index
                .execute(
                    "DELETE FROM writing_shared_lore_index WHERE lore_id = ?1",
                    params![&lore_id],
                )
                .map_err(|e| format!("刪除共用設定卡索引失敗：{}", e))?;
            if affected == 0 {
                return Err(format!("找不到共用設定卡：{}", lore_id));
            }
            Ok(())
        })
        .await
    }

    /// 把作品的設定卡移到該作品所屬專案的共用設定集。
    /// 共用設定集已有同名卡時回傳錯誤，不覆寫也不建立重複的卡片。
    pub async fn share_writing_lore(
        &self,
        lore_id: String,
    ) -> Result<WritingSharedLoreEntry, String> {
        self.run_ctx(move |ctx| {
            let work_id: String = ctx
                .index
                .query_row(
                    "SELECT work_id FROM writing_lore_index WHERE lore_id = ?1",
                    params![&lore_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢設定卡索引失敗：{}", e))?
                .ok_or_else(|| format!("找不到設定卡：{}", lore_id))?;
            let Some((owner_shard, environment_id)) =
                lookup_owner_shard(&ctx.index, "writing_work_index", "work_id", &work_id)?
            else {
                return Err(format!("找不到所屬文本作品：{}", work_id));
            };

            let (index, shard) = ctx.index_and_shard(&owner_shard)?;
            let tx = shard
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            let input = tx
                .query_row(
                    "SELECT w.project_id, l.category, l.title, l.aliases, l.content
                     FROM writing_lore_entries l
                     INNER JOIN writing_works w ON w.id = l.work_id
                     WHERE l.id = ?1",
                    params![&lore_id],
                    |r| {
                        Ok(WritingSharedLoreInput {
                            project_id: r.get(0)?,
                            category: LoreCategory::from_db(&r.get::<_, String>(1)?),
                            title: r.get(2)?,
                            aliases: r.get(3)?,
                            content: r.get(4)?,
                        })
                    },
                )
                .optional()
                .map_err(|e| format!("查詢設定卡失敗：{}", e))?
                .ok_or_else(|| format!("找不到設定卡：{}", lore_id))?;

            let key = input.title.trim().to_lowercase();
            if list_shared_lore_sync(&tx, &environment_id, input.project_id.as_deref())?
                .iter()
                .any(|l| l.title.trim().to_lowercase() == key)
            {
                return Err(format!(
                    "共用設定集已有同名的設定卡「{}」，請先合併內容或改名",
                    input.title.trim()
                ));
            }

            let created = insert_shared_lore_sync(&tx, &environment_id, input)?;
            tx.execute(
                "DELETE FROM writing_lore_entries WHERE id = ?1",
                params![&lore_id],
            )
            .map_err(|e| format!("移除原設定卡失敗：{}", e))?;
            tx.execute(
                "UPDATE writing_works SET updated_at = ?1 WHERE id = ?2",
                params![created.updated_at as i64, &work_id],
            )
            .map_err(|e| format!("更新作品時間失敗：{}", e))?;
            tx.commit()
                .map_err(|e| format!("提交移動設定卡失敗：{}", e))?;

            let idx_tx = index
                .transaction()
                .map_err(|e| format!("開啟共用設定卡索引交易失敗：{}", e))?;
            idx_tx
                .execute(
                    "INSERT INTO writing_shared_lore_index (lore_id, owner_shard, environment_id)
                     VALUES (?1, ?2, ?3)",
                    params![&created.id, &owner_shard, &environment_id],
                )
                .map_err(|e| format!("寫入共用設定卡索引失敗：{}", e))?;
            idx_tx
                .execute(
                    "DELETE FROM writing_lore_index WHERE lore_id = ?1",
                    params![&lore_id],
                )
                .map_err(|e| format!("移除原設定卡索引失敗：{}", e))?;
            idx_tx
                .commit()
                .map_err(|e| format!("提交共用設定卡索引交易失敗：{}", e))?;
            Ok(created)
        })
        .await
    }

    pub async fn get_writing_shared_lore_environment_id(
        &self,
        lore_id: String,
    ) -> Result<Option<String>, String> {
        self.run_db(move |conn| {
            conn.query_row(
                "SELECT environment_id FROM writing_shared_lore_index WHERE lore_id = ?1",
                params![&lore_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("查詢共用設定卡環境歸屬失敗：{}", e))
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ProjectInput;
    use crate::writing_store::{
        WritingLoreInput, WritingStatus, WritingWorkFormat, WritingWorkInput, WritingWorkKind,
    };

    const ENV: &str = "public";

    fn temp_store(name: &str) -> (ChatStore, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "gufo_shared_lore_{}_{}_{}",
            name,
            std::process::id(),
            now_unix_millis()
        ));
        (ChatStore::with_db_path(dir.join("chat.db")), dir)
    }

    fn card(project_id: Option<&str>, title: &str, content: &str) -> WritingSharedLoreInput {
        WritingSharedLoreInput {
            project_id: project_id.map(str::to_string),
            category: LoreCategory::Character,
            title: title.into(),
            aliases: String::new(),
            content: content.into(),
        }
    }

    async fn new_project(store: &ChatStore, name: &str) -> String {
        store
            .create_project(
                ENV.into(),
                ProjectInput {
                    name: name.into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id
    }

    async fn new_work(store: &ChatStore, project_id: &str, title: &str) -> String {
        store
            .create_writing_work(
                ENV.into(),
                WritingWorkInput {
                    project_id: Some(project_id.into()),
                    title: title.into(),
                    kind: WritingWorkKind::Book,
                    format: WritingWorkFormat::GameScript,
                    summary: String::new(),
                    style_prompt: String::new(),
                    tags: vec![],
                    status: WritingStatus::Draft,
                    initial_content: None,
                },
            )
            .await
            .unwrap()
            .work
            .id
    }

    async fn titles(store: &ChatStore, project_id: Option<&str>) -> Vec<String> {
        store
            .list_writing_shared_lore(ENV.into(), project_id.map(str::to_string))
            .await
            .unwrap()
            .into_iter()
            .map(|l| l.title)
            .collect()
    }

    #[tokio::test]
    async fn test_shared_lore_crud_scope_and_search() {
        let (store, dir) = temp_store("crud");
        let p1 = new_project(&store, "三國").await;
        let p2 = new_project(&store, "其他").await;

        let cao = store
            .create_writing_shared_lore(ENV.into(), card(Some(&p1), " 曹操 ", "魏王，字孟德。"))
            .await
            .unwrap();
        assert_eq!(cao.title, "曹操");
        store
            .create_writing_shared_lore(ENV.into(), card(None, "一般設定", "只在一般"))
            .await
            .unwrap();
        assert!(
            store
                .create_writing_shared_lore(ENV.into(), card(Some(&p1), "  ", ""))
                .await
                .is_err()
        );

        // 各專案與「一般」互不相通
        assert_eq!(titles(&store, Some(&p1)).await, ["曹操"]);
        assert!(titles(&store, Some(&p2)).await.is_empty());
        assert_eq!(titles(&store, None).await, ["一般設定"]);

        let updated = store
            .update_writing_shared_lore(
                cao.id.clone(),
                WritingLoreUpdateInput {
                    aliases: Some("孟德".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!((updated.title.as_str(), updated.aliases.as_str()), ("曹操", "孟德"));
        assert_eq!(updated.content, "魏王，字孟德。");

        let hits = store
            .search_writing(ENV.into(), Some(p1.clone()), "魏王".into())
            .await
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].target_kind, "shared_lore");
        assert_eq!(hits[0].target_id, cao.id);
        assert!(hits[0].work_id.is_none());
        assert!(
            store
                .search_writing(ENV.into(), Some(p2), "魏王".into())
                .await
                .unwrap()
                .is_empty()
        );

        // 「一般」的共用設定只屬於所在的環境，其他環境不可搜尋或列出
        let other_env = store.create_environment("上鎖".into()).await.unwrap().id;
        let general = |env: String| store.search_writing(env, None, "只在一般".into());
        assert_eq!(general(ENV.into()).await.unwrap().len(), 1);
        assert!(general(other_env.clone()).await.unwrap().is_empty());
        assert!(
            store
                .list_writing_shared_lore(other_env, None)
                .await
                .unwrap()
                .is_empty()
        );

        store.delete_writing_shared_lore(cao.id.clone()).await.unwrap();
        assert!(titles(&store, Some(&p1)).await.is_empty());
        assert!(store.delete_writing_shared_lore(cao.id).await.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_share_work_lore_moves_card_and_rejects_same_title() {
        let (store, dir) = temp_store("share");
        let p1 = new_project(&store, "三國").await;
        let ma_chao = new_work(&store, &p1, "馬超傳").await;
        let zhao_yun = new_work(&store, &p1, "趙雲傳").await;
        let add = |work_id: &str, title: &str| {
            store.create_writing_lore(WritingLoreInput {
                work_id: work_id.into(),
                category: LoreCategory::Location,
                title: title.into(),
                aliases: "許都".into(),
                content: "曹魏重鎮".into(),
            })
        };
        let first = add(&ma_chao, "許昌").await.unwrap();
        let second = add(&zhao_yun, " 許昌").await.unwrap();

        let shared = store.share_writing_lore(first.id.clone()).await.unwrap();
        assert_eq!(shared.project_id.as_deref(), Some(p1.as_str()));
        assert_eq!(shared.category, LoreCategory::Location);
        assert_eq!(
            (shared.title.as_str(), shared.aliases.as_str(), shared.content.as_str()),
            ("許昌", "許都", "曹魏重鎮")
        );
        assert_ne!(shared.id, first.id);
        assert!(store.get_writing_work(ma_chao).await.unwrap().lore.is_empty());

        // 同名時兩邊都保持原狀
        let err = store.share_writing_lore(second.id.clone()).await.unwrap_err();
        assert!(err.contains("同名"), "{err}");
        assert_eq!(store.get_writing_work(zhao_yun).await.unwrap().lore, [second]);
        assert_eq!(titles(&store, Some(&p1)).await, ["許昌"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_deleting_project_deletes_or_keeps_shared_lore() {
        let (store, dir) = temp_store("project");
        let keep = new_project(&store, "保留內容").await;
        let drop = new_project(&store, "一起刪除").await;
        for (pid, title) in [(&keep, "劉備"), (&drop, "孫權")] {
            store
                .create_writing_shared_lore(ENV.into(), card(Some(pid), title, ""))
                .await
                .unwrap();
        }

        store.delete_project(keep, false).await.unwrap();
        store.delete_project(drop, true).await.unwrap();
        assert_eq!(titles(&store, None).await, ["劉備"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_shared_lore_follows_environment_changes() {
        let (store, dir) = temp_store("env");
        let work_env = store.create_environment("工作".into()).await.unwrap().id;
        let temp_env = store.create_environment("暫存".into()).await.unwrap().id;
        let project = new_project(&store, "三國").await;
        let moved = store
            .create_writing_shared_lore(ENV.into(), card(Some(&project), "曹操", ""))
            .await
            .unwrap();
        store
            .create_writing_shared_lore(temp_env.clone(), card(None, "將被刪除", ""))
            .await
            .unwrap();

        store
            .move_project_to_environment(project.clone(), work_env.clone())
            .await
            .unwrap();
        assert!(titles(&store, Some(&project)).await.is_empty());
        let env_of = |id: &str| store.get_writing_shared_lore_environment_id(id.to_string());
        assert_eq!(env_of(&moved.id).await.unwrap().as_deref(), Some(work_env.as_str()));

        // 保留內容：回到公開環境；不保留：連同環境刪除
        store.delete_environment(work_env, false).await.unwrap();
        assert_eq!(titles(&store, Some(&project)).await, ["曹操"]);
        store.delete_environment(temp_env, true).await.unwrap();
        assert!(titles(&store, None).await.is_empty());
        let remaining: i64 = store
            .run_db(|conn| {
                conn.query_row("SELECT COUNT(*) FROM writing_shared_lore_index", [], |r| r.get(0))
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();
        assert_eq!(remaining, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
