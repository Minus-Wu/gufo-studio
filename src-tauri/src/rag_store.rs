use crate::gufo_manager::{GufoManager, now_unix_millis};
use crate::rag::{
    KnowledgeBase, KnowledgeBaseDetail, KnowledgeBaseSummary, RagChunk, RagChunkPreview,
    RagDocument, RagSearchHit, is_valid_id, tokenize,
};
use rusqlite::{Connection, OptionalExtension, params, types::Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone)]
pub struct DocFingerprint {
    pub doc_id: String,
    pub file_mtime_ms: Option<u64>,
    pub content_sha256: Option<String>,
}

#[derive(Debug, Clone)]
pub struct WatchedKbInfo {
    pub kb_id: String,
    pub watch_folder: String,
}

#[derive(Debug, Clone)]
pub struct NewDocWithChunks {
    pub doc: RagDocument,
    pub chunks: Vec<RagChunk>,
}

/// 將 `f32` 向量編碼為 little-endian 二進位 BLOB，減少磁碟與解析開銷。
pub fn encode_embedding_blob(vec: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vec.len() * 4);
    for &v in vec {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

/// 直接在位元組切片上計算餘弦相似度，避免額外配置 `Vec<f32>`。
pub fn cosine_similarity_blob(query: &[f32], blob: &[u8]) -> Option<f32> {
    if query.is_empty() || !blob.len().is_multiple_of(4) || blob.len() != query.len() * 4 {
        return None;
    }
    let mut dot = 0.0f64;
    let mut norm_q = 0.0f64;
    let mut norm_b = 0.0f64;
    let (chunks, _) = blob.as_chunks::<4>();
    for (&qf, bytes) in query.iter().zip(chunks) {
        let bf = f32::from_le_bytes(*bytes) as f64;
        let qd = qf as f64;
        dot += qd * bf;
        norm_q += qd * qd;
        norm_b += bf * bf;
    }
    let denom = norm_q.sqrt() * norm_b.sqrt();
    if denom <= 1e-12 {
        return Some(0.0);
    }
    Some((dot / denom) as f32)
}

/// 組合安全的 SQLite FTS5 `MATCH` 查詢字串（每個詞彙雙引號跳脫，以 OR 連接）。
pub fn build_fts5_match_query(terms: &[String]) -> Option<String> {
    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for term in terms {
        let trimmed = term.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            unique.push(format!("\"{}\"", trimmed.replace('"', "\"\"")));
            if unique.len() >= 32 {
                break;
            }
        }
    }
    if unique.is_empty() {
        None
    } else {
        Some(unique.join(" OR "))
    }
}

/// 以 SQLite + FTS5 + 二進位向量 BLOB 儲存 RAG 知識庫與檢索索引。
pub struct RagStore {
    base_dir: PathBuf,
    db_path: PathBuf,
    conn: Arc<Mutex<Option<Connection>>>,
}

impl Default for RagStore {
    fn default() -> Self {
        Self::new()
    }
}

impl RagStore {
    pub fn with_base_dir(base_dir: PathBuf) -> Self {
        let db_path = base_dir.join("rag-index.db");
        Self {
            base_dir,
            db_path,
            conn: Arc::new(Mutex::new(None)),
        }
    }

    pub fn new() -> Self {
        Self::with_base_dir(GufoManager::app_base_dir().join("gufo-rag"))
    }

