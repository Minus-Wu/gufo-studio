use crate::chat_store::ChatStore;
use crate::gufo_manager::now_unix_millis;
use crate::image_gallery::{ImageGalleryStore, StoredReferenceRecord, get_settings_sync};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const BACKUP_FORMAT_VERSION: u32 = 1;
const MANIFEST_ENTRY: &str = "manifest.json";
const WORKSPACE_ENTRY: &str = "data/workspace.json";
const GALLERY_ENTRY: &str = "data/gallery.json";
const AGENT_HISTORY_ENTRY: &str = "data/agent_history.json";

const MAX_JSON_ENTRY_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ASSET_ENTRY_BYTES: u64 = 256 * 1024 * 1024;
const PRIVACY_LOCKED_ERR: &str = "隱私空間已鎖定，請先解鎖";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupExportOptions {
    #[serde(default = "default_true")]
    pub include_projects: bool,
    #[serde(default = "default_true")]
    pub include_general: bool,
    #[serde(default)]
    pub project_ids: Option<Vec<String>>,
    #[serde(default)]
    pub include_private: bool,
    #[serde(default = "default_true")]
    pub include_chat: bool,
    #[serde(default = "default_true")]
    pub include_images: bool,
    #[serde(default = "default_true")]
    pub include_media: bool,
    #[serde(default = "default_true")]
    pub include_writing: bool,
    #[serde(default = "default_true")]
    pub include_repos: bool,
    #[serde(default = "default_true")]
    pub include_prompt_templates: bool,
    #[serde(default = "default_true")]
    pub include_agent_history: bool,
}

fn default_true() -> bool {
    true
}

