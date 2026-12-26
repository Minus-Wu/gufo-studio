use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::sync::{Mutex, RwLock};

use crate::config_file;
use crate::engine_role::EngineRole;
use crate::gufo_manager::GufoManager;
use crate::rag_parser::{
    chunk_structured_text, compute_sha256_hex, extract_document_from_bytes, file_mtime_millis,
    is_supported_rag_extension,
};
use crate::rag_presets::{
    StarterKbInstallResult, StarterKbPresetInfo, all_starter_presets, find_starter_preset,
};
use crate::rag_store::{NewDocWithChunks, RagStore};

const DEFAULT_CHUNK_SIZE: u32 = 800;
const DEFAULT_CHUNK_OVERLAP: u32 = 120;
const DEFAULT_TOP_K: u32 = 5;
const DEFAULT_MIN_SCORE: f32 = 0.05;
const DEFAULT_HYBRID_ALPHA: f32 = 0.6;
const DEFAULT_RERANK_CANDIDATE_K: u32 = 20;
const DEFAULT_RERANK_MIN_SCORE: f32 = 0.1;
const EMBEDDING_BATCH_SIZE: usize = 16;
const MAX_EXPLICIT_FILE_BYTES: u64 = 30 * 1024 * 1024;
const MAX_FOLDER_FILE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_FOLDER_FILES: usize = 1000;

static ID_SEQ: AtomicU64 = AtomicU64::new(1);

pub const DEFAULT_RAG_PROMPT_TEMPLATE: &str = "請優先依據以下「檢索參考資料」回答使用者的問題。回答時若引用了資料內容，請以 [來源編號]（例如 [1]、[2]）標註出處；若參考資料不足以回答或與問題無關，請誠實說明，不要編造事實。\n\n【檢索參考資料】\n{{context}}";

fn now_unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn generate_id(prefix: &str) -> String {
    let seq = ID_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}_{}_{}", prefix, now_unix_millis(), seq)
}

pub(crate) fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RagConfig {
    pub chunk_size: u32,
    pub chunk_overlap: u32,
    pub top_k: u32,
    pub min_score: f32,
    pub embedding_enabled: bool,
    pub embedding_endpoint: String,
    pub embedding_model: String,
    pub embedding_api_key: String,
    pub hybrid_alpha: f32,
    pub rerank_enabled: bool,
    pub rerank_endpoint: String,
    pub rerank_model: String,
    pub rerank_api_key: String,
    pub rerank_candidate_k: u32,
    pub rerank_min_score: f32,
    pub system_prompt_template: String,
}

impl Default for RagConfig {
    fn default() -> Self {
        Self {
            chunk_size: DEFAULT_CHUNK_SIZE,
            chunk_overlap: DEFAULT_CHUNK_OVERLAP,
            top_k: DEFAULT_TOP_K,
            min_score: DEFAULT_MIN_SCORE,
            embedding_enabled: false,
            embedding_endpoint: "http://127.0.0.1:12224/v1".to_string(),
            embedding_model: String::new(),
            embedding_api_key: String::new(),
            hybrid_alpha: DEFAULT_HYBRID_ALPHA,
            rerank_enabled: false,
            rerank_endpoint: "http://127.0.0.1:12226/v1".to_string(),
            rerank_model: "Qwen3-Reranker-0.6B".to_string(),
            rerank_api_key: String::new(),
            rerank_candidate_k: DEFAULT_RERANK_CANDIDATE_K,
            rerank_min_score: DEFAULT_RERANK_MIN_SCORE,
            system_prompt_template: DEFAULT_RAG_PROMPT_TEMPLATE.to_string(),
        }
    }
}