    async fn run_db<F, T>(&self, f: F) -> Result<T, String>
    where
        F: FnOnce(&mut Connection) -> Result<T, String> + Send + 'static,
        T: Send + 'static,
    {
        let base_dir = self.base_dir.clone();
        let db_path = self.db_path.clone();
        let conn_arc = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = conn_arc
                .lock()
                .map_err(|_| "RAG 資料庫鎖定失敗".to_string())?;
            if guard.is_none() {
                if let Some(parent) = db_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("建立知識庫資料庫目錄失敗：{}", e))?;
                }
                let mut conn = Connection::open(&db_path)
                    .map_err(|e| format!("開啟知識庫 SQLite 失敗：{}", e))?;
                init_schema(&conn)?;
                migrate_legacy_json_if_needed(&mut conn, &base_dir)?;
                *guard = Some(conn);
            }
            let conn = guard.as_mut().expect("connection initialized above");
            f(conn)
        })
        .await
        .map_err(|e| format!("RAG 資料庫執行緒異常：{}", e))?
    }

    pub async fn list_kbs(&self) -> Result<Vec<KnowledgeBaseSummary>, String> {
        self.run_db(|conn| list_kbs_sync(conn)).await
    }

    pub async fn get_kb(&self, kb_id: &str) -> Result<KnowledgeBaseDetail, String> {
        let kb_id = kb_id.to_string();
        self.run_db(move |conn| get_kb_detail_sync(conn, &kb_id))
            .await
    }

    pub async fn kb_exists(&self, kb_id: &str) -> Result<bool, String> {
        let kb_id = kb_id.to_string();
        self.run_db(move |conn| {
            let exists: Option<String> = conn
                .query_row(
                    "SELECT id FROM rag_kbs WHERE id = ?1",
                    params![&kb_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢知識庫失敗：{}", e))?;
            Ok(exists.is_some())
        })
        .await
    }

    pub async fn create_kb(
        &self,
        id: String,
        name: String,
        description: String,
        now: u64,
    ) -> Result<KnowledgeBaseSummary, String> {
        self.run_db(move |conn| {
            conn.execute(
                "INSERT INTO rag_kbs (id, name, description, created_at, updated_at, embedding_model_tag, watch_folder, watch_enabled)
                 VALUES (?1, ?2, ?3, ?4, ?5, NULL, NULL, 0)",
                params![id, name, description, now as i64, now as i64],
            )
            .map_err(|e| format!("建立知識庫失敗：{}", e))?;
            get_kb_summary_sync(conn, &id)
        })
        .await
    }

    pub async fn delete_kb(&self, kb_id: &str) -> Result<(), String> {
        let kb_id = kb_id.to_string();
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟刪除知識庫交易失敗：{}", e))?;
            let exists: Option<String> = tx
                .query_row(
                    "SELECT id FROM rag_kbs WHERE id = ?1",
                    params![&kb_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢知識庫失敗：{}", e))?;
            if exists.is_none() {
                return Err("找不到指定的知識庫".to_string());
            }
            tx.execute(
                "DELETE FROM rag_chunks_fts WHERE kb_id = ?1",
                params![&kb_id],
            )
            .map_err(|e| format!("清理 FTS5 索引失敗：{}", e))?;
            tx.execute("DELETE FROM rag_kbs WHERE id = ?1", params![&kb_id])
                .map_err(|e| format!("刪除知識庫失敗：{}", e))?;
            tx.commit()
                .map_err(|e| format!("提交刪除知識庫交易失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    pub async fn get_doc_chunks(
        &self,
        kb_id: &str,
        doc_id: &str,
    ) -> Result<Vec<RagChunkPreview>, String> {
        let kb_id = kb_id.to_string();
        let doc_id = doc_id.to_string();
        self.run_db(move |conn| {
            let exists: Option<String> = conn
                .query_row(
                    "SELECT id FROM rag_kbs WHERE id = ?1",
                    params![&kb_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢知識庫失敗：{}", e))?;
            if exists.is_none() {
                return Err("找不到指定的知識庫".to_string());
            }

            let mut stmt = conn
                .prepare(
                    "SELECT id, chunk_index, content, char_count, embedding_blob IS NOT NULL
                     FROM rag_chunks
                     WHERE kb_id = ?1 AND doc_id = ?2
                     ORDER BY chunk_index ASC",
                )
                .map_err(|e| format!("讀取切片列表失敗：{}", e))?;
            let rows = stmt
                .query_map(params![&kb_id, &doc_id], |r| {
                    Ok(RagChunkPreview {
                        id: r.get(0)?,
                        chunk_index: r.get::<_, i64>(1)?.max(0) as usize,
                        content: r.get(2)?,
                        char_count: r.get::<_, i64>(3)?.max(0) as usize,
                        has_embedding: r.get::<_, i64>(4)? != 0,
                    })
                })
                .map_err(|e| format!("查詢切片失敗：{}", e))?;

            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("解析切片失敗：{}", e))?);
            }
            Ok(out)
        })
        .await
    }

    pub async fn delete_document(&self, kb_id: &str, doc_id: &str) -> Result<(), String> {
        let kb_id = kb_id.to_string();
        let doc_id = doc_id.to_string();
        let now = now_unix_millis();
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟刪除文件交易失敗：{}", e))?;
            let exists: Option<String> = tx
                .query_row(
                    "SELECT id FROM rag_kbs WHERE id = ?1",
                    params![&kb_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢知識庫失敗：{}", e))?;
            if exists.is_none() {
                return Err("找不到指定的知識庫".to_string());
            }

            tx.execute(
                "DELETE FROM rag_chunks_fts WHERE chunk_id IN (SELECT id FROM rag_chunks WHERE kb_id = ?1 AND doc_id = ?2)",
                params![&kb_id, &doc_id],
            )
            .map_err(|e| format!("清理文件 FTS5 索引失敗：{}", e))?;

            let deleted = tx
                .execute(
                    "DELETE FROM rag_documents WHERE kb_id = ?1 AND id = ?2",
                    params![&kb_id, &doc_id],
                )
                .map_err(|e| format!("刪除文件失敗：{}", e))?;
            if deleted == 0 {
                return Err("找不到指定的文件".to_string());
            }

            tx.execute(
                "UPDATE rag_kbs SET updated_at = ?1 WHERE id = ?2",
                params![now as i64, &kb_id],
            )
            .map_err(|e| format!("更新知識庫時間失敗：{}", e))?;

            tx.commit()
                .map_err(|e| format!("提交刪除文件交易失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    pub async fn get_doc_fingerprints(
        &self,
        kb_id: &str,
    ) -> Result<HashMap<String, DocFingerprint>, String> {
        let kb_id = kb_id.to_string();
        self.run_db(move |conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, source_path, file_mtime_ms, content_sha256
                     FROM rag_documents
                     WHERE kb_id = ?1 AND source_path != ''",
                )
                .map_err(|e| format!("查詢文件指紋失敗：{}", e))?;
            let rows = stmt
                .query_map(params![&kb_id], |r| {
                    Ok((
                        r.get::<_, String>(1)?,
                        DocFingerprint {
                            doc_id: r.get(0)?,
                            file_mtime_ms: r.get::<_, Option<i64>>(2)?.map(|v| v.max(0) as u64),
                            content_sha256: r.get(3)?,
                        },
                    ))
                })
                .map_err(|e| format!("讀取文件指紋失敗：{}", e))?;
            let mut map = HashMap::new();
            for row in rows {
                let (path, fp) = row.map_err(|e| format!("解析文件指紋失敗：{}", e))?;
                map.insert(path, fp);
            }
            Ok(map)
        })
        .await
    }

    pub async fn update_doc_mtimes(&self, updates: Vec<(String, u64)>) -> Result<(), String> {
        if updates.is_empty() {
            return Ok(());
        }
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟更新 mtime 交易失敗：{}", e))?;
            for (doc_id, mtime_ms) in updates {
                tx.execute(
                    "UPDATE rag_documents SET file_mtime_ms = ?1 WHERE id = ?2",
                    params![mtime_ms as i64, doc_id],
                )
                .map_err(|e| format!("更新 mtime 失敗：{}", e))?;
            }
            tx.commit()
                .map_err(|e| format!("提交 mtime 交易失敗：{}", e))?;
            Ok(())
        })
        .await
    }

    pub async fn upsert_documents_and_chunks(
        &self,
        kb_id: &str,
        replace_source_paths: HashSet<String>,
        remove_doc_ids: Vec<String>,
        new_docs: Vec<NewDocWithChunks>,
        embedding_model_tag: Option<String>,
        now: u64,
    ) -> Result<(usize, usize), String> {
        let kb_id = kb_id.to_string();
        self.run_db(move |conn| {
            // 預先計算 FTS5 分詞結果（目前已在 blocking 執行緒中，安全不阻斷 tokio async）
            let tokenized_docs: Vec<(RagDocument, Vec<(RagChunk, String)>)> = new_docs
                .into_iter()
                .map(|item| {
                    let chunks_with_tokens = item
                        .chunks
                        .into_iter()
                        .map(|c| {
                            let tok_str = tokenize(&c.content).join(" ");
                            (c, tok_str)
                        })
                        .collect();
                    (item.doc, chunks_with_tokens)
                })
                .collect();

            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟寫入文件交易失敗：{}", e))?;

            let exists: Option<String> = tx
                .query_row(
                    "SELECT id FROM rag_kbs WHERE id = ?1",
                    params![&kb_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢知識庫失敗：{}", e))?;
            if exists.is_none() {
                return Err("找不到指定的知識庫".to_string());
            }

            let mut replaced_docs = 0usize;
            for sp in &replace_source_paths {
                let mut doc_ids_stmt = tx
                    .prepare(
                        "SELECT id FROM rag_documents WHERE kb_id = ?1 AND source_path = ?2",
                    )
                    .map_err(|e| format!("查詢舊文件失敗：{}", e))?;
                let old_ids: Vec<String> = doc_ids_stmt
                    .query_map(params![&kb_id, sp], |r| r.get(0))
                    .map_err(|e| format!("讀取舊文件 ID 失敗：{}", e))?
                    .filter_map(Result::ok)
                    .collect();
                drop(doc_ids_stmt);

                for old_id in old_ids {
                    delete_doc_in_tx(&tx, &kb_id, &old_id)?;
                    replaced_docs += 1;
                }
            }

            let mut removed_docs = 0usize;
            for rm_id in &remove_doc_ids {
                if delete_doc_in_tx(&tx, &kb_id, rm_id)? {
                    removed_docs += 1;
                }
            }

            for (doc, chunks) in &tokenized_docs {
                insert_doc_and_chunks_in_tx(&tx, &kb_id, doc, chunks)?;
            }

            if let Some(tag) = embedding_model_tag {
                tx.execute(
                    "UPDATE rag_kbs SET updated_at = ?1, embedding_model_tag = ?2 WHERE id = ?3",
                    params![now as i64, tag, &kb_id],
                )
                .map_err(|e| format!("更新知識庫時間與模型標記失敗：{}", e))?;
            } else {
                tx.execute(
                    "UPDATE rag_kbs SET updated_at = ?1 WHERE id = ?2",
                    params![now as i64, &kb_id],
                )
                .map_err(|e| format!("更新知識庫時間失敗：{}", e))?;
            }

            tx.commit()
                .map_err(|e| format!("提交文件匯入交易失敗：{}", e))?;
            Ok((replaced_docs, removed_docs))
        })
        .await
    }

    pub async fn get_all_chunk_texts_for_reindex(
        &self,
        kb_id: &str,
    ) -> Result<Vec<(String, String)>, String> {
        let kb_id = kb_id.to_string();
        self.run_db(move |conn| {
            let exists: Option<String> = conn
                .query_row(
                    "SELECT id FROM rag_kbs WHERE id = ?1",
                    params![&kb_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| format!("查詢知識庫失敗：{}", e))?;
            if exists.is_none() {
                return Err("找不到指定的知識庫".to_string());
            }

            let mut stmt = conn
                .prepare(
                    "SELECT id, content FROM rag_chunks WHERE kb_id = ?1 ORDER BY doc_id, chunk_index ASC",
                )
                .map_err(|e| format!("讀取切片文字失敗：{}", e))?;
            let rows = stmt
                .query_map(params![&kb_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| format!("查詢切片文字失敗：{}", e))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("解析切片文字失敗：{}", e))?);
            }
            Ok(out)
        })
        .await
    }

    pub async fn save_reindexed_embeddings(
        &self,
        kb_id: &str,
        chunk_vectors: Vec<(String, Vec<f32>)>,
        embedding_model_tag: String,
        now: u64,
    ) -> Result<usize, String> {
        let kb_id = kb_id.to_string();
        self.run_db(move |conn| {
            let tx = conn
                .transaction()
                .map_err(|e| format!("開啟重建向量交易失敗：{}", e))?;

            let current_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM rag_chunks WHERE kb_id = ?1",
                    params![&kb_id],
                    |r| r.get(0),
                )
                .map_err(|e| format!("檢查切片數失敗：{}", e))?;
            if current_count as usize != chunk_vectors.len() {
                return Err("知識庫在重建向量期間發生變動，請重試".to_string());
            }

            let total = chunk_vectors.len();
            for (chunk_id, vec) in chunk_vectors {
                let blob = encode_embedding_blob(&vec);
                let dim = vec.len() as i64;
                tx.execute(
                    "UPDATE rag_chunks SET embedding_blob = ?1, embedding_dim = ?2 WHERE id = ?3 AND kb_id = ?4",
                    params![blob, dim, chunk_id, &kb_id],
                )
                .map_err(|e| format!("寫入切片向量失敗：{}", e))?;
            }

            tx.execute(
                "UPDATE rag_documents
                 SET embedded_chunk_count = (
                   SELECT COUNT(*) FROM rag_chunks c
                   WHERE c.doc_id = rag_documents.id AND c.embedding_blob IS NOT NULL
                 )
                 WHERE kb_id = ?1",
                params![&kb_id],
            )
            .map_err(|e| format!("更新文件向量計數失敗：{}", e))?;

            tx.execute(
                "UPDATE rag_kbs SET embedding_model_tag = ?1, updated_at = ?2 WHERE id = ?3",
                params![embedding_model_tag, now as i64, &kb_id],
            )
            .map_err(|e| format!("更新知識庫向量標記失敗：{}", e))?;

            tx.commit()
                .map_err(|e| format!("提交重建向量交易失敗：{}", e))?;
            Ok(total)
        })
        .await
    }

    pub async fn any_embedded_chunks(&self, kb_ids: Vec<String>) -> Result<bool, String> {
        if kb_ids.is_empty() {
            return Ok(false);
        }
        self.run_db(move |conn| {
            let placeholders = build_in_placeholders(1, kb_ids.len());
            let sql = format!(
                "SELECT EXISTS(SELECT 1 FROM rag_chunks WHERE kb_id IN ({}) AND embedding_blob IS NOT NULL)",
                placeholders
            );
            let params_vec: Vec<Value> = kb_ids.into_iter().map(Value::Text).collect();
            let exists: i64 = conn
                .query_row(&sql, rusqlite::params_from_iter(params_vec), |r| r.get(0))
                .map_err(|e| format!("檢查向量存在狀態失敗：{}", e))?;
            Ok(exists != 0)
        })
        .await
    }

    pub async fn has_any_chunks(&self, kb_ids: Vec<String>) -> Result<bool, String> {
        if kb_ids.is_empty() {
            return Ok(false);
        }
        self.run_db(move |conn| {
            let placeholders = build_in_placeholders(1, kb_ids.len());
            let sql = format!(
                "SELECT EXISTS(SELECT 1 FROM rag_chunks WHERE kb_id IN ({}))",
                placeholders
            );
            let params_vec: Vec<Value> = kb_ids.into_iter().map(Value::Text).collect();
            let exists: i64 = conn
                .query_row(&sql, rusqlite::params_from_iter(params_vec), |r| r.get(0))
                .map_err(|e| format!("檢查知識庫切片狀態失敗：{}", e))?;
            Ok(exists != 0)
        })
        .await
    }

    pub async fn search_candidates(
        &self,
        kb_ids: Vec<String>,
        query: String,
        query_embedding: Option<Vec<f32>>,
        top_k: usize,
        hybrid_alpha: f32,
        min_score: f32,
    ) -> Result<Vec<RagSearchHit>, String> {
        self.run_db(move |conn| {
            search_candidates_sync(
                conn,
                &kb_ids,
                &query,
                query_embedding.as_deref(),
                top_k,
                hybrid_alpha,
                min_score,
            )
        })
        .await
    }

    pub async fn set_watch_folder(
        &self,
        kb_id: &str,
        watch_folder: Option<String>,
        watch_enabled: bool,
    ) -> Result<KnowledgeBaseSummary, String> {
        let kb_id = kb_id.to_string();
        let now = now_unix_millis();
        self.run_db(move |conn| {
            let updated = conn
                .execute(
                    "UPDATE rag_kbs SET watch_folder = ?1, watch_enabled = ?2, updated_at = ?3 WHERE id = ?4",
                    params![watch_folder, i64::from(watch_enabled), now as i64, &kb_id],
                )
                .map_err(|e| format!("更新監看資料夾設定失敗：{}", e))?;
            if updated == 0 {
                return Err("找不到指定的知識庫".to_string());
            }
            get_kb_summary_sync(conn, &kb_id)
        })
        .await
    }

    pub async fn list_watched_kbs(&self) -> Result<Vec<WatchedKbInfo>, String> {
        self.run_db(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT id, watch_folder FROM rag_kbs
                     WHERE watch_enabled != 0 AND watch_folder IS NOT NULL AND TRIM(watch_folder) != ''",
                )
                .map_err(|e| format!("讀取監看知識庫列表失敗：{}", e))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(WatchedKbInfo {
                        kb_id: r.get(0)?,
                        watch_folder: r.get(1)?,
                    })
                })
                .map_err(|e| format!("查詢監看知識庫失敗：{}", e))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(|e| format!("解析監看知識庫失敗：{}", e))?);
            }
            Ok(out)
        })
        .await
    }
}

fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;

         CREATE TABLE IF NOT EXISTS rag_kbs (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           description TEXT NOT NULL DEFAULT '',
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL,
           embedding_model_tag TEXT,
           watch_folder TEXT,
           watch_enabled INTEGER NOT NULL DEFAULT 0
         );

         CREATE TABLE IF NOT EXISTS rag_documents (
           id TEXT PRIMARY KEY,
           kb_id TEXT NOT NULL REFERENCES rag_kbs(id) ON DELETE CASCADE,
           name TEXT NOT NULL,
           source_path TEXT NOT NULL DEFAULT '',
           file_type TEXT NOT NULL,
           char_count INTEGER NOT NULL,
           chunk_count INTEGER NOT NULL DEFAULT 0,
           embedded_chunk_count INTEGER NOT NULL DEFAULT 0,
           added_at INTEGER NOT NULL,
           file_mtime_ms INTEGER,
           content_sha256 TEXT
         );

         CREATE INDEX IF NOT EXISTS idx_rag_docs_kb_source
           ON rag_documents(kb_id, source_path);

         CREATE TABLE IF NOT EXISTS rag_chunks (
           id TEXT PRIMARY KEY,
           kb_id TEXT NOT NULL REFERENCES rag_kbs(id) ON DELETE CASCADE,
           doc_id TEXT NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
           doc_name TEXT NOT NULL,
           chunk_index INTEGER NOT NULL,
           content TEXT NOT NULL,
           char_count INTEGER NOT NULL,
           token_count INTEGER NOT NULL DEFAULT 0,
           embedding_blob BLOB,
           embedding_dim INTEGER
         );

         CREATE INDEX IF NOT EXISTS idx_rag_chunks_kb_doc
           ON rag_chunks(kb_id, doc_id, chunk_index);

         CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks_fts USING fts5(
           chunk_id UNINDEXED,
           kb_id UNINDEXED,
           tokens,
           tokenize = 'unicode61'
         );",
    )
    .map_err(|e| format!("初始化 RAG SQLite 資料庫結構失敗：{}", e))
}