impl Default for BackupExportOptions {
    fn default() -> Self {
        Self {
            include_projects: true,
            include_general: true,
            project_ids: None,
            include_private: false,
            include_chat: true,
            include_images: true,
            include_media: true,
            include_writing: true,
            include_repos: true,
            include_prompt_templates: true,
            include_agent_history: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupIncludes {
    pub projects: bool,
    pub general: bool,
    pub chat: bool,
    pub images: bool,
    pub media: bool,
    pub writing: bool,
    pub repos: bool,
    pub prompt_templates: bool,
    pub agent_history: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupCounts {
    pub projects: usize,
    pub private_projects: usize,
    pub chat_sessions: usize,
    pub chat_messages: usize,
    pub gallery_images: usize,
    pub media_items: usize,
    pub writing_works: usize,
    pub writing_chapters: usize,
    pub writing_lore_entries: usize,
    pub project_repos: usize,
    pub prompt_templates: usize,
    pub agent_folders: usize,
    pub agent_conversations: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupProjectSummary {
    pub id: String,
    pub name: String,
    pub is_private: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    pub format_version: u32,
    pub created_at: u64,
    pub includes: BackupIncludes,
    pub counts: BackupCounts,
    #[serde(default)]
    pub projects: Vec<BackupProjectSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupExportResult {
    pub file_path: String,
    pub file_size_bytes: u64,
    pub manifest: BackupManifest,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInspectResult {
    pub file_path: String,
    pub file_size_bytes: u64,
    pub manifest: BackupManifest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRestoreOptions {
    #[serde(default = "default_true")]
    pub include_projects: bool,
    #[serde(default)]
    pub include_private: bool,
    #[serde(default = "default_true")]
    pub include_agent_history: bool,
}

impl Default for BackupRestoreOptions {
    fn default() -> Self {
        Self {
            include_projects: true,
            include_private: false,
            include_agent_history: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BackupRestoreResult {
    pub projects_imported: usize,
    pub projects_skipped: usize,
    pub chat_sessions_imported: usize,
    pub chat_sessions_skipped: usize,
    pub gallery_images_imported: usize,
    pub gallery_images_skipped: usize,
    pub media_items_imported: usize,
    pub media_items_skipped: usize,
    pub writing_works_imported: usize,
    pub writing_works_skipped: usize,
    pub project_repos_imported: usize,
    pub project_repos_skipped: usize,
    pub prompt_templates_imported: usize,
    pub prompt_templates_skipped: usize,
    pub agent_folders_imported: usize,
    pub agent_folders_skipped: usize,
    pub agent_conversations_imported: usize,
    pub agent_conversations_skipped: usize,
    pub skipped_private_projects: usize,
    #[serde(default)]
    pub warnings: Vec<String>,
}

// ---------- 內部備份 JSON 結構 ----------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BackupWorkspaceData {
    #[serde(default)]
    projects: Vec<BackupProjectRow>,
    #[serde(default)]
    workspace_settings: Vec<BackupWorkspaceSettingRow>,
    #[serde(default)]
    prompt_templates: Vec<BackupPromptTemplateRow>,
    #[serde(default)]
    chat_sessions: Vec<BackupChatSessionRow>,
    #[serde(default)]
    chat_messages: Vec<BackupChatMessageRow>,
    #[serde(default)]
    media_items: Vec<BackupMediaItemRow>,
    #[serde(default)]
    writing_works: Vec<BackupWritingWorkRow>,
    #[serde(default)]
    writing_chapters: Vec<BackupWritingChapterRow>,
    #[serde(default)]
    writing_lore_entries: Vec<BackupWritingLoreRow>,
    #[serde(default)]
    project_repos: Vec<BackupProjectRepoRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupProjectRow {
    id: String,
    name: String,
    instructions: String,
    incognito_default: bool,
    workspace_path: String,
    tab_prefs_json: String,
    #[serde(default)]
    is_private: bool,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupWorkspaceSettingRow {
    key: String,
    value: String,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupPromptTemplateRow {
    id: String,
    name: String,
    description: String,
    content: String,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupChatSessionRow {
    id: String,
    project_id: Option<String>,
    title: String,
    system_prompt: String,
    model_name: String,
    pinned: bool,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupChatMessageRow {
    id: String,
    session_id: String,
    seq: i64,
    role: String,
    content: String,
    reasoning: Option<String>,
    reasoning_duration_ms: Option<i64>,
    images_json: Option<String>,
    attachments_json: Option<String>,
    metrics_json: Option<String>,
    rag_meta_json: Option<String>,
    web_meta_json: Option<String>,
    tool_traces_json: Option<String>,
    is_error: bool,
    exclude_from_context: bool,
    timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupMediaItemRow {
    id: String,
    kind: String,
    project_id: Option<String>,
    prompt: String,
    format: Option<String>,
    details_json: String,
    elapsed_ms: i64,
    created_at: i64,
    audio_entry: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupWritingWorkRow {
    id: String,
    project_id: Option<String>,
    title: String,
    kind: String,
    summary: String,
    style_prompt: String,
    tags_json: String,
    status: String,
    pinned: bool,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupWritingChapterRow {
    id: String,
    work_id: String,
    title: String,
    content: String,
    synopsis: String,
    status: String,
    seq: i64,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupWritingLoreRow {
    id: String,
    work_id: String,
    category: String,
    title: String,
    aliases: String,
    content: String,
    seq: i64,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupProjectRepoRow {
    id: String,
    project_id: Option<String>,
    display_name: String,
    storage_mode: String,
    local_path: String,
    remote_name: String,
    remote_url: String,
    remote_history_json: String,
    default_branch: String,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BackupGalleryData {
    #[serde(default)]
    images: Vec<BackupGalleryImageRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupGalleryRef {
    name: String,
    mime: String,
    file_entry: String,
    mask_entry: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupGalleryImageRow {
    id: String,
    file_name: String,
    prompt: String,
    negative_prompt: String,
    model_name: String,
    mode: String,
    size: String,
    steps: i64,
    seed: Option<i64>,
    guidance_scale: f64,
    strength: f64,
    background: String,
    loras_json: Option<String>,
    elapsed_ms: i64,
    favorite: bool,
    source_ref_thumb: Option<String>,
    tags_json: Option<String>,
    created_at: i64,
    project_id: Option<String>,
    image_entry: Option<String>,
    thumb_entry: Option<String>,
    #[serde(default)]
    refs: Vec<BackupGalleryRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BackupAgentHistoryData {
    #[serde(default)]
    folders: Vec<BackupAgentFolderRow>,
    #[serde(default)]
    conversations: Vec<BackupAgentConversationRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupAgentFolderRow {
    id: String,
    parent_id: Option<String>,
    name: String,
    sort_order: i64,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupAgentConversationRow {
    id: String,
    source: String,
    source_id: String,
    title: String,
    preview: String,
    workspace_paths_json: String,
    parent_source_id: String,
    message_count: i64,
    source_step_count: i64,
    source_size: i64,
    started_at: i64,
    last_activity_at: i64,
    imported_at: i64,
    messages_json: String,
    handoff_summary: String,
    repo_id: Option<String>,
    linked_at: Option<i64>,
    continued_session_id: Option<String>,
    folder_id: Option<String>,
}

/// 匯出階段用來暫存待串流寫入 ZIP 的圖片磁碟來源資訊。
struct GallerySourceRef {
    name: String,
    mime: String,
    source_path: String,
    mask_source_path: Option<String>,
}

struct GalleryExportCandidate {
    row: BackupGalleryImageRow,
    image_source_path: String,
    thumb_source_path: Option<String>,
    refs: Vec<GallerySourceRef>,
}

// ---------- 共用檢查輔助函式 ----------

pub fn validate_export_options(options: &BackupExportOptions) -> Result<(), String> {
    let any_project_scope = options.include_projects || options.include_general;
    let any_project_content = options.include_chat
        || options.include_images
        || options.include_media
        || options.include_writing
        || options.include_repos;
    let has_content = (any_project_scope && any_project_content)
        || options.include_prompt_templates
        || options.include_agent_history;
    if !has_content {
        return Err("請至少選擇一項要備份的內容".to_string());
    }
    Ok(())
}

fn is_safe_archive_entry(name: &str) -> bool {
    if name.is_empty() || name.starts_with('/') || name.contains('\\') || name.contains(':') {
        return false;
    }
    Path::new(name)
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
}

fn is_safe_id_segment(id: &str) -> bool {
    !id.is_empty()
        && id != "."
        && id != ".."
        && !id.contains('/')
        && !id.contains('\\')
        && !id.contains(':')
        && !id.contains('\0')
}

fn is_allowed_audio_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "wav" => Some("wav"),
        "mp3" => Some("mp3"),
        _ => None,
    }
}

fn read_zip_entry_limited(
    archive: &mut ZipArchive<BufReader<File>>,
    name: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    if !is_safe_archive_entry(name) {
        return Err(format!("備份檔包含不安全的路徑：{}", name));
    }
    let entry = archive
        .by_name(name)
        .map_err(|_| format!("備份檔缺少項目：{}", name))?;
    if entry.size() > max_bytes {
        return Err(format!("備份檔項目超過大小上限：{}", name));
    }
    let mut buf = Vec::new();
    entry
        .take(max_bytes + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("讀取備份檔項目 {} 失敗：{}", name, e))?;
    if buf.len() as u64 > max_bytes {
        return Err(format!("備份檔項目超過大小上限：{}", name));
    }
    Ok(buf)
}

fn read_optional_zip_json<T: serde::de::DeserializeOwned>(
    archive: &mut ZipArchive<BufReader<File>>,
    name: &str,
) -> Result<Option<T>, String> {
    let exists = archive.index_for_name(name).is_some();
    if !exists {
        return Ok(None);
    }
    let bytes = read_zip_entry_limited(archive, name, MAX_JSON_ENTRY_BYTES)?;
    let parsed: T =
        serde_json::from_slice(&bytes).map_err(|e| format!("解析備份資料 {} 失敗：{}", name, e))?;
    Ok(Some(parsed))
}

fn copy_file_to_zip(
    zip: &mut ZipWriter<BufWriter<File>>,
    entry_name: &str,
    source_path: &Path,
    method: CompressionMethod,
) -> Result<(), String> {
    let mut src =
        File::open(source_path).map_err(|e| format!("開啟來源檔案 {} 失敗：{}", source_path.display(), e))?;
    let opts = SimpleFileOptions::default().compression_method(method);
    zip.start_file(entry_name, opts)
        .map_err(|e| format!("建立備份項目 {} 失敗：{}", entry_name, e))?;
    std::io::copy(&mut src, zip)
        .map_err(|e| format!("寫入備份項目 {} 失敗：{}", entry_name, e))?;
    Ok(())
}

fn write_json_to_zip<T: Serialize>(
    zip: &mut ZipWriter<BufWriter<File>>,
    entry_name: &str,
    value: &T,
) -> Result<(), String> {
    let bytes =
        serde_json::to_vec(value).map_err(|e| format!("序列化 {} 失敗：{}", entry_name, e))?;
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file(entry_name, opts)
        .map_err(|e| format!("建立備份項目 {} 失敗：{}", entry_name, e))?;
    zip.write_all(&bytes)
        .map_err(|e| format!("寫入備份項目 {} 失敗：{}", entry_name, e))?;
    Ok(())
}

fn matches_scope(
    project_id: Option<&str>,
    include_general: bool,
    selected_project_ids: &HashSet<String>,
) -> bool {
    match project_id {
        None => include_general,
        Some(pid) => selected_project_ids.contains(pid),
    }
}

fn sanitize_image_filename(raw: &str, id: &str) -> String {
    let candidate = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| {
            !s.is_empty()
                && *s != "."
                && *s != ".."
                && !s.contains('/')
                && !s.contains('\\')
                && !s.contains(':')
        });
    match candidate {
        Some(name) => name.to_string(),
        None => format!("gufo-{}.png", id.trim_start_matches("img_")),
    }
}

fn pick_unique_image_path(out_dir: &Path, raw_name: &str, id: &str) -> PathBuf {
    let primary = out_dir.join(sanitize_image_filename(raw_name, id));
    if !primary.exists() {
        return primary;
    }
    let fallback_name = format!("gufo-{}.png", id.trim_start_matches("img_"));
    let fallback = out_dir.join(&fallback_name);
    if !fallback.exists() {
        return fallback;
    }
    let stem = fallback_name.trim_end_matches(".png");
    let mut seq = 2usize;
    loop {
        let candidate = out_dir.join(format!("{}-{}.png", stem, seq));
        if !candidate.exists() {
            return candidate;
        }
        seq += 1;
    }
}

fn ref_extension_from_entry(entry: &str, mime: &str) -> &'static str {
    let lower_entry = entry.to_ascii_lowercase();
    if lower_entry.ends_with(".jpg") || lower_entry.ends_with(".jpeg") {
        return "jpg";
    }
    let lower_mime = mime.to_ascii_lowercase();
    if lower_mime.contains("jpeg") || lower_mime.contains("jpg") {
        return "jpg";
    }
    "png"
}

fn open_zip_archive(path: &Path) -> Result<ZipArchive<BufReader<File>>, String> {
    let file = File::open(path).map_err(|e| format!("開啟備份檔失敗：{}", e))?;
    ZipArchive::new(BufReader::new(file))
        .map_err(|e| format!("不是有效的 Gufo 備份檔（.gufobak）：{}", e))
}

fn validate_manifest(manifest: &BackupManifest) -> Result<(), String> {
    if manifest.format_version != BACKUP_FORMAT_VERSION {
        return Err(format!(
            "不支援的備份檔格式版本：v{}",
            manifest.format_version
        ));
    }
    Ok(())
}

// ---------- 匯出備份 ----------

pub async fn export_backup(
    chat: &ChatStore,
    gallery: &ImageGalleryStore,
    dest_path: PathBuf,
    options: BackupExportOptions,
    privacy_unlocked: bool,
) -> Result<BackupExportResult, String> {
    validate_export_options(&options)?;
    let allow_private = privacy_unlocked && options.include_private;
    let audio_dir = chat.audio_dir();

    let opts_for_chat = options.clone();
    let (workspace_data, agent_data, selected_project_ids) = chat
        .run_db(move |conn| {
            read_chat_export_data(conn, &opts_for_chat, allow_private)
        })
        .await?;

    let should_export_images =
        (options.include_projects || options.include_general) && options.include_images;
    let gallery_candidates = if should_export_images {
        let include_general = options.include_general;
        let allowed_ids = selected_project_ids.clone();
        gallery
            .run_db(move |conn, _default_dir| {
                read_gallery_export_candidates(conn, include_general, &allowed_ids)
            })
            .await?
    } else {
        Vec::new()
    };

    tokio::task::spawn_blocking(move || {
        write_backup_archive(
            &dest_path,
            &options,
            workspace_data,
            gallery_candidates,
            agent_data,
            &audio_dir,
        )
    })
    .await
    .map_err(|e| format!("備份工作執行緒異常：{}", e))?
}

fn read_chat_export_data(
    conn: &Connection,
    options: &BackupExportOptions,
    allow_private: bool,
) -> Result<(BackupWorkspaceData, BackupAgentHistoryData, HashSet<String>), String> {
    let mut all_projects = Vec::new();
    let mut stmt = conn
        .prepare(
            "SELECT id, name, instructions, incognito_default, workspace_path,
                    tab_prefs_json, is_private, created_at, updated_at
             FROM projects ORDER BY created_at ASC",
        )
        .map_err(|e| format!("讀取專案清單失敗：{}", e))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(BackupProjectRow {
                id: r.get(0)?,
                name: r.get(1)?,
                instructions: r.get(2)?,
                incognito_default: r.get::<_, i64>(3)? != 0,
                workspace_path: r.get(4)?,
                tab_prefs_json: r.get(5)?,
                is_private: r.get::<_, i64>(6)? != 0,
                created_at: r.get(7)?,
                updated_at: r.get(8)?,
            })
        })
        .map_err(|e| format!("讀取專案資料失敗：{}", e))?;
    for row in rows {
        all_projects.push(row.map_err(|e| format!("解析專案資料失敗：{}", e))?);
    }
    drop(stmt);

    let private_project_ids: HashSet<String> = all_projects
        .iter()
        .filter(|p| p.is_private)
        .map(|p| p.id.clone())
        .collect();

    let requested_ids: Option<HashSet<String>> = options
        .project_ids
        .as_ref()
        .map(|list| list.iter().cloned().collect());

    let selected_projects: Vec<BackupProjectRow> = if options.include_projects {
        all_projects
            .into_iter()
            .filter(|p| {
                if p.is_private && !allow_private {
                    return false;
                }
                if let Some(ref wanted) = requested_ids {
                    wanted.contains(&p.id)
                } else {
                    true
                }
            })
            .collect()
    } else {
        Vec::new()
    };

    let selected_project_ids: HashSet<String> =
        selected_projects.iter().map(|p| p.id.clone()).collect();

    let mut workspace = BackupWorkspaceData {
        projects: selected_projects,
        ..Default::default()
    };

    let any_project_scope = options.include_projects || options.include_general;

    if options.include_general {
        let mut stmt = conn
            .prepare("SELECT key, value, updated_at FROM workspace_settings ORDER BY key ASC")
            .map_err(|e| format!("讀取工作區設定失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BackupWorkspaceSettingRow {
                    key: r.get(0)?,
                    value: r.get(1)?,
                    updated_at: r.get(2)?,
                })
            })
            .map_err(|e| format!("讀取工作區設定失敗：{}", e))?;
        for row in rows {
            workspace
                .workspace_settings
                .push(row.map_err(|e| format!("解析工作區設定失敗：{}", e))?);
        }
    }

    if options.include_prompt_templates {
        let mut stmt = conn
            .prepare(
                "SELECT id, name, description, content, created_at, updated_at
                 FROM prompt_templates ORDER BY created_at ASC",
            )
            .map_err(|e| format!("讀取提示詞範本失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BackupPromptTemplateRow {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    description: r.get(2)?,
                    content: r.get(3)?,
                    created_at: r.get(4)?,
                    updated_at: r.get(5)?,
                })
            })
            .map_err(|e| format!("讀取提示詞範本失敗：{}", e))?;
        for row in rows {
            workspace
                .prompt_templates
                .push(row.map_err(|e| format!("解析提示詞範本失敗：{}", e))?);
        }
    }

    if any_project_scope && options.include_chat {
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, title, system_prompt, model_name, pinned, created_at, updated_at
                 FROM chat_sessions ORDER BY created_at ASC",
            )
            .map_err(|e| format!("讀取對話會話失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BackupChatSessionRow {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    title: r.get(2)?,
                    system_prompt: r.get(3)?,
                    model_name: r.get(4)?,
                    pinned: r.get::<_, i64>(5)? != 0,
                    created_at: r.get(6)?,
                    updated_at: r.get(7)?,
                })
            })
            .map_err(|e| format!("讀取對話會話失敗：{}", e))?;
        let mut included_session_ids = HashSet::new();
        for row in rows {
            let s = row.map_err(|e| format!("解析對話會話失敗：{}", e))?;
            if matches_scope(
                s.project_id.as_deref(),
                options.include_general,
                &selected_project_ids,
            ) {
                included_session_ids.insert(s.id.clone());
                workspace.chat_sessions.push(s);
            }
        }
        drop(stmt);

        if !included_session_ids.is_empty() {
            let mut stmt = conn
                .prepare(
                    "SELECT id, session_id, seq, role, content, reasoning, reasoning_duration_ms,
                            images_json, attachments_json, metrics_json, rag_meta_json, web_meta_json,
                            tool_traces_json, is_error, exclude_from_context, timestamp
                     FROM chat_messages ORDER BY session_id ASC, seq ASC",
                )
                .map_err(|e| format!("讀取對話訊息失敗：{}", e))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(BackupChatMessageRow {
                        id: r.get(0)?,
                        session_id: r.get(1)?,
                        seq: r.get(2)?,
                        role: r.get(3)?,
                        content: r.get(4)?,
                        reasoning: r.get(5)?,
                        reasoning_duration_ms: r.get(6)?,
                        images_json: r.get(7)?,
                        attachments_json: r.get(8)?,
                        metrics_json: r.get(9)?,
                        rag_meta_json: r.get(10)?,
                        web_meta_json: r.get(11)?,
                        tool_traces_json: r.get(12)?,
                        is_error: r.get::<_, i64>(13)? != 0,
                        exclude_from_context: r.get::<_, i64>(14)? != 0,
                        timestamp: r.get(15)?,
                    })
                })
                .map_err(|e| format!("讀取對話訊息失敗：{}", e))?;
            for row in rows {
                let m = row.map_err(|e| format!("解析對話訊息失敗：{}", e))?;
                if included_session_ids.contains(&m.session_id) {
                    workspace.chat_messages.push(m);
                }
            }
        }
    }

    if any_project_scope && options.include_media {
        let mut stmt = conn
            .prepare(
                "SELECT id, kind, project_id, prompt, format, details_json, elapsed_ms, created_at
                 FROM media_items ORDER BY created_at ASC",
            )
            .map_err(|e| format!("讀取語音與音樂作品失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BackupMediaItemRow {
                    id: r.get(0)?,
                    kind: r.get(1)?,
                    project_id: r.get(2)?,
                    prompt: r.get(3)?,
                    format: r.get(4)?,
                    details_json: r.get(5)?,
                    elapsed_ms: r.get(6)?,
                    created_at: r.get(7)?,
                    audio_entry: None,
                })
            })
            .map_err(|e| format!("讀取語音與音樂作品失敗：{}", e))?;
        for row in rows {
            let item = row.map_err(|e| format!("解析語音與音樂作品失敗：{}", e))?;
            if matches_scope(
                item.project_id.as_deref(),
                options.include_general,
                &selected_project_ids,
            ) {
                workspace.media_items.push(item);
            }
        }
    }

    if any_project_scope && options.include_writing {
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, title, kind, summary, style_prompt, tags_json,
                        status, pinned, created_at, updated_at
                 FROM writing_works ORDER BY created_at ASC",
            )
            .map_err(|e| format!("讀取文本作品失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BackupWritingWorkRow {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    title: r.get(2)?,
                    kind: r.get(3)?,
                    summary: r.get(4)?,
                    style_prompt: r.get(5)?,
                    tags_json: r.get(6)?,
                    status: r.get(7)?,
                    pinned: r.get::<_, i64>(8)? != 0,
                    created_at: r.get(9)?,
                    updated_at: r.get(10)?,
                })
            })
            .map_err(|e| format!("讀取文本作品失敗：{}", e))?;
        let mut included_work_ids = HashSet::new();
        for row in rows {
            let w = row.map_err(|e| format!("解析文本作品失敗：{}", e))?;
            if matches_scope(
                w.project_id.as_deref(),
                options.include_general,
                &selected_project_ids,
            ) {
                included_work_ids.insert(w.id.clone());
                workspace.writing_works.push(w);
            }
        }
        drop(stmt);

        if !included_work_ids.is_empty() {
            let mut stmt = conn
                .prepare(
                    "SELECT id, work_id, title, content, synopsis, status, seq, created_at, updated_at
                     FROM writing_chapters ORDER BY work_id ASC, seq ASC, created_at ASC",
                )
                .map_err(|e| format!("讀取文本章節失敗：{}", e))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(BackupWritingChapterRow {
                        id: r.get(0)?,
                        work_id: r.get(1)?,
                        title: r.get(2)?,
                        content: r.get(3)?,
                        synopsis: r.get(4)?,
                        status: r.get(5)?,
                        seq: r.get(6)?,
                        created_at: r.get(7)?,
                        updated_at: r.get(8)?,
                    })
                })
                .map_err(|e| format!("讀取文本章節失敗：{}", e))?;
            for row in rows {
                let c = row.map_err(|e| format!("解析文本章節失敗：{}", e))?;
                if included_work_ids.contains(&c.work_id) {
                    workspace.writing_chapters.push(c);
                }
            }
            drop(stmt);

            let mut stmt = conn
                .prepare(
                    "SELECT id, work_id, category, title, aliases, content, seq, created_at, updated_at
                     FROM writing_lore_entries ORDER BY work_id ASC, seq ASC, created_at ASC",
                )
                .map_err(|e| format!("讀取文本設定集失敗：{}", e))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(BackupWritingLoreRow {
                        id: r.get(0)?,
                        work_id: r.get(1)?,
                        category: r.get(2)?,
                        title: r.get(3)?,
                        aliases: r.get(4)?,
                        content: r.get(5)?,
                        seq: r.get(6)?,
                        created_at: r.get(7)?,
                        updated_at: r.get(8)?,
                    })
                })
                .map_err(|e| format!("讀取文本設定集失敗：{}", e))?;
            for row in rows {
                let l = row.map_err(|e| format!("解析文本設定集失敗：{}", e))?;
                if included_work_ids.contains(&l.work_id) {
                    workspace.writing_lore_entries.push(l);
                }
            }
        }
    }

    if any_project_scope && options.include_repos {
        let mut stmt = conn
            .prepare(
                "SELECT id, project_id, display_name, storage_mode, local_path,
                        remote_name, remote_url, remote_history_json, default_branch,
                        created_at, updated_at
                 FROM project_repos ORDER BY created_at ASC",
            )
            .map_err(|e| format!("讀取專案儲存庫設定失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BackupProjectRepoRow {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    display_name: r.get(2)?,
                    storage_mode: r.get(3)?,
                    local_path: r.get(4)?,
                    remote_name: r.get(5)?,
                    remote_url: r.get(6)?,
                    remote_history_json: r.get(7)?,
                    default_branch: r.get(8)?,
                    created_at: r.get(9)?,
                    updated_at: r.get(10)?,
                })
            })
            .map_err(|e| format!("讀取專案儲存庫設定失敗：{}", e))?;
        for row in rows {
            let repo = row.map_err(|e| format!("解析專案儲存庫設定失敗：{}", e))?;
            if matches_scope(
                repo.project_id.as_deref(),
                options.include_general,
                &selected_project_ids,
            ) {
                workspace.project_repos.push(repo);
            }
        }
    }

