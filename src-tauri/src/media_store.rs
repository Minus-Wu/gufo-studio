use crate::chat_store::{
    ChatStore, insert_project_link, list_link_project_ids, next_id, project_key,
    resolve_project_memberships,
};
use crate::gufo_manager::now_unix_millis;
use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    Speech,
    Music,
}

impl MediaKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Speech => "speech",
            Self::Music => "music",
        }
    }
}

/// 也用來決定副檔名，因此只接受固定的格式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AudioFormat {
    Wav,
    Mp3,
}

impl AudioFormat {
    fn extension(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Mp3 => "mp3",
        }
    }
}

/// 語音合成或音樂生成的作品。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaItem {
    pub id: String,
    pub kind: MediaKind,
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_ids: Vec<Option<String>>,
    /// 合成的文字，或音樂的風格描述。
    pub prompt: String,
    /// `None` 代表沒有音訊，例如只譜寫樂譜。
    pub format: Option<AudioFormat>,
    /// 聲線、歌詞、樂譜等只供前端顯示的內容。
    pub details: serde_json::Map<String, serde_json::Value>,
    pub elapsed_ms: u64,
    pub created_at: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInput {
    pub kind: MediaKind,
    #[serde(default)]
    pub project_id: Option<String>,
    pub prompt: String,
    #[serde(default)]
    pub format: Option<AudioFormat>,
    #[serde(default)]
    pub details: serde_json::Map<String, serde_json::Value>,
    #[serde(default)]
    pub elapsed_ms: u64,
}

/// 解析前端送來的內容：4 位元組的 JSON 長度（little-endian）、JSON、音訊。
/// 音樂檔可達數十 MB，因此不以 Base64 放在 JSON 裡。
pub fn parse_media_upload(body: &[u8]) -> Result<(MediaInput, &[u8]), String> {
    let (len, rest) = body
        .split_first_chunk::<4>()
        .ok_or_else(|| "作品資料不完整".to_string())?;
    let (meta, audio) = rest
        .split_at_checked(u32::from_le_bytes(*len) as usize)
        .ok_or_else(|| "作品資料不完整".to_string())?;
    let input: MediaInput =
        serde_json::from_slice(meta).map_err(|e| format!("解析作品資料失敗：{}", e))?;
    if input.format.is_some() == audio.is_empty() {
        return Err("作品的音訊格式與內容不符".to_string());
    }
    Ok((input, audio))
}

fn file_name(id: &str, format: AudioFormat) -> String {
    format!("{}.{}", id, format.extension())
}

const COLUMNS: &str = "id, kind, project_id, prompt, format, details_json, elapsed_ms, created_at";

fn map_item(r: &Row<'_>) -> rusqlite::Result<MediaItem> {
    let project_id: Option<String> = r.get(2)?;
    Ok(MediaItem {
        id: r.get(0)?,
        kind: match r.get::<_, String>(1)?.as_str() {
            "music" => MediaKind::Music,
            _ => MediaKind::Speech,
        },
        project_id,
        project_ids: Vec::new(),
        prompt: r.get(3)?,
        format: match r.get::<_, Option<String>>(4)?.as_deref() {
            Some("mp3") => Some(AudioFormat::Mp3),
            Some(_) => Some(AudioFormat::Wav),
            None => None,
        },
        details: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
        elapsed_ms: r.get::<_, i64>(6)?.max(0) as u64,
        created_at: r.get::<_, i64>(7)?.max(0) as u64,
    })
}