fn delete_doc_in_tx(tx: &rusqlite::Transaction<'_>, kb_id: &str, doc_id: &str) -> Result<bool, String> {
    tx.execute(
        "DELETE FROM rag_chunks_fts WHERE chunk_id IN (SELECT id FROM rag_chunks WHERE kb_id = ?1 AND doc_id = ?2)",
        params![kb_id, doc_id],
    )
    .map_err(|e| format!("清理舊切片 FTS5 失敗：{}", e))?;
    let affected = tx
        .execute(
            "DELETE FROM rag_documents WHERE kb_id = ?1 AND id = ?2",
            params![kb_id, doc_id],
        )
        .map_err(|e| format!("刪除舊文件失敗：{}", e))?;
    Ok(affected > 0)
}

fn insert_doc_and_chunks_in_tx(
    tx: &rusqlite::Transaction<'_>,
    kb_id: &str,
    doc: &RagDocument,
    chunks: &[(RagChunk, String)],
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO rag_documents (
           id, kb_id, name, source_path, file_type, char_count, chunk_count,
           embedded_chunk_count, added_at, file_mtime_ms, content_sha256
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            doc.id,
            kb_id,
            doc.name,
            doc.source_path,
            doc.file_type,
            doc.char_count as i64,
            doc.chunk_count as i64,
            doc.embedded_chunk_count as i64,
            doc.added_at as i64,
            doc.file_mtime_ms.map(|v| v as i64),
            doc.content_sha256,
        ],
    )
    .map_err(|e| format!("寫入知識庫文件失敗：{}", e))?;

    for (chunk, tok_str) in chunks {
        let token_count = tok_str.split_whitespace().count();
        let (blob, dim): (Option<Vec<u8>>, Option<i64>) = match &chunk.embedding {
            Some(vec) if !vec.is_empty() => (Some(encode_embedding_blob(vec)), Some(vec.len() as i64)),
            _ => (None, None),
        };
        tx.execute(
            "INSERT INTO rag_chunks (
               id, kb_id, doc_id, doc_name, chunk_index, content, char_count, token_count,
               embedding_blob, embedding_dim
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                chunk.id,
                kb_id,
                chunk.doc_id,
                chunk.doc_name,
                chunk.chunk_index as i64,
                chunk.content,
                chunk.char_count as i64,
                token_count as i64,
                blob,
                dim,
            ],
        )
        .map_err(|e| format!("寫入切片失敗：{}", e))?;

        tx.execute(
            "INSERT INTO rag_chunks_fts (chunk_id, kb_id, tokens) VALUES (?1, ?2, ?3)",
            params![chunk.id, kb_id, tok_str],
        )
        .map_err(|e| format!("寫入 FTS5 索引失敗：{}", e))?;
    }

    Ok(())
}