    let mut agent_data = BackupAgentHistoryData::default();
    if options.include_agent_history {
        let private_repo_ids: HashSet<String> = if !allow_private && !private_project_ids.is_empty()
        {
            let mut set = HashSet::new();
            let mut stmt = conn
                .prepare("SELECT id, project_id FROM project_repos")
                .map_err(|e| format!("檢查隱私儲存庫關聯失敗：{}", e))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))
                .map_err(|e| format!("檢查隱私儲存庫關聯失敗：{}", e))?;
            for row in rows {
                let (rid, pid) = row.map_err(|e| format!("解析隱私儲存庫關聯失敗：{}", e))?;
                if let Some(p) = pid
                    && private_project_ids.contains(&p)
                {
                    set.insert(rid);
                }
            }
            set
        } else {
            HashSet::new()
        };

        let private_session_ids: HashSet<String> =
            if !allow_private && !private_project_ids.is_empty() {
                let mut set = HashSet::new();
                let mut stmt = conn
                    .prepare("SELECT id, project_id FROM chat_sessions")
                    .map_err(|e| format!("檢查隱私對話關聯失敗：{}", e))?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))
                    .map_err(|e| format!("檢查隱私對話關聯失敗：{}", e))?;
                for row in rows {
                    let (sid, pid) = row.map_err(|e| format!("解析隱私對話關聯失敗：{}", e))?;
                    if let Some(p) = pid
                        && private_project_ids.contains(&p)
                    {
                        set.insert(sid);
                    }
                }
                set
            } else {
                HashSet::new()
            };

        let mut stmt = conn
            .prepare(
                "SELECT id, parent_id, name, sort_order, created_at, updated_at
                 FROM agent_folders ORDER BY sort_order ASC, created_at ASC",
            )
            .map_err(|e| format!("讀取外部對話資料夾失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BackupAgentFolderRow {
                    id: r.get(0)?,
                    parent_id: r.get(1)?,
                    name: r.get(2)?,
                    sort_order: r.get(3)?,
                    created_at: r.get(4)?,
                    updated_at: r.get(5)?,
                })
            })
            .map_err(|e| format!("讀取外部對話資料夾失敗：{}", e))?;
        for row in rows {
            agent_data
                .folders
                .push(row.map_err(|e| format!("解析外部對話資料夾失敗：{}", e))?);
        }
        drop(stmt);

        let mut stmt = conn
            .prepare(
                "SELECT id, source, source_id, title, preview, workspace_paths_json,
                        parent_source_id, message_count, source_step_count, source_size,
                        started_at, last_activity_at, imported_at, messages_json,
                        handoff_summary, repo_id, linked_at, continued_session_id, folder_id
                 FROM agent_conversations ORDER BY started_at ASC",
            )
            .map_err(|e| format!("讀取外部對話失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(BackupAgentConversationRow {
                    id: r.get(0)?,
                    source: r.get(1)?,
                    source_id: r.get(2)?,
                    title: r.get(3)?,
                    preview: r.get(4)?,
                    workspace_paths_json: r.get(5)?,
                    parent_source_id: r.get(6)?,
                    message_count: r.get(7)?,
                    source_step_count: r.get(8)?,
                    source_size: r.get(9)?,
                    started_at: r.get(10)?,
                    last_activity_at: r.get(11)?,
                    imported_at: r.get(12)?,
                    messages_json: r.get(13)?,
                    handoff_summary: r.get(14)?,
                    repo_id: r.get(15)?,
                    linked_at: r.get(16)?,
                    continued_session_id: r.get(17)?,
                    folder_id: r.get(18)?,
                })
            })
            .map_err(|e| format!("讀取外部對話失敗：{}", e))?;
        for row in rows {
            let mut conv = row.map_err(|e| format!("解析外部對話失敗：{}", e))?;
            if let Some(ref rid) = conv.repo_id
                && private_repo_ids.contains(rid)
            {
                conv.repo_id = None;
                conv.linked_at = None;
            }
            if let Some(ref sid) = conv.continued_session_id
                && private_session_ids.contains(sid)
            {
                conv.continued_session_id = None;
            }
            agent_data.conversations.push(conv);
        }
    }

    Ok((workspace, agent_data, selected_project_ids))
}

fn read_gallery_export_candidates(
    conn: &Connection,
    include_general: bool,
    selected_project_ids: &HashSet<String>,
) -> Result<Vec<GalleryExportCandidate>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, project_id, file_path, thumb_path, prompt, negative_prompt, model_name,
                    mode, size, steps, seed, guidance_scale, strength, background, loras_json,
                    elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json, created_at
             FROM gallery_images ORDER BY created_at ASC",
        )
        .map_err(|e| format!("讀取畫廊紀錄失敗：{}", e))?;
    let mut out = Vec::new();
    let rows = stmt
        .query_map([], |r| {
            let id: String = r.get(0)?;
            let project_id: Option<String> = r.get(1)?;
            let file_path: String = r.get(2)?;
            let thumb_path: Option<String> = r.get(3)?;
            let refs_json: Option<String> = r.get(18)?;
            let file_name = Path::new(&file_path)
                .file_name()
                .and_then(|s| s.to_str())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("gufo-{}.png", id.trim_start_matches("img_")));

            Ok((
                BackupGalleryImageRow {
                    id,
                    file_name,
                    prompt: r.get(4)?,
                    negative_prompt: r.get(5)?,
                    model_name: r.get(6)?,
                    mode: r.get(7)?,
                    size: r.get(8)?,
                    steps: r.get(9)?,
                    seed: r.get(10)?,
                    guidance_scale: r.get(11)?,
                    strength: r.get(12)?,
                    background: r.get(13)?,
                    loras_json: r.get(14)?,
                    elapsed_ms: r.get(15)?,
                    favorite: r.get::<_, i64>(16)? != 0,
                    source_ref_thumb: r.get(17)?,
                    tags_json: r.get(19)?,
                    created_at: r.get(20)?,
                    project_id,
                    image_entry: None,
                    thumb_entry: None,
                    refs: Vec::new(),
                },
                file_path,
                thumb_path,
                refs_json,
            ))
        })
        .map_err(|e| format!("讀取畫廊紀錄失敗：{}", e))?;

    for row in rows {
        let (gal_row, file_path, thumb_path, refs_json) =
            row.map_err(|e| format!("解析畫廊紀錄失敗：{}", e))?;
        if !matches_scope(
            gal_row.project_id.as_deref(),
            include_general,
            selected_project_ids,
        ) {
            continue;
        }
        let refs = refs_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Vec<StoredReferenceRecord>>(raw).ok())
            .unwrap_or_default()
            .into_iter()
            .map(|rec| GallerySourceRef {
                name: rec.name,
                mime: rec.mime,
                source_path: rec.file_path,
                mask_source_path: rec.mask_path,
            })
            .collect();

        out.push(GalleryExportCandidate {
            row: gal_row,
            image_source_path: file_path,
            thumb_source_path: thumb_path,
            refs,
        });
    }
    Ok(out)
}