impl RagConfig {
    pub fn sanitized(mut self) -> Self {
        self.chunk_size = self.chunk_size.clamp(150, 8000);
        let max_overlap = self.chunk_size / 2;
        self.chunk_overlap = self.chunk_overlap.min(max_overlap);
        self.top_k = self.top_k.clamp(1, 30);
        if !self.min_score.is_finite() {
            self.min_score = DEFAULT_MIN_SCORE;
        }
        self.min_score = self.min_score.clamp(0.0, 1.0);
        if !self.hybrid_alpha.is_finite() {
            self.hybrid_alpha = DEFAULT_HYBRID_ALPHA;
        }
        self.hybrid_alpha = self.hybrid_alpha.clamp(0.0, 1.0);
        self.embedding_endpoint = self.embedding_endpoint.trim().to_string();
        self.embedding_model = self.embedding_model.trim().to_string();
        self.embedding_api_key = self.embedding_api_key.trim().to_string();
        self.rerank_endpoint = self.rerank_endpoint.trim().to_string();
        self.rerank_model = self.rerank_model.trim().to_string();
        self.rerank_api_key = self.rerank_api_key.trim().to_string();
        self.rerank_candidate_k = self.rerank_candidate_k.clamp(5, 100);
        if !self.rerank_min_score.is_finite() {
            self.rerank_min_score = DEFAULT_RERANK_MIN_SCORE;
        }
        self.rerank_min_score = self.rerank_min_score.clamp(0.0, 1.0);
        if self.system_prompt_template.trim().is_empty() {
            self.system_prompt_template = DEFAULT_RAG_PROMPT_TEMPLATE.to_string();
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagDocument {
    pub id: String,
    pub name: String,
    pub source_path: String,
    pub file_type: String,
    pub char_count: usize,
    pub chunk_count: usize,
    pub embedded_chunk_count: usize,
    pub added_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_mtime_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagChunk {
    pub id: String,
    pub doc_id: String,
    pub doc_name: String,
    pub chunk_index: usize,
    pub content: String,
    pub char_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding: Option<Vec<f32>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KnowledgeBase {
    pub id: String,
    pub name: String,
    pub description: String,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(default)]
    pub embedding_model_tag: Option<String>,
    #[serde(default)]
    pub documents: Vec<RagDocument>,
    #[serde(default)]
    pub chunks: Vec<RagChunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KnowledgeBaseSummary {
    pub id: String,
    pub name: String,
    pub description: String,
    pub created_at: u64,
    pub updated_at: u64,
    pub doc_count: usize,
    pub chunk_count: usize,
    pub embedded_chunk_count: usize,
    pub embedding_model_tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub watch_folder: Option<String>,
    #[serde(default)]
    pub watch_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KnowledgeBaseDetail {
    pub summary: KnowledgeBaseSummary,
    pub documents: Vec<RagDocument>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagChunkPreview {
    pub id: String,
    pub chunk_index: usize,
    pub content: String,
    pub char_count: usize,
    pub has_embedding: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagImportItemError {
    pub file: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagImportResult {
    pub imported_docs: usize,
    pub replaced_docs: usize,
    pub added_chunks: usize,
    pub embedded_chunks: usize,
    pub skipped_files: usize,
    pub errors: Vec<RagImportItemError>,
    pub embedding_warning: Option<String>,
    #[serde(default)]
    pub unchanged_docs: usize,
    #[serde(default)]
    pub removed_docs: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagReindexResult {
    pub total_chunks: usize,
    pub embedded_chunks: usize,
    pub embedding_model_tag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmbeddingTestResult {
    pub ok: bool,
    pub endpoint_url: String,
    pub model: String,
    pub dimension: usize,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RerankTestResult {
    pub ok: bool,
    pub endpoint_url: String,
    pub model: String,
    pub top_score: f32,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RerankDocScore {
    pub index: usize,
    pub text: String,
    pub relevance_score: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RerankDocumentsResult {
    pub endpoint_url: String,
    pub model: String,
    pub results: Vec<RerankDocScore>,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagSearchHit {
    pub chunk_id: String,
    pub kb_id: String,
    pub kb_name: String,
    pub doc_id: String,
    pub doc_name: String,
    pub chunk_index: usize,
    pub content: String,
    pub score: f32,
    pub bm25_score: f32,
    pub vector_score: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank_score: Option<f32>,
    pub match_mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RagSearchResponse {
    pub hits: Vec<RagSearchHit>,
    pub used_embedding: bool,
    #[serde(default)]
    pub used_rerank: bool,
    pub warning: Option<String>,
    pub elapsed_ms: u64,
}

pub fn is_supported_text_extension(path: &Path) -> bool {
    is_supported_rag_extension(path)
}

fn should_skip_dir(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        ".git"
            | "node_modules"
            | "target"
            | "dist"
            | "dist-portable"
            | "build"
            | ".venv"
            | "venv"
            | "__pycache__"
            | ".next"
            | ".nuxt"
            | ".idea"
            | ".vscode"
            | ".gradle"
            | "coverage"
            | "gufo-cache"
            | "gufo-audio"
    )
}

/// 依規範化後的程式碼工作區路徑產生穩定的 Repo 語意索引知識庫 ID。
pub fn workspace_code_kb_id(canonical_root: &Path) -> String {
    let norm = canonical_root
        .to_string_lossy()
        .replace('\\', "/")
        .to_lowercase();
    let hash = compute_sha256_hex(norm.as_bytes());
    format!("repo_{}", &hash[..16])
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeIndexStatus {
    pub indexed: bool,
    pub kb_id: String,
    pub doc_count: usize,
    pub chunk_count: usize,
    pub embedded_chunk_count: usize,
    pub embedding_model_tag: Option<String>,
    pub watch_enabled: bool,
    pub updated_at: Option<u64>,
    pub embedding_enabled: bool,
    pub rerank_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodeIndexSyncResult {
    pub status: CodeIndexStatus,
    pub import_result: RagImportResult,
}

fn is_sentence_boundary(ch: char, next: Option<char>) -> bool {
    if matches!(ch, '。' | '！' | '？' | '；') {
        return true;
    }
    if matches!(ch, '.' | '!' | '?') {
        return next.map(|n| n.is_whitespace()).unwrap_or(true);
    }
    false
}

/// 依 Unicode 字元切割文本並保留重疊上下文，優先在段落、換行或句末斷開。
pub fn chunk_text(text: &str, chunk_size: u32, chunk_overlap: u32) -> Vec<String> {
    let clean = text.trim();
    if clean.is_empty() {
        return Vec::new();
    }

    let size = (chunk_size.max(150)) as usize;
    let overlap = (chunk_overlap as usize).min(size / 2);
    let chars: Vec<char> = clean.chars().collect();
    let total = chars.len();
    if total <= size {
        return vec![clean.to_string()];
    }

    let mut chunks = Vec::new();
    let mut start = 0usize;

    while start < total {
        let hard_end = (start + size).min(total);
        let mut split_at = hard_end;

        if hard_end < total {
            let search_floor = start + (size * 3) / 4;
            let mut found = None;

            for i in (search_floor..hard_end).rev() {
                if i > start && chars[i] == '\n' && chars[i - 1] == '\n' {
                    found = Some(i + 1);
                    break;
                }
            }
            if found.is_none() {
                for i in (search_floor..hard_end).rev() {
                    if chars[i] == '\n' {
                        found = Some(i + 1);
                        break;
                    }
                }
            }
            if found.is_none() {
                for i in (search_floor..hard_end).rev() {
                    let next = chars.get(i + 1).copied();
                    if is_sentence_boundary(chars[i], next) {
                        found = Some(i + 1);
                        break;
                    }
                }
            }
            if found.is_none() {
                for i in (search_floor..hard_end).rev() {
                    if chars[i].is_whitespace() {
                        found = Some(i + 1);
                        break;
                    }
                }
            }

            if let Some(pos) = found
                && pos > start
            {
                split_at = pos;
            }
        }

        let piece: String = chars[start..split_at].iter().collect();
        let trimmed = piece.trim();
        if !trimmed.is_empty() {
            chunks.push(trimmed.to_string());
        }

        if split_at >= total {
            break;
        }

        let next_start = split_at.saturating_sub(overlap);
        start = if next_start <= start {
            split_at
        } else {
            next_start
        };
    }

    chunks
}

fn is_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x4E00..=0x9FFF
            | 0x3400..=0x4DBF
            | 0xF900..=0xFAFF
            | 0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0xAC00..=0xD7AF
    )
}

/// 支援繁簡中文 (unigram + bigram) 與英文/程式碼詞彙的多語分詞器。
pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut ascii_buf = String::new();
    let mut prev_cjk: Option<char> = None;

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() {
            prev_cjk = None;
            ascii_buf.push(ch.to_ascii_lowercase());
        } else {
            if !ascii_buf.is_empty() {
                tokens.push(std::mem::take(&mut ascii_buf));
            }
            if is_cjk_char(ch) {
                tokens.push(ch.to_string());
                if let Some(prev) = prev_cjk {
                    let mut bigram = String::with_capacity(prev.len_utf8() + ch.len_utf8());
                    bigram.push(prev);
                    bigram.push(ch);
                    tokens.push(bigram);
                }
                prev_cjk = Some(ch);
            } else {
                prev_cjk = None;
            }
        }
    }

    if !ascii_buf.is_empty() {
        tokens.push(ascii_buf);
    }

    tokens
}

pub fn normalize_embeddings_url(endpoint: &str) -> Result<String, String> {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Embedding API 端點不可為空".to_string());
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("Embedding API 端點必須以 http:// 或 https:// 開頭".to_string());
    }
    if trimmed.ends_with("/embeddings") {
        Ok(trimmed.to_string())
    } else if trimmed.ends_with("/v1") {
        Ok(format!("{}/embeddings", trimmed))
    } else {
        Ok(format!("{}/v1/embeddings", trimmed))
    }
}

#[derive(Deserialize)]
struct OpenAiEmbeddingsResponse {
    data: Vec<OpenAiEmbeddingItem>,
}

#[derive(Deserialize)]
struct OpenAiEmbeddingItem {
    index: usize,
    embedding: Vec<f32>,
}

async fn fetch_embeddings(
    client: &Client,
    endpoint: &str,
    api_key: &str,
    model: &str,
    inputs: &[String],
) -> Result<Vec<Vec<f32>>, String> {
    if inputs.is_empty() {
        return Ok(Vec::new());
    }
    let url = normalize_embeddings_url(endpoint)?;
    let model = model.trim();
    if model.is_empty() {
        return Err("尚未設定 Embedding 模型名稱".to_string());
    }

    let mut all_vectors = Vec::with_capacity(inputs.len());
    for batch in inputs.chunks(EMBEDDING_BATCH_SIZE) {
        let mut req = client.post(&url).json(&serde_json::json!({
            "model": model,
            "input": batch,
        }));
        if !api_key.trim().is_empty() {
            req = req.bearer_auth(api_key.trim());
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("連線 Embedding 服務失敗 ({}): {}", url, e))?;

        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("讀取 Embedding 回應失敗：{}", e))?;

        if !status.is_success() {
            let preview: String = body.chars().take(300).collect();
            return Err(format!("Embedding API 回傳 HTTP {}：{}", status, preview));
        }

        let mut parsed: OpenAiEmbeddingsResponse = serde_json::from_str(&body)
            .map_err(|e| format!("解析 Embedding JSON 失敗：{}", e))?;
        parsed.data.sort_by_key(|d| d.index);

        if parsed.data.len() != batch.len() {
            return Err(format!(
                "Embedding 回傳筆數不符（預期 {} 筆，實際 {} 筆）",
                batch.len(),
                parsed.data.len()
            ));
        }

        for item in parsed.data {
            if item.embedding.is_empty() {
                return Err("Embedding API 回傳空向量".to_string());
            }
            all_vectors.push(item.embedding);
        }
    }

    Ok(all_vectors)
}

pub fn normalize_rerank_url(endpoint: &str) -> Result<String, String> {
    let trimmed = endpoint.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Rerank API 端點不可為空".to_string());
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("Rerank API 端點必須以 http:// 或 https:// 開頭".to_string());
    }
    if trimmed.ends_with("/v1/rerank")
        || trimmed.ends_with("/v1/reranking")
        || trimmed.ends_with("/rerank")
        || trimmed.ends_with("/reranking")
        || trimmed.ends_with("/v2/rerank")
    {
        Ok(trimmed.to_string())
    } else if trimmed.ends_with("/v1") {
        Ok(format!("{}/rerank", trimmed))
    } else {
        Ok(format!("{}/v1/rerank", trimmed))
    }
}

#[derive(Deserialize)]
struct RerankApiResponse {
    #[serde(default)]
    results: Vec<RerankApiItem>,
    #[serde(default)]
    data: Vec<RerankApiItem>,
}

#[derive(Deserialize)]
struct RerankApiItem {
    index: usize,
    #[serde(alias = "score")]
    relevance_score: f32,
}

async fn fetch_rerank(
    client: &Client,
    endpoint: &str,
    api_key: &str,
    model: &str,
    query: &str,
    documents: &[String],
    top_n: Option<usize>,
) -> Result<Vec<(usize, f32)>, String> {
    if documents.is_empty() {
        return Ok(Vec::new());
    }
    let url = normalize_rerank_url(endpoint)?;
    let clean_model = model.trim();
    if clean_model.is_empty() {
        return Err("尚未設定 Reranker 模型名稱".to_string());
    }

    let mut payload = serde_json::json!({
        "model": clean_model,
        "query": query,
        "documents": documents,
        "return_documents": false,
    });
    if let Some(n) = top_n {
        payload["top_n"] = serde_json::json!(n.min(documents.len()));
    }

    let mut req = client.post(&url).json(&payload);
    if !api_key.trim().is_empty() {
        req = req.bearer_auth(api_key.trim());
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("連線 Rerank 服務失敗 ({}): {}", url, e))?;

    let status = resp.status();
    let body = resp
        .text()
        .await
        .map_err(|e| format!("讀取 Rerank 回應失敗：{}", e))?;

    if !status.is_success() {
        let preview: String = body.chars().take(300).collect();
        return Err(format!("Rerank API 回傳 HTTP {}：{}", status, preview));
    }

    let parsed: RerankApiResponse =
        serde_json::from_str(&body).map_err(|e| format!("解析 Rerank JSON 失敗：{}", e))?;
    let raw_items = if parsed.results.is_empty() {
        parsed.data
    } else {
        parsed.results
    };

    let mut seen = HashSet::new();
    let mut ranked: Vec<(usize, f32)> = raw_items
        .into_iter()
        .filter(|item| {
            item.index < documents.len()
                && item.relevance_score.is_finite()
                && seen.insert(item.index)
        })
        .map(|item| (item.index, item.relevance_score))
        .collect();
    ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
    Ok(ranked)
}

struct WatchRuntime {
    _watcher: RecommendedWatcher,
    stop_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl Drop for WatchRuntime {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

pub struct RagManager {
    base_dir: PathBuf,
    config: RwLock<RagConfig>,
    store: RagStore,
    http: Client,
    app_handle: RwLock<Option<AppHandle>>,
    gufo_manager: RwLock<Option<Arc<GufoManager>>>,
    watchers: Mutex<HashMap<String, WatchRuntime>>,
    sync_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl Default for RagManager {
    fn default() -> Self {
        Self::new()
    }
}

impl RagManager {
    pub fn new() -> Self {
        Self::with_base_dir(GufoManager::app_base_dir().join("gufo-rag"))
    }

    pub fn with_base_dir(base_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&base_dir);
        let config = config_file::load::<RagConfig>(&Self::config_path(&base_dir))
            .unwrap_or_default()
            .sanitized();
        let store = RagStore::with_base_dir(base_dir.clone());
        let http = Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .unwrap_or_default();

        Self {
            base_dir,
            config: RwLock::new(config),
            store,
            http,
            app_handle: RwLock::new(None),
            gufo_manager: RwLock::new(None),
            watchers: Mutex::new(HashMap::new()),
            sync_locks: Mutex::new(HashMap::new()),
        }
    }

    pub async fn set_app_handle(&self, app: AppHandle) {
        *self.app_handle.write().await = Some(app);
    }

    pub async fn set_gufo_manager(&self, manager: Arc<GufoManager>) {
        *self.gufo_manager.write().await = Some(manager);
    }

    async fn fetch_embeddings_managed(
        &self,
        endpoint: &str,
        api_key: &str,
        model: &str,
        texts: &[String],
    ) -> Result<Vec<Vec<f32>>, String> {
        let manager = self.gufo_manager.read().await.clone();
        let app = self.app_handle.read().await.clone();
        let _guard = if let Some(mgr) = manager {
            mgr.prepare_local_sidecar_request(app.as_ref(), endpoint, EngineRole::Embedding)
                .await?
        } else {
            None
        };
        fetch_embeddings(&self.http, endpoint, api_key, model, texts).await
    }

    async fn fetch_rerank_managed(
        &self,
        endpoint: &str,
        api_key: &str,
        model: &str,
        query: &str,
        documents: &[String],
        top_n: Option<usize>,
    ) -> Result<Vec<(usize, f32)>, String> {
        let manager = self.gufo_manager.read().await.clone();
        let app = self.app_handle.read().await.clone();
        let _guard = if let Some(mgr) = manager {
            mgr.prepare_local_sidecar_request(app.as_ref(), endpoint, EngineRole::Rerank)
                .await?
        } else {
            None
        };
        fetch_rerank(&self.http, endpoint, api_key, model, query, documents, top_n).await
    }

    fn config_path(base_dir: &Path) -> PathBuf {
        base_dir.join("rag-config.json")
    }

    async fn kb_sync_lock(&self, kb_id: &str) -> Arc<Mutex<()>> {
        let mut guard = self.sync_locks.lock().await;
        guard
            .entry(kb_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub async fn get_config(&self) -> RagConfig {
        self.config.read().await.clone()
    }

    pub async fn save_config(&self, cfg: RagConfig) -> Result<RagConfig, String> {
        let clean = cfg.sanitized();
        let path = Self::config_path(&self.base_dir);
        let mut guard = self.config.write().await;
        let to_write = clean.clone();
        tokio::task::spawn_blocking(move || config_file::write_json_atomic(&path, &to_write))
            .await
            .map_err(|e| format!("儲存設定任務失敗：{}", e))??;
        *guard = clean.clone();
        Ok(clean)
    }

    pub async fn test_embedding(&self, cfg: RagConfig) -> Result<EmbeddingTestResult, String> {
        let clean = cfg.sanitized();
        let url = normalize_embeddings_url(&clean.embedding_endpoint)?;
        let start = Instant::now();
        let vecs = self
            .fetch_embeddings_managed(
                &clean.embedding_endpoint,
                &clean.embedding_api_key,
                &clean.embedding_model,
                &["Gufo Studio RAG embedding connectivity test".to_string()],
            )
            .await?;
        let dim = vecs.first().map(|v| v.len()).unwrap_or(0);
        Ok(EmbeddingTestResult {
            ok: true,
            endpoint_url: url,
            model: clean.embedding_model,
            dimension: dim,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    pub async fn test_rerank(&self, cfg: RagConfig) -> Result<RerankTestResult, String> {
        let clean = cfg.sanitized();
        let url = normalize_rerank_url(&clean.rerank_endpoint)?;
        let model = if clean.rerank_model.is_empty() {
            "Qwen3-Reranker-0.6B".to_string()
        } else {
            clean.rerank_model
        };
        let docs = vec![
            "AMD Strix Halo 具備高達 96GB 的 UMA 統一記憶體，適合本地大語言模型推論。".to_string(),
            "今天台北天氣晴時多雲，適合出門散步。".to_string(),
        ];
        let start = Instant::now();
        let ranked = self
            .fetch_rerank_managed(
                &clean.rerank_endpoint,
                &clean.rerank_api_key,
                &model,
                "本地大模型記憶體設定",
                &docs,
                Some(2),
            )
            .await?;
        let top_score = ranked.first().map(|(_, s)| *s).unwrap_or(0.0);
        Ok(RerankTestResult {
            ok: true,
            endpoint_url: url,
            model,
            top_score,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    pub async fn rerank_documents(
        &self,
        endpoint: String,
        api_key: String,
        model: String,
        query: String,
        documents: Vec<String>,
        top_n: Option<usize>,
    ) -> Result<RerankDocumentsResult, String> {
        let trimmed_query = query.trim();
        if trimmed_query.is_empty() {
            return Err("查詢問題不可為空".to_string());
        }
        let clean_docs: Vec<String> = documents
            .into_iter()
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty())
            .collect();
        if clean_docs.is_empty() {
            return Err("請至少輸入一筆文件內容".to_string());
        }
        let url = normalize_rerank_url(&endpoint)?;
        let clean_model = if model.trim().is_empty() {
            "Qwen3-Reranker-0.6B".to_string()
        } else {
            model.trim().to_string()
        };
        let start = Instant::now();
        let ranked = self
            .fetch_rerank_managed(
                &endpoint,
                &api_key,
                &clean_model,
                trimmed_query,
                &clean_docs,
                top_n,
            )
            .await?;
        let results = ranked
            .into_iter()
            .map(|(index, relevance_score)| RerankDocScore {
                index,
                text: clean_docs[index].clone(),
                relevance_score,
            })
            .collect();
        Ok(RerankDocumentsResult {
            endpoint_url: url,
            model: clean_model,
            results,
            latency_ms: start.elapsed().as_millis() as u64,
        })
    }

    pub async fn list_kbs(&self) -> Vec<KnowledgeBaseSummary> {
        self.store.list_kbs().await.unwrap_or_default()
    }

    pub async fn list_starter_presets(&self) -> Vec<StarterKbPresetInfo> {
        let existing_ids: HashSet<String> = self
            .store
            .list_kbs()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|kb| kb.id)
            .collect();

        all_starter_presets()
            .iter()
            .map(|preset| StarterKbPresetInfo {
                id: preset.id.to_string(),
                name: preset.name.to_string(),
                description: preset.description.to_string(),
                category: preset.category.to_string(),
                doc_count: preset.docs.len(),
                total_chars: preset.docs.iter().map(|d| d.content.chars().count()).sum(),
                folder_rel_path: preset.folder_rel_path.to_string(),
                doc_names: preset.docs.iter().map(|d| d.name.to_string()).collect(),
                installed: existing_ids.contains(preset.id),
            })
            .collect()
    }

    pub async fn install_starter_presets(
        &self,
        preset_ids: Vec<String>,
    ) -> Result<StarterKbInstallResult, String> {
        let mut unique_ids = Vec::new();
        let mut seen = HashSet::new();
        for raw_id in preset_ids {
            let trimmed = raw_id.trim().to_string();
            if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
                unique_ids.push(trimmed);
            }
        }
        if unique_ids.is_empty() {
            return Err("請至少選擇一個基礎知識庫範本".to_string());
        }

        let mut selected = Vec::with_capacity(unique_ids.len());
        for id in unique_ids {
            let preset =
                find_starter_preset(&id).ok_or_else(|| format!("找不到內建基礎知識庫範本：{}", id))?;
            selected.push(preset);
        }

        let cfg = self.get_config().await;
        let now = now_unix_millis();
        let mut installed_kbs = Vec::with_capacity(selected.len());
        let mut total_docs = 0usize;
        let mut total_chunks = 0usize;
        let mut total_embedded = 0usize;
        let mut embedding_warning: Option<String> = None;

        for preset in selected {
            let lock = self.kb_sync_lock(preset.id).await;
            let _kb_guard = lock.lock().await;

            if !self.store.kb_exists(preset.id).await? {
                self.store
                    .create_kb(
                        preset.id.to_string(),
                        preset.name.to_string(),
                        preset.description.to_string(),
                        now,
                    )
                    .await?;
            }

            let docs = preset.docs;
            let chunk_size = cfg.chunk_size;
            let chunk_overlap = cfg.chunk_overlap;
            let (mut new_docs, replace_source_paths) =
                tokio::task::spawn_blocking(move || {
                    let mut new_docs: Vec<NewDocWithChunks> = Vec::with_capacity(docs.len());
                    let mut replace_source_paths: HashSet<String> =
                        HashSet::with_capacity(docs.len());

                    for doc in docs {
                        let normalized = doc.content.replace("\r\n", "\n");
                        let sha256 = compute_sha256_hex(normalized.as_bytes());
                        let pieces = chunk_structured_text(
                            &normalized,
                            doc.name,
                            "md",
                            chunk_size,
                            chunk_overlap,
                        );
                        if pieces.is_empty() {
                            continue;
                        }
                        let doc_id = generate_id("doc");
                        let char_count = normalized.chars().count();
                        let chunk_count = pieces.len();
                        let chunks = pieces
                            .into_iter()
                            .enumerate()
                            .map(|(idx, body)| RagChunk {
                                id: generate_id("chk"),
                                doc_id: doc_id.clone(),
                                doc_name: doc.name.to_string(),
                                chunk_index: idx,
                                char_count: body.chars().count(),
                                content: body,
                                embedding: None,
                            })
                            .collect();

                        replace_source_paths.insert(doc.source_key.to_string());
                        new_docs.push(NewDocWithChunks {
                            doc: RagDocument {
                                id: doc_id,
                                name: doc.name.to_string(),
                                source_path: doc.source_key.to_string(),
                                file_type: "md".to_string(),
                                char_count,
                                chunk_count,
                                embedded_chunk_count: 0,
                                added_at: now,
                                file_mtime_ms: None,
                                content_sha256: Some(sha256),
                            },
                            chunks,
                        });
                    }
                    (new_docs, replace_source_paths)
                })
                .await
                .map_err(|e| format!("切分內建知識庫文件失敗：{}", e))?;

            let mut embedded_model_tag: Option<String> = None;
            let mut kb_embedded = 0usize;
            if cfg.embedding_enabled && !new_docs.is_empty() {
                let texts: Vec<String> = new_docs
                    .iter()
                    .flat_map(|item| item.chunks.iter().map(|c| c.content.clone()))
                    .collect();
                if !texts.is_empty() {
                    match self
                        .fetch_embeddings_managed(
                            &cfg.embedding_endpoint,
                            &cfg.embedding_api_key,
                            &cfg.embedding_model,
                            &texts,
                        )
                        .await
                    {
                        Ok(vectors) => {
                            let mut iter = vectors.into_iter();
                            for item in &mut new_docs {
                                let mut doc_emb = 0usize;
                                for chunk in &mut item.chunks {
                                    if let Some(vec) = iter.next() {
                                        chunk.embedding = Some(vec);
                                        doc_emb += 1;
                                        kb_embedded += 1;
                                    }
                                }
                                item.doc.embedded_chunk_count = doc_emb;
                            }
                            embedded_model_tag = Some(cfg.embedding_model.clone());
                        }
                        Err(err) => {
                            if embedding_warning.is_none() {
                                embedding_warning = Some(format!(
                                    "內建知識庫已匯入並建立 FTS5 索引，但向量化失敗（可稍後按「重建向量索引」補齊）：{}",
                                    err
                                ));
                            }
                        }
                    }
                }
            }

            let doc_count = new_docs.len();
            let chunk_count: usize = new_docs.iter().map(|d| d.chunks.len()).sum();
            self.store
                .upsert_documents_and_chunks(
                    preset.id,
                    replace_source_paths,
                    Vec::new(),
                    new_docs,
                    embedded_model_tag,
                    now,
                )
                .await?;

            let detail = self.store.get_kb(preset.id).await?;
            installed_kbs.push(detail.summary);
            total_docs += doc_count;
            total_chunks += chunk_count;
            total_embedded += kb_embedded;
        }

        Ok(StarterKbInstallResult {
            installed_kbs,
            total_docs,
            total_chunks,
            embedded_chunks: total_embedded,
            embedding_warning,
        })
    }

    pub async fn get_kb(&self, kb_id: &str) -> Result<KnowledgeBaseDetail, String> {
        if !is_valid_id(kb_id) {
            return Err("無效的知識庫 ID".to_string());
        }
        self.store.get_kb(kb_id).await
    }

    pub async fn create_kb(
        &self,
        name: String,
        description: String,
    ) -> Result<KnowledgeBaseSummary, String> {
        let trimmed_name = name.trim().to_string();
        if trimmed_name.is_empty() {
            return Err("知識庫名稱不可為空".to_string());
        }
        let now = now_unix_millis();
        let id = generate_id("kb");
        self.store
            .create_kb(id, trimmed_name, description.trim().to_string(), now)
            .await
    }

    pub async fn delete_kb(&self, kb_id: &str) -> Result<(), String> {
        if !is_valid_id(kb_id) {
            return Err("無效的知識庫 ID".to_string());
        }
        self.watchers.lock().await.remove(kb_id);
        self.store.delete_kb(kb_id).await
    }

    pub async fn get_doc_chunks(
        &self,
        kb_id: &str,
        doc_id: &str,
    ) -> Result<Vec<RagChunkPreview>, String> {
        if !is_valid_id(kb_id) {
            return Err("無效的知識庫 ID".to_string());
        }
        self.store.get_doc_chunks(kb_id, doc_id).await
    }

    pub async fn delete_document(&self, kb_id: &str, doc_id: &str) -> Result<(), String> {
        if !is_valid_id(kb_id) {
            return Err("無效的知識庫 ID".to_string());
        }
        self.store.delete_document(kb_id, doc_id).await
    }

    async fn ingest_disk_files(
        &self,
        kb_id: &str,
        root_for_rel: Option<PathBuf>,
        file_paths: Vec<PathBuf>,
        max_bytes: u64,
        skipped_files: usize,
        remove_missing_under_root: bool,
    ) -> Result<RagImportResult, String> {
        if !is_valid_id(kb_id) {
            return Err("無效的知識庫 ID".to_string());
        }
        let lock = self.kb_sync_lock(kb_id).await;
        let _kb_guard = lock.lock().await;

        if !self.store.kb_exists(kb_id).await? {
            return Err("找不到指定的知識庫".to_string());
        }

        let cfg = self.get_config().await;
        let fingerprints = self.store.get_doc_fingerprints(kb_id).await?;
        let now = now_unix_millis();

        // 在 blocking thread pool 執行磁碟讀取、SHA-256 增量比對、多格式解析與結構感知切塊
        let blocking_out = tokio::task::spawn_blocking(move || {
            let mut new_docs: Vec<NewDocWithChunks> = Vec::new();
            let mut errors: Vec<RagImportItemError> = Vec::new();
            let mut replace_source_paths: HashSet<String> = HashSet::new();
            let mut mtime_updates: Vec<(String, u64)> = Vec::new();
            let mut seen_paths: HashSet<String> = HashSet::new();
            let mut unchanged_docs = 0usize;

            for file in file_paths {
                let source_path = file.to_string_lossy().to_string();
                seen_paths.insert(source_path.clone());

                let doc_name = match &root_for_rel {
                    Some(root) => file
                        .strip_prefix(root)
                        .unwrap_or(&file)
                        .to_string_lossy()
                        .to_string(),
                    None => file
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(&source_path)
                        .to_string(),
                };

                let meta = match fs::metadata(&file) {
                    Ok(m) => m,
                    Err(e) => {
                        errors.push(RagImportItemError {
                            file: doc_name,
                            reason: format!("無法讀取檔案資訊：{}", e),
                        });
                        continue;
                    }
                };
                if !meta.is_file() {
                    errors.push(RagImportItemError {
                        file: doc_name,
                        reason: "目標不是一般檔案".to_string(),
                    });
                    continue;
                }
                if meta.len() > max_bytes {
                    errors.push(RagImportItemError {
                        file: doc_name,
                        reason: format!(
                            "檔案大小 ({:.1} MB) 超過上限 ({:.1} MB)",
                            meta.len() as f64 / (1024.0 * 1024.0),
                            max_bytes as f64 / (1024.0 * 1024.0)
                        ),
                    });
                    continue;
                }

                let mtime_ms = file_mtime_millis(&meta);
                let existing_fp = fingerprints.get(&source_path);
                if let Some(fp) = existing_fp
                    && fp.file_mtime_ms.is_some()
                    && fp.file_mtime_ms == mtime_ms
                {
                    unchanged_docs += 1;
                    continue;
                }

                let bytes = match fs::read(&file) {
                    Ok(b) => b,
                    Err(e) => {
                        errors.push(RagImportItemError {
                            file: doc_name,
                            reason: format!("讀取檔案失敗：{}", e),
                        });
                        continue;
                    }
                };

                let sha256 = compute_sha256_hex(&bytes);
                if let Some(fp) = existing_fp
                    && fp.content_sha256.as_deref() == Some(sha256.as_str())
                {
                    if let Some(mt) = mtime_ms {
                        mtime_updates.push((fp.doc_id.clone(), mt));
                    }
                    unchanged_docs += 1;
                    continue;
                }

                let (file_type, text) = match extract_document_from_bytes(&file, &bytes) {
                    Ok(res) => res,
                    Err(reason) => {
                        errors.push(RagImportItemError {
                            file: doc_name,
                            reason,
                        });
                        continue;
                    }
                };

                let pieces = chunk_structured_text(
                    &text,
                    &doc_name,
                    &file_type,
                    cfg.chunk_size,
                    cfg.chunk_overlap,
                );
                if pieces.is_empty() {
                    errors.push(RagImportItemError {
                        file: doc_name,
                        reason: "文件內容為空，已略過".to_string(),
                    });
                    continue;
                }

                replace_source_paths.insert(source_path.clone());
                let doc_id = generate_id("doc");
                let char_count = text.chars().count();
                let chunk_count = pieces.len();

                let chunks = pieces
                    .into_iter()
                    .enumerate()
                    .map(|(idx, content)| RagChunk {
                        id: generate_id("chk"),
                        doc_id: doc_id.clone(),
                        doc_name: doc_name.clone(),
                        chunk_index: idx,
                        char_count: content.chars().count(),
                        content,
                        embedding: None,
                    })
                    .collect();

                new_docs.push(NewDocWithChunks {
                    doc: RagDocument {
                        id: doc_id,
                        name: doc_name,
                        source_path,
                        file_type,
                        char_count,
                        chunk_count,
                        embedded_chunk_count: 0,
                        added_at: now,
                        file_mtime_ms: mtime_ms,
                        content_sha256: Some(sha256),
                    },
                    chunks,
                });
            }

            let mut remove_doc_ids = Vec::new();
            if remove_missing_under_root && let Some(root) = &root_for_rel {
                for (sp, fp) in &fingerprints {
                    let p = Path::new(sp);
                    if p.starts_with(root) && !seen_paths.contains(sp) && !p.exists() {
                        remove_doc_ids.push(fp.doc_id.clone());
                    }
                }
            }

            (
                new_docs,
                errors,
                replace_source_paths,
                mtime_updates,
                remove_doc_ids,
                unchanged_docs,
            )
        })
        .await
        .map_err(|e| format!("檔案解析作業失敗：{}", e))?;

        let (
            mut new_docs,
            errors,
            replace_source_paths,
            mtime_updates,
            remove_doc_ids,
            unchanged_docs,
        ) = blocking_out;

        self.store.update_doc_mtimes(mtime_updates).await?;

        let mut embedded_chunks = 0usize;
        let mut embedding_warning: Option<String> = None;
        let mut embedded_model_tag: Option<String> = None;

        if cfg.embedding_enabled && !new_docs.is_empty() {
            let texts: Vec<String> = new_docs
                .iter()
                .flat_map(|item| item.chunks.iter().map(|c| c.content.clone()))
                .collect();
            if !texts.is_empty() {
                match self
                    .fetch_embeddings_managed(
                        &cfg.embedding_endpoint,
                        &cfg.embedding_api_key,
                        &cfg.embedding_model,
                        &texts,
                    )
                    .await
                {
                    Ok(vectors) => {
                        let mut iter = vectors.into_iter();
                        for item in &mut new_docs {
                            let mut doc_emb = 0usize;
                            for chunk in &mut item.chunks {
                                if let Some(vec) = iter.next() {
                                    chunk.embedding = Some(vec);
                                    doc_emb += 1;
                                    embedded_chunks += 1;
                                }
                            }
                            item.doc.embedded_chunk_count = doc_emb;
                        }
                        embedded_model_tag = Some(cfg.embedding_model.clone());
                    }
                    Err(err) => {
                        embedding_warning = Some(format!(
                            "文件已匯入並建立 FTS5 索引，但向量化失敗（可稍後於知識庫按「重建向量索引」補齊）：{}",
                            err
                        ));
                    }
                }
            }
        }

        let imported_docs = new_docs.len();
        let added_chunks: usize = new_docs.iter().map(|d| d.chunks.len()).sum();

        let (replaced_docs, removed_docs) = self
            .store
            .upsert_documents_and_chunks(
                kb_id,
                replace_source_paths,
                remove_doc_ids,
                new_docs,
                embedded_model_tag,
                now,
            )
            .await?;

        Ok(RagImportResult {
            imported_docs,
            replaced_docs,
            added_chunks,
            embedded_chunks,
            skipped_files,
            errors,
            embedding_warning,
            unchanged_docs,
            removed_docs,
        })
    }

    pub async fn add_files(
        &self,
        kb_id: &str,
        file_paths: Vec<String>,
    ) -> Result<RagImportResult, String> {
        let paths = file_paths.into_iter().map(PathBuf::from).collect();
        self.ingest_disk_files(kb_id, None, paths, MAX_EXPLICIT_FILE_BYTES, 0, false)
            .await
    }

    async fn sync_folder_internal(
        &self,
        kb_id: &str,
        folder_path: &str,
        remove_missing_under_root: bool,
    ) -> Result<RagImportResult, String> {
        let root = PathBuf::from(folder_path);
        let root_clone = root.clone();

        let (candidate_files, skipped_files) = tokio::task::spawn_blocking(move || {
            if !root_clone.is_dir() {
                return Err("指定的路徑不是資料夾".to_string());
            }

            let mut stack = vec![root_clone];
            let mut candidate_files = Vec::new();
            let mut skipped_files = 0usize;

            while let Some(dir) = stack.pop() {
                let Ok(read_dir) = fs::read_dir(&dir) else {
                    continue;
                };
                for entry in read_dir.flatten() {
                    let path = entry.path();
                    let name = entry.file_name().to_string_lossy().to_string();
                    if path.is_dir() {
                        if !should_skip_dir(&name) {
                            stack.push(path);
                        }
                    } else if path.is_file() {
                        if is_supported_rag_extension(&path) {
                            if candidate_files.len() < MAX_FOLDER_FILES {
                                candidate_files.push(path);
                            } else {
                                skipped_files += 1;
                            }
                        } else {
                            skipped_files += 1;
                        }
                    }
                }
            }
            Ok((candidate_files, skipped_files))
        })
        .await
        .map_err(|e| format!("掃描資料夾失敗：{}", e))??;

        self.ingest_disk_files(
            kb_id,
            Some(root),
            candidate_files,
            MAX_FOLDER_FILE_BYTES,
            skipped_files,
            remove_missing_under_root,
        )
        .await
    }

    pub async fn add_folder(
        &self,
        kb_id: &str,
        folder_path: String,
    ) -> Result<RagImportResult, String> {
        self.sync_folder_internal(kb_id, &folder_path, false).await
    }

    pub async fn add_text(
        &self,
        kb_id: &str,
        title: String,
        content: String,
    ) -> Result<RagImportResult, String> {
        if !is_valid_id(kb_id) {
            return Err("無效的知識庫 ID".to_string());
        }
        let clean_title = title.trim().to_string();
        if clean_title.is_empty() {
            return Err("文件標題不可為空".to_string());
        }
        if content.trim().is_empty() {
            return Err("文件內容不可為空".to_string());
        }
        if !self.store.kb_exists(kb_id).await? {
            return Err("找不到指定的知識庫".to_string());
        }

        let cfg = self.get_config().await;
        let now = now_unix_millis();
        let normalized = content.replace("\r\n", "\n");
        let sha256 = compute_sha256_hex(normalized.as_bytes());
        let pieces = chunk_structured_text(
            &normalized,
            &clean_title,
            "note",
            cfg.chunk_size,
            cfg.chunk_overlap,
        );
        if pieces.is_empty() {
            return Err("文件內容為空".to_string());
        }

        let doc_id = generate_id("doc");
        let char_count = normalized.chars().count();
        let chunk_count = pieces.len();
        let mut chunks: Vec<RagChunk> = pieces
            .into_iter()
            .enumerate()
            .map(|(idx, body)| RagChunk {
                id: generate_id("chk"),
                doc_id: doc_id.clone(),
                doc_name: clean_title.clone(),
                chunk_index: idx,
                char_count: body.chars().count(),
                content: body,
                embedding: None,
            })
            .collect();

        let mut embedded_chunks = 0usize;
        let mut embedding_warning: Option<String> = None;
        let mut embedded_model_tag: Option<String> = None;

        if cfg.embedding_enabled && !chunks.is_empty() {
            let texts: Vec<String> = chunks.iter().map(|c| c.content.clone()).collect();
            match self
                .fetch_embeddings_managed(
                    &cfg.embedding_endpoint,
                    &cfg.embedding_api_key,
                    &cfg.embedding_model,
                    &texts,
                )
                .await
            {
                Ok(vectors) => {
                    for (chunk, vec) in chunks.iter_mut().zip(vectors) {
                        chunk.embedding = Some(vec);
                        embedded_chunks += 1;
                    }
                    embedded_model_tag = Some(cfg.embedding_model.clone());
                }
                Err(err) => {
                    embedding_warning = Some(format!(
                        "筆記已匯入並建立 FTS5 索引，但向量化失敗（可稍後於知識庫按「重建向量索引」補齊）：{}",
                        err
                    ));
                }
            }
        }

        let doc = RagDocument {
            id: doc_id,
            name: clean_title,
            source_path: String::new(),
            file_type: "note".to_string(),
            char_count,
            chunk_count,
            embedded_chunk_count: embedded_chunks,
            added_at: now,
            file_mtime_ms: None,
            content_sha256: Some(sha256),
        };

        self.store
            .upsert_documents_and_chunks(
                kb_id,
                HashSet::new(),
                Vec::new(),
                vec![NewDocWithChunks { doc, chunks }],
                embedded_model_tag,
                now,
            )
            .await?;

        Ok(RagImportResult {
            imported_docs: 1,
            replaced_docs: 0,
            added_chunks: chunk_count,
            embedded_chunks,
            skipped_files: 0,
            errors: Vec::new(),
            embedding_warning,
            unchanged_docs: 0,
            removed_docs: 0,
        })
    }

    pub async fn reindex_kb(&self, kb_id: &str) -> Result<RagReindexResult, String> {
        if !is_valid_id(kb_id) {
            return Err("無效的知識庫 ID".to_string());
        }
        let cfg = self.get_config().await;
        if !cfg.embedding_enabled {
            return Err("尚未啟用 Embedding 向量服務，請先於設定中開啟並填入端點與模型".to_string());
        }

        let rows = self.store.get_all_chunk_texts_for_reindex(kb_id).await?;
        if rows.is_empty() {
            return Ok(RagReindexResult {
                total_chunks: 0,
                embedded_chunks: 0,
                embedding_model_tag: None,
            });
        }

        let chunk_ids: Vec<String> = rows.iter().map(|(id, _)| id.clone()).collect();
        let chunk_texts: Vec<String> = rows.into_iter().map(|(_, text)| text).collect();

        let vectors = self
            .fetch_embeddings_managed(
                &cfg.embedding_endpoint,
                &cfg.embedding_api_key,
                &cfg.embedding_model,
                &chunk_texts,
            )
            .await?;

        if chunk_ids.len() != vectors.len() {
            return Err("向量數量與知識庫切片數不符".to_string());
        }

        let pairs: Vec<(String, Vec<f32>)> = chunk_ids.into_iter().zip(vectors).collect();
        let now = now_unix_millis();
        let embedded_chunks = self
            .store
            .save_reindexed_embeddings(kb_id, pairs, cfg.embedding_model.clone(), now)
            .await?;

        Ok(RagReindexResult {
            total_chunks: embedded_chunks,
            embedded_chunks,
            embedding_model_tag: Some(cfg.embedding_model),
        })
    }

    pub async fn search(
        &self,
        kb_ids: Vec<String>,
        query: String,
        top_k_override: Option<u32>,
    ) -> Result<RagSearchResponse, String> {
        let start = Instant::now();
        let trimmed_query = query.trim();
        if trimmed_query.is_empty() || kb_ids.is_empty() {
            return Ok(RagSearchResponse {
                hits: Vec::new(),
                used_embedding: false,
                used_rerank: false,
                warning: None,
                elapsed_ms: 0,
            });
        }

        let cfg = self.get_config().await;
        let top_k = top_k_override.unwrap_or(cfg.top_k).clamp(1, 30) as usize;

        if !self.store.has_any_chunks(kb_ids.clone()).await? {
            return Ok(RagSearchResponse {
                hits: Vec::new(),
                used_embedding: false,
                used_rerank: false,
                warning: None,
                elapsed_ms: start.elapsed().as_millis() as u64,
            });
        }

        let any_embedded = self.store.any_embedded_chunks(kb_ids.clone()).await?;
        let mut query_embedding: Option<Vec<f32>> = None;
        let mut warning: Option<String> = None;

        if cfg.embedding_enabled && any_embedded && !cfg.embedding_model.is_empty() {
            match self
                .fetch_embeddings_managed(
                    &cfg.embedding_endpoint,
                    &cfg.embedding_api_key,
                    &cfg.embedding_model,
                    &[trimmed_query.to_string()],
                )
                .await
            {
                Ok(mut vecs) => {
                    query_embedding = vecs.pop();
                }
                Err(err) => {
                    warning = Some(format!(
                        "Embedding 服務暫時無法使用，已自動降級為 BM25 關鍵字檢索：{}",
                        err
                    ));
                }
            }
        }

        let used_embedding = query_embedding.is_some();
        let mut hits = self
            .store
            .search_candidates(
                kb_ids,
                trimmed_query.to_string(),
                query_embedding,
                top_k,
                cfg.hybrid_alpha,
                cfg.min_score,
            )
            .await?;

        let mut used_rerank = false;
        if cfg.rerank_enabled && !hits.is_empty() {
            let candidate_k = (cfg.rerank_candidate_k as usize).max(top_k).clamp(1, 100);
            hits.truncate(candidate_k);
            let docs: Vec<String> = hits.iter().map(|h| h.content.clone()).collect();
            let model_name = if cfg.rerank_model.is_empty() {
                "Qwen3-Reranker-0.6B"
            } else {
                cfg.rerank_model.as_str()
            };
            match self
                .fetch_rerank_managed(
                    &cfg.rerank_endpoint,
                    &cfg.rerank_api_key,
                    model_name,
                    trimmed_query,
                    &docs,
                    Some(docs.len()),
                )
                .await
            {
                Ok(ranked) => {
                    used_rerank = true;
                    let mut original: Vec<Option<RagSearchHit>> = hits.into_iter().map(Some).collect();
                    let mut reranked_hits = Vec::new();
                    for (idx, rel_score) in ranked {
                        if rel_score < cfg.rerank_min_score {
                            continue;
                        }
                        if let Some(mut hit) = original.get_mut(idx).and_then(Option::take) {
                            hit.rerank_score = Some(rel_score);
                            hit.score = rel_score;
                            hit.match_mode = format!("{}+rerank", hit.match_mode);
                            reranked_hits.push(hit);
                        }
                    }
                    reranked_hits.sort_by(|a, b| b.score.total_cmp(&a.score));
                    reranked_hits.truncate(top_k);
                    hits = reranked_hits;
                }
                Err(err) => {
                    let rerank_warn = format!(
                        "Reranker 服務暫時無法使用，已自動降級為初始檢索排序：{}",
                        err
                    );
                    warning = Some(match warning {
                        Some(existing) => format!("{}；{}", existing, rerank_warn),
                        None => rerank_warn,
                    });
                    hits.truncate(top_k);
                }
            }
        } else {
            hits.truncate(top_k);
        }

        Ok(RagSearchResponse {
            hits,
            used_embedding,
            used_rerank,
            warning,
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }

    pub async fn sync_watched_folder(&self, kb_id: &str) -> Result<RagImportResult, String> {
        let detail = self.get_kb(kb_id).await?;
        let Some(folder) = detail.summary.watch_folder.filter(|s| !s.trim().is_empty()) else {
            return Err("此知識庫尚未綁定監看資料夾".to_string());
        };
        self.sync_folder_internal(kb_id, &folder, true).await
    }

    pub async fn set_watch_folder(
        self: &Arc<Self>,
        kb_id: &str,
        folder_path: Option<String>,
        enabled: bool,
    ) -> Result<KnowledgeBaseSummary, String> {
        if !is_valid_id(kb_id) {
            return Err("無效的知識庫 ID".to_string());
        }
        let clean_folder = folder_path
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());

        if let Some(ref folder) = clean_folder {
            let p = Path::new(folder);
            if !p.is_dir() {
                return Err(format!("監看資料夾不存在或不是有效目錄：{}", folder));
            }
        }
        if enabled && clean_folder.is_none() {
            return Err("啟用自動監看前必須指定資料夾路徑".to_string());
        }

        let summary = self
            .store
            .set_watch_folder(kb_id, clean_folder.clone(), enabled)
            .await?;

        self.watchers.lock().await.remove(kb_id);
        if enabled && let Some(folder) = clean_folder {
            self.spawn_watcher(kb_id.to_string(), folder).await?;
        }
        Ok(summary)
    }

    pub async fn start_saved_watchers(self: &Arc<Self>) {
        if let Ok(watched) = self.store.list_watched_kbs().await {
            for item in watched {
                if Path::new(&item.watch_folder).is_dir() {
                    let _ = self.spawn_watcher(item.kb_id, item.watch_folder).await;
                }
            }
        }
    }

    pub async fn stop_all_watchers(&self) {
        self.watchers.lock().await.clear();
    }

    pub async fn get_code_index_status(
        &self,
        workspace_root: &str,
    ) -> Result<CodeIndexStatus, String> {
        let root = crate::code_workspace::canonicalize_workspace_root(workspace_root)?;
        let kb_id = workspace_code_kb_id(&root);
        let cfg = self.get_config().await;
        match self.store.get_kb(&kb_id).await {
            Ok(detail) => Ok(CodeIndexStatus {
                indexed: true,
                kb_id,
                doc_count: detail.summary.doc_count,
                chunk_count: detail.summary.chunk_count,
                embedded_chunk_count: detail.summary.embedded_chunk_count,
                embedding_model_tag: detail.summary.embedding_model_tag,
                watch_enabled: detail.summary.watch_enabled,
                updated_at: Some(detail.summary.updated_at),
                embedding_enabled: cfg.embedding_enabled,
                rerank_enabled: cfg.rerank_enabled,
            }),
            Err(_) => Ok(CodeIndexStatus {
                indexed: false,
                kb_id,
                doc_count: 0,
                chunk_count: 0,
                embedded_chunk_count: 0,
                embedding_model_tag: None,
                watch_enabled: false,
                updated_at: None,
                embedding_enabled: cfg.embedding_enabled,
                rerank_enabled: cfg.rerank_enabled,
            }),
        }
    }

    pub async fn sync_code_index(
        self: &Arc<Self>,
        workspace_root: &str,
        enable_watch: Option<bool>,
    ) -> Result<CodeIndexSyncResult, String> {
        let root = crate::code_workspace::canonicalize_workspace_root(workspace_root)?;
        let root_str = root.to_string_lossy().to_string();
        let kb_id = workspace_code_kb_id(&root);

        if !self.store.kb_exists(&kb_id).await? {
            let folder_name = root
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("workspace");
            let now = now_unix_millis();
            self.store
                .create_kb(
                    kb_id.clone(),
                    format!("程式索引 · {}", folder_name),
                    format!("工作區語意索引：{}", root_str),
                    now,
                )
                .await?;
        }

        let import_result = self.sync_folder_internal(&kb_id, &root_str, true).await?;

        if let Some(watch) = enable_watch {
            self.set_watch_folder(&kb_id, Some(root_str.clone()), watch)
                .await?;
        }

        let status = self.get_code_index_status(&root_str).await?;
        Ok(CodeIndexSyncResult {
            status,
            import_result,
        })
    }

    pub async fn search_code_index(
        &self,
        workspace_root: &str,
        query: &str,
        top_k: Option<u32>,
    ) -> Result<RagSearchResponse, String> {
        let root = crate::code_workspace::canonicalize_workspace_root(workspace_root)?;
        let kb_id = workspace_code_kb_id(&root);
        if !self.store.kb_exists(&kb_id).await? {
            return Err("此工作區尚未建立語意索引，請先至「程式 → 搜尋 → 語意索引」建立索引。".to_string());
        }
        self.search(vec![kb_id], query.to_string(), top_k).await
    }

    pub async fn clear_code_index(&self, workspace_root: &str) -> Result<(), String> {
        let root = crate::code_workspace::canonicalize_workspace_root(workspace_root)?;
        let kb_id = workspace_code_kb_id(&root);
        if self.store.kb_exists(&kb_id).await? {
            self.delete_kb(&kb_id).await?;
        }
        Ok(())
    }

    async fn spawn_watcher(
        self: &Arc<Self>,
        kb_id: String,
        folder_path: String,
    ) -> Result<(), String> {
        let (ev_tx, mut ev_rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let (stop_tx, mut stop_rx) = tokio::sync::oneshot::channel::<()>();
        let root_watch = PathBuf::from(&folder_path);

        let mut watcher =
            notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
                if let Ok(event) = res {
                    let relevant_kind = matches!(
                        event.kind,
                        EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
                    );
                    if !relevant_kind {
                        return;
                    }
                    let relevant_path = event.paths.iter().any(|p| {
                        let ignored_dir = p.components().any(|c| {
                            c.as_os_str()
                                .to_str()
                                .is_some_and(should_skip_dir)
                        });
                        !ignored_dir && (p.is_dir() || is_supported_rag_extension(p) || !p.exists())
                    });
                    if relevant_path {
                        let _ = ev_tx.send(());
                    }
                }
            })
            .map_err(|e| format!("建立檔案系統監看器失敗：{}", e))?;

        watcher
            .watch(&root_watch, RecursiveMode::Recursive)
            .map_err(|e| format!("無法監看資料夾 {}：{}", folder_path, e))?;

        let mgr = self.clone();
        let kb_id_task = kb_id.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut stop_rx => break,
                    recv = ev_rx.recv() => {
                        if recv.is_none() {
                            break;
                        }
                        let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
                        loop {
                            tokio::select! {
                                _ = &mut stop_rx => return,
                                _ = tokio::time::sleep_until(deadline) => break,
                                more = ev_rx.recv() => {
                                    if more.is_none() {
                                        return;
                                    }
                                }
                            }
                        }
                        if let Ok(res) = mgr.sync_watched_folder(&kb_id_task).await {
                            let changed =
                                res.imported_docs > 0 || res.replaced_docs > 0 || res.removed_docs > 0;
                            if changed
                                && let Some(app) = mgr.app_handle.read().await.clone()
                            {
                                let _ = app.emit(
                                    "rag-kb-synced",
                                    serde_json::json!({
                                        "kb_id": kb_id_task,
                                        "imported_docs": res.imported_docs,
                                        "replaced_docs": res.replaced_docs,
                                        "removed_docs": res.removed_docs,
                                    }),
                                );
                            }
                        }
                    }
                }
            }
        });

        self.watchers.lock().await.insert(
            kb_id,
            WatchRuntime {
                _watcher: watcher,
                stop_tx: Some(stop_tx),
            },
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rag_parser::tests::build_synthetic_pdf;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn temp_rag_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gufo_rag_test_{}_{}", name, generate_id("t")));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_chunk_text_cjk_and_overlap() {
        let text = "第一段介紹 Gufo Studio 的架構。\n\n第二段說明 AMD Strix Halo 統一記憶體的優勢與本地 RAG 檢索流程。\n\n第三段包含實際操作範例與效能調優建議。";
        let chunks = chunk_text(text, 150, 30);
        assert_eq!(chunks.len(), 1);

        let long_text = "這是一個測試句子。".repeat(30);
        let multi = chunk_text(&long_text, 150, 30);
        assert!(multi.len() >= 2);
        for chunk in &multi {
            assert!(chunk.chars().count() <= 155);
            assert!(!chunk.is_empty());
        }
    }

    #[test]
    fn test_tokenize_cjk_and_ascii() {
        let tokens = tokenize("Gufo RAG 向量檢索 v0.35");
        assert!(tokens.contains(&"gufo".to_string()));
        assert!(tokens.contains(&"rag".to_string()));
        assert!(tokens.contains(&"向".to_string()));
        assert!(tokens.contains(&"向量".to_string()));
        assert!(tokens.contains(&"檢索".to_string()));
        assert!(tokens.contains(&"v0".to_string()));
        assert!(tokens.contains(&"35".to_string()));
    }

    #[test]
    fn test_normalize_embeddings_url() {
        assert_eq!(
            normalize_embeddings_url("http://127.0.0.1:12224").unwrap(),
            "http://127.0.0.1:12224/v1/embeddings"
        );
        assert_eq!(
            normalize_embeddings_url("http://127.0.0.1:12224/v1/").unwrap(),
            "http://127.0.0.1:12224/v1/embeddings"
        );
        assert_eq!(
            normalize_embeddings_url("http://127.0.0.1:12224/v1/embeddings").unwrap(),
            "http://127.0.0.1:12224/v1/embeddings"
        );
        assert!(normalize_embeddings_url("ftp://bad").is_err());
    }

    #[tokio::test]
    async fn test_kb_lifecycle_and_bm25_search() {
        let dir = temp_rag_dir("bm25");
        let mgr = RagManager::with_base_dir(dir.clone());

        let kb = mgr
            .create_kb("技術手冊".to_string(), "Strix Halo 文件".to_string())
            .await
            .unwrap();

        let res1 = mgr
            .add_text(
                &kb.id,
                "GPU 設定".to_string(),
                "AMD Ryzen AI MAX+ 395 支援高達 96GB 的 UMA 顯存分配，適合執行大型本地推論模型。".to_string(),
            )
            .await
            .unwrap();
        assert_eq!(res1.imported_docs, 1);
        assert_eq!(res1.added_chunks, 1);

        let res2 = mgr
            .add_text(
                &kb.id,
                "食譜筆記".to_string(),
                "番茄炒蛋需要準備三顆雞蛋、兩顆牛番茄與少許蔥花。".to_string(),
            )
            .await
            .unwrap();
        assert_eq!(res2.imported_docs, 1);

        let search = mgr
            .search(vec![kb.id.clone()], "UMA 顯存分配".to_string(), Some(3))
            .await
            .unwrap();
        assert!(!search.used_embedding);
        assert!(!search.hits.is_empty());
        assert_eq!(search.hits[0].doc_name, "GPU 設定");
        assert_eq!(search.hits[0].match_mode, "bm25");

        // 重啟 RagManager 應可從 SQLite 磁碟還原知識庫
        drop(mgr);
        let mgr2 = RagManager::with_base_dir(dir.clone());
        let list = mgr2.list_kbs().await;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].doc_count, 2);

        mgr2.delete_kb(&kb.id).await.unwrap();
        assert!(mgr2.list_kbs().await.is_empty());

        drop(mgr2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_hybrid_embedding_search_with_mock_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        std::thread::spawn(move || {
            for stream in listener.incoming().take(3) {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_part).unwrap_or_default();
                let inputs = parsed["input"].as_array().cloned().unwrap_or_default();
                let data: Vec<serde_json::Value> = inputs
                    .iter()
                    .enumerate()
                    .map(|(i, val)| {
                        let s = val.as_str().unwrap_or("");
                        let vec = if s.contains("密碼") || s.contains("憑證") || s.contains("TLS") {
                            vec![0.95, 0.05]
                        } else {
                            vec![0.05, 0.95]
                        };
                        serde_json::json!({ "index": i, "embedding": vec })
                    })
                    .collect();
                let resp_json = serde_json::json!({ "data": data }).to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_json.len(),
                    resp_json
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let dir = temp_rag_dir("hybrid");
        let mgr = RagManager::with_base_dir(dir.clone());
        let cfg = RagConfig {
            embedding_enabled: true,
            embedding_endpoint: format!("http://{}/v1", addr),
            embedding_model: "mock-embed".to_string(),
            ..Default::default()
        };
        mgr.save_config(cfg).await.unwrap();

        let kb = mgr.create_kb("混合測試".to_string(), "".to_string()).await.unwrap();
        let imp1 = mgr
            .add_text(&kb.id, "安全憑證".to_string(), "內建 TLS 憑證自動產生".to_string())
            .await
            .unwrap();
        assert_eq!(imp1.embedded_chunks, 1);

        let imp2 = mgr
            .add_text(&kb.id, "天氣".to_string(), "今天台北晴時多雲".to_string())
            .await
            .unwrap();
        assert_eq!(imp2.embedded_chunks, 1);

        let res = mgr
            .search(vec![kb.id.clone()], "密碼".to_string(), Some(2))
            .await
            .unwrap();
        assert!(res.used_embedding);
        assert!(!res.hits.is_empty());
        assert_eq!(res.hits[0].doc_name, "安全憑證");
        assert_eq!(res.hits[0].match_mode, "hybrid");
        assert!(res.hits[0].vector_score.unwrap_or(0.0) > 0.9);

        drop(mgr);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_normalize_rerank_url() {
        assert_eq!(
            normalize_rerank_url("http://127.0.0.1:12226").unwrap(),
            "http://127.0.0.1:12226/v1/rerank"
        );
        assert_eq!(
            normalize_rerank_url("http://127.0.0.1:12226/v1/").unwrap(),
            "http://127.0.0.1:12226/v1/rerank"
        );
        assert_eq!(
            normalize_rerank_url("http://127.0.0.1:12226/v1/rerank").unwrap(),
            "http://127.0.0.1:12226/v1/rerank"
        );
        assert_eq!(
            normalize_rerank_url("http://127.0.0.1:12226/rerank").unwrap(),
            "http://127.0.0.1:12226/rerank"
        );
        assert_eq!(
            normalize_rerank_url("http://127.0.0.1:12226/v2/rerank").unwrap(),
            "http://127.0.0.1:12226/v2/rerank"
        );
        assert!(normalize_rerank_url("ftp://bad").is_err());
    }

    #[tokio::test]
    async fn test_rag_rerank_search_with_mock_server() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        std::thread::spawn(move || {
            for stream in listener.incoming().take(2) {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_part).unwrap_or_default();
                let docs = parsed["documents"].as_array().cloned().unwrap_or_default();
                let results: Vec<serde_json::Value> = docs
                    .iter()
                    .enumerate()
                    .map(|(i, val)| {
                        let s = val.as_str().unwrap_or("");
                        let score = if s.contains("Q4_K_XL") || s.contains("精排目標") {
                            0.96
                        } else {
                            0.04
                        };
                        serde_json::json!({ "index": i, "relevance_score": score })
                    })
                    .collect();
                let resp_json = serde_json::json!({ "results": results }).to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_json.len(),
                    resp_json
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let dir = temp_rag_dir("rerank_ok");
        let mgr = RagManager::with_base_dir(dir.clone());
        let cfg = RagConfig {
            rerank_enabled: true,
            rerank_endpoint: format!("http://{}/v1", addr),
            rerank_model: "Qwen3-Reranker-0.6B".to_string(),
            rerank_min_score: 0.1,
            min_score: 0.01,
            ..Default::default()
        };
        mgr.save_config(cfg).await.unwrap();

        let kb = mgr.create_kb("重排測試".to_string(), "".to_string()).await.unwrap();
        mgr.add_text(
            &kb.id,
            "雜訊文件".to_string(),
            "模型 模型 模型 關鍵字重複但非正確答案".to_string(),
        )
        .await
        .unwrap();
        mgr.add_text(
            &kb.id,
            "正確答案".to_string(),
            "Qwen4 模型建議採用 Q4_K_XL 量化格式作為精排目標。".to_string(),
        )
        .await
        .unwrap();

        let res = mgr
            .search(vec![kb.id.clone()], "模型".to_string(), Some(2))
            .await
            .unwrap();
        assert!(res.used_rerank);
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].doc_name, "正確答案");
        assert_eq!(res.hits[0].match_mode, "bm25+rerank");
        assert!(res.hits[0].rerank_score.unwrap_or(0.0) > 0.9);

        drop(mgr);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_rag_rerank_fallback_when_unavailable() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);

        let dir = temp_rag_dir("rerank_fallback");
        let mgr = RagManager::with_base_dir(dir.clone());
        let cfg = RagConfig {
            rerank_enabled: true,
            rerank_endpoint: format!("http://127.0.0.1:{}/v1", closed_port),
            rerank_model: "Qwen3-Reranker-0.6B".to_string(),
            min_score: 0.01,
            ..Default::default()
        };
        mgr.save_config(cfg).await.unwrap();

        let kb = mgr.create_kb("降級測試".to_string(), "".to_string()).await.unwrap();
        mgr.add_text(
            &kb.id,
            "設定指南".to_string(),
            "Strix Halo 本地推論參數設定指南。".to_string(),
        )
        .await
        .unwrap();

        let res = mgr
            .search(vec![kb.id.clone()], "本地推論".to_string(), Some(3))
            .await
            .unwrap();
        assert!(!res.used_rerank);
        assert!(res.warning.as_deref().unwrap_or("").contains("降級"));
        assert_eq!(res.hits.len(), 1);
        assert_eq!(res.hits[0].doc_name, "設定指南");
        assert_eq!(res.hits[0].match_mode, "bm25");

        drop(mgr);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_rag_concurrent_save_config_atomic() {
        let dir = temp_rag_dir("concurrent_cfg");
        let mgr = Arc::new(RagManager::with_base_dir(dir.clone()));

        let mut handles = Vec::new();
        for i in 0..8u32 {
            let m = mgr.clone();
            handles.push(tokio::spawn(async move {
                m.save_config(RagConfig {
                    chunk_size: 400 + i * 50,
                    top_k: (i % 5) + 1,
                    ..Default::default()
                })
                .await
            }));
        }
        for h in handles {
            assert!(h.await.unwrap().is_ok());
        }

        let left_tmp = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .any(|e| e.path().extension().and_then(|s| s.to_str()) == Some("tmp"));
        assert!(!left_tmp);

        let mem_cfg = mgr.get_config().await;
        let reloaded = RagManager::with_base_dir(dir.clone());
        let disk_cfg = reloaded.get_config().await;
        assert_eq!(mem_cfg.chunk_size, disk_cfg.chunk_size);
        assert_eq!(mem_cfg.top_k, disk_cfg.top_k);

        drop(mgr);
        drop(reloaded);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_120_page_pdf_hybrid_search_under_200ms() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        std::thread::spawn(move || {
            for stream in listener.incoming().take(20) {
                let Ok(mut stream) = stream else { break };
                let mut buf = [0u8; 65536];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body_part = req.split("\r\n\r\n").nth(1).unwrap_or("");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_part).unwrap_or_default();
                let inputs = parsed["input"].as_array().cloned().unwrap_or_default();
                let data: Vec<serde_json::Value> = inputs
                    .iter()
                    .enumerate()
                    .map(|(i, val)| {
                        let s = val.as_str().unwrap_or("");
                        let vec = if s.contains("gfx1151") || s.contains("dflash2") {
                            vec![0.98_f32, 0.02_f32]
                        } else {
                            vec![0.05_f32, 0.95_f32]
                        };
                        serde_json::json!({ "index": i, "embedding": vec })
                    })
                    .collect();
                let resp_json = serde_json::json!({ "data": data }).to_string();
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    resp_json.len(),
                    resp_json
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let dir = temp_rag_dir("pdf_120p");
        let pdf_path = dir.join("strix_halo_120p.pdf");
        let pdf_bytes = build_synthetic_pdf(120, 77, "dflash2 gfx1151 fast speculative anchor");
        fs::write(&pdf_path, pdf_bytes).unwrap();

        let mgr = RagManager::with_base_dir(dir.clone());
        mgr.save_config(RagConfig {
            embedding_enabled: true,
            embedding_endpoint: format!("http://{}/v1", addr),
            embedding_model: "mock-embed".to_string(),
            ..Default::default()
        })
        .await
        .unwrap();

        let kb = mgr
            .create_kb("PDF 基準".to_string(), "120 頁效能驗證".to_string())
            .await
            .unwrap();
        let imp = mgr
            .add_files(&kb.id, vec![pdf_path.to_string_lossy().to_string()])
            .await
            .unwrap();
        assert_eq!(imp.imported_docs, 1);
        assert!(imp.added_chunks >= 10);
        assert_eq!(imp.embedded_chunks, imp.added_chunks);

        let res = mgr
            .search(vec![kb.id.clone()], "dflash2 gfx1151".to_string(), Some(5))
            .await
            .unwrap();
        assert!(res.used_embedding);
        assert!(!res.hits.is_empty());
        assert!(res.hits[0].content.contains("dflash2 gfx1151 fast speculative anchor"));
        assert!(
            res.elapsed_ms < 200,
            "120 頁 PDF 混合檢索耗時 {}ms 超過 200ms 門檻",
            res.elapsed_ms
        );

        drop(mgr);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_incremental_sync_mtime_sha256_and_watch_cleanup() {
        let dir = temp_rag_dir("inc_sync");
        let docs_dir = dir.join("docs");
        fs::create_dir_all(&docs_dir).unwrap();
        let f1 = docs_dir.join("a.md");
        let f2 = docs_dir.join("b.txt");
        fs::write(&f1, "# Section A\nInitial content alpha").unwrap();
        fs::write(&f2, "Beta file content").unwrap();

        let mgr = Arc::new(RagManager::with_base_dir(dir.clone()));
        let kb = mgr.create_kb("同步測試".to_string(), "".to_string()).await.unwrap();
        mgr.set_watch_folder(&kb.id, Some(docs_dir.to_string_lossy().to_string()), false)
            .await
            .unwrap();

        let first = mgr.sync_watched_folder(&kb.id).await.unwrap();
        assert_eq!(first.imported_docs, 2);
        assert_eq!(first.unchanged_docs, 0);

        // 檔案未變動時，增量同步應全部略過
        let second = mgr.sync_watched_folder(&kb.id).await.unwrap();
        assert_eq!(second.imported_docs, 0);
        assert_eq!(second.unchanged_docs, 2);
        assert_eq!(second.removed_docs, 0);

        // 修改 f1、刪除 f2
        fs::write(&f1, "# Section A\nUpdated content gamma").unwrap();
        fs::remove_file(&f2).unwrap();

        let third = mgr.sync_watched_folder(&kb.id).await.unwrap();
        assert_eq!(third.imported_docs, 1);
        assert_eq!(third.replaced_docs, 1);
        assert_eq!(third.removed_docs, 1);

        let detail = mgr.get_kb(&kb.id).await.unwrap();
        assert_eq!(detail.documents.len(), 1);
        assert!(detail.documents[0].content_sha256.is_some());

        mgr.stop_all_watchers().await;
        drop(mgr);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn test_legacy_json_auto_migration_to_sqlite() {
        let dir = temp_rag_dir("json_mig");
        let kbs_dir = dir.join("kbs");
        fs::create_dir_all(&kbs_dir).unwrap();

        let legacy = KnowledgeBase {
            id: "kb_legacy_1".to_string(),
            name: "舊版 JSON 知識庫".to_string(),
            description: "Phase 0/1 格式".to_string(),
            created_at: 1_700_000_000_000,
            updated_at: 1_700_000_001_000,
            embedding_model_tag: Some("legacy-embed".to_string()),
            documents: vec![RagDocument {
                id: "doc_1".to_string(),
                name: "legacy.md".to_string(),
                source_path: "".to_string(),
                file_type: "md".to_string(),
                char_count: 24,
                chunk_count: 1,
                embedded_chunk_count: 1,
                added_at: 1_700_000_000_500,
                file_mtime_ms: None,
                content_sha256: None,
            }],
            chunks: vec![RagChunk {
                id: "chk_1".to_string(),
                doc_id: "doc_1".to_string(),
                doc_name: "legacy.md".to_string(),
                chunk_index: 0,
                content: "SQLite FTS5 migration check".to_string(),
                char_count: 27,
                embedding: Some(vec![0.6_f32, 0.8_f32]),
            }],
        };

        let legacy_path = kbs_dir.join("kb_legacy_1.json");
        fs::write(&legacy_path, serde_json::to_string_pretty(&legacy).unwrap()).unwrap();

        let mgr = RagManager::with_base_dir(dir.clone());
        let list = mgr.list_kbs().await;
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "kb_legacy_1");
        assert_eq!(list[0].embedded_chunk_count, 1);
        assert!(!legacy_path.exists());
        assert!(kbs_dir.join("kb_legacy_1.json.migrated").exists());

        let hit = mgr
            .search(vec!["kb_legacy_1".to_string()], "migration".to_string(), Some(2))
            .await
            .unwrap();
        assert_eq!(hit.hits.len(), 1);
        assert_eq!(hit.hits[0].doc_name, "legacy.md");

        drop(mgr);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn corrupt_config_is_backed_up_before_saving() {
        use crate::config_file::tests::{backups, temp_dir};
        let dir = temp_dir("ragconfig");
        let path = RagManager::config_path(&dir);
        std::fs::write(&path, "{ broken").unwrap();

        let manager = RagManager::with_base_dir(dir);
        manager.save_config(RagConfig::default()).await.unwrap();
        assert_eq!(backups(&path, "corrupt"), vec![b"{ broken".to_vec()]);
        assert!(crate::config_file::load::<RagConfig>(&path).is_some());
        drop(manager);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[tokio::test]
    async fn test_code_workspace_semantic_index_lifecycle() {
        let base_dir = std::env::temp_dir().join(format!(
            "gufo_rag_code_idx_{}_{}",
            std::process::id(),
            now_unix_millis()
        ));
        let ws_dir = base_dir.join("sample-repo");
        fs::create_dir_all(ws_dir.join("src")).unwrap();
        fs::write(
            ws_dir.join("src/auth.rs"),
            "pub fn verify_session_token(token: &str) -> bool {\n    token.starts_with(\"sk-\")\n}\n",
        )
        .unwrap();
        fs::write(
            ws_dir.join("src/math.ts"),
            "export const computeCompoundRate = (p: number, r: number) => p * (1 + r);\n",
        )
        .unwrap();

        let mgr = Arc::new(RagManager::with_base_dir(base_dir.join("rag")));
        let ws_str = ws_dir.to_string_lossy().to_string();

        let initial = mgr.get_code_index_status(&ws_str).await.unwrap();
        assert!(!initial.indexed);
        assert!(mgr.search_code_index(&ws_str, "token", None).await.is_err());

        let synced = mgr.sync_code_index(&ws_str, Some(false)).await.unwrap();
        assert!(synced.status.indexed);
        assert_eq!(synced.status.doc_count, 2);
        assert!(synced.status.chunk_count >= 2);
        assert_eq!(synced.import_result.imported_docs, 2);

        // 再次同步時未變更檔案應被增量略過
        let resynced = mgr.sync_code_index(&ws_str, None).await.unwrap();
        assert_eq!(resynced.import_result.imported_docs, 0);
        assert_eq!(resynced.import_result.unchanged_docs, 2);

        let search_res = mgr
            .search_code_index(&ws_str, "verify_session_token", Some(5))
            .await
            .unwrap();
        assert!(!search_res.hits.is_empty());
        assert!(search_res.hits[0].doc_name.replace('\\', "/").ends_with("src/auth.rs"));
        assert!(search_res.hits[0].content.contains("pub fn verify_session_token"));

        mgr.clear_code_index(&ws_str).await.unwrap();
        let after_clear = mgr.get_code_index_status(&ws_str).await.unwrap();
        assert!(!after_clear.indexed);

        drop(mgr);
        let _ = fs::remove_dir_all(&base_dir);
    }

    #[tokio::test]
    async fn test_starter_presets_install_search_and_idempotent_update() {
        let base_dir = std::env::temp_dir().join(format!(
            "gufo_rag_presets_{}_{}",
            std::process::id(),
            now_unix_millis()
        ));
        let mgr = RagManager::with_base_dir(base_dir.clone());

        let initial = mgr.list_starter_presets().await;
        assert_eq!(initial.len(), 4);
        assert!(initial.iter().all(|p| !p.installed));

        let ids: Vec<String> = initial.iter().map(|p| p.id.clone()).collect();
        let res = mgr.install_starter_presets(ids.clone()).await.unwrap();
        assert_eq!(res.installed_kbs.len(), 4);
        assert!(res.total_docs >= 13);
        assert!(res.total_chunks >= res.total_docs);

        let after_install = mgr.list_starter_presets().await;
        assert!(after_install.iter().all(|p| p.installed));

        let checks = [
            ("preset_gufo_studio_guide", "12225 虛擬記憶體 分頁檔"),
            ("preset_multimodal_prompt_guide", "YuE2 ABC 樂譜"),
            ("preset_api_and_agent_guide", "Claude Code ANTHROPIC_BASE_URL"),
            ("preset_writing_and_code_templates", "Lorebook character 角色"),
        ];
        for (kb_id, query) in checks {
            let search = mgr
                .search(vec![kb_id.to_string()], query.to_string(), Some(3))
                .await
                .unwrap();
            assert!(
                !search.hits.is_empty(),
                "expected hits for {} with query {}",
                kb_id,
                query
            );
        }

        // 在內建知識庫加入使用者自訂筆記，再重新匯入應保留自訂筆記且不重複建立內建文件
        mgr.add_text(
            "preset_gufo_studio_guide",
            "使用者自訂筆記".to_string(),
            "這是使用者自己的額外紀錄".to_string(),
        )
        .await
        .unwrap();
        let before_reimport = mgr.get_kb("preset_gufo_studio_guide").await.unwrap();
        assert_eq!(before_reimport.documents.len(), 5);

        mgr.install_starter_presets(vec!["preset_gufo_studio_guide".to_string()])
            .await
            .unwrap();
        let after_reimport = mgr.get_kb("preset_gufo_studio_guide").await.unwrap();
        assert_eq!(after_reimport.documents.len(), 5);
        assert!(
            after_reimport
                .documents
                .iter()
                .any(|d| d.name == "使用者自訂筆記")
        );

        drop(mgr);
        let _ = fs::remove_dir_all(&base_dir);
    }
}