/// 若資料庫尚無知識庫且磁碟存在舊版 `kbs/*.json`，於單一交易自動遷移並改名為 `.json.migrated`。
fn migrate_legacy_json_if_needed(conn: &mut Connection, base_dir: &Path) -> Result<(), String> {
    let kb_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM rag_kbs", [], |r| r.get(0))
        .map_err(|e| format!("檢查知識庫數量失敗：{}", e))?;
    if kb_count > 0 {
        return Ok(());
    }

    let kbs_dir = base_dir.join("kbs");
    let Ok(entries) = fs::read_dir(&kbs_dir) else {
        return Ok(());
    };

    let mut legacy_files: Vec<(PathBuf, KnowledgeBase)> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(&path)
            && let Ok(kb) = serde_json::from_str::<KnowledgeBase>(&raw)
            && is_valid_id(&kb.id)
        {
            legacy_files.push((path, kb));
        }
    }

    if legacy_files.is_empty() {
        return Ok(());
    }

    let tx = conn
        .transaction()
        .map_err(|e| format!("開啟舊版知識庫遷移交易失敗：{}", e))?;

    for (_, kb) in &legacy_files {
        tx.execute(
            "INSERT OR IGNORE INTO rag_kbs (
               id, name, description, created_at, updated_at, embedding_model_tag, watch_folder, watch_enabled
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, 0)",
            params![
                kb.id,
                kb.name,
                kb.description,
                kb.created_at as i64,
                kb.updated_at as i64,
                kb.embedding_model_tag,
            ],
        )
        .map_err(|e| format!("遷移知識庫主檔失敗：{}", e))?;

        let mut chunks_by_doc: HashMap<String, Vec<(RagChunk, String)>> = HashMap::new();
        for chunk in &kb.chunks {
            let tok_str = tokenize(&chunk.content).join(" ");
            chunks_by_doc
                .entry(chunk.doc_id.clone())
                .or_default()
                .push((chunk.clone(), tok_str));
        }

        for doc in &kb.documents {
            let doc_chunks = chunks_by_doc.remove(&doc.id).unwrap_or_default();
            let mut normalized_doc = doc.clone();
            normalized_doc.chunk_count = doc_chunks.len();
            normalized_doc.embedded_chunk_count = doc_chunks
                .iter()
                .filter(|(c, _)| c.embedding.is_some())
                .count();
            insert_doc_and_chunks_in_tx(&tx, &kb.id, &normalized_doc, &doc_chunks)?;
        }
    }

    tx.commit()
        .map_err(|e| format!("提交舊版知識庫遷移失敗：{}", e))?;

    for (path, _) in legacy_files {
        let migrated_path = path.with_extension("json.migrated");
        let _ = fs::rename(&path, migrated_path);
    }

    Ok(())
}