fn write_backup_archive(
    dest_path: &Path,
    options: &BackupExportOptions,
    mut workspace: BackupWorkspaceData,
    gallery_candidates: Vec<GalleryExportCandidate>,
    agent_data: BackupAgentHistoryData,
    audio_dir: &Path,
) -> Result<BackupExportResult, String> {
    if let Some(parent) = dest_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|e| format!("建立備份目標目錄失敗：{}", e))?;
    }

    let tmp_name = format!(
        ".{}.tmp-{}",
        dest_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("backup.gufobak"),
        now_unix_millis()
    );
    let tmp_path = dest_path.with_file_name(tmp_name);

    let write_res = (|| -> Result<(BackupManifest, Vec<String>), String> {
        let file = File::create(&tmp_path).map_err(|e| format!("建立暫存備份檔失敗：{}", e))?;
        let mut zip = ZipWriter::new(BufWriter::new(file));
        let mut warnings = Vec::new();

        // 1. 串流寫入語音與音樂實體檔
        for item in &mut workspace.media_items {
            let Some(ref fmt) = item.format else {
                continue;
            };
            let Some(ext) = is_allowed_audio_ext(fmt) else {
                continue;
            };
            if !is_safe_id_segment(&item.id) {
                warnings.push(format!("音訊項目 ID 不合法，略過實體檔：{}", item.id));
                continue;
            }
            let src_path = audio_dir.join(format!("{}.{}", item.id, ext));
            if !src_path.is_file() {
                warnings.push(format!("找不到音訊檔，僅保留文字紀錄：{}", src_path.display()));
                continue;
            }
            let entry = format!("files/audio/{}.{}", item.id, ext);
            let method = if ext == "wav" {
                CompressionMethod::Deflated
            } else {
                CompressionMethod::Stored
            };
            copy_file_to_zip(&mut zip, &entry, &src_path, method)?;
            item.audio_entry = Some(entry);
        }

        // 2. 串流寫入圖片主圖、縮圖與參考圖／遮罩
        let mut gallery_data = BackupGalleryData::default();
        for mut candidate in gallery_candidates {
            if !is_safe_id_segment(&candidate.row.id) {
                warnings.push(format!("圖片 ID 不合法，略過：{}", candidate.row.id));
                continue;
            }
            let img_src = Path::new(&candidate.image_source_path);
            if img_src.is_file() {
                let entry = format!("files/images/{}/image.png", candidate.row.id);
                copy_file_to_zip(&mut zip, &entry, img_src, CompressionMethod::Stored)?;
                candidate.row.image_entry = Some(entry);
            } else {
                warnings.push(format!(
                    "找不到圖片檔案，略過此作品：{}",
                    img_src.display()
                ));
                continue;
            }

            if let Some(ref thumb_str) = candidate.thumb_source_path {
                let thumb_src = Path::new(thumb_str);
                if thumb_src.is_file() {
                    let entry = format!("files/images/{}/thumb.jpg", candidate.row.id);
                    copy_file_to_zip(&mut zip, &entry, thumb_src, CompressionMethod::Stored)?;
                    candidate.row.thumb_entry = Some(entry);
                }
            }

            for (idx, r) in candidate.refs.into_iter().enumerate() {
                let ref_src = Path::new(&r.source_path);
                if !ref_src.is_file() {
                    warnings.push(format!(
                        "找不到參考圖檔案，略過：{}",
                        ref_src.display()
                    ));
                    continue;
                }
                let ext = ref_extension_from_entry(&r.source_path, &r.mime);
                let file_entry = format!("files/images/{}/refs/ref-{}.{}", candidate.row.id, idx, ext);
                copy_file_to_zip(&mut zip, &file_entry, ref_src, CompressionMethod::Stored)?;

                let mask_entry = if let Some(ref mask_str) = r.mask_source_path {
                    let mask_src = Path::new(mask_str);
                    if mask_src.is_file() {
                        let m_entry = format!("files/images/{}/refs/mask-{}.png", candidate.row.id, idx);
                        copy_file_to_zip(&mut zip, &m_entry, mask_src, CompressionMethod::Stored)?;
                        Some(m_entry)
                    } else {
                        warnings.push(format!(
                            "找不到遮罩檔案，略過：{}",
                            mask_src.display()
                        ));
                        None
                    }
                } else {
                    None
                };

                candidate.row.refs.push(BackupGalleryRef {
                    name: r.name,
                    mime: r.mime,
                    file_entry,
                    mask_entry,
                });
            }

            gallery_data.images.push(candidate.row);
        }

        // 3. 寫入 JSON 資料檔
        let has_workspace = options.include_projects
            || options.include_general
            || options.include_prompt_templates;
        if has_workspace {
            write_json_to_zip(&mut zip, WORKSPACE_ENTRY, &workspace)?;
        }
        let should_write_gallery =
            (options.include_projects || options.include_general) && options.include_images;
        if should_write_gallery {
            write_json_to_zip(&mut zip, GALLERY_ENTRY, &gallery_data)?;
        }
        if options.include_agent_history {
            write_json_to_zip(&mut zip, AGENT_HISTORY_ENTRY, &agent_data)?;
        }

        // 4. 產生並寫入 manifest.json
        let private_projects = workspace.projects.iter().filter(|p| p.is_private).count();
        let manifest = BackupManifest {
            format_version: BACKUP_FORMAT_VERSION,
            created_at: now_unix_millis(),
            includes: BackupIncludes {
                projects: options.include_projects,
                general: options.include_general,
                chat: (options.include_projects || options.include_general) && options.include_chat,
                images: should_write_gallery,
                media: (options.include_projects || options.include_general) && options.include_media,
                writing: (options.include_projects || options.include_general)
                    && options.include_writing,
                repos: (options.include_projects || options.include_general) && options.include_repos,
                prompt_templates: options.include_prompt_templates,
                agent_history: options.include_agent_history,
            },
            counts: BackupCounts {
                projects: workspace.projects.len(),
                private_projects,
                chat_sessions: workspace.chat_sessions.len(),
                chat_messages: workspace.chat_messages.len(),
                gallery_images: gallery_data.images.len(),
                media_items: workspace.media_items.len(),
                writing_works: workspace.writing_works.len(),
                writing_chapters: workspace.writing_chapters.len(),
                writing_lore_entries: workspace.writing_lore_entries.len(),
                project_repos: workspace.project_repos.len(),
                prompt_templates: workspace.prompt_templates.len(),
                agent_folders: agent_data.folders.len(),
                agent_conversations: agent_data.conversations.len(),
            },
            projects: workspace
                .projects
                .iter()
                .map(|p| BackupProjectSummary {
                    id: p.id.clone(),
                    name: p.name.clone(),
                    is_private: p.is_private,
                })
                .collect(),
        };
        write_json_to_zip(&mut zip, MANIFEST_ENTRY, &manifest)?;

        let mut writer = zip.finish().map_err(|e| format!("完成打包備份檔失敗：{}", e))?;
        writer.flush().map_err(|e| format!("寫入備份檔緩衝失敗：{}", e))?;
        drop(writer);
        Ok((manifest, warnings))
    })();

    let (manifest, warnings) = match write_res {
        Ok(res) => res,
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }
    };

    if dest_path.exists() {
        fs::remove_file(dest_path).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!("無法覆寫既有備份檔 {}：{}", dest_path.display(), e)
        })?;
    }
    fs::rename(&tmp_path, dest_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("無法儲存備份檔至 {}：{}", dest_path.display(), e)
    })?;

    let file_size_bytes = fs::metadata(dest_path).map(|m| m.len()).unwrap_or(0);
    Ok(BackupExportResult {
        file_path: dest_path.to_string_lossy().to_string(),
        file_size_bytes,
        manifest,
        warnings,
    })
}

// ---------- 檢視備份 ----------

pub async fn inspect_backup(
    file_path: PathBuf,
    privacy_unlocked: bool,
) -> Result<BackupInspectResult, String> {
    tokio::task::spawn_blocking(move || {
        let file_size_bytes = fs::metadata(&file_path)
            .map_err(|e| format!("讀取備份檔資訊失敗：{}", e))?
            .len();
        let mut archive = open_zip_archive(&file_path)?;
        let manifest_bytes = read_zip_entry_limited(&mut archive, MANIFEST_ENTRY, MAX_JSON_ENTRY_BYTES)?;
        let mut manifest: BackupManifest = serde_json::from_slice(&manifest_bytes)
            .map_err(|e| format!("解析備份清單失敗：{}", e))?;
        validate_manifest(&manifest)?;
        if !privacy_unlocked {
            manifest.projects.retain(|p| !p.is_private);
        }
        Ok(BackupInspectResult {
            file_path: file_path.to_string_lossy().to_string(),
            file_size_bytes,
            manifest,
        })
    })
    .await
    .map_err(|e| format!("檢視備份工作執行緒異常：{}", e))?
}

// ---------- 還原備份 ----------

pub async fn restore_backup(
    chat: &ChatStore,
    gallery: &ImageGalleryStore,
    file_path: PathBuf,
    options: BackupRestoreOptions,
    privacy_unlocked: bool,
) -> Result<BackupRestoreResult, String> {
    if options.include_private && !privacy_unlocked {
        return Err(PRIVACY_LOCKED_ERR.to_string());
    }
    let allow_private = privacy_unlocked && options.include_private;

    let path_for_read = file_path.clone();
    let opts_for_read = options.clone();
    let (workspace_opt, gallery_opt, agent_opt) = tokio::task::spawn_blocking(move || {
        let mut archive = open_zip_archive(&path_for_read)?;
        let manifest_bytes =
            read_zip_entry_limited(&mut archive, MANIFEST_ENTRY, MAX_JSON_ENTRY_BYTES)?;
        let manifest: BackupManifest = serde_json::from_slice(&manifest_bytes)
            .map_err(|e| format!("解析備份清單失敗：{}", e))?;
        validate_manifest(&manifest)?;

        let ws: Option<BackupWorkspaceData> = if opts_for_read.include_projects {
            read_optional_zip_json(&mut archive, WORKSPACE_ENTRY)?
        } else {
            None
        };
        let gal: Option<BackupGalleryData> = if opts_for_read.include_projects {
            read_optional_zip_json(&mut archive, GALLERY_ENTRY)?
        } else {
            None
        };
        let ag: Option<BackupAgentHistoryData> = if opts_for_read.include_agent_history {
            read_optional_zip_json(&mut archive, AGENT_HISTORY_ENTRY)?
        } else {
            None
        };
        Ok::<_, String>((ws, gal, ag))
    })
    .await
    .map_err(|e| format!("讀取備份工作執行緒異常：{}", e))??;

    let audio_dir = chat.audio_dir();
    let zip_path_for_chat = file_path.clone();
    let (mut result, available_project_ids, skipped_private_ids) = chat
        .run_db(move |conn| {
            let mut archive = open_zip_archive(&zip_path_for_chat)?;
            restore_chat_phase(
                conn,
                &mut archive,
                workspace_opt,
                agent_opt,
                &audio_dir,
                allow_private,
            )
        })
        .await?;

    if options.include_projects
        && let Some(gallery_data) = gallery_opt
        && !gallery_data.images.is_empty()
    {
        let zip_path_for_gallery = file_path;
        let gal_res = gallery
            .run_db(move |conn, default_dir| {
                let mut archive = open_zip_archive(&zip_path_for_gallery)?;
                restore_gallery_phase(
                    conn,
                    default_dir,
                    &mut archive,
                    gallery_data,
                    &available_project_ids,
                    &skipped_private_ids,
                )
            })
            .await?;
        result.gallery_images_imported = gal_res.0;
        result.gallery_images_skipped = gal_res.1;
        result.warnings.extend(gal_res.2);
    }

    Ok(result)
}