fn sync_media_primary_project_id(conn: &Connection, media_id: &str) -> Result<(), String> {
    let next_pid: Option<String> = conn
        .query_row(
            "SELECT project_id FROM media_item_projects
             WHERE media_id = ?1 ORDER BY added_at ASC, project_key ASC LIMIT 1",
            params![media_id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("查詢作品主要專案失敗：{}", e))?
        .flatten();
    conn.execute(
        "UPDATE media_items SET project_id = ?1 WHERE id = ?2",
        params![next_pid, media_id],
    )
    .map_err(|e| format!("同步作品主要專案失敗：{}", e))?;
    Ok(())
}

/// 刪除符合條件的作品，回傳其音訊檔；呼叫端在交易提交後才刪除檔案。
pub(crate) fn delete_rows(
    conn: &Connection,
    condition: &str,
    value: &str,
) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(&format!("DELETE FROM media_items WHERE {} RETURNING {}", condition, COLUMNS))
        .map_err(|e| format!("刪除作品失敗：{}", e))?;
    let items = stmt
        .query_map(params![value], map_item)
        .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("刪除作品失敗：{}", e))?;
    Ok(items
        .into_iter()
        .filter_map(|item| item.format.map(|format| file_name(&item.id, format)))
        .collect())
}

/// 檔案可能已被使用者移走，刪除失敗不影響紀錄。
pub(crate) fn remove_files(dir: &Path, names: &[String]) {
    for name in names {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

/// 作品與專案存在同一個資料庫，刪除專案時才能在同一筆交易中處理。
impl ChatStore {
    pub async fn save_media(
        &self,
        environment_id: String,
        input: MediaInput,
        audio: Vec<u8>,
    ) -> Result<MediaItem, String> {
        let id = next_id(input.kind.as_str());
        let path: Option<PathBuf> = input.format.map(|f| self.audio_dir().join(file_name(&id, f)));
        if let Some(path) = path.clone() {
            // 音訊檔較大，寫入時不佔用資料庫鎖
            tokio::task::spawn_blocking(move || {
                path.parent()
                    .map_or(Ok(()), std::fs::create_dir_all)
                    .and_then(|()| std::fs::write(&path, audio))
                    .map_err(|e| format!("寫入音訊檔失敗 {}：{}", path.display(), e))
            })
            .await
            .map_err(|e| e.to_string())??;
        }

        let saved = self
            .run_db(move |conn| {
                let tx = conn
                    .transaction()
                    .map_err(|e| format!("開啟儲存作品交易失敗：{}", e))?;
                let now = now_unix_millis() as i64;
                // 生成途中專案可能已被刪除，此時改存到該環境的「一般」
                let mut item = tx
                    .query_row(
                        &format!(
                            "INSERT INTO media_items (environment_id, {COLUMNS})
                             VALUES (?1, ?2, ?3, (SELECT id FROM projects WHERE id = ?4 AND environment_id = ?1), ?5, ?6, ?7, ?8, ?9)
                             RETURNING {COLUMNS}"
                        ),
                        params![
                            environment_id,
                            id,
                            input.kind.as_str(),
                            input.project_id,
                            input.prompt,
                            input.format.map(AudioFormat::extension),
                            serde_json::Value::Object(input.details).to_string(),
                            input.elapsed_ms as i64,
                            now,
                        ],
                        map_item,
                    )
                    .map_err(|e| format!("儲存作品失敗：{}", e))?;
                insert_project_link(
                    &tx,
                    "media_item_projects",
                    "media_id",
                    &item.id,
                    item.project_id.as_deref(),
                    now,
                )?;
                item.project_ids = vec![item.project_id.clone()];
                tx.commit()
                    .map_err(|e| format!("提交儲存作品交易失敗：{}", e))?;
                Ok(item)
            })
            .await;
        if saved.is_err()
            && let Some(path) = path
        {
            let _ = std::fs::remove_file(path);
        }
        saved
    }

    /// `project_id` 為 `None` 時只列出該環境中不屬於任何專案的作品。
    pub async fn list_media(
        &self,
        environment_id: String,
        project_id: Option<String>,
        kind: MediaKind,
    ) -> Result<Vec<MediaItem>, String> {
        self.run_db(move |conn| {
            let key = project_key(project_id.as_deref());
            let mut stmt = conn
                .prepare(
                    "SELECT m.id, m.kind, m.project_id, m.prompt, m.format, m.details_json, m.elapsed_ms, m.created_at
                     FROM media_items m
                     INNER JOIN media_item_projects p ON p.media_id = m.id
                     WHERE m.environment_id = ?1 AND p.project_key = ?2 AND m.kind = ?3
                     ORDER BY m.created_at DESC, m.rowid DESC",
                )
                .map_err(|e| format!("查詢作品失敗：{}", e))?;
            let mut items: Vec<MediaItem> = stmt
                .query_map(params![environment_id, key, kind.as_str()], map_item)
                .and_then(|rows| rows.collect())
                .map_err(|e| format!("讀取作品失敗：{}", e))?;
            drop(stmt);
            for item in &mut items {
                item.project_ids =
                    list_link_project_ids(conn, "media_item_projects", "media_id", &item.id)?;
            }
            Ok(items)
        })
        .await
    }

    pub async fn read_media_audio(&self, id: String) -> Result<Vec<u8>, String> {
        let (item, _env_id) = self
            .run_db(move |conn| {
                conn.query_row(
                    &format!("SELECT environment_id, {COLUMNS} FROM media_items WHERE id = ?1"),
                    params![id],
                    |r| {
                        let env_id: String = r.get(0)?;
                        let item = MediaItem {
                            id: r.get(1)?,
                            kind: match r.get::<_, String>(2)?.as_str() {
                                "music" => MediaKind::Music,
                                _ => MediaKind::Speech,
                            },
                            project_id: r.get(3)?,
                            project_ids: Vec::new(),
                            prompt: r.get(4)?,
                            format: match r.get::<_, Option<String>>(5)?.as_deref() {
                                Some("mp3") => Some(AudioFormat::Mp3),
                                Some(_) => Some(AudioFormat::Wav),
                                None => None,
                            },
                            details: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
                            elapsed_ms: r.get::<_, i64>(7)?.max(0) as u64,
                            created_at: r.get::<_, i64>(8)?.max(0) as u64,
                        };
                        Ok((item, env_id))
                    },
                )
                .optional()
                .map_err(|e| format!("查詢作品失敗：{}", e))
            })
            .await?
            .ok_or_else(|| "找不到指定的作品".to_string())?;
        let format = item.format.ok_or_else(|| "這個作品沒有音訊".to_string())?;
        let path = self.audio_dir().join(file_name(&item.id, format));
        tokio::task::spawn_blocking(move || {
            std::fs::read(&path).map_err(|e| format!("讀取音訊檔失敗 {}：{}", path.display(), e))
        })
        .await
        .map_err(|e| e.to_string())?
    }

    /// 移到其他專案；`None` 代表移出專案。
    pub async fn move_media(&self, id: String, project_id: Option<String>) -> Result<(), String> {
        self.move_media_from(id, None, project_id).await
    }

    /// 若指定 `from_project_key`（`""` 代表一般），僅移除該專案關聯並加入目標專案，保留其他專案關聯。
    pub async fn move_media_from(
        &self,
        id: String,
        from_project_key: Option<String>,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟移動作品交易失敗：{}", e))?;
            let env_id: Option<String> = tx
                .query_row(
                    "SELECT environment_id FROM media_items WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢作品失敗：{}", e))?;
            let env_id = env_id.ok_or_else(|| "找不到指定的作品".to_string())?;
            let resolved = resolve_project_memberships(&tx, &env_id, vec![project_id])?;
            let target_pid = resolved.into_iter().next().flatten();
            let now = now_unix_millis() as i64;

            if let Some(from_key) = from_project_key {
                tx.execute(
                    "DELETE FROM media_item_projects WHERE media_id = ?1 AND project_key = ?2",
                    params![&id, &from_key],
                )
                .map_err(|e| format!("移除原專案關聯失敗：{}", e))?;
            } else {
                tx.execute(
                    "DELETE FROM media_item_projects WHERE media_id = ?1",
                    params![&id],
                )
                .map_err(|e| format!("清除原專案關聯失敗：{}", e))?;
            }
            insert_project_link(
                &tx,
                "media_item_projects",
                "media_id",
                &id,
                target_pid.as_deref(),
                now,
            )?;
            sync_media_primary_project_id(&tx, &id)?;
            tx.commit()
                .map_err(|e| format!("提交移動作品交易失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    /// 更新語音或音樂作品所屬的多個專案（不複製實體音訊檔）。
    pub async fn set_media_projects(
        &self,
        id: String,
        project_ids: Vec<Option<String>>,
    ) -> Result<Vec<Option<String>>, String> {
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟更新作品專案交易失敗：{}", e))?;
            let env_id: Option<String> = tx
                .query_row(
                    "SELECT environment_id FROM media_items WHERE id = ?1",
                    params![&id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢作品失敗：{}", e))?;
            let env_id = env_id.ok_or_else(|| "找不到指定的作品".to_string())?;
            let resolved = resolve_project_memberships(&tx, &env_id, project_ids)?;
            let keep_keys: std::collections::HashSet<String> = resolved
                .iter()
                .map(|p| project_key(p.as_deref()).to_string())
                .collect();

            let existing = list_link_project_ids(&tx, "media_item_projects", "media_id", &id)?;
            for pid in existing {
                let key = project_key(pid.as_deref());
                if !keep_keys.contains(key) {
                    tx.execute(
                        "DELETE FROM media_item_projects WHERE media_id = ?1 AND project_key = ?2",
                        params![&id, key],
                    )
                    .map_err(|e| format!("移除作品專案關聯失敗：{}", e))?;
                }
            }
            let now = now_unix_millis() as i64;
            for pid in &resolved {
                insert_project_link(
                    &tx,
                    "media_item_projects",
                    "media_id",
                    &id,
                    pid.as_deref(),
                    now,
                )?;
            }
            sync_media_primary_project_id(&tx, &id)?;
            let final_ids = list_link_project_ids(&tx, "media_item_projects", "media_id", &id)?;
            tx.commit()
                .map_err(|e| format!("提交更新作品專案交易失敗：{}", e))?;
            Ok(final_ids)
        })
        .await
    }

    /// 僅從指定專案移除作品關聯，絕不刪除實體音訊檔；若只剩下這一個專案則拒絕操作。
    pub async fn remove_media_from_project(
        &self,
        id: String,
        project_id: Option<String>,
    ) -> Result<(), String> {
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟移除作品關聯交易失敗：{}", e))?;
            let key = project_key(project_id.as_deref());
            let other_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM media_item_projects WHERE media_id = ?1 AND project_key != ?2",
                    params![&id, key],
                    |r| r.get(0),
                )
                .map_err(|e| format!("檢查作品所屬專案失敗：{}", e))?;
            if other_count == 0 {
                return Err("此項目僅屬於目前專案，無法只移除關聯".to_string());
            }
            tx.execute(
                "DELETE FROM media_item_projects WHERE media_id = ?1 AND project_key = ?2",
                params![&id, key],
            )
            .map_err(|e| format!("移除作品專案關聯失敗：{}", e))?;
            sync_media_primary_project_id(&tx, &id)?;
            tx.commit()
                .map_err(|e| format!("提交移除作品關聯交易失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    /// 複製作品（含實體音訊檔）到指定專案，`None` 代表「一般」。
    pub async fn copy_media(
        &self,
        id: String,
        project_id: Option<String>,
    ) -> Result<MediaItem, String> {
        let (item, env_id) = self
            .run_db(move |conn| {
                conn.query_row(
                    &format!("SELECT environment_id, {COLUMNS} FROM media_items WHERE id = ?1"),
                    params![id],
                    |r| {
                        let env_id: String = r.get(0)?;
                        let item = MediaItem {
                            id: r.get(1)?,
                            kind: match r.get::<_, String>(2)?.as_str() {
                                "music" => MediaKind::Music,
                                _ => MediaKind::Speech,
                            },
                            project_id: r.get(3)?,
                            project_ids: Vec::new(),
                            prompt: r.get(4)?,
                            format: match r.get::<_, Option<String>>(5)?.as_deref() {
                                Some("mp3") => Some(AudioFormat::Mp3),
                                Some(_) => Some(AudioFormat::Wav),
                                None => None,
                            },
                            details: serde_json::from_str(&r.get::<_, String>(6)?).unwrap_or_default(),
                            elapsed_ms: r.get::<_, i64>(7)?.max(0) as u64,
                            created_at: r.get::<_, i64>(8)?.max(0) as u64,
                        };
                        Ok((item, env_id))
                    },
                )
                .optional()
                .map_err(|e| format!("查詢作品失敗：{}", e))
            })
            .await?
            .ok_or_else(|| "找不到指定的作品".to_string())?;

        let new_id = next_id(item.kind.as_str());
        let dst_path: Option<PathBuf> = if let Some(fmt) = item.format {
            let src = self.audio_dir().join(file_name(&item.id, fmt));
            let dst = self.audio_dir().join(file_name(&new_id, fmt));
            let src_clone = src.clone();
            let dst_clone = dst.clone();
            tokio::task::spawn_blocking(move || {
                if let Some(parent) = dst_clone.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("建立音訊目錄失敗 {}：{}", parent.display(), e))?;
                }
                std::fs::copy(&src_clone, &dst_clone).map_err(|e| {
                    format!(
                        "複製音訊檔失敗 {} -> {}：{}",
                        src_clone.display(),
                        dst_clone.display(),
                        e
                    )
                })
            })
            .await
            .map_err(|e| e.to_string())??;
            Some(dst)
        } else {
            None
        };

        let saved = self
            .run_db(move |conn| {
                let tx = conn
                    .transaction()
                    .map_err(|e| format!("開啟複製作品交易失敗：{}", e))?;
                let now = now_unix_millis() as i64;
                let mut copied = tx
                    .query_row(
                        &format!(
                            "INSERT INTO media_items (environment_id, {COLUMNS})
                             VALUES (?1, ?2, ?3, (SELECT id FROM projects WHERE id = ?4 AND environment_id = ?1), ?5, ?6, ?7, ?8, ?9)
                             RETURNING {COLUMNS}"
                        ),
                        params![
                            env_id,
                            new_id,
                            item.kind.as_str(),
                            project_id,
                            item.prompt,
                            item.format.map(AudioFormat::extension),
                            serde_json::Value::Object(item.details).to_string(),
                            item.elapsed_ms as i64,
                            now,
                        ],
                        map_item,
                    )
                    .map_err(|e| format!("建立作品副本失敗：{}", e))?;
                insert_project_link(
                    &tx,
                    "media_item_projects",
                    "media_id",
                    &copied.id,
                    copied.project_id.as_deref(),
                    now,
                )?;
                copied.project_ids = vec![copied.project_id.clone()];
                tx.commit()
                    .map_err(|e| format!("提交複製作品交易失敗：{}", e))?;
                Ok(copied)
            })
            .await;
        if saved.is_err()
            && let Some(path) = dst_path
        {
            let _ = std::fs::remove_file(path);
        }
        saved
    }

    pub async fn delete_media(&self, ids: Vec<String>) -> Result<(), String> {
        let dir = self.audio_dir();
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟交易失敗：{}", e))?;
            let mut files = Vec::new();
            for id in &ids {
                files.extend(delete_rows(&tx, "id = ?1", id)?);
            }
            tx.commit().map_err(|e| format!("刪除作品失敗：{}", e))?;
            remove_files(&dir, &files);
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::projects::ProjectInput;

    fn temp_store(name: &str) -> (ChatStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("gufo_media_{}_{}", name, now_unix_millis()));
        (ChatStore::with_db_path(dir.join("chat.db")), dir)
    }

    fn speech(project_id: Option<&String>) -> MediaInput {
        MediaInput {
            kind: MediaKind::Speech,
            project_id: project_id.cloned(),
            prompt: "你好".into(),
            format: Some(AudioFormat::Mp3),
            details: serde_json::Map::from_iter([("voice".into(), "serena".into())]),
            elapsed_ms: 1200,
        }
    }

    async fn project(store: &ChatStore) -> String {
        let input = ProjectInput {
            name: "P".into(),
            instructions: String::new(),
            incognito_default: false,
            workspace_path: String::new(),
            tab_prefs: None,
        };
        store.create_project("public".into(), input).await.unwrap().id
    }

    fn upload(meta: &str, audio: &[u8]) -> Vec<u8> {
        [&(meta.len() as u32).to_le_bytes(), meta.as_bytes(), audio].concat()
    }

    #[test]
    fn test_parse_media_upload() {
        let body = upload(r#"{"kind":"speech","prompt":"嗨","format":"wav"}"#, b"RIFF");
        let (input, audio) = parse_media_upload(&body).unwrap();
        assert_eq!((input.prompt.as_str(), input.format), ("嗨", Some(AudioFormat::Wav)));
        assert_eq!(audio, b"RIFF");

        let score_only = upload(r#"{"kind":"music","prompt":"x","details":{"score":"X:1"}}"#, b"");
        assert!(parse_media_upload(&score_only).unwrap().1.is_empty());

        // 長度不符、缺少音訊、路徑形式的格式都要拒絕
        assert!(parse_media_upload(b"\x01").is_err());
        assert!(parse_media_upload(&[0xff, 0xff, 0, 0, b'{']).is_err());
        assert!(parse_media_upload(&upload(r#"{"kind":"speech","prompt":"x","format":"wav"}"#, b"")).is_err());
        assert!(parse_media_upload(&upload(r#"{"kind":"speech","prompt":"x","format":"../a"}"#, b"a")).is_err());
    }

    #[tokio::test]
    async fn test_media_is_scoped_to_projects_and_persisted() {
        let (store, dir) = temp_store("scope");
        let a = project(&store).await;
        let item = store.save_media("public".into(), speech(Some(&a)), b"MP3".to_vec()).await.unwrap();
        assert_eq!(item.project_id.as_ref(), Some(&a));
        let score = MediaInput { kind: MediaKind::Music, format: None, ..speech(Some(&a)) };
        store.save_media("public".into(), score, Vec::new()).await.unwrap();

        let reopened = ChatStore::with_db_path(dir.join("chat.db"));
        let list = reopened.list_media("public".into(), Some(a.clone()), MediaKind::Speech).await.unwrap();
        assert_eq!(list, vec![item.clone()]);
        assert_eq!(list[0].details["voice"], "serena");
        assert_eq!(reopened.read_media_audio(item.id.clone()).await.unwrap(), b"MP3");
        assert!(reopened.list_media("public".into(), None, MediaKind::Speech).await.unwrap().is_empty());

        store.move_media(item.id.clone(), None).await.unwrap();
        assert_eq!(store.list_media("public".into(), None, MediaKind::Speech).await.unwrap().len(), 1);
        assert!(store.move_media("missing".into(), None).await.is_err());

        store.delete_media(vec![item.id.clone()]).await.unwrap();
        assert!(store.read_media_audio(item.id).await.is_err());
        assert_eq!(std::fs::read_dir(store.audio_dir()).unwrap().count(), 0);

        drop((store, reopened));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_upgrade_from_version_1_keeps_existing_data() {
        let (store, dir) = temp_store("upgrade");
        let a = project(&store).await;
        store.create_session("public".into(), Some(a.clone()), Some("舊對話".into()), None, None).await.unwrap();
        drop(store);
        let db_path = dir.join("chat.db");
        Connection::open(&db_path)
            .unwrap()
            .execute_batch("DROP TABLE media_items; PRAGMA user_version = 1;")
            .unwrap();

        let upgraded = ChatStore::with_db_path(db_path);
        assert_eq!(upgraded.list_sessions("public".into(), Some(a.clone()), None).await.unwrap().len(), 1);
        let item = upgraded.save_media("public".into(), speech(Some(&a)), b"A".to_vec()).await.unwrap();
        assert_eq!(item.project_id, Some(a));

        drop(upgraded);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_deleting_project_keeps_or_removes_media() {
        let (store, dir) = temp_store("delete");
        let (a, b) = (project(&store).await, project(&store).await);
        store.save_media("public".into(), speech(Some(&a)), b"A".to_vec()).await.unwrap();
        store.save_media("public".into(), speech(Some(&b)), b"B".to_vec()).await.unwrap();

        store.delete_project(a.clone(), false).await.unwrap();
        assert_eq!(store.list_media("public".into(), None, MediaKind::Speech).await.unwrap().len(), 1);
        store.delete_project(b, true).await.unwrap();
        assert_eq!(std::fs::read_dir(store.audio_dir()).unwrap().count(), 1);

        // 生成途中專案已刪除時，作品歸到「一般」
        let late = store.save_media("public".into(), speech(Some(&a)), b"C".to_vec()).await.unwrap();
        assert_eq!(late.project_id, None);

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_copy_media_duplicates_audio_file_and_keeps_original() {
        let (store, dir) = temp_store("copy");
        let (a, b) = (project(&store).await, project(&store).await);
        let orig = store
            .save_media("public".into(), speech(Some(&a)), b"AUDIO_BYTES".to_vec())
            .await
            .unwrap();

        let copied = store.copy_media(orig.id.clone(), Some(b.clone())).await.unwrap();
        assert_ne!(copied.id, orig.id);
        assert_eq!(copied.project_id.as_deref(), Some(b.as_str()));
        assert_eq!(copied.prompt, orig.prompt);
        assert_eq!(copied.format, orig.format);
        assert_eq!(store.list_media("public".into(), Some(a), MediaKind::Speech).await.unwrap().len(), 1);
        assert_eq!(store.list_media("public".into(), Some(b), MediaKind::Speech).await.unwrap().len(), 1);

        // 刪除原作品及其音訊檔後，副本音訊仍可完整讀取
        store.delete_media(vec![orig.id]).await.unwrap();
        assert_eq!(store.read_media_audio(copied.id).await.unwrap(), b"AUDIO_BYTES");

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn test_shared_media_does_not_duplicate_audio_files() {
        let (store, dir) = temp_store("shared");
        let (a, b) = (project(&store).await, project(&store).await);
        let orig = store
            .save_media("public".into(), speech(Some(&a)), b"SHARED_AUDIO".to_vec())
            .await
            .unwrap();

        let members = store
            .set_media_projects(orig.id.clone(), vec![Some(a.clone()), Some(b.clone()), None])
            .await
            .unwrap();
        assert_eq!(members.len(), 3);
        assert_eq!(std::fs::read_dir(store.audio_dir()).unwrap().count(), 1);
        assert_eq!(store.list_media("public".into(), Some(b.clone()), MediaKind::Speech).await.unwrap().len(), 1);
        assert_eq!(store.list_media("public".into(), None, MediaKind::Speech).await.unwrap().len(), 1);

        // 移除 A 的關聯後，音訊檔仍保留且 B / 一般可讀取
        store.remove_media_from_project(orig.id.clone(), Some(a.clone())).await.unwrap();
        assert!(store.list_media("public".into(), Some(a), MediaKind::Speech).await.unwrap().is_empty());
        assert_eq!(store.read_media_audio(orig.id.clone()).await.unwrap(), b"SHARED_AUDIO");
        assert_eq!(std::fs::read_dir(store.audio_dir()).unwrap().count(), 1);

        store.remove_media_from_project(orig.id.clone(), None).await.unwrap();
        assert!(store.remove_media_from_project(orig.id, Some(b)).await.is_err());

        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