fn map_summary_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<KnowledgeBaseSummary> {
    Ok(KnowledgeBaseSummary {
        id: r.get(0)?,
        name: r.get(1)?,
        description: r.get(2)?,
        created_at: r.get::<_, i64>(3)?.max(0) as u64,
        updated_at: r.get::<_, i64>(4)?.max(0) as u64,
        embedding_model_tag: r.get(5)?,
        watch_folder: r.get(6)?,
        watch_enabled: r.get::<_, i64>(7)? != 0,
        doc_count: r.get::<_, i64>(8)?.max(0) as usize,
        chunk_count: r.get::<_, i64>(9)?.max(0) as usize,
        embedded_chunk_count: r.get::<_, i64>(10)?.max(0) as usize,
    })
}

const SUMMARY_SELECT_BASE: &str = "
  SELECT
    k.id,
    k.name,
    k.description,
    k.created_at,
    k.updated_at,
    k.embedding_model_tag,
    k.watch_folder,
    k.watch_enabled,
    (SELECT COUNT(*) FROM rag_documents d WHERE d.kb_id = k.id) AS doc_count,
    (SELECT COUNT(*) FROM rag_chunks c WHERE c.kb_id = k.id) AS chunk_count,
    (SELECT COUNT(*) FROM rag_chunks c WHERE c.kb_id = k.id AND c.embedding_blob IS NOT NULL) AS emb_count
  FROM rag_kbs k
";

fn get_kb_summary_sync(conn: &Connection, kb_id: &str) -> Result<KnowledgeBaseSummary, String> {
    let sql = format!("{} WHERE k.id = ?1", SUMMARY_SELECT_BASE);
    conn.query_row(&sql, params![kb_id], map_summary_row)
        .optional()
        .map_err(|e| format!("查詢知識庫摘要失敗：{}", e))?
        .ok_or_else(|| "找不到指定的知識庫".to_string())
}

fn list_kbs_sync(conn: &Connection) -> Result<Vec<KnowledgeBaseSummary>, String> {
    let sql = format!("{} ORDER BY k.updated_at DESC", SUMMARY_SELECT_BASE);
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("讀取知識庫列表失敗：{}", e))?;
    let rows = stmt
        .query_map([], map_summary_row)
        .map_err(|e| format!("查詢知識庫列表失敗：{}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("解析知識庫摘要失敗：{}", e))?);
    }
    Ok(out)
}

fn get_kb_detail_sync(conn: &Connection, kb_id: &str) -> Result<KnowledgeBaseDetail, String> {
    let summary = get_kb_summary_sync(conn, kb_id)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, source_path, file_type, char_count, chunk_count,
                    embedded_chunk_count, added_at, file_mtime_ms, content_sha256
             FROM rag_documents
             WHERE kb_id = ?1
             ORDER BY added_at DESC, name ASC",
        )
        .map_err(|e| format!("讀取知識庫文件列表失敗：{}", e))?;

    let rows = stmt
        .query_map(params![kb_id], |r| {
            Ok(RagDocument {
                id: r.get(0)?,
                name: r.get(1)?,
                source_path: r.get(2)?,
                file_type: r.get(3)?,
                char_count: r.get::<_, i64>(4)?.max(0) as usize,
                chunk_count: r.get::<_, i64>(5)?.max(0) as usize,
                embedded_chunk_count: r.get::<_, i64>(6)?.max(0) as usize,
                added_at: r.get::<_, i64>(7)?.max(0) as u64,
                file_mtime_ms: r.get::<_, Option<i64>>(8)?.map(|v| v.max(0) as u64),
                content_sha256: r.get(9)?,
            })
        })
        .map_err(|e| format!("查詢知識庫文件失敗：{}", e))?;

    let mut documents = Vec::new();
    for row in rows {
        documents.push(row.map_err(|e| format!("解析文件資訊失敗：{}", e))?);
    }
    Ok(KnowledgeBaseDetail { summary, documents })
}

fn build_in_placeholders(start_index: usize, count: usize) -> String {
    (0..count)
        .map(|i| format!("?{}", start_index + i))
        .collect::<Vec<_>>()
        .join(", ")
}

struct FtsCandidateRow {
    chunk_id: String,
    kb_id: String,
    doc_id: String,
    doc_name: String,
    chunk_index: usize,
    content: String,
    token_count: usize,
    tokens_str: String,
    has_embedding: bool,
}