fn restore_chat_phase(
    conn: &mut Connection,
    archive: &mut ZipArchive<BufReader<File>>,
    workspace_opt: Option<BackupWorkspaceData>,
    agent_opt: Option<BackupAgentHistoryData>,
    audio_dir: &Path,
    allow_private: bool,
) -> Result<(BackupRestoreResult, HashSet<String>, HashSet<String>), String> {
    let mut result = BackupRestoreResult::default();
    let mut skipped_private_ids = HashSet::new();
    let mut created_audio_files: Vec<PathBuf> = Vec::new();

    let tx_res = (|| -> Result<HashSet<String>, String> {
        let tx = conn
            .transaction()
            .map_err(|e| format!("開啟還原交易失敗：{}", e))?;

        // 1. projects
        if let Some(ref ws) = workspace_opt {
            for p in &ws.projects {
                if p.is_private && !allow_private {
                    skipped_private_ids.insert(p.id.clone());
                    result.skipped_private_projects += 1;
                    continue;
                }
                let exists: Option<i64> = tx
                    .query_row("SELECT 1 FROM projects WHERE id = ?1", params![&p.id], |r| {
                        r.get(0)
                    })
                    .optional()
                    .map_err(|e| format!("檢查專案是否存在失敗：{}", e))?;
                if exists.is_some() {
                    result.projects_skipped += 1;
                    continue;
                }
                tx.execute(
                    "INSERT INTO projects (
                       id, name, instructions, incognito_default, workspace_path,
                       tab_prefs_json, is_private, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        &p.id,
                        &p.name,
                        &p.instructions,
                        if p.incognito_default { 1 } else { 0 },
                        &p.workspace_path,
                        &p.tab_prefs_json,
                        if p.is_private { 1 } else { 0 },
                        p.created_at,
                        p.updated_at,
                    ],
                )
                .map_err(|e| format!("還原專案 {} 失敗：{}", p.name, e))?;
                result.projects_imported += 1;
            }
        }

        // 讀取目前資料庫中的所有專案 ID 與隱私專案 ID，供後續外鍵檢查
        let mut available_project_ids = HashSet::new();
        let mut db_private_project_ids = HashSet::new();
        {
            let mut stmt = tx
                .prepare("SELECT id, is_private FROM projects")
                .map_err(|e| format!("讀取現有專案清單失敗：{}", e))?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0)))
                .map_err(|e| format!("讀取現有專案清單失敗：{}", e))?;
            for row in rows {
                let (pid, is_priv) = row.map_err(|e| format!("解析現有專案清單失敗：{}", e))?;
                available_project_ids.insert(pid.clone());
                if is_priv {
                    db_private_project_ids.insert(pid);
                }
            }
        }

        let resolve_project_id = |pid: &Option<String>| -> Option<String> {
            match pid {
                None => None,
                Some(id) if available_project_ids.contains(id) => Some(id.clone()),
                Some(_) => None,
            }
        };

        if let Some(ws) = workspace_opt {
            // 2. workspace_settings
            for s in &ws.workspace_settings {
                tx.execute(
                    "INSERT OR IGNORE INTO workspace_settings (key, value, updated_at)
                     VALUES (?1, ?2, ?3)",
                    params![&s.key, &s.value, s.updated_at],
                )
                .map_err(|e| format!("還原工作區設定失敗：{}", e))?;
            }

            // 3. prompt_templates
            for tpl in &ws.prompt_templates {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM prompt_templates WHERE id = ?1",
                        params![&tpl.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查提示詞範本失敗：{}", e))?;
                if exists.is_some() {
                    result.prompt_templates_skipped += 1;
                    continue;
                }
                tx.execute(
                    "INSERT INTO prompt_templates (id, name, description, content, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![
                        &tpl.id,
                        &tpl.name,
                        &tpl.description,
                        &tpl.content,
                        tpl.created_at,
                        tpl.updated_at,
                    ],
                )
                .map_err(|e| format!("還原提示詞範本 {} 失敗：{}", tpl.name, e))?;
                result.prompt_templates_imported += 1;
            }

            // 4. chat_sessions & chat_messages
            let mut msgs_by_session: HashMap<String, Vec<BackupChatMessageRow>> = HashMap::new();
            for m in ws.chat_messages {
                msgs_by_session
                    .entry(m.session_id.clone())
                    .or_default()
                    .push(m);
            }

            for s in &ws.chat_sessions {
                if let Some(ref pid) = s.project_id
                    && skipped_private_ids.contains(pid)
                {
                    continue;
                }
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM chat_sessions WHERE id = ?1",
                        params![&s.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查對話會話失敗：{}", e))?;
                if exists.is_some() {
                    result.chat_sessions_skipped += 1;
                    continue;
                }
                let target_pid = resolve_project_id(&s.project_id);
                tx.execute(
                    "INSERT INTO chat_sessions (
                       id, project_id, title, system_prompt, model_name, pinned, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        &s.id,
                        target_pid,
                        &s.title,
                        &s.system_prompt,
                        &s.model_name,
                        if s.pinned { 1 } else { 0 },
                        s.created_at,
                        s.updated_at,
                    ],
                )
                .map_err(|e| format!("還原對話會話 {} 失敗：{}", s.title, e))?;
                if let Some(msgs) = msgs_by_session.remove(&s.id) {
                    for m in msgs {
                        tx.execute(
                            "INSERT INTO chat_messages (
                               id, session_id, seq, role, content, reasoning, reasoning_duration_ms,
                               images_json, attachments_json, metrics_json, rag_meta_json, web_meta_json,
                               tool_traces_json, is_error, exclude_from_context, timestamp
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
                            params![
                                &m.id,
                                &m.session_id,
                                m.seq,
                                &m.role,
                                &m.content,
                                &m.reasoning,
                                m.reasoning_duration_ms,
                                &m.images_json,
                                &m.attachments_json,
                                &m.metrics_json,
                                &m.rag_meta_json,
                                &m.web_meta_json,
                                &m.tool_traces_json,
                                if m.is_error { 1 } else { 0 },
                                if m.exclude_from_context { 1 } else { 0 },
                                m.timestamp,
                            ],
                        )
                        .map_err(|e| format!("還原對話訊息失敗：{}", e))?;
                    }
                }
                result.chat_sessions_imported += 1;
            }

            // 5. media_items
            for item in &ws.media_items {
                if let Some(ref pid) = item.project_id
                    && skipped_private_ids.contains(pid)
                {
                    continue;
                }
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM media_items WHERE id = ?1",
                        params![&item.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查音訊作品失敗：{}", e))?;
                if exists.is_some() {
                    result.media_items_skipped += 1;
                    continue;
                }

                let mut effective_format = item.format.clone();
                if let (Some(fmt), Some(entry)) = (&item.format, &item.audio_entry) {
                    if !is_safe_archive_entry(entry) {
                        result
                            .warnings
                            .push(format!("音訊備份路徑不安全，已略過：{}", entry));
                        effective_format = None;
                    } else if let Some(ext) = is_allowed_audio_ext(fmt)
                        && is_safe_id_segment(&item.id)
                    {
                        match read_zip_entry_limited(archive, entry, MAX_ASSET_ENTRY_BYTES) {
                            Ok(bytes) => {
                                fs::create_dir_all(audio_dir)
                                    .map_err(|e| format!("建立音訊目錄失敗：{}", e))?;
                                let dest = audio_dir.join(format!("{}.{}", item.id, ext));
                                fs::write(&dest, &bytes)
                                    .map_err(|e| format!("寫入還原音訊檔失敗：{}", e))?;
                                created_audio_files.push(dest);
                            }
                            Err(err) => {
                                result.warnings.push(format!(
                                    "無法還原音訊檔 {}（改僅保留紀錄）：{}",
                                    item.id, err
                                ));
                                effective_format = None;
                            }
                        }
                    } else {
                        effective_format = None;
                    }
                } else if item.format.is_some() {
                    effective_format = None;
                }

                let target_pid = resolve_project_id(&item.project_id);
                tx.execute(
                    "INSERT INTO media_items (
                       id, kind, project_id, prompt, format, details_json, elapsed_ms, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        &item.id,
                        &item.kind,
                        target_pid,
                        &item.prompt,
                        effective_format,
                        &item.details_json,
                        item.elapsed_ms,
                        item.created_at,
                    ],
                )
                .map_err(|e| format!("還原音訊作品 {} 失敗：{}", item.id, e))?;
                result.media_items_imported += 1;
            }

            // 6. writing_works -> writing_chapters -> writing_lore_entries
            let mut chapters_by_work: HashMap<String, Vec<BackupWritingChapterRow>> =
                HashMap::new();
            for c in ws.writing_chapters {
                chapters_by_work.entry(c.work_id.clone()).or_default().push(c);
            }
            let mut lore_by_work: HashMap<String, Vec<BackupWritingLoreRow>> = HashMap::new();
            for l in ws.writing_lore_entries {
                lore_by_work.entry(l.work_id.clone()).or_default().push(l);
            }

            for w in &ws.writing_works {
                if let Some(ref pid) = w.project_id
                    && skipped_private_ids.contains(pid)
                {
                    continue;
                }
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM writing_works WHERE id = ?1",
                        params![&w.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查文本作品失敗：{}", e))?;
                if exists.is_some() {
                    result.writing_works_skipped += 1;
                    continue;
                }
                let target_pid = resolve_project_id(&w.project_id);
                tx.execute(
                    "INSERT INTO writing_works (
                       id, project_id, title, kind, summary, style_prompt, tags_json,
                       status, pinned, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        &w.id,
                        target_pid,
                        &w.title,
                        &w.kind,
                        &w.summary,
                        &w.style_prompt,
                        &w.tags_json,
                        &w.status,
                        if w.pinned { 1 } else { 0 },
                        w.created_at,
                        w.updated_at,
                    ],
                )
                .map_err(|e| format!("還原文本作品 {} 失敗：{}", w.title, e))?;
                if let Some(chapters) = chapters_by_work.remove(&w.id) {
                    for c in chapters {
                        tx.execute(
                            "INSERT INTO writing_chapters (
                               id, work_id, title, content, synopsis, status, seq, created_at, updated_at
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                            params![
                                &c.id,
                                &c.work_id,
                                &c.title,
                                &c.content,
                                &c.synopsis,
                                &c.status,
                                c.seq,
                                c.created_at,
                                c.updated_at,
                            ],
                        )
                        .map_err(|e| format!("還原文本章節失敗：{}", e))?;
                    }
                }
                if let Some(lores) = lore_by_work.remove(&w.id) {
                    for l in lores {
                        tx.execute(
                            "INSERT INTO writing_lore_entries (
                               id, work_id, category, title, aliases, content, seq, created_at, updated_at
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                            params![
                                &l.id,
                                &l.work_id,
                                &l.category,
                                &l.title,
                                &l.aliases,
                                &l.content,
                                l.seq,
                                l.created_at,
                                l.updated_at,
                            ],
                        )
                        .map_err(|e| format!("還原文本設定集失敗：{}", e))?;
                    }
                }
                result.writing_works_imported += 1;
            }

            // 7. project_repos
            for repo in &ws.project_repos {
                if let Some(ref pid) = repo.project_id
                    && skipped_private_ids.contains(pid)
                {
                    continue;
                }
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM project_repos WHERE id = ?1",
                        params![&repo.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查專案儲存庫失敗：{}", e))?;
                if exists.is_some() {
                    result.project_repos_skipped += 1;
                    continue;
                }
                let target_pid = resolve_project_id(&repo.project_id);
                tx.execute(
                    "INSERT INTO project_repos (
                       id, project_id, display_name, storage_mode, local_path,
                       remote_name, remote_url, remote_history_json, default_branch,
                       created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        &repo.id,
                        target_pid,
                        &repo.display_name,
                        &repo.storage_mode,
                        &repo.local_path,
                        &repo.remote_name,
                        &repo.remote_url,
                        &repo.remote_history_json,
                        &repo.default_branch,
                        repo.created_at,
                        repo.updated_at,
                    ],
                )
                .map_err(|e| format!("還原專案儲存庫 {} 失敗：{}", repo.display_name, e))?;
                result.project_repos_imported += 1;
            }
        }

        // 8. agent_folders & agent_conversations
        if let Some(ag) = agent_opt {
            let mut existing_folder_ids: HashSet<String> = {
                let mut set = HashSet::new();
                let mut stmt = tx
                    .prepare("SELECT id FROM agent_folders")
                    .map_err(|e| format!("讀取現有外部資料夾失敗：{}", e))?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(|e| format!("讀取現有外部資料夾失敗：{}", e))?;
                for row in rows {
                    set.insert(row.map_err(|e| format!("解析外部資料夾失敗：{}", e))?);
                }
                set
            };

            let mut pending_folders: Vec<BackupAgentFolderRow> = Vec::new();
            for f in ag.folders {
                if existing_folder_ids.contains(&f.id) {
                    result.agent_folders_skipped += 1;
                } else {
                    pending_folders.push(f);
                }
            }

            // 以父節點優先的多輪拓樸插入；最後若仍剩循環或缺失父節點則以 root 插入
            while !pending_folders.is_empty() {
                let mut next_pending = Vec::new();
                let mut progressed = false;
                for f in pending_folders {
                    let parent_ready = match &f.parent_id {
                        None => true,
                        Some(pid) => existing_folder_ids.contains(pid),
                    };
                    if parent_ready {
                        tx.execute(
                            "INSERT INTO agent_folders (id, parent_id, name, sort_order, created_at, updated_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                            params![
                                &f.id,
                                &f.parent_id,
                                &f.name,
                                f.sort_order,
                                f.created_at,
                                f.updated_at,
                            ],
                        )
                        .map_err(|e| format!("還原外部對話資料夾 {} 失敗：{}", f.name, e))?;
                        existing_folder_ids.insert(f.id);
                        result.agent_folders_imported += 1;
                        progressed = true;
                    } else {
                        next_pending.push(f);
                    }
                }
                if !progressed {
                    for f in next_pending {
                        tx.execute(
                            "INSERT INTO agent_folders (id, parent_id, name, sort_order, created_at, updated_at)
                             VALUES (?1, NULL, ?2, ?3, ?4, ?5)",
                            params![&f.id, &f.name, f.sort_order, f.created_at, f.updated_at],
                        )
                        .map_err(|e| format!("還原外部對話資料夾 {} 失敗：{}", f.name, e))?;
                        existing_folder_ids.insert(f.id);
                        result.agent_folders_imported += 1;
                    }
                    break;
                }
                pending_folders = next_pending;
            }

            // 建立可供連結檢查的 repo 與 session 集合
            let mut valid_repo_ids: HashMap<String, Option<String>> = HashMap::new();
            {
                let mut stmt = tx
                    .prepare("SELECT id, project_id FROM project_repos")
                    .map_err(|e| format!("讀取現有儲存庫失敗：{}", e))?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))
                    .map_err(|e| format!("讀取現有儲存庫失敗：{}", e))?;
                for row in rows {
                    let (rid, pid) = row.map_err(|e| format!("解析現有儲存庫失敗：{}", e))?;
                    valid_repo_ids.insert(rid, pid);
                }
            }

            let mut valid_session_ids: HashMap<String, Option<String>> = HashMap::new();
            {
                let mut stmt = tx
                    .prepare("SELECT id, project_id FROM chat_sessions")
                    .map_err(|e| format!("讀取現有對話失敗：{}", e))?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))
                    .map_err(|e| format!("讀取現有對話失敗：{}", e))?;
                for row in rows {
                    let (sid, pid) = row.map_err(|e| format!("解析現有對話失敗：{}", e))?;
                    valid_session_ids.insert(sid, pid);
                }
            }

            for conv in &ag.conversations {
                let exists: Option<i64> = tx
                    .query_row(
                        "SELECT 1 FROM agent_conversations
                         WHERE id = ?1 OR (source = ?2 AND source_id = ?3)",
                        params![&conv.id, &conv.source, &conv.source_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查外部對話是否存在失敗：{}", e))?;
                if exists.is_some() {
                    result.agent_conversations_skipped += 1;
                    continue;
                }

                let repo_id = conv.repo_id.as_ref().and_then(|rid| {
                    let pid_opt = valid_repo_ids.get(rid)?;
                    if !allow_private
                        && let Some(pid) = pid_opt
                        && db_private_project_ids.contains(pid)
                    {
                        return None;
                    }
                    Some(rid.clone())
                });
                let linked_at = if repo_id.is_some() {
                    conv.linked_at
                } else {
                    None
                };
                let continued_session_id = conv.continued_session_id.as_ref().and_then(|sid| {
                    let pid_opt = valid_session_ids.get(sid)?;
                    if !allow_private
                        && let Some(pid) = pid_opt
                        && db_private_project_ids.contains(pid)
                    {
                        return None;
                    }
                    Some(sid.clone())
                });
                let folder_id = conv
                    .folder_id
                    .as_ref()
                    .filter(|fid| existing_folder_ids.contains(*fid))
                    .cloned();

                tx.execute(
                    "INSERT INTO agent_conversations (
                       id, source, source_id, title, preview, workspace_paths_json,
                       parent_source_id, message_count, source_step_count, source_size,
                       started_at, last_activity_at, imported_at, messages_json,
                       handoff_summary, repo_id, linked_at, continued_session_id, folder_id
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)",
                    params![
                        &conv.id,
                        &conv.source,
                        &conv.source_id,
                        &conv.title,
                        &conv.preview,
                        &conv.workspace_paths_json,
                        &conv.parent_source_id,
                        conv.message_count,
                        conv.source_step_count,
                        conv.source_size,
                        conv.started_at,
                        conv.last_activity_at,
                        conv.imported_at,
                        &conv.messages_json,
                        &conv.handoff_summary,
                        repo_id,
                        linked_at,
                        continued_session_id,
                        folder_id,
                    ],
                )
                .map_err(|e| format!("還原外部對話 {} 失敗：{}", conv.title, e))?;
                result.agent_conversations_imported += 1;
            }
        }

        tx.commit()
            .map_err(|e| format!("提交還原交易失敗：{}", e))?;
        Ok(available_project_ids)
    })();

    let available_project_ids = match tx_res {
        Ok(ids) => ids,
        Err(err) => {
            for f in created_audio_files {
                let _ = fs::remove_file(f);
            }
            return Err(err);
        }
    };

    Ok((result, available_project_ids, skipped_private_ids))
}

fn restore_gallery_phase(
    conn: &mut Connection,
    default_dir: &Path,
    archive: &mut ZipArchive<BufReader<File>>,
    gallery_data: BackupGalleryData,
    available_project_ids: &HashSet<String>,
    skipped_private_ids: &HashSet<String>,
) -> Result<(usize, usize, Vec<String>), String> {
    let settings = get_settings_sync(conn, default_dir);
    let out_dir = PathBuf::from(&settings.output_dir);
    fs::create_dir_all(&out_dir)
        .map_err(|e| format!("建立畫廊輸出目錄 {} 失敗：{}", out_dir.display(), e))?;

    let mut imported = 0usize;
    let mut skipped = 0usize;
    let mut warnings = Vec::new();

    for img in gallery_data.images {
        if let Some(ref pid) = img.project_id
            && skipped_private_ids.contains(pid)
        {
            continue;
        }
        let exists: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM gallery_images WHERE id = ?1",
                params![&img.id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("檢查圖片是否存在失敗：{}", e))?;
        if exists.is_some() {
            skipped += 1;
            continue;
        }
        if !is_safe_id_segment(&img.id) {
            warnings.push(format!("圖片 ID 不合法，略過：{}", img.id));
            continue;
        }

        let Some(ref image_entry) = img.image_entry else {
            warnings.push(format!("備份中缺少圖片主檔紀錄，略過：{}", img.id));
            continue;
        };
        if !is_safe_archive_entry(image_entry) {
            warnings.push(format!("圖片備份路徑不安全，已略過：{}", image_entry));
            continue;
        }
        let image_bytes = match read_zip_entry_limited(archive, image_entry, MAX_ASSET_ENTRY_BYTES) {
            Ok(b) => b,
            Err(err) => {
                warnings.push(format!("讀取圖片 {} 失敗，已略過：{}", img.id, err));
                continue;
            }
        };

        let mut written_files: Vec<PathBuf> = Vec::new();
        let ref_dir = out_dir.join(".refs").join(&img.id);
        let mut created_ref_dir = false;

        let dest_img_path = pick_unique_image_path(&out_dir, &img.file_name, &img.id);
        fs::write(&dest_img_path, &image_bytes)
            .map_err(|e| format!("寫入還原圖片 {} 失敗：{}", dest_img_path.display(), e))?;
        written_files.push(dest_img_path.clone());

        let mut thumb_path_str: Option<String> = None;
        if let Some(ref thumb_entry) = img.thumb_entry {
            if is_safe_archive_entry(thumb_entry) {
                if let Ok(thumb_bytes) =
                    read_zip_entry_limited(archive, thumb_entry, MAX_ASSET_ENTRY_BYTES)
                {
                    let thumb_dir = out_dir.join(".thumbs");
                    if fs::create_dir_all(&thumb_dir).is_ok() {
                        let t_path = thumb_dir.join(format!("{}.jpg", img.id));
                        if fs::write(&t_path, &thumb_bytes).is_ok() {
                            written_files.push(t_path.clone());
                            thumb_path_str = Some(t_path.to_string_lossy().to_string());
                        }
                    }
                }
            } else {
                warnings.push(format!("縮圖備份路徑不安全，已略過：{}", thumb_entry));
            }
        }

        let mut restored_refs: Vec<StoredReferenceRecord> = Vec::new();
        for (idx, r) in img.refs.iter().enumerate() {
            if !is_safe_archive_entry(&r.file_entry) {
                warnings.push(format!("參考圖備份路徑不安全，已略過：{}", r.file_entry));
                continue;
            }
            let Ok(ref_bytes) =
                read_zip_entry_limited(archive, &r.file_entry, MAX_ASSET_ENTRY_BYTES)
            else {
                warnings.push(format!("無法還原參考圖，已略過：{}", r.file_entry));
                continue;
            };
            if !created_ref_dir {
                fs::create_dir_all(&ref_dir)
                    .map_err(|e| format!("建立參考圖目錄 {} 失敗：{}", ref_dir.display(), e))?;
                created_ref_dir = true;
            }
            let ext = ref_extension_from_entry(&r.file_entry, &r.mime);
            let r_path = ref_dir.join(format!("ref-{}.{}", idx, ext));
            fs::write(&r_path, &ref_bytes)
                .map_err(|e| format!("寫入還原參考圖失敗：{}", e))?;
            written_files.push(r_path.clone());

            let mask_path = if let Some(ref m_entry) = r.mask_entry {
                if !is_safe_archive_entry(m_entry) {
                    warnings.push(format!("遮罩備份路徑不安全，已略過：{}", m_entry));
                    None
                } else if let Ok(mask_bytes) =
                    read_zip_entry_limited(archive, m_entry, MAX_ASSET_ENTRY_BYTES)
                {
                    let m_path = ref_dir.join(format!("mask-{}.png", idx));
                    fs::write(&m_path, &mask_bytes)
                        .map_err(|e| format!("寫入還原遮罩失敗：{}", e))?;
                    written_files.push(m_path.clone());
                    Some(m_path.to_string_lossy().to_string())
                } else {
                    warnings.push(format!("無法還原遮罩，已略過：{}", m_entry));
                    None
                }
            } else {
                None
            };

            restored_refs.push(StoredReferenceRecord {
                name: r.name.clone(),
                file_path: r_path.to_string_lossy().to_string(),
                mime: r.mime.clone(),
                mask_path,
            });
        }

        let refs_json = if restored_refs.is_empty() {
            None
        } else {
            serde_json::to_string(&restored_refs).ok()
        };
        let target_pid = img
            .project_id
            .as_ref()
            .filter(|pid| available_project_ids.contains(*pid))
            .cloned();

        let insert_res = conn.execute(
            "INSERT INTO gallery_images (
               id, project_id, file_path, thumb_path, prompt, negative_prompt, model_name,
               mode, size, steps, seed, guidance_scale, strength, background, loras_json,
               elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
            params![
                &img.id,
                target_pid,
                dest_img_path.to_string_lossy().to_string(),
                thumb_path_str,
                &img.prompt,
                &img.negative_prompt,
                &img.model_name,
                &img.mode,
                &img.size,
                img.steps,
                img.seed,
                img.guidance_scale,
                img.strength,
                &img.background,
                &img.loras_json,
                img.elapsed_ms,
                if img.favorite { 1 } else { 0 },
                &img.source_ref_thumb,
                refs_json,
                &img.tags_json,
                img.created_at,
            ],
        );

        if let Err(e) = insert_res {
            for f in written_files {
                let _ = fs::remove_file(f);
            }
            if created_ref_dir {
                let _ = fs::remove_dir_all(&ref_dir);
            }
            return Err(format!("還原圖片索引 {} 失敗：{}", img.id, e));
        }

        imported += 1;
    }

    Ok((imported, skipped, warnings))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::decode_base64;

    struct TempEnv {
        dir: PathBuf,
        chat: ChatStore,
        gallery: ImageGalleryStore,
        img_dir: PathBuf,
    }

    impl TempEnv {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "gufo-backup-test-{}-{}-{}",
                name,
                std::process::id(),
                now_unix_millis()
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let img_dir = dir.join("images");
            fs::create_dir_all(&img_dir).unwrap();
            let chat = ChatStore::with_db_path(dir.join("chat.db"));
            let gallery = ImageGalleryStore::with_paths(dir.join("gallery.db"), img_dir.clone());
            Self {
                dir,
                chat,
                gallery,
                img_dir,
            }
        }
    }

    impl Drop for TempEnv {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn minimal_png() -> Vec<u8> {
        decode_base64(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        )
        .unwrap()
    }

    async fn seed_sample_data(env: &TempEnv) {
        let audio_dir = env.chat.audio_dir();
        fs::create_dir_all(&audio_dir).unwrap();
        fs::write(audio_dir.join("med_1.wav"), b"RIFF-speech-bytes").unwrap();
        fs::write(audio_dir.join("med_2.mp3"), b"ID3-music-bytes").unwrap();

        env.chat
            .run_db(|conn| {
                conn.execute(
                    "INSERT INTO projects (id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at)
                     VALUES ('proj_pub', 'Public Project', 'be helpful', 0, '', '', 0, 100, 100),
                            ('proj_priv', 'Secret Project', 'top secret', 1, '', '{\"hidden\":[\"music\"]}', 1, 101, 101)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO workspace_settings (key, value, updated_at) VALUES ('general_tab_prefs', '{}', 100)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO prompt_templates (id, name, description, content, created_at, updated_at)
                     VALUES ('tpl_1', 'Coder', 'code helper', 'Write Rust', 100, 100)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO chat_sessions (id, project_id, title, system_prompt, model_name, pinned, created_at, updated_at)
                     VALUES ('ses_pub', 'proj_pub', 'Public Chat', '', 'qwen', 1, 100, 200),
                            ('ses_gen', NULL, 'General Chat', '', 'qwen', 0, 101, 201),
                            ('ses_priv', 'proj_priv', 'Private Chat', '', 'qwen', 0, 102, 202)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO chat_messages (id, session_id, seq, role, content, is_error, exclude_from_context, timestamp)
                     VALUES ('m1', 'ses_pub', 0, 'user', 'Hello pub', 0, 0, 100),
                            ('m2', 'ses_gen', 0, 'user', 'Hello gen', 0, 0, 101),
                            ('m3', 'ses_priv', 0, 'user', 'Hello priv', 0, 0, 102)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO media_items (id, kind, project_id, prompt, format, details_json, elapsed_ms, created_at)
                     VALUES ('med_1', 'speech', 'proj_pub', 'Say hi', 'wav', '{}', 500, 100),
                            ('med_2', 'music', NULL, 'Lo-fi beat', 'mp3', '{}', 900, 101)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO writing_works (id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at)
                     VALUES ('wrk_1', 'proj_pub', 'My Novel', 'book', 'sum', '', '[]', 'draft', 0, 100, 200)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO writing_chapters (id, work_id, title, content, synopsis, status, seq, created_at, updated_at)
                     VALUES ('ch_1', 'wrk_1', 'Ch 1', 'Once upon a time', 'syn', 'draft', 0, 100, 200)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO writing_lore_entries (id, work_id, category, title, aliases, content, seq, created_at, updated_at)
                     VALUES ('lore_1', 'wrk_1', 'character', 'Alice', 'Ali', 'Hero', 0, 100, 200)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO project_repos (id, project_id, display_name, storage_mode, local_path, remote_name, remote_url, remote_history_json, default_branch, created_at, updated_at)
                     VALUES ('repo_pub', 'proj_pub', 'pub-repo', 'linked', 'C:/tmp/pub', 'origin', 'https://example.com/pub.git', '[]', 'main', 100, 200),
                            ('repo_priv', 'proj_priv', 'priv-repo', 'linked', 'C:/tmp/priv', 'origin', 'https://example.com/priv.git', '[]', 'main', 101, 201)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO agent_folders (id, parent_id, name, sort_order, created_at, updated_at)
                     VALUES ('fld_root', NULL, 'Root', 0, 100, 100),
                            ('fld_child', 'fld_root', 'Child', 1, 101, 101)",
                    [],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO agent_conversations (
                       id, source, source_id, title, preview, workspace_paths_json, parent_source_id,
                       message_count, source_step_count, source_size, started_at, last_activity_at,
                       imported_at, messages_json, handoff_summary, repo_id, linked_at,
                       continued_session_id, folder_id
                     ) VALUES (
                       'ag_1', 'claude', 'src-1', 'Ext Pub', 'prev', '[]', '', 2, 2, 128, 100, 200, 300,
                       '[{\"role\":\"user\",\"content\":\"hi\"}]', 'summary', 'repo_pub', 400, 'ses_pub', 'fld_child'
                     ), (
                       'ag_2', 'antigravity', 'src-2', 'Ext Priv Link', 'prev2', '[]', '', 1, 1, 64, 101, 201, 301,
                       '[]', '', 'repo_priv', 401, 'ses_priv', 'fld_root'
                     )",
                    [],
                )
                .unwrap();
                Ok(())
            })
            .await
            .unwrap();

        let img_path = env.img_dir.join("gufo-sample.png");
        let thumb_dir = env.img_dir.join(".thumbs");
        let ref_dir = env.img_dir.join(".refs").join("img_1");
        fs::create_dir_all(&thumb_dir).unwrap();
        fs::create_dir_all(&ref_dir).unwrap();
        let thumb_path = thumb_dir.join("img_1.jpg");
        let ref_path = ref_dir.join("ref-0.png");
        let mask_path = ref_dir.join("mask-0.png");
        fs::write(&img_path, minimal_png()).unwrap();
        fs::write(&thumb_path, b"\xff\xd8\xffthumb").unwrap();
        fs::write(&ref_path, minimal_png()).unwrap();
        fs::write(&mask_path, minimal_png()).unwrap();

        let refs_json = serde_json::to_string(&vec![StoredReferenceRecord {
            name: "ref.png".to_string(),
            file_path: ref_path.to_string_lossy().to_string(),
            mime: "image/png".to_string(),
            mask_path: Some(mask_path.to_string_lossy().to_string()),
        }])
        .unwrap();

        env.gallery
            .run_db(move |conn, _| {
                conn.execute(
                    "INSERT INTO gallery_images (
                       id, project_id, file_path, thumb_path, prompt, negative_prompt, model_name,
                       mode, size, steps, seed, guidance_scale, strength, background, loras_json,
                       elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json, created_at
                     ) VALUES (
                       'img_1', 'proj_pub', ?1, ?2, 'a cat', '', 'flux', 'generate', '512x512', 8, 42,
                       1.0, 1.0, 'auto', NULL, 1200, 1, NULL, ?3, '[\"cat\"]', 100
                     )",
                    params![
                        img_path.to_string_lossy().to_string(),
                        thumb_path.to_string_lossy().to_string(),
                        refs_json,
                    ],
                )
                .unwrap();
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn test_backup_full_roundtrip_and_idempotent_restore() {
        let src = TempEnv::new("roundtrip-src");
        let dst = TempEnv::new("roundtrip-dst");
        seed_sample_data(&src).await;

        let backup_file = src.dir.join("full.gufobak");
        let opts = BackupExportOptions {
            include_private: true,
            ..Default::default()
        };
        let export_res = export_backup(&src.chat, &src.gallery, backup_file.clone(), opts, true)
            .await
            .unwrap();
        assert_eq!(export_res.manifest.counts.projects, 2);
        assert_eq!(export_res.manifest.counts.private_projects, 1);
        assert_eq!(export_res.manifest.counts.chat_sessions, 3);
        assert_eq!(export_res.manifest.counts.gallery_images, 1);
        assert_eq!(export_res.manifest.counts.media_items, 2);
        assert_eq!(export_res.manifest.counts.writing_works, 1);
        assert_eq!(export_res.manifest.counts.writing_chapters, 1);
        assert_eq!(export_res.manifest.counts.writing_lore_entries, 1);
        assert_eq!(export_res.manifest.counts.project_repos, 2);
        assert_eq!(export_res.manifest.counts.prompt_templates, 1);
        assert_eq!(export_res.manifest.counts.agent_folders, 2);
        assert_eq!(export_res.manifest.counts.agent_conversations, 2);
        assert!(export_res.warnings.is_empty());

        let restore_opts = BackupRestoreOptions {
            include_projects: true,
            include_private: true,
            include_agent_history: true,
        };
        let r1 = restore_backup(&dst.chat, &dst.gallery, backup_file.clone(), restore_opts.clone(), true)
            .await
            .unwrap();
        assert_eq!(r1.projects_imported, 2);
        assert_eq!(r1.chat_sessions_imported, 3);
        assert_eq!(r1.gallery_images_imported, 1);
        assert_eq!(r1.media_items_imported, 2);
        assert_eq!(r1.writing_works_imported, 1);
        assert_eq!(r1.project_repos_imported, 2);
        assert_eq!(r1.prompt_templates_imported, 1);
        assert_eq!(r1.agent_folders_imported, 2);
        assert_eq!(r1.agent_conversations_imported, 2);
        assert!(dst.chat.audio_dir().join("med_1.wav").is_file());
        assert!(dst.chat.audio_dir().join("med_2.mp3").is_file());
        assert!(dst.img_dir.join("gufo-sample.png").is_file());
        assert!(dst.img_dir.join(".thumbs").join("img_1.jpg").is_file());
        assert!(dst.img_dir.join(".refs").join("img_1").join("ref-0.png").is_file());
        assert!(dst.img_dir.join(".refs").join("img_1").join("mask-0.png").is_file());

        // 確認畫廊 refs_json 已改寫為目標目錄，且外部對話資料夾與連結完整
        dst.gallery
            .run_db(|conn, _| {
                let refs_raw: String = conn
                    .query_row("SELECT refs_json FROM gallery_images WHERE id = 'img_1'", [], |r| r.get(0))
                    .unwrap();
                let recs: Vec<StoredReferenceRecord> = serde_json::from_str(&refs_raw).unwrap();
                assert_eq!(recs.len(), 1);
                assert!(Path::new(&recs[0].file_path).is_file());
                assert!(Path::new(recs[0].mask_path.as_ref().unwrap()).is_file());
                Ok(())
            })
            .await
            .unwrap();

        dst.chat
            .run_db(|conn| {
                let parent_id: Option<String> = conn
                    .query_row("SELECT parent_id FROM agent_folders WHERE id = 'fld_child'", [], |r| r.get(0))
                    .unwrap();
                assert_eq!(parent_id.as_deref(), Some("fld_root"));
                let (repo_id, ses_id, folder_id): (Option<String>, Option<String>, Option<String>) = conn
                    .query_row(
                        "SELECT repo_id, continued_session_id, folder_id FROM agent_conversations WHERE id = 'ag_1'",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .unwrap();
                assert_eq!(repo_id.as_deref(), Some("repo_pub"));
                assert_eq!(ses_id.as_deref(), Some("ses_pub"));
                assert_eq!(folder_id.as_deref(), Some("fld_child"));
                Ok(())
            })
            .await
            .unwrap();

        // 第二次重複還原必須完全冪等
        let r2 = restore_backup(&dst.chat, &dst.gallery, backup_file, restore_opts, true)
            .await
            .unwrap();
        assert_eq!(r2.projects_imported, 0);
        assert_eq!(r2.projects_skipped, 2);
        assert_eq!(r2.chat_sessions_imported, 0);
        assert_eq!(r2.chat_sessions_skipped, 3);
        assert_eq!(r2.gallery_images_imported, 0);
        assert_eq!(r2.gallery_images_skipped, 1);
        assert_eq!(r2.media_items_imported, 0);
        assert_eq!(r2.media_items_skipped, 2);
        assert_eq!(r2.writing_works_imported, 0);
        assert_eq!(r2.writing_works_skipped, 1);
        assert_eq!(r2.project_repos_imported, 0);
        assert_eq!(r2.project_repos_skipped, 2);
        assert_eq!(r2.prompt_templates_imported, 0);
        assert_eq!(r2.prompt_templates_skipped, 1);
        assert_eq!(r2.agent_folders_imported, 0);
        assert_eq!(r2.agent_folders_skipped, 2);
        assert_eq!(r2.agent_conversations_imported, 0);
        assert_eq!(r2.agent_conversations_skipped, 2);
    }

    #[tokio::test]
    async fn test_backup_selective_project_export() {
        let src = TempEnv::new("selective-src");
        seed_sample_data(&src).await;

        let backup_file = src.dir.join("pub-only.gufobak");
        let opts = BackupExportOptions {
            include_projects: true,
            include_general: false,
            project_ids: Some(vec!["proj_pub".to_string()]),
            include_private: false,
            include_prompt_templates: false,
            include_agent_history: false,
            ..Default::default()
        };
        let res = export_backup(&src.chat, &src.gallery, backup_file, opts, true)
            .await
            .unwrap();
        assert_eq!(res.manifest.counts.projects, 1);
        assert_eq!(res.manifest.counts.chat_sessions, 1);
        assert_eq!(res.manifest.counts.gallery_images, 1);
        assert_eq!(res.manifest.counts.media_items, 1);
        assert_eq!(res.manifest.counts.writing_works, 1);
        assert_eq!(res.manifest.counts.project_repos, 1);
        assert_eq!(res.manifest.counts.prompt_templates, 0);
        assert_eq!(res.manifest.counts.agent_conversations, 0);
    }

    #[tokio::test]
    async fn test_backup_privacy_enforcement_locked_vs_unlocked() {
        let src = TempEnv::new("privacy-src");
        let dst = TempEnv::new("privacy-dst");
        seed_sample_data(&src).await;

        // 1. 未解鎖時即使傳入 include_private: true 也必須強制排除隱私專案並遮蔽連結
        let locked_file = src.dir.join("locked.gufobak");
        let res_locked = export_backup(
            &src.chat,
            &src.gallery,
            locked_file.clone(),
            BackupExportOptions {
                include_private: true,
                ..Default::default()
            },
            false,
        )
        .await
        .unwrap();
        assert_eq!(res_locked.manifest.counts.projects, 1);
        assert_eq!(res_locked.manifest.counts.private_projects, 0);
        assert_eq!(res_locked.manifest.counts.chat_sessions, 2);
        assert_eq!(res_locked.manifest.counts.project_repos, 1);

        restore_backup(
            &dst.chat,
            &dst.gallery,
            locked_file,
            BackupRestoreOptions {
                include_projects: true,
                include_private: false,
                include_agent_history: true,
            },
            false,
        )
        .await
        .unwrap();
        dst.chat
            .run_db(|conn| {
                let (repo_id, linked_at, ses_id): (Option<String>, Option<i64>, Option<String>) = conn
                    .query_row(
                        "SELECT repo_id, linked_at, continued_session_id FROM agent_conversations WHERE id = 'ag_2'",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .unwrap();
                assert!(repo_id.is_none());
                assert!(linked_at.is_none());
                assert!(ses_id.is_none());
                Ok(())
            })
            .await
            .unwrap();

        // 2. 已解鎖時包含隱私專案；inspect 未解鎖時隱藏名稱但保留數量
        let unlocked_file = src.dir.join("unlocked.gufobak");
        export_backup(
            &src.chat,
            &src.gallery,
            unlocked_file.clone(),
            BackupExportOptions {
                include_private: true,
                ..Default::default()
            },
            true,
        )
        .await
        .unwrap();

        let inspect_locked = inspect_backup(unlocked_file.clone(), false).await.unwrap();
        assert_eq!(inspect_locked.manifest.counts.private_projects, 1);
        assert_eq!(inspect_locked.manifest.projects.len(), 1);
        assert!(!inspect_locked.manifest.projects[0].is_private);

        // 未解鎖時要求還原隱私專案必須被拒絕
        let dst2 = TempEnv::new("privacy-dst2");
        let err = restore_backup(
            &dst2.chat,
            &dst2.gallery,
            unlocked_file.clone(),
            BackupRestoreOptions {
                include_projects: true,
                include_private: true,
                include_agent_history: true,
            },
            false,
        )
        .await
        .unwrap_err();
        assert!(err.contains("鎖定"));

        // 未解鎖時 include_private: false 應正確略過隱私專案與其資料
        let partial = restore_backup(
            &dst2.chat,
            &dst2.gallery,
            unlocked_file,
            BackupRestoreOptions {
                include_projects: true,
                include_private: false,
                include_agent_history: true,
            },
            false,
        )
        .await
        .unwrap();
        assert_eq!(partial.skipped_private_projects, 1);
        assert_eq!(partial.projects_imported, 1);
        assert_eq!(partial.chat_sessions_imported, 2);
        assert_eq!(partial.project_repos_imported, 1);
    }

    #[tokio::test]
    async fn test_backup_rejects_zip_slip_entries() {
        let env = TempEnv::new("zipslip");
        let bad_zip = env.dir.join("evil.gufobak");
        let outside_marker = env.dir.join("evil.png");

        {
            let file = File::create(&bad_zip).unwrap();
            let mut zip = ZipWriter::new(BufWriter::new(file));
            let manifest = BackupManifest {
                format_version: BACKUP_FORMAT_VERSION,
                created_at: 100,
                includes: BackupIncludes {
                    projects: true,
                    images: true,
                    ..Default::default()
                },
                counts: BackupCounts {
                    gallery_images: 1,
                    ..Default::default()
                },
                projects: Vec::new(),
            };
            let gallery = BackupGalleryData {
                images: vec![BackupGalleryImageRow {
                    id: "img_evil".to_string(),
                    file_name: "../evil.png".to_string(),
                    prompt: "bad".to_string(),
                    negative_prompt: String::new(),
                    model_name: String::new(),
                    mode: "generate".to_string(),
                    size: "1x1".to_string(),
                    steps: 1,
                    seed: None,
                    guidance_scale: 1.0,
                    strength: 1.0,
                    background: "auto".to_string(),
                    loras_json: None,
                    elapsed_ms: 0,
                    favorite: false,
                    source_ref_thumb: None,
                    tags_json: None,
                    created_at: 100,
                    project_id: None,
                    image_entry: Some("../evil.png".to_string()),
                    thumb_entry: None,
                    refs: Vec::new(),
                }],
            };
            write_json_to_zip(&mut zip, MANIFEST_ENTRY, &manifest).unwrap();
            write_json_to_zip(&mut zip, GALLERY_ENTRY, &gallery).unwrap();
            zip.start_file(
                "../evil.png",
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .unwrap();
            zip.write_all(b"evil").unwrap();
            zip.finish().unwrap();
        }

        let res = restore_backup(
            &env.chat,
            &env.gallery,
            bad_zip,
            BackupRestoreOptions::default(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(res.gallery_images_imported, 0);
        assert!(!res.warnings.is_empty());
        assert!(!outside_marker.exists());
    }
}