fn search_candidates_sync(
    conn: &Connection,
    kb_ids: &[String],
    query: &str,
    query_embedding: Option<&[f32]>,
    top_k: usize,
    hybrid_alpha: f32,
    min_score: f32,
) -> Result<Vec<RagSearchHit>, String> {
    let unique_kb_ids: Vec<String> = {
        let mut seen = HashSet::new();
        kb_ids
            .iter()
            .filter(|id| seen.insert((*id).clone()))
            .cloned()
            .collect()
    };
    if unique_kb_ids.is_empty() {
        return Ok(Vec::new());
    }

    // 1. 取得目標知識庫名稱對照
    let kb_in = build_in_placeholders(1, unique_kb_ids.len());
    let kb_sql = format!("SELECT id, name FROM rag_kbs WHERE id IN ({})", kb_in);
    let kb_params: Vec<Value> = unique_kb_ids.iter().cloned().map(Value::Text).collect();
    let mut kb_stmt = conn
        .prepare(&kb_sql)
        .map_err(|e| format!("查詢目標知識庫名稱失敗：{}", e))?;
    let kb_rows = kb_stmt
        .query_map(rusqlite::params_from_iter(kb_params.clone()), |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(|e| format!("讀取目標知識庫失敗：{}", e))?;
    let mut kb_names: HashMap<String, String> = HashMap::new();
    for r in kb_rows {
        let (id, name) = r.map_err(|e| format!("解析知識庫名稱失敗：{}", e))?;
        kb_names.insert(id, name);
    }
    if kb_names.is_empty() {
        return Ok(Vec::new());
    }

    // 2. 取得整體切片數與平均長度（用於計算穩定 BM25+ IDF）
    let stats_sql = format!(
        "SELECT COUNT(*), COALESCE(AVG(CASE WHEN token_count > 0 THEN token_count ELSE 1 END), 1.0)
         FROM rag_chunks WHERE kb_id IN ({})",
        kb_in
    );
    let (n_docs_i64, avgdl): (i64, f64) = conn
        .query_row(
            &stats_sql,
            rusqlite::params_from_iter(kb_params.clone()),
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| format!("查詢知識庫統計失敗：{}", e))?;
    if n_docs_i64 <= 0 {
        return Ok(Vec::new());
    }
    let n_docs = n_docs_i64 as f64;
    let avgdl = avgdl.max(1.0);

    // 3. 以 SQLite FTS5 倒排索引快速撈取詞彙候選並計算精確 BM25+ 分數
    let query_tokens = tokenize(query);
    let unique_query_terms: Vec<String> = {
        let mut seen = HashSet::new();
        query_tokens
            .into_iter()
            .filter(|t| seen.insert(t.clone()))
            .collect()
    };

    let mut bm25_by_id: HashMap<String, (f32, f32, FtsCandidateRow)> = HashMap::new();
    if let Some(fts_match) = build_fts5_match_query(&unique_query_terms) {
        let fts_kb_in = build_in_placeholders(2, unique_kb_ids.len());
        let limit_idx = 2 + unique_kb_ids.len();
        let fts_limit = (top_k * 16).clamp(80, 300) as i64;
        let fts_sql = format!(
            "SELECT c.id, c.kb_id, c.doc_id, c.doc_name, c.chunk_index, c.content,
                    c.token_count, f.tokens, c.embedding_blob IS NOT NULL
             FROM rag_chunks_fts f
             JOIN rag_chunks c ON c.id = f.chunk_id
             WHERE rag_chunks_fts MATCH ?1 AND c.kb_id IN ({})
             ORDER BY bm25(rag_chunks_fts) ASC
             LIMIT ?{}",
            fts_kb_in, limit_idx
        );
        let mut fts_params = Vec::with_capacity(2 + unique_kb_ids.len());
        fts_params.push(Value::Text(fts_match));
        for id in &unique_kb_ids {
            fts_params.push(Value::Text(id.clone()));
        }
        fts_params.push(Value::Integer(fts_limit));

        let mut fts_stmt = conn
            .prepare(&fts_sql)
            .map_err(|e| format!("FTS5 索引查詢失敗：{}", e))?;
        let rows = fts_stmt
            .query_map(rusqlite::params_from_iter(fts_params), |r| {
                Ok(FtsCandidateRow {
                    chunk_id: r.get(0)?,
                    kb_id: r.get(1)?,
                    doc_id: r.get(2)?,
                    doc_name: r.get(3)?,
                    chunk_index: r.get::<_, i64>(4)?.max(0) as usize,
                    content: r.get(5)?,
                    token_count: r.get::<_, i64>(6)?.max(0) as usize,
                    tokens_str: r.get(7)?,
                    has_embedding: r.get::<_, i64>(8)? != 0,
                })
            })
            .map_err(|e| format!("執行 FTS5 查詢失敗：{}", e))?;

        let mut cands = Vec::new();
        for r in rows {
            cands.push(r.map_err(|e| format!("解析 FTS5 結果失敗：{}", e))?);
        }

        if !cands.is_empty() {
            let query_term_set: HashSet<&str> =
                unique_query_terms.iter().map(|s| s.as_str()).collect();
            let mut doc_tf: Vec<HashMap<String, usize>> = Vec::with_capacity(cands.len());
            let mut df: HashMap<String, usize> = HashMap::new();

            for cand in &cands {
                let mut tf_map: HashMap<String, usize> = HashMap::new();
                for tok in cand.tokens_str.split_whitespace() {
                    if query_term_set.contains(tok) {
                        *tf_map.entry(tok.to_string()).or_insert(0) += 1;
                    }
                }
                for qt in tf_map.keys() {
                    *df.entry(qt.clone()).or_insert(0) += 1;
                }
                doc_tf.push(tf_map);
            }

            let k1 = 1.5f64;
            let b = 0.75f64;
            for (idx, cand) in cands.into_iter().enumerate() {
                let dl = (cand.token_count.max(1)) as f64;
                let tf_map = &doc_tf[idx];
                let mut bm25_raw = 0.0f64;
                for qt in &unique_query_terms {
                    if let Some(&tf_val) = tf_map.get(qt.as_str()) {
                        let df_val = (*df.get(qt.as_str()).unwrap_or(&0) as f64).min(n_docs);
                        let idf = ((n_docs - df_val + 0.5) / (df_val + 0.5) + 1.0).ln();
                        let tf = tf_val as f64;
                        let denom = tf + k1 * (1.0 - b + b * (dl / avgdl));
                        bm25_raw += idf * ((tf * (k1 + 1.0)) / denom);
                    }
                }
                let bm25_f32 = bm25_raw as f32;
                let bm25_norm = if bm25_f32 > 0.0 {
                    bm25_f32 / (bm25_f32 + 3.5)
                } else {
                    0.0
                };
                bm25_by_id.insert(cand.chunk_id.clone(), (bm25_f32, bm25_norm, cand));
            }
        }
    }

    let mut hits: Vec<RagSearchHit> = Vec::new();
    let mut processed_ids: HashSet<String> = HashSet::new();

    // 4. 若具備查詢向量，掃描二進位向量 BLOB 並與 BM25+ 分數融合（包含純語意命中切片）
    if let Some(qv) = query_embedding {
        let vec_sql = format!(
            "SELECT id, kb_id, doc_id, doc_name, chunk_index, content, embedding_blob
             FROM rag_chunks
             WHERE kb_id IN ({}) AND embedding_blob IS NOT NULL",
            kb_in
        );
        let mut vec_stmt = conn
            .prepare(&vec_sql)
            .map_err(|e| format!("讀取切片向量失敗：{}", e))?;
        let vec_rows = vec_stmt
            .query_map(rusqlite::params_from_iter(kb_params), |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, i64>(4)?.max(0) as usize,
                    r.get::<_, String>(5)?,
                    r.get::<_, Vec<u8>>(6)?,
                ))
            })
            .map_err(|e| format!("掃描切片向量失敗：{}", e))?;

        for row in vec_rows {
            let (chunk_id, kb_id, doc_id, doc_name, chunk_index, content, blob) =
                row.map_err(|e| format!("解析切片向量失敗：{}", e))?;
            processed_ids.insert(chunk_id.clone());

            let vec_score = cosine_similarity_blob(qv, &blob).map(|s| s.clamp(0.0, 1.0));
            let (bm25_f32, bm25_norm) = bm25_by_id
                .get(&chunk_id)
                .map(|(r, n, _)| (*r, *n))
                .unwrap_or((0.0, 0.0));

            let (final_score, match_mode) = match vec_score {
                Some(vs) => (
                    hybrid_alpha * vs + (1.0 - hybrid_alpha) * bm25_norm,
                    "hybrid".to_string(),
                ),
                None => (bm25_norm, "bm25".to_string()),
            };

            if final_score <= 0.0 || final_score < min_score {
                continue;
            }

            let kb_name = kb_names.get(&kb_id).cloned().unwrap_or_default();
            hits.push(RagSearchHit {
                chunk_id,
                kb_id,
                kb_name,
                doc_id,
                doc_name,
                chunk_index,
                content,
                score: final_score,
                bm25_score: bm25_f32,
                vector_score: vec_score,
                rerank_score: None,
                match_mode,
            });
        }
    }

    // 5. 補入尚未包含在向量掃描中的純 BM25 切片
    for (chunk_id, (bm25_f32, bm25_norm, cand)) in bm25_by_id {
        if processed_ids.contains(&chunk_id) {
            continue;
        }
        if bm25_norm <= 0.0 || bm25_norm < min_score {
            continue;
        }
        let kb_name = kb_names.get(&cand.kb_id).cloned().unwrap_or_default();
        let _ = cand.has_embedding;
        hits.push(RagSearchHit {
            chunk_id,
            kb_id: cand.kb_id,
            kb_name,
            doc_id: cand.doc_id,
            doc_name: cand.doc_name,
            chunk_index: cand.chunk_index,
            content: cand.content,
            score: bm25_norm,
            bm25_score: bm25_f32,
            vector_score: None,
            rerank_score: None,
            match_mode: "bm25".to_string(),
        });
    }

    hits.sort_by(|a, b| b.score.total_cmp(&a.score));
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_embedding_blob_roundtrip_and_cosine() {
        let a = vec![0.8_f32, 0.6_f32, 0.0_f32];
        let b = vec![0.8_f32, 0.6_f32, 0.0_f32];
        let c = vec![0.0_f32, 0.0_f32, 1.0_f32];
        let blob_b = encode_embedding_blob(&b);
        let blob_c = encode_embedding_blob(&c);
        let sim_same = cosine_similarity_blob(&a, &blob_b).unwrap();
        let sim_orth = cosine_similarity_blob(&a, &blob_c).unwrap();
        assert!((sim_same - 1.0).abs() < 1e-5);
        assert!(sim_orth.abs() < 1e-5);
        assert!(cosine_similarity_blob(&a, &[1, 2, 3]).is_none());
    }

    #[test]
    fn test_build_fts5_match_query_escapes_quotes() {
        let q = build_fts5_match_query(&[
            "rust".into(),
            "a\"b".into(),
            "rust".into(),
            "".into(),
        ])
        .unwrap();
        assert_eq!(q, "\"rust\" OR \"a\"\"b\"");
        assert!(build_fts5_match_query(&[]).is_none());
    }
}
