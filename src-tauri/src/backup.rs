use crate::chat_media::{
    collect_referenced_media_files, externalize_images_json, validate_media_filename,
};
use crate::chat_store::ChatStore;
use crate::environments::general_tab_prefs_key;
use crate::gufo_manager::now_unix_millis;
use crate::image_gallery::{ImageGalleryStore, StoredReferenceRecord, get_settings_sync};
use crate::project_shards::{ChatDbContext, GalleryDbContext, shard_key};
use rusqlite::{OptionalExtension, params};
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupExportOptions {
    #[serde(default = "default_true")]
    pub include_projects: bool,
    #[serde(default = "default_true")]
    pub include_general: bool,
    #[serde(default)]
    pub project_ids: Option<Vec<String>>,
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

fn default_writing_format() -> String {
    crate::writing_store::WritingWorkFormat::default()
        .as_str()
        .to_string()
}

impl Default for BackupExportOptions {
    fn default() -> Self {
        Self {
            include_projects: true,
            include_general: true,
            project_ids: None,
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
    #[serde(default)]
    pub private_projects: usize,
    pub chat_sessions: usize,
    pub chat_messages: usize,
    pub gallery_images: usize,
    pub media_items: usize,
    pub writing_works: usize,
    pub writing_chapters: usize,
    pub writing_lore_entries: usize,
    /// 舊備份沒有共用設定集。
    #[serde(default)]
    pub writing_shared_lore: usize,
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
    #[serde(default)]
    pub is_private: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    pub format_version: u32,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_name: Option<String>,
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
    #[serde(default = "default_true")]
    pub include_agent_history: bool,
}

impl Default for BackupRestoreOptions {
    fn default() -> Self {
        Self {
            include_projects: true,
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
    #[serde(default)]
    pub writing_shared_lore_imported: usize,
    #[serde(default)]
    pub writing_shared_lore_skipped: usize,
    pub project_repos_imported: usize,
    pub project_repos_skipped: usize,
    pub prompt_templates_imported: usize,
    pub prompt_templates_skipped: usize,
    pub agent_folders_imported: usize,
    pub agent_folders_skipped: usize,
    pub agent_conversations_imported: usize,
    pub agent_conversations_skipped: usize,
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
    writing_shared_lore: Vec<BackupWritingSharedLoreRow>,
    #[serde(default)]
    project_repos: Vec<BackupProjectRepoRow>,
    #[serde(default)]
    chat_session_projects: Vec<BackupItemProjectLink>,
    #[serde(default)]
    media_item_projects: Vec<BackupItemProjectLink>,
    #[serde(default)]
    writing_work_projects: Vec<BackupItemProjectLink>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupItemProjectLink {
    item_id: String,
    project_id: Option<String>,
    added_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupGalleryImageProjectLink {
    image_id: String,
    project_id: Option<String>,
    #[serde(default)]
    folder_id: Option<String>,
    added_at: i64,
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

fn default_session_kind() -> String {
    crate::chat_store::default_session_kind()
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
    #[serde(default = "default_session_kind")]
    session_kind: String,
    #[serde(default)]
    repo_id: Option<String>,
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
    /// 舊備份沒有這個欄位
    #[serde(default)]
    compaction_json: Option<String>,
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
    /// 舊備份沒有此欄位，視為一般文稿。
    #[serde(default = "default_writing_format")]
    format: String,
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
struct BackupWritingSharedLoreRow {
    id: String,
    project_id: Option<String>,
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
    folders: Vec<BackupGalleryFolderRow>,
    #[serde(default)]
    images: Vec<BackupGalleryImageRow>,
    #[serde(default)]
    image_projects: Vec<BackupGalleryImageProjectLink>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupGalleryFolderRow {
    id: String,
    project_id: Option<String>,
    parent_id: Option<String>,
    name: String,
    sort_order: i64,
    created_at: i64,
    updated_at: i64,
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
    #[serde(default)]
    folder_id: Option<String>,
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

struct ChatMediaExportAsset {
    entry: String,
    source_path: PathBuf,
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
    let mut src = File::open(source_path)
        .map_err(|e| format!("開啟來源檔案 {} 失敗：{}", source_path.display(), e))?;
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

// ---------- 匯出備份（僅匯出當前作用中環境 + 可選外部對話與範本） ----------

pub async fn export_backup(
    chat: &ChatStore,
    gallery: &ImageGalleryStore,
    dest_path: PathBuf,
    options: BackupExportOptions,
    active_env_id: String,
    active_env_name: String,
) -> Result<BackupExportResult, String> {
    validate_export_options(&options)?;
    let audio_dir = chat.audio_dir();

    let opts_for_chat = options.clone();
    let env_for_chat = active_env_id.clone();
    let (workspace_data, agent_data, selected_project_ids, chat_media_assets) = chat
        .run_ctx(move |ctx| read_chat_export_data(ctx, &opts_for_chat, &env_for_chat))
        .await?;

    let should_export_images =
        (options.include_projects || options.include_general) && options.include_images;
    let (gallery_folders, gallery_candidates, gallery_image_links) = if should_export_images {
        let include_general = options.include_general;
        let allowed_ids = selected_project_ids.clone();
        let env_for_gallery = active_env_id;
        gallery
            .run_ctx(move |ctx| {
                let folders = read_gallery_export_folders(
                    ctx,
                    &env_for_gallery,
                    include_general,
                    &allowed_ids,
                )?;
                let (candidates, links) = read_gallery_export_candidates(
                    ctx,
                    &env_for_gallery,
                    include_general,
                    &allowed_ids,
                )?;
                Ok((folders, candidates, links))
            })
            .await?
    } else {
        (Vec::new(), Vec::new(), Vec::new())
    };

    tokio::task::spawn_blocking(move || {
        write_backup_archive(
            &dest_path,
            &options,
            Some(active_env_name),
            workspace_data,
            gallery_folders,
            gallery_candidates,
            gallery_image_links,
            agent_data,
            chat_media_assets,
            &audio_dir,
        )
    })
    .await
    .map_err(|e| format!("備份工作執行緒異常：{}", e))?
}

#[allow(clippy::type_complexity)]
fn read_chat_export_data(
    ctx: &mut ChatDbContext,
    options: &BackupExportOptions,
    active_env_id: &str,
) -> Result<
    (
        BackupWorkspaceData,
        BackupAgentHistoryData,
        HashSet<String>,
        Vec<ChatMediaExportAsset>,
    ),
    String,
> {
    let mut env_projects = Vec::new();
    {
        let mut stmt = ctx
            .index
            .prepare(
                "SELECT id, name, instructions, incognito_default, workspace_path,
                        tab_prefs_json, created_at, updated_at
                 FROM projects WHERE environment_id = ?1 ORDER BY created_at ASC",
            )
            .map_err(|e| format!("讀取專案清單失敗：{}", e))?;
        let rows = stmt
            .query_map(params![active_env_id], |r| {
                Ok(BackupProjectRow {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    instructions: r.get(2)?,
                    incognito_default: r.get::<_, i64>(3)? != 0,
                    workspace_path: r.get(4)?,
                    tab_prefs_json: r.get(5)?,
                    is_private: false,
                    created_at: r.get(6)?,
                    updated_at: r.get(7)?,
                })
            })
            .map_err(|e| format!("讀取專案資料失敗：{}", e))?;
        for row in rows {
            env_projects.push(row.map_err(|e| format!("解析專案資料失敗：{}", e))?);
        }
    }

    let requested_ids: Option<HashSet<String>> = options
        .project_ids
        .as_ref()
        .map(|list| list.iter().cloned().collect());

    let selected_projects: Vec<BackupProjectRow> = if options.include_projects {
        env_projects
            .into_iter()
            .filter(|p| {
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
    let mut chat_media_assets: Vec<ChatMediaExportAsset> = Vec::new();
    let mut seen_chat_media: HashSet<(String, String)> = HashSet::new();

    let any_project_scope = options.include_projects || options.include_general;

    if options.include_general {
        let key = general_tab_prefs_key(active_env_id);
        let row: Option<(String, i64)> = ctx
            .index
            .query_row(
                "SELECT value, updated_at FROM workspace_settings WHERE key = ?1",
                params![key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("讀取工作區設定失敗：{}", e))?;
        if let Some((value, updated_at)) = row {
            workspace.workspace_settings.push(BackupWorkspaceSettingRow {
                // 統一寫為 general_tab_prefs，還原至任意環境時再映射回目標環境鍵名
                key: "general_tab_prefs".to_string(),
                value,
                updated_at,
            });
        }
    }

    if options.include_prompt_templates {
        let mut stmt = ctx
            .index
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
        let mut session_links_map: HashMap<String, Vec<BackupItemProjectLink>> = HashMap::new();
        let mut session_owner_map: HashMap<String, String> = HashMap::new();
        {
            let mut stmt = ctx
                .index
                .prepare(
                    "SELECT p.session_id, p.project_id, p.added_at, idx.owner_shard
                     FROM chat_session_projects p
                     INNER JOIN chat_session_index idx ON idx.session_id = p.session_id
                     WHERE idx.environment_id = ?1
                     ORDER BY p.added_at ASC, p.project_key ASC",
                )
                .map_err(|e| format!("讀取對話專案關聯失敗：{}", e))?;
            let rows = stmt
                .query_map(params![active_env_id], |r| {
                    Ok((
                        BackupItemProjectLink {
                            item_id: r.get(0)?,
                            project_id: r.get(1)?,
                            added_at: r.get(2)?,
                        },
                        r.get::<_, String>(3)?,
                    ))
                })
                .map_err(|e| format!("讀取對話專案關聯失敗：{}", e))?;
            for row in rows {
                let (link, owner_shard) = row.map_err(|e| format!("解析對話專案關聯失敗：{}", e))?;
                if matches_scope(
                    link.project_id.as_deref(),
                    options.include_general,
                    &selected_project_ids,
                ) {
                    session_owner_map
                        .entry(link.item_id.clone())
                        .or_insert(owner_shard);
                    session_links_map
                        .entry(link.item_id.clone())
                        .or_default()
                        .push(link);
                }
            }
        }

        let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
        for (sid, owner_shard) in &session_owner_map {
            by_shard
                .entry(owner_shard.clone())
                .or_default()
                .push(sid.clone());
        }

        for (owner_shard, session_ids) in by_shard {
            if !ctx.shard_db_path(&owner_shard).exists() {
                continue;
            }
            let placeholders = std::iter::repeat_n("?", session_ids.len())
                .collect::<Vec<_>>()
                .join(", ");
            let sql_sessions = format!(
                "SELECT id, project_id, title, system_prompt, model_name, pinned, session_kind, repo_id, created_at, updated_at
                 FROM chat_sessions WHERE id IN ({})",
                placeholders
            );
            let sql_messages = format!(
                "SELECT id, session_id, seq, role, content, reasoning, reasoning_duration_ms,
                        images_json, attachments_json, metrics_json, rag_meta_json, web_meta_json,
                        tool_traces_json, is_error, exclude_from_context, timestamp, compaction_json
                 FROM chat_messages WHERE session_id IN ({}) ORDER BY session_id ASC, seq ASC",
                placeholders
            );
            let mut included_in_shard = HashSet::new();
            let mut messages_in_shard = Vec::new();
            {
                let shard = ctx.open_shard(&owner_shard)?;
                let params_vec: Vec<&dyn rusqlite::ToSql> = session_ids
                    .iter()
                    .map(|s| s as &dyn rusqlite::ToSql)
                    .collect();
                let mut stmt = shard
                    .prepare(&sql_sessions)
                    .map_err(|e| format!("讀取對話會話失敗：{}", e))?;
                let rows = stmt
                    .query_map(params_vec.as_slice(), |r| {
                        Ok(BackupChatSessionRow {
                            id: r.get(0)?,
                            project_id: r.get(1)?,
                            title: r.get(2)?,
                            system_prompt: r.get(3)?,
                            model_name: r.get(4)?,
                            pinned: r.get::<_, i64>(5)? != 0,
                            session_kind: r.get(6)?,
                            repo_id: r.get(7)?,
                            created_at: r.get(8)?,
                            updated_at: r.get(9)?,
                        })
                    })
                    .map_err(|e| format!("讀取對話會話失敗：{}", e))?;
                for row in rows {
                    let mut s = row.map_err(|e| format!("解析對話會話失敗：{}", e))?;
                    if let Some(links) = session_links_map.remove(&s.id) {
                        s.project_id = links[0].project_id.clone();
                        included_in_shard.insert(s.id.clone());
                        workspace.chat_sessions.push(s);
                        workspace.chat_session_projects.extend(links);
                    }
                }
                drop(stmt);

                if !included_in_shard.is_empty() {
                    let mut stmt = shard
                        .prepare(&sql_messages)
                        .map_err(|e| format!("讀取對話訊息失敗：{}", e))?;
                    let rows = stmt
                        .query_map(params_vec.as_slice(), |r| {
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
                                compaction_json: r.get(16)?,
                            })
                        })
                        .map_err(|e| format!("讀取對話訊息失敗：{}", e))?;
                    for row in rows {
                        let m = row.map_err(|e| format!("解析對話訊息失敗：{}", e))?;
                        if included_in_shard.contains(&m.session_id) {
                            messages_in_shard.push(m);
                        }
                    }
                }
            }

            for m in messages_in_shard {
                for media_file in collect_referenced_media_files(m.images_json.as_deref()) {
                    if is_safe_id_segment(&m.session_id)
                        && seen_chat_media.insert((m.session_id.clone(), media_file.clone()))
                    {
                        let source_path = ctx
                            .session_media_dir(&owner_shard, &m.session_id)
                            .join(&media_file);
                        chat_media_assets.push(ChatMediaExportAsset {
                            entry: format!("assets/chat-media/{}/{}", m.session_id, media_file),
                            source_path,
                        });
                    }
                }
                workspace.chat_messages.push(m);
            }
        }

        workspace
            .chat_sessions
            .sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        workspace
            .chat_messages
            .sort_by(|a, b| a.session_id.cmp(&b.session_id).then_with(|| a.seq.cmp(&b.seq)));
    }

    if any_project_scope && options.include_media {
        let mut media_links_map: HashMap<String, Vec<BackupItemProjectLink>> = HashMap::new();
        let mut media_owner_map: HashMap<String, String> = HashMap::new();
        {
            let mut stmt = ctx
                .index
                .prepare(
                    "SELECT p.media_id, p.project_id, p.added_at, idx.owner_shard
                     FROM media_item_projects p
                     INNER JOIN media_item_index idx ON idx.media_id = p.media_id
                     WHERE idx.environment_id = ?1
                     ORDER BY p.added_at ASC, p.project_key ASC",
                )
                .map_err(|e| format!("讀取作品專案關聯失敗：{}", e))?;
            let rows = stmt
                .query_map(params![active_env_id], |r| {
                    Ok((
                        BackupItemProjectLink {
                            item_id: r.get(0)?,
                            project_id: r.get(1)?,
                            added_at: r.get(2)?,
                        },
                        r.get::<_, String>(3)?,
                    ))
                })
                .map_err(|e| format!("讀取作品專案關聯失敗：{}", e))?;
            for row in rows {
                let (link, owner_shard) = row.map_err(|e| format!("解析作品專案關聯失敗：{}", e))?;
                if matches_scope(
                    link.project_id.as_deref(),
                    options.include_general,
                    &selected_project_ids,
                ) {
                    media_owner_map
                        .entry(link.item_id.clone())
                        .or_insert(owner_shard);
                    media_links_map
                        .entry(link.item_id.clone())
                        .or_default()
                        .push(link);
                }
            }
        }

        let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
        for (mid, owner_shard) in &media_owner_map {
            by_shard
                .entry(owner_shard.clone())
                .or_default()
                .push(mid.clone());
        }
        for (owner_shard, media_ids) in by_shard {
            if !ctx.shard_db_path(&owner_shard).exists() {
                continue;
            }
            let placeholders = std::iter::repeat_n("?", media_ids.len())
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "SELECT id, kind, project_id, prompt, format, details_json, elapsed_ms, created_at
                 FROM media_items WHERE id IN ({})",
                placeholders
            );
            let shard = ctx.open_shard(&owner_shard)?;
            let params_vec: Vec<&dyn rusqlite::ToSql> = media_ids
                .iter()
                .map(|s| s as &dyn rusqlite::ToSql)
                .collect();
            let mut stmt = shard
                .prepare(&sql)
                .map_err(|e| format!("讀取語音與音樂作品失敗：{}", e))?;
            let rows = stmt
                .query_map(params_vec.as_slice(), |r| {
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
                let mut item = row.map_err(|e| format!("解析語音與音樂作品失敗：{}", e))?;
                if let Some(links) = media_links_map.remove(&item.id) {
                    item.project_id = links[0].project_id.clone();
                    workspace.media_items.push(item);
                    workspace.media_item_projects.extend(links);
                }
            }
        }
        workspace
            .media_items
            .sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
    }

    if any_project_scope && options.include_writing {
        let mut work_links_map: HashMap<String, Vec<BackupItemProjectLink>> = HashMap::new();
        let mut work_owner_map: HashMap<String, String> = HashMap::new();
        {
            let mut stmt = ctx
                .index
                .prepare(
                    "SELECT p.work_id, p.project_id, p.added_at, idx.owner_shard
                     FROM writing_work_projects p
                     INNER JOIN writing_work_index idx ON idx.work_id = p.work_id
                     WHERE idx.environment_id = ?1
                     ORDER BY p.added_at ASC, p.project_key ASC",
                )
                .map_err(|e| format!("讀取文本作品專案關聯失敗：{}", e))?;
            let rows = stmt
                .query_map(params![active_env_id], |r| {
                    Ok((
                        BackupItemProjectLink {
                            item_id: r.get(0)?,
                            project_id: r.get(1)?,
                            added_at: r.get(2)?,
                        },
                        r.get::<_, String>(3)?,
                    ))
                })
                .map_err(|e| format!("讀取文本作品專案關聯失敗：{}", e))?;
            for row in rows {
                let (link, owner_shard) = row.map_err(|e| format!("解析文本作品專案關聯失敗：{}", e))?;
                if matches_scope(
                    link.project_id.as_deref(),
                    options.include_general,
                    &selected_project_ids,
                ) {
                    work_owner_map
                        .entry(link.item_id.clone())
                        .or_insert(owner_shard);
                    work_links_map
                        .entry(link.item_id.clone())
                        .or_default()
                        .push(link);
                }
            }
        }

        let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
        for (wid, owner_shard) in &work_owner_map {
            by_shard
                .entry(owner_shard.clone())
                .or_default()
                .push(wid.clone());
        }
        for (owner_shard, work_ids) in by_shard {
            if !ctx.shard_db_path(&owner_shard).exists() {
                continue;
            }
            let placeholders = std::iter::repeat_n("?", work_ids.len())
                .collect::<Vec<_>>()
                .join(", ");
            let sql_works = format!(
                "SELECT id, project_id, title, kind, summary, style_prompt, tags_json,
                        status, pinned, created_at, updated_at, format
                 FROM writing_works WHERE id IN ({})",
                placeholders
            );
            let sql_chapters = format!(
                "SELECT id, work_id, title, content, synopsis, status, seq, created_at, updated_at
                 FROM writing_chapters WHERE work_id IN ({}) ORDER BY work_id ASC, seq ASC, created_at ASC",
                placeholders
            );
            let sql_lore = format!(
                "SELECT id, work_id, category, title, aliases, content, seq, created_at, updated_at
                 FROM writing_lore_entries WHERE work_id IN ({}) ORDER BY work_id ASC, seq ASC, created_at ASC",
                placeholders
            );
            let shard = ctx.open_shard(&owner_shard)?;
            let params_vec: Vec<&dyn rusqlite::ToSql> = work_ids
                .iter()
                .map(|s| s as &dyn rusqlite::ToSql)
                .collect();
            let mut included_in_shard = HashSet::new();
            let mut stmt = shard
                .prepare(&sql_works)
                .map_err(|e| format!("讀取文本作品失敗：{}", e))?;
            let rows = stmt
                .query_map(params_vec.as_slice(), |r| {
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
                        format: r.get(11)?,
                    })
                })
                .map_err(|e| format!("讀取文本作品失敗：{}", e))?;
            for row in rows {
                let mut w = row.map_err(|e| format!("解析文本作品失敗：{}", e))?;
                if let Some(links) = work_links_map.remove(&w.id) {
                    w.project_id = links[0].project_id.clone();
                    included_in_shard.insert(w.id.clone());
                    workspace.writing_works.push(w);
                    workspace.writing_work_projects.extend(links);
                }
            }
            drop(stmt);

            if !included_in_shard.is_empty() {
                let mut stmt = shard
                    .prepare(&sql_chapters)
                    .map_err(|e| format!("讀取文本章節失敗：{}", e))?;
                let rows = stmt
                    .query_map(params_vec.as_slice(), |r| {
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
                    if included_in_shard.contains(&c.work_id) {
                        workspace.writing_chapters.push(c);
                    }
                }
                drop(stmt);

                let mut stmt = shard
                    .prepare(&sql_lore)
                    .map_err(|e| format!("讀取文本設定集失敗：{}", e))?;
                let rows = stmt
                    .query_map(params_vec.as_slice(), |r| {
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
                    if included_in_shard.contains(&l.work_id) {
                        workspace.writing_lore_entries.push(l);
                    }
                }
            }
        }
        workspace
            .writing_works
            .sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));

        // 共用設定集屬於專案，沒有任何作品時也要備份
        let shared_lore_shards: Vec<String> = {
            let mut stmt = ctx
                .index
                .prepare(
                    "SELECT DISTINCT owner_shard FROM writing_shared_lore_index
                     WHERE environment_id = ?1",
                )
                .map_err(|e| format!("讀取共用設定集分片索引失敗：{}", e))?;
            stmt.query_map(params![active_env_id], |r| r.get::<_, String>(0))
                .and_then(|rows| rows.collect())
                .map_err(|e| format!("解析共用設定集分片索引失敗：{}", e))?
        };
        for owner_shard in shared_lore_shards {
            if !ctx.shard_db_path(&owner_shard).exists() {
                continue;
            }
            let shard = ctx.open_shard(&owner_shard)?;
            let mut stmt = shard
                .prepare(
                    "SELECT id, project_id, category, title, aliases, content, seq, created_at, updated_at
                     FROM writing_shared_lore_entries WHERE environment_id = ?1
                     ORDER BY seq ASC, created_at ASC",
                )
                .map_err(|e| format!("讀取共用設定集失敗：{}", e))?;
            let rows = stmt
                .query_map(params![active_env_id], |r| {
                    Ok(BackupWritingSharedLoreRow {
                        id: r.get(0)?,
                        project_id: r.get(1)?,
                        category: r.get(2)?,
                        title: r.get(3)?,
                        aliases: r.get(4)?,
                        content: r.get(5)?,
                        seq: r.get(6)?,
                        created_at: r.get(7)?,
                        updated_at: r.get(8)?,
                    })
                })
                .map_err(|e| format!("讀取共用設定集失敗：{}", e))?;
            for row in rows {
                let l = row.map_err(|e| format!("解析共用設定集失敗：{}", e))?;
                if matches_scope(
                    l.project_id.as_deref(),
                    options.include_general,
                    &selected_project_ids,
                ) {
                    workspace.writing_shared_lore.push(l);
                }
            }
        }
        workspace
            .writing_shared_lore
            .sort_by(|a, b| a.seq.cmp(&b.seq).then_with(|| a.created_at.cmp(&b.created_at)));
    }

    if any_project_scope && options.include_repos {
        let mut stmt = ctx
            .index
            .prepare(
                "SELECT id, project_id, display_name, storage_mode, local_path,
                        remote_name, remote_url, remote_history_json, default_branch,
                        created_at, updated_at
                 FROM project_repos WHERE environment_id = ?1 ORDER BY created_at ASC",
            )
            .map_err(|e| format!("讀取專案儲存庫設定失敗：{}", e))?;
        let rows = stmt
            .query_map(params![active_env_id], |r| {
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
        // 僅保留連結至目前環境的 Repo 與對話，跨環境連結一律清空避免洩漏
        let same_env_repo_ids: HashSet<String> = {
            let mut set = HashSet::new();
            let mut stmt = ctx
                .index
                .prepare("SELECT id FROM project_repos WHERE environment_id = ?1")
                .map_err(|e| format!("檢查儲存庫環境歸屬失敗：{}", e))?;
            let rows = stmt
                .query_map(params![active_env_id], |r| r.get::<_, String>(0))
                .map_err(|e| format!("檢查儲存庫環境歸屬失敗：{}", e))?;
            for row in rows {
                set.insert(row.map_err(|e| format!("解析儲存庫 ID 失敗：{}", e))?);
            }
            set
        };
        let same_env_session_ids: HashSet<String> = {
            let mut set = HashSet::new();
            let mut stmt = ctx
                .index
                .prepare("SELECT session_id FROM chat_session_index WHERE environment_id = ?1")
                .map_err(|e| format!("檢查對話環境歸屬失敗：{}", e))?;
            let rows = stmt
                .query_map(params![active_env_id], |r| r.get::<_, String>(0))
                .map_err(|e| format!("檢查對話環境歸屬失敗：{}", e))?;
            for row in rows {
                set.insert(row.map_err(|e| format!("解析對話 ID 失敗：{}", e))?);
            }
            set
        };

        let mut stmt = ctx
            .index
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

        let mut stmt = ctx
            .index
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
                && !same_env_repo_ids.contains(rid)
            {
                conv.repo_id = None;
                conv.linked_at = None;
            }
            if let Some(ref sid) = conv.continued_session_id
                && !same_env_session_ids.contains(sid)
            {
                conv.continued_session_id = None;
            }
            agent_data.conversations.push(conv);
        }
    }

    Ok((workspace, agent_data, selected_project_ids, chat_media_assets))
}

fn read_gallery_export_folders(
    ctx: &mut GalleryDbContext,
    active_env_id: &str,
    include_general: bool,
    selected_project_ids: &HashSet<String>,
) -> Result<Vec<BackupGalleryFolderRow>, String> {
    let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
    {
        let mut stmt = ctx
            .index
            .prepare(
                "SELECT folder_id, owner_shard, project_id
                 FROM gallery_folder_index
                 WHERE environment_id = ?1",
            )
            .map_err(|e| format!("讀取畫廊資料夾索引失敗：{}", e))?;
        let rows = stmt
            .query_map(params![active_env_id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("讀取畫廊資料夾索引失敗：{}", e))?;
        for row in rows {
            let (fid, owner_shard, pid) = row.map_err(|e| format!("解析畫廊資料夾索引失敗：{}", e))?;
            if matches_scope(pid.as_deref(), include_general, selected_project_ids) {
                by_shard.entry(owner_shard).or_default().push(fid);
            }
        }
    }
    let mut out = Vec::new();
    for (owner_shard, folder_ids) in by_shard {
        if !ctx.shard_db_path(&owner_shard).exists() {
            continue;
        }
        let placeholders = std::iter::repeat_n("?", folder_ids.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT id, project_id, parent_id, name, sort_order, created_at, updated_at
             FROM gallery_folders WHERE id IN ({})",
            placeholders
        );
        let shard = ctx.open_shard(&owner_shard)?;
        let params_vec: Vec<&dyn rusqlite::ToSql> = folder_ids
            .iter()
            .map(|s| s as &dyn rusqlite::ToSql)
            .collect();
        let mut stmt = shard
            .prepare(&sql)
            .map_err(|e| format!("讀取畫廊資料夾紀錄失敗：{}", e))?;
        let rows = stmt
            .query_map(params_vec.as_slice(), |r| {
                Ok(BackupGalleryFolderRow {
                    id: r.get(0)?,
                    project_id: r.get(1)?,
                    parent_id: r.get(2)?,
                    name: r.get(3)?,
                    sort_order: r.get(4)?,
                    created_at: r.get(5)?,
                    updated_at: r.get(6)?,
                })
            })
            .map_err(|e| format!("讀取畫廊資料夾紀錄失敗：{}", e))?;
        for row in rows {
            out.push(row.map_err(|e| format!("解析畫廊資料夾紀錄失敗：{}", e))?);
        }
    }
    out.sort_by(|a, b| a.sort_order.cmp(&b.sort_order).then_with(|| a.created_at.cmp(&b.created_at)));
    Ok(out)
}

fn read_gallery_export_candidates(
    ctx: &mut GalleryDbContext,
    active_env_id: &str,
    include_general: bool,
    selected_project_ids: &HashSet<String>,
) -> Result<(Vec<GalleryExportCandidate>, Vec<BackupGalleryImageProjectLink>), String> {
    let mut image_links_map: HashMap<String, Vec<BackupGalleryImageProjectLink>> = HashMap::new();
    let mut image_owner_map: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = ctx
            .index
            .prepare(
                "SELECT p.image_id, p.project_id, p.folder_id, p.added_at, i.owner_shard
                 FROM gallery_image_projects p
                 INNER JOIN gallery_image_index i ON i.image_id = p.image_id
                 WHERE i.environment_id = ?1
                 ORDER BY p.added_at ASC, p.project_key ASC",
            )
            .map_err(|e| format!("讀取圖片專案關聯失敗：{}", e))?;
        let rows = stmt
            .query_map(params![active_env_id], |r| {
                Ok((
                    BackupGalleryImageProjectLink {
                        image_id: r.get(0)?,
                        project_id: r.get(1)?,
                        folder_id: r.get(2)?,
                        added_at: r.get(3)?,
                    },
                    r.get::<_, String>(4)?,
                ))
            })
            .map_err(|e| format!("讀取圖片專案關聯失敗：{}", e))?;
        for row in rows {
            let (link, owner_shard) = row.map_err(|e| format!("解析圖片專案關聯失敗：{}", e))?;
            if matches_scope(
                link.project_id.as_deref(),
                include_general,
                selected_project_ids,
            ) {
                image_owner_map
                    .entry(link.image_id.clone())
                    .or_insert(owner_shard);
                image_links_map
                    .entry(link.image_id.clone())
                    .or_default()
                    .push(link);
            }
        }
    }

    let mut by_shard: HashMap<String, Vec<String>> = HashMap::new();
    for (img_id, owner_shard) in &image_owner_map {
        by_shard
            .entry(owner_shard.clone())
            .or_default()
            .push(img_id.clone());
    }

    let mut out = Vec::new();
    let mut out_links = Vec::new();
    for (owner_shard, img_ids) in by_shard {
        if !ctx.shard_db_path(&owner_shard).exists() {
            continue;
        }
        let placeholders = std::iter::repeat_n("?", img_ids.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT id, project_id, file_path, thumb_path, prompt, negative_prompt, model_name,
                    mode, size, steps, seed, guidance_scale, strength, background, loras_json,
                    elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json, created_at,
                    folder_id
             FROM gallery_images WHERE id IN ({})",
            placeholders
        );
        let shard = ctx.open_shard(&owner_shard)?;
        let params_vec: Vec<&dyn rusqlite::ToSql> = img_ids
            .iter()
            .map(|s| s as &dyn rusqlite::ToSql)
            .collect();
        let mut stmt = shard
            .prepare(&sql)
            .map_err(|e| format!("讀取畫廊紀錄失敗：{}", e))?;
        let rows = stmt
            .query_map(params_vec.as_slice(), |r| {
                let id: String = r.get(0)?;
                let project_id: Option<String> = r.get(1)?;
                let file_path: String = r.get(2)?;
                let thumb_path: Option<String> = r.get(3)?;
                let refs_json: Option<String> = r.get(18)?;
                let folder_id: Option<String> = r.get(21)?;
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
                        folder_id,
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
            let (mut gal_row, file_path, thumb_path, refs_json) =
                row.map_err(|e| format!("解析畫廊紀錄失敗：{}", e))?;
            let Some(links) = image_links_map.remove(&gal_row.id) else {
                continue;
            };
            gal_row.project_id = links[0].project_id.clone();
            gal_row.folder_id = links[0].folder_id.clone();
            out_links.extend(links);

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
    }
    out.sort_by(|a, b| a.row.created_at.cmp(&b.row.created_at).then_with(|| a.row.id.cmp(&b.row.id)));
    Ok((out, out_links))
}

#[allow(clippy::too_many_arguments)]
fn write_backup_archive(
    dest_path: &Path,
    options: &BackupExportOptions,
    environment_name: Option<String>,
    mut workspace: BackupWorkspaceData,
    gallery_folders: Vec<BackupGalleryFolderRow>,
    gallery_candidates: Vec<GalleryExportCandidate>,
    gallery_image_links: Vec<BackupGalleryImageProjectLink>,
    agent_data: BackupAgentHistoryData,
    chat_media_assets: Vec<ChatMediaExportAsset>,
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

        for asset in chat_media_assets {
            if !asset.source_path.is_file() {
                warnings.push(format!(
                    "找不到對話圖片檔，僅保留訊息紀錄：{}",
                    asset.source_path.display()
                ));
                continue;
            }
            copy_file_to_zip(&mut zip, &asset.entry, &asset.source_path, CompressionMethod::Stored)?;
        }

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

        let mut gallery_data = BackupGalleryData {
            folders: gallery_folders,
            images: Vec::new(),
            image_projects: gallery_image_links,
        };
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
                warnings.push(format!("找不到圖片檔案，略過此作品：{}", img_src.display()));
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
                    warnings.push(format!("找不到參考圖檔案，略過：{}", ref_src.display()));
                    continue;
                }
                let ext = ref_extension_from_entry(&r.source_path, &r.mime);
                let file_entry = format!("files/images/{}/refs/ref-{}.{}", candidate.row.id, idx, ext);
                copy_file_to_zip(&mut zip, &file_entry, ref_src, CompressionMethod::Stored)?;

                let mask_entry = if let Some(ref mask_str) = r.mask_source_path {
                    let mask_src = Path::new(mask_str);
                    if mask_src.is_file() {
                        let m_entry =
                            format!("files/images/{}/refs/mask-{}.png", candidate.row.id, idx);
                        copy_file_to_zip(&mut zip, &m_entry, mask_src, CompressionMethod::Stored)?;
                        Some(m_entry)
                    } else {
                        warnings.push(format!("找不到遮罩檔案，略過：{}", mask_src.display()));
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

        let has_workspace =
            options.include_projects || options.include_general || options.include_prompt_templates;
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

        let manifest = BackupManifest {
            format_version: BACKUP_FORMAT_VERSION,
            created_at: now_unix_millis(),
            environment_name,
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
                private_projects: 0,
                chat_sessions: workspace.chat_sessions.len(),
                chat_messages: workspace.chat_messages.len(),
                gallery_images: gallery_data.images.len(),
                media_items: workspace.media_items.len(),
                writing_works: workspace.writing_works.len(),
                writing_chapters: workspace.writing_chapters.len(),
                writing_lore_entries: workspace.writing_lore_entries.len(),
                writing_shared_lore: workspace.writing_shared_lore.len(),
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
                    is_private: false,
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

pub async fn inspect_backup(file_path: PathBuf) -> Result<BackupInspectResult, String> {
    tokio::task::spawn_blocking(move || {
        let file_size_bytes = fs::metadata(&file_path)
            .map_err(|e| format!("讀取備份檔資訊失敗：{}", e))?
            .len();
        let mut archive = open_zip_archive(&file_path)?;
        let manifest_bytes =
            read_zip_entry_limited(&mut archive, MANIFEST_ENTRY, MAX_JSON_ENTRY_BYTES)?;
        let manifest: BackupManifest = serde_json::from_slice(&manifest_bytes)
            .map_err(|e| format!("解析備份清單失敗：{}", e))?;
        validate_manifest(&manifest)?;
        Ok(BackupInspectResult {
            file_path: file_path.to_string_lossy().to_string(),
            file_size_bytes,
            manifest,
        })
    })
    .await
    .map_err(|e| format!("檢視備份工作執行緒異常：{}", e))?
}

// ---------- 還原備份（安全合併匯入當前作用中環境） ----------

pub async fn restore_backup(
    chat: &ChatStore,
    gallery: &ImageGalleryStore,
    file_path: PathBuf,
    options: BackupRestoreOptions,
    active_env_id: String,
) -> Result<BackupRestoreResult, String> {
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
    let env_for_chat = active_env_id.clone();
    let (mut result, available_project_ids) = chat
        .run_ctx(move |ctx| {
            let mut archive = open_zip_archive(&zip_path_for_chat)?;
            restore_chat_phase(
                ctx,
                &mut archive,
                workspace_opt,
                agent_opt,
                &audio_dir,
                &env_for_chat,
            )
        })
        .await?;

    if options.include_projects
        && let Some(gallery_data) = gallery_opt
        && (!gallery_data.images.is_empty() || !gallery_data.folders.is_empty())
    {
        let zip_path_for_gallery = file_path;
        let gal_res = gallery
            .run_ctx(move |ctx| {
                let mut archive = open_zip_archive(&zip_path_for_gallery)?;
                restore_gallery_phase(
                    ctx,
                    &mut archive,
                    gallery_data,
                    &active_env_id,
                    &available_project_ids,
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
    ctx: &mut ChatDbContext,
    archive: &mut ZipArchive<BufReader<File>>,
    workspace_opt: Option<BackupWorkspaceData>,
    agent_opt: Option<BackupAgentHistoryData>,
    audio_dir: &Path,
    active_env_id: &str,
) -> Result<(BackupRestoreResult, HashSet<String>), String> {
    let mut result = BackupRestoreResult::default();
    let mut created_audio_files: Vec<PathBuf> = Vec::new();

    // 1. projects / workspace_settings / prompt_templates（寫入主索引資料庫）
    let available_project_ids = {
        let tx = ctx
            .index
            .transaction()
            .map_err(|e| format!("開啟還原專案交易失敗：{}", e))?;
        if let Some(ref ws) = workspace_opt {
            for p in &ws.projects {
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
                       id, environment_id, name, instructions, incognito_default, workspace_path,
                       tab_prefs_json, is_private, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9)",
                    params![
                        &p.id,
                        active_env_id,
                        &p.name,
                        &p.instructions,
                        if p.incognito_default { 1 } else { 0 },
                        &p.workspace_path,
                        &p.tab_prefs_json,
                        p.created_at,
                        p.updated_at,
                    ],
                )
                .map_err(|e| format!("還原專案 {} 失敗：{}", p.name, e))?;
                result.projects_imported += 1;
            }

            for s in &ws.workspace_settings {
                let target_key = if s.key == "general_tab_prefs" {
                    general_tab_prefs_key(active_env_id)
                } else {
                    s.key.clone()
                };
                tx.execute(
                    "INSERT OR IGNORE INTO workspace_settings (key, value, updated_at)
                     VALUES (?1, ?2, ?3)",
                    params![target_key, &s.value, s.updated_at],
                )
                .map_err(|e| format!("還原工作區設定失敗：{}", e))?;
            }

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
        }

        let mut available = HashSet::new();
        {
            let mut stmt = tx
                .prepare("SELECT id FROM projects WHERE environment_id = ?1")
                .map_err(|e| format!("讀取現有專案清單失敗：{}", e))?;
            let rows = stmt
                .query_map(params![active_env_id], |r| r.get::<_, String>(0))
                .map_err(|e| format!("讀取現有專案清單失敗：{}", e))?;
            for row in rows {
                available.insert(row.map_err(|e| format!("解析現有專案清單失敗：{}", e))?);
            }
        }
        tx.commit()
            .map_err(|e| format!("提交還原專案交易失敗：{}", e))?;
        available
    };

    let resolve_project_id = |pid: &Option<String>| -> Option<String> {
        match pid {
            None => None,
            Some(id) if available_project_ids.contains(id) => Some(id.clone()),
            Some(_) => None,
        }
    };

    let filter_existing_link = |pid: &Option<String>| -> Option<Option<String>> {
        match pid {
            None => Some(None),
            Some(id) if available_project_ids.contains(id) => Some(Some(id.clone())),
            Some(_) => None,
        }
    };

    let phase_res = (|| -> Result<(), String> {
        if let Some(ws) = workspace_opt {
            // 4. chat_sessions & chat_messages（寫入對應專案分片＋外部化對話圖片）
            let mut session_links_by_id: HashMap<String, Vec<BackupItemProjectLink>> =
                HashMap::new();
            for link in ws.chat_session_projects {
                session_links_by_id
                    .entry(link.item_id.clone())
                    .or_default()
                    .push(link);
            }
            let mut msgs_by_session: HashMap<String, Vec<BackupChatMessageRow>> = HashMap::new();
            for m in ws.chat_messages {
                msgs_by_session
                    .entry(m.session_id.clone())
                    .or_default()
                    .push(m);
            }

            let mut pending_session_repos: Vec<(String, String, String)> = Vec::new();
            for s in &ws.chat_sessions {
                let existing_env: Option<String> = ctx
                    .index
                    .query_row(
                        "SELECT environment_id FROM chat_session_index WHERE session_id = ?1",
                        params![&s.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查對話會話失敗：{}", e))?;
                if let Some(env_id) = existing_env {
                    if env_id == active_env_id
                        && let Some(links) = session_links_by_id.remove(&s.id)
                    {
                        for link in links {
                            let Some(lp) = filter_existing_link(&link.project_id) else {
                                continue;
                            };
                            ctx.index
                                .execute(
                                    "INSERT OR IGNORE INTO chat_session_projects (session_id, project_key, project_id, added_at)
                                     VALUES (?1, ?2, ?3, ?4)",
                                    params![&s.id, lp.as_deref().unwrap_or(""), lp, link.added_at],
                                )
                                .map_err(|e| format!("補回對話專案關聯失敗：{}", e))?;
                        }
                    }
                    result.chat_sessions_skipped += 1;
                    continue;
                }
                let raw_links = session_links_by_id.remove(&s.id).unwrap_or_default();
                let mut resolved_links: Vec<(Option<String>, i64)> = raw_links
                    .into_iter()
                    .filter_map(|l| filter_existing_link(&l.project_id).map(|lp| (lp, l.added_at)))
                    .collect();
                if resolved_links.is_empty() {
                    resolved_links.push((
                        filter_existing_link(&s.project_id).flatten(),
                        s.created_at,
                    ));
                }
                let target_pid = resolved_links[0].0.clone();
                let owner_shard = shard_key(active_env_id, target_pid.as_deref());
                if let Some(rid) = s.repo_id.as_deref()
                    && !rid.trim().is_empty()
                {
                    pending_session_repos.push((s.id.clone(), owner_shard.clone(), rid.to_string()));
                }
                let target_kind =
                    crate::chat_store::normalize_session_kind(Some(&s.session_kind));
                let media_dir = ctx.session_media_dir(&owner_shard, &s.id);

                // 先解壓縮並外部化對話圖片（相容舊版內嵌 Base64 備份）
                let mut prepared_msgs: Vec<(BackupChatMessageRow, Option<String>)> = Vec::new();
                if let Some(msgs) = msgs_by_session.remove(&s.id) {
                    for m in msgs {
                        if is_safe_id_segment(&s.id) {
                            for media_file in
                                collect_referenced_media_files(m.images_json.as_deref())
                            {
                                if validate_media_filename(&media_file).is_err() {
                                    continue;
                                }
                                let dest = media_dir.join(&media_file);
                                if dest.exists() {
                                    continue;
                                }
                                let entry_name =
                                    format!("assets/chat-media/{}/{}", s.id, media_file);
                                match read_zip_entry_limited(
                                    archive,
                                    &entry_name,
                                    MAX_ASSET_ENTRY_BYTES,
                                ) {
                                    Ok(bytes) => {
                                        fs::create_dir_all(&media_dir).map_err(|e| {
                                            format!("建立對話圖片目錄失敗：{}", e)
                                        })?;
                                        fs::write(&dest, &bytes).map_err(|e| {
                                            format!("寫入還原對話圖片失敗：{}", e)
                                        })?;
                                    }
                                    Err(err) => {
                                        result.warnings.push(format!(
                                            "無法還原對話圖片 {}：{}",
                                            entry_name, err
                                        ));
                                    }
                                }
                            }
                        }
                        let (ext_json, _) =
                            externalize_images_json(m.images_json.as_deref(), &media_dir)?;
                        prepared_msgs.push((m, ext_json));
                    }
                }

                let (index, shard) = ctx.index_and_shard(&owner_shard)?;
                let shard_tx = shard
                    .transaction()
                    .map_err(|e| format!("開啟還原對話分片交易失敗：{}", e))?;
                shard_tx
                    .execute(
                        "INSERT INTO chat_sessions (
                           id, environment_id, project_id, title, system_prompt, model_name, pinned, session_kind, repo_id, created_at, updated_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, ?10)",
                        params![
                            &s.id,
                            active_env_id,
                            target_pid,
                            &s.title,
                            &s.system_prompt,
                            &s.model_name,
                            if s.pinned { 1 } else { 0 },
                            target_kind,
                            s.created_at,
                            s.updated_at,
                        ],
                    )
                    .map_err(|e| format!("還原對話會話 {} 失敗：{}", s.title, e))?;
                for (m, ext_images_json) in prepared_msgs {
                    shard_tx
                        .execute(
                            "INSERT INTO chat_messages (
                               id, session_id, seq, role, content, reasoning, reasoning_duration_ms,
                               images_json, attachments_json, metrics_json, rag_meta_json, web_meta_json,
                               tool_traces_json, is_error, exclude_from_context, timestamp, compaction_json
                             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
                            params![
                                &m.id,
                                &m.session_id,
                                m.seq,
                                &m.role,
                                &m.content,
                                &m.reasoning,
                                m.reasoning_duration_ms,
                                ext_images_json,
                                &m.attachments_json,
                                &m.metrics_json,
                                &m.rag_meta_json,
                                &m.web_meta_json,
                                &m.tool_traces_json,
                                if m.is_error { 1 } else { 0 },
                                if m.exclude_from_context { 1 } else { 0 },
                                m.timestamp,
                                &m.compaction_json,
                            ],
                        )
                        .map_err(|e| format!("還原對話訊息失敗：{}", e))?;
                }
                shard_tx
                    .commit()
                    .map_err(|e| format!("提交還原對話分片交易失敗：{}", e))?;

                let idx_tx = index
                    .transaction()
                    .map_err(|e| format!("開啟還原對話索引交易失敗：{}", e))?;
                idx_tx
                    .execute(
                        "INSERT INTO chat_session_index (session_id, owner_shard, environment_id)
                         VALUES (?1, ?2, ?3)",
                        params![&s.id, &owner_shard, active_env_id],
                    )
                    .map_err(|e| format!("還原對話索引失敗：{}", e))?;
                for (lp, added_at) in resolved_links {
                    idx_tx
                        .execute(
                            "INSERT OR IGNORE INTO chat_session_projects (session_id, project_key, project_id, added_at)
                             VALUES (?1, ?2, ?3, ?4)",
                            params![&s.id, lp.as_deref().unwrap_or(""), lp, added_at],
                        )
                        .map_err(|e| format!("還原對話專案關聯失敗：{}", e))?;
                }
                idx_tx
                    .commit()
                    .map_err(|e| format!("提交還原對話索引交易失敗：{}", e))?;
                result.chat_sessions_imported += 1;
            }

            // 5. media_items
            let mut media_links_by_id: HashMap<String, Vec<BackupItemProjectLink>> =
                HashMap::new();
            for link in ws.media_item_projects {
                media_links_by_id
                    .entry(link.item_id.clone())
                    .or_default()
                    .push(link);
            }
            for item in &ws.media_items {
                let existing_env: Option<String> = ctx
                    .index
                    .query_row(
                        "SELECT environment_id FROM media_item_index WHERE media_id = ?1",
                        params![&item.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查音訊作品失敗：{}", e))?;
                if let Some(env_id) = existing_env {
                    if env_id == active_env_id
                        && let Some(links) = media_links_by_id.remove(&item.id)
                    {
                        for link in links {
                            let Some(lp) = filter_existing_link(&link.project_id) else {
                                continue;
                            };
                            ctx.index
                                .execute(
                                    "INSERT OR IGNORE INTO media_item_projects (media_id, project_key, project_id, added_at)
                                     VALUES (?1, ?2, ?3, ?4)",
                                    params![&item.id, lp.as_deref().unwrap_or(""), lp, link.added_at],
                                )
                                .map_err(|e| format!("補回作品專案關聯失敗：{}", e))?;
                        }
                    }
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

                let raw_links = media_links_by_id.remove(&item.id).unwrap_or_default();
                let mut resolved_links: Vec<(Option<String>, i64)> = raw_links
                    .into_iter()
                    .filter_map(|l| filter_existing_link(&l.project_id).map(|lp| (lp, l.added_at)))
                    .collect();
                if resolved_links.is_empty() {
                    resolved_links.push((
                        filter_existing_link(&item.project_id).flatten(),
                        item.created_at,
                    ));
                }
                let target_pid = resolved_links[0].0.clone();
                let owner_shard = shard_key(active_env_id, target_pid.as_deref());
                let (index, shard) = ctx.index_and_shard(&owner_shard)?;
                shard
                    .execute(
                        "INSERT INTO media_items (
                           id, environment_id, kind, project_id, prompt, format, details_json, elapsed_ms, created_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                        params![
                            &item.id,
                            active_env_id,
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
                let idx_tx = index
                    .transaction()
                    .map_err(|e| format!("開啟還原音訊索引交易失敗：{}", e))?;
                idx_tx
                    .execute(
                        "INSERT INTO media_item_index (media_id, owner_shard, environment_id, kind)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![&item.id, &owner_shard, active_env_id, &item.kind],
                    )
                    .map_err(|e| format!("還原音訊作品索引失敗：{}", e))?;
                for (lp, added_at) in resolved_links {
                    idx_tx
                        .execute(
                            "INSERT OR IGNORE INTO media_item_projects (media_id, project_key, project_id, added_at)
                             VALUES (?1, ?2, ?3, ?4)",
                            params![&item.id, lp.as_deref().unwrap_or(""), lp, added_at],
                        )
                        .map_err(|e| format!("還原作品專案關聯失敗：{}", e))?;
                }
                idx_tx
                    .commit()
                    .map_err(|e| format!("提交還原音訊索引交易失敗：{}", e))?;
                result.media_items_imported += 1;
            }

            // 6. writing_works -> writing_chapters -> writing_lore_entries
            let mut work_links_by_id: HashMap<String, Vec<BackupItemProjectLink>> = HashMap::new();
            for link in ws.writing_work_projects {
                work_links_by_id
                    .entry(link.item_id.clone())
                    .or_default()
                    .push(link);
            }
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
                let existing_env: Option<String> = ctx
                    .index
                    .query_row(
                        "SELECT environment_id FROM writing_work_index WHERE work_id = ?1",
                        params![&w.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查文本作品失敗：{}", e))?;
                if let Some(env_id) = existing_env {
                    if env_id == active_env_id
                        && let Some(links) = work_links_by_id.remove(&w.id)
                    {
                        for link in links {
                            let Some(lp) = filter_existing_link(&link.project_id) else {
                                continue;
                            };
                            ctx.index
                                .execute(
                                    "INSERT OR IGNORE INTO writing_work_projects (work_id, project_key, project_id, added_at)
                                     VALUES (?1, ?2, ?3, ?4)",
                                    params![&w.id, lp.as_deref().unwrap_or(""), lp, link.added_at],
                                )
                                .map_err(|e| format!("補回文本作品專案關聯失敗：{}", e))?;
                        }
                    }
                    result.writing_works_skipped += 1;
                    continue;
                }
                let raw_links = work_links_by_id.remove(&w.id).unwrap_or_default();
                let mut resolved_links: Vec<(Option<String>, i64)> = raw_links
                    .into_iter()
                    .filter_map(|l| filter_existing_link(&l.project_id).map(|lp| (lp, l.added_at)))
                    .collect();
                if resolved_links.is_empty() {
                    resolved_links.push((
                        filter_existing_link(&w.project_id).flatten(),
                        w.created_at,
                    ));
                }
                let target_pid = resolved_links[0].0.clone();
                let owner_shard = shard_key(active_env_id, target_pid.as_deref());
                let (index, shard) = ctx.index_and_shard(&owner_shard)?;

                let chapters = chapters_by_work.remove(&w.id).unwrap_or_default();
                let lores = lore_by_work.remove(&w.id).unwrap_or_default();
                let shard_tx = shard
                    .transaction()
                    .map_err(|e| format!("開啟還原文本分片交易失敗：{}", e))?;
                shard_tx
                    .execute(
                        "INSERT INTO writing_works (
                           id, environment_id, project_id, title, kind, summary, style_prompt, tags_json,
                           status, pinned, created_at, updated_at, format
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                        params![
                            &w.id,
                            active_env_id,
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
                            &w.format,
                        ],
                    )
                    .map_err(|e| format!("還原文本作品 {} 失敗：{}", w.title, e))?;
                for c in &chapters {
                    shard_tx
                        .execute(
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
                for l in &lores {
                    shard_tx
                        .execute(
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
                shard_tx
                    .commit()
                    .map_err(|e| format!("提交還原文本分片交易失敗：{}", e))?;

                let idx_tx = index
                    .transaction()
                    .map_err(|e| format!("開啟還原文本索引交易失敗：{}", e))?;
                idx_tx
                    .execute(
                        "INSERT INTO writing_work_index (work_id, owner_shard, environment_id)
                         VALUES (?1, ?2, ?3)",
                        params![&w.id, &owner_shard, active_env_id],
                    )
                    .map_err(|e| format!("還原文本作品索引失敗：{}", e))?;
                for c in &chapters {
                    idx_tx
                        .execute(
                            "INSERT OR IGNORE INTO writing_chapter_index (chapter_id, work_id)
                             VALUES (?1, ?2)",
                            params![&c.id, &c.work_id],
                        )
                        .map_err(|e| format!("還原文本章節索引失敗：{}", e))?;
                }
                for l in &lores {
                    idx_tx
                        .execute(
                            "INSERT OR IGNORE INTO writing_lore_index (lore_id, work_id)
                             VALUES (?1, ?2)",
                            params![&l.id, &l.work_id],
                        )
                        .map_err(|e| format!("還原文本設定集索引失敗：{}", e))?;
                }
                for (lp, added_at) in resolved_links {
                    idx_tx
                        .execute(
                            "INSERT OR IGNORE INTO writing_work_projects (work_id, project_key, project_id, added_at)
                             VALUES (?1, ?2, ?3, ?4)",
                            params![&w.id, lp.as_deref().unwrap_or(""), lp, added_at],
                        )
                        .map_err(|e| format!("還原文本作品專案關聯失敗：{}", e))?;
                }
                idx_tx
                    .commit()
                    .map_err(|e| format!("提交還原文本索引交易失敗：{}", e))?;
                result.writing_works_imported += 1;
            }

            for l in &ws.writing_shared_lore {
                let exists: Option<i64> = ctx
                    .index
                    .query_row(
                        "SELECT 1 FROM writing_shared_lore_index WHERE lore_id = ?1",
                        params![&l.id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("檢查共用設定卡失敗：{}", e))?;
                if exists.is_some() {
                    result.writing_shared_lore_skipped += 1;
                    continue;
                }
                let target_pid = resolve_project_id(&l.project_id);
                let owner_shard = shard_key(active_env_id, target_pid.as_deref());
                let (index, shard) = ctx.index_and_shard(&owner_shard)?;
                shard
                    .execute(
                        "INSERT INTO writing_shared_lore_entries (
                           id, environment_id, project_id, category, title, aliases, content,
                           seq, created_at, updated_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                        params![
                            &l.id,
                            active_env_id,
                            target_pid,
                            &l.category,
                            &l.title,
                            &l.aliases,
                            &l.content,
                            l.seq,
                            l.created_at,
                            l.updated_at,
                        ],
                    )
                    .map_err(|e| format!("還原共用設定卡 {} 失敗：{}", l.title, e))?;
                index
                    .execute(
                        "INSERT INTO writing_shared_lore_index (lore_id, owner_shard, environment_id)
                         VALUES (?1, ?2, ?3)",
                        params![&l.id, &owner_shard, active_env_id],
                    )
                    .map_err(|e| format!("還原共用設定卡索引 {} 失敗：{}", l.title, e))?;
                result.writing_shared_lore_imported += 1;
            }

            // 7. project_repos
            for repo in &ws.project_repos {
                let exists: Option<i64> = ctx
                    .index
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
                ctx.index
                    .execute(
                        "INSERT INTO project_repos (
                           id, environment_id, project_id, display_name, storage_mode, local_path,
                           remote_name, remote_url, remote_history_json, default_branch,
                           created_at, updated_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                        params![
                            &repo.id,
                            active_env_id,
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

            // 待 project_repos 還原完成後，才回填 chat_sessions.repo_id（同環境且 Repo 存在時）
            for (session_id, owner_shard, rid) in pending_session_repos {
                let valid_repo: Option<String> = ctx
                    .index
                    .query_row(
                        "SELECT id FROM project_repos WHERE id = ?1 AND environment_id = ?2",
                        params![rid, active_env_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| format!("驗證對話關聯儲存庫失敗：{}", e))?;
                if let Some(repo_id) = valid_repo {
                    let shard = ctx.open_shard(&owner_shard)?;
                    shard
                        .execute(
                            "UPDATE chat_sessions SET repo_id = ?1 WHERE id = ?2",
                            params![repo_id, session_id],
                        )
                        .map_err(|e| format!("回填對話關聯儲存庫失敗：{}", e))?;
                }
            }
        }

        // 8. agent_folders & agent_conversations
        if let Some(ag) = agent_opt {
            let tx = ctx
                .index
                .transaction()
                .map_err(|e| format!("開啟還原外部對話交易失敗：{}", e))?;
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

            let mut valid_repo_ids = HashSet::new();
            {
                let mut stmt = tx
                    .prepare("SELECT id FROM project_repos WHERE environment_id = ?1")
                    .map_err(|e| format!("讀取現有儲存庫失敗：{}", e))?;
                let rows = stmt
                    .query_map(params![active_env_id], |r| r.get::<_, String>(0))
                    .map_err(|e| format!("讀取現有儲存庫失敗：{}", e))?;
                for row in rows {
                    valid_repo_ids.insert(row.map_err(|e| format!("解析現有儲存庫失敗：{}", e))?);
                }
            }

            let mut valid_session_ids = HashSet::new();
            {
                let mut stmt = tx
                    .prepare("SELECT session_id FROM chat_session_index WHERE environment_id = ?1")
                    .map_err(|e| format!("讀取現有對話失敗：{}", e))?;
                let rows = stmt
                    .query_map(params![active_env_id], |r| r.get::<_, String>(0))
                    .map_err(|e| format!("讀取現有對話失敗：{}", e))?;
                for row in rows {
                    valid_session_ids.insert(row.map_err(|e| format!("解析現有對話失敗：{}", e))?);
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

                let repo_id = conv
                    .repo_id
                    .as_ref()
                    .filter(|rid| valid_repo_ids.contains(*rid))
                    .cloned();
                let linked_at = if repo_id.is_some() {
                    conv.linked_at
                } else {
                    None
                };
                let continued_session_id = conv
                    .continued_session_id
                    .as_ref()
                    .filter(|sid| valid_session_ids.contains(*sid))
                    .cloned();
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
            tx.commit()
                .map_err(|e| format!("提交還原外部對話交易失敗：{}", e))?;
        }

        Ok(())
    })();

    if let Err(err) = phase_res {
        for f in created_audio_files {
            let _ = fs::remove_file(f);
        }
        return Err(err);
    }

    Ok((result, available_project_ids))
}

fn restore_gallery_phase(
    ctx: &mut GalleryDbContext,
    archive: &mut ZipArchive<BufReader<File>>,
    gallery_data: BackupGalleryData,
    active_env_id: &str,
    available_project_ids: &HashSet<String>,
) -> Result<(usize, usize, Vec<String>), String> {
    let settings = get_settings_sync(&ctx.index, &ctx.default_output_dir);
    let out_dir = PathBuf::from(&settings.output_dir);
    fs::create_dir_all(&out_dir)
        .map_err(|e| format!("建立畫廊輸出目錄 {} 失敗：{}", out_dir.display(), e))?;

    let mut imported = 0usize;
    let mut skipped = 0usize;
    let mut warnings = Vec::new();

    // 先依拓撲順序還原畫廊資料夾（僅保留同 environment + project 下存在的上層資料夾）
    let mut folder_scopes: HashMap<String, (String, Option<String>)> = HashMap::new();
    {
        let mut stmt = ctx
            .index
            .prepare("SELECT folder_id, environment_id, project_id FROM gallery_folder_index")
            .map_err(|e| format!("讀取現有畫廊資料夾失敗：{}", e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            })
            .map_err(|e| format!("讀取現有畫廊資料夾失敗：{}", e))?;
        for row in rows {
            let (id, env_id, pid) = row.map_err(|e| format!("解析畫廊資料夾失敗：{}", e))?;
            folder_scopes.insert(id, (env_id, pid));
        }
    }

    let mut pending_folders: Vec<(BackupGalleryFolderRow, Option<String>)> = Vec::new();
    for f in gallery_data.folders {
        if folder_scopes.contains_key(&f.id) {
            continue;
        }
        let target_pid = f
            .project_id
            .as_ref()
            .filter(|pid| available_project_ids.contains(*pid))
            .cloned();
        pending_folders.push((f, target_pid));
    }

    while !pending_folders.is_empty() {
        let mut next_pending = Vec::new();
        let mut progressed = false;
        for (f, target_pid) in pending_folders {
            let parent_ready = match &f.parent_id {
                None => true,
                Some(pid) => match folder_scopes.get(pid) {
                    Some((env_id, f_pid)) => env_id == active_env_id && *f_pid == target_pid,
                    None => false,
                },
            };
            if parent_ready {
                let sk = shard_key(active_env_id, target_pid.as_deref());
                let (index, shard) = ctx.index_and_shard(&sk)?;
                shard
                    .execute(
                        "INSERT INTO gallery_folders (
                           id, environment_id, project_id, parent_id, name, sort_order, created_at, updated_at
                         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                        params![
                            &f.id,
                            active_env_id,
                            &target_pid,
                            &f.parent_id,
                            &f.name,
                            f.sort_order,
                            f.created_at,
                            f.updated_at,
                        ],
                    )
                    .map_err(|e| format!("還原畫廊資料夾 {} 失敗：{}", f.name, e))?;
                index
                    .execute(
                        "INSERT INTO gallery_folder_index (folder_id, owner_shard, environment_id, project_id)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![&f.id, &sk, active_env_id, &target_pid],
                    )
                    .map_err(|e| format!("還原畫廊資料夾索引 {} 失敗：{}", f.name, e))?;
                folder_scopes.insert(f.id, (active_env_id.to_string(), target_pid));
                progressed = true;
            } else {
                next_pending.push((f, target_pid));
            }
        }
        if !progressed {
            for (f, target_pid) in next_pending {
                let sk = shard_key(active_env_id, target_pid.as_deref());
                let (index, shard) = ctx.index_and_shard(&sk)?;
                shard
                    .execute(
                        "INSERT INTO gallery_folders (
                           id, environment_id, project_id, parent_id, name, sort_order, created_at, updated_at
                         ) VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7)",
                        params![
                            &f.id,
                            active_env_id,
                            &target_pid,
                            &f.name,
                            f.sort_order,
                            f.created_at,
                            f.updated_at,
                        ],
                    )
                    .map_err(|e| format!("還原畫廊資料夾 {} 失敗：{}", f.name, e))?;
                index
                    .execute(
                        "INSERT INTO gallery_folder_index (folder_id, owner_shard, environment_id, project_id)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![&f.id, &sk, active_env_id, &target_pid],
                    )
                    .map_err(|e| format!("還原畫廊資料夾索引 {} 失敗：{}", f.name, e))?;
                folder_scopes.insert(f.id, (active_env_id.to_string(), target_pid));
            }
            break;
        }
        pending_folders = next_pending;
    }

    let mut image_links_by_id: HashMap<String, Vec<BackupGalleryImageProjectLink>> =
        HashMap::new();
    for link in gallery_data.image_projects {
        image_links_by_id
            .entry(link.image_id.clone())
            .or_default()
            .push(link);
    }

    let filter_gallery_project = |pid: &Option<String>| -> Option<Option<String>> {
        match pid {
            None => Some(None),
            Some(id) if available_project_ids.contains(id) => Some(Some(id.clone())),
            Some(_) => None,
        }
    };

    for img in gallery_data.images {
        let existing_env: Option<String> = ctx
            .index
            .query_row(
                "SELECT environment_id FROM gallery_image_index WHERE image_id = ?1",
                params![&img.id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| format!("檢查圖片是否存在失敗：{}", e))?;
        if let Some(env_id) = existing_env {
            if env_id == active_env_id
                && let Some(links) = image_links_by_id.remove(&img.id)
            {
                for link in links {
                    let Some(lp) = filter_gallery_project(&link.project_id) else {
                        continue;
                    };
                    let lf = link.folder_id.as_ref().filter(|fid| match folder_scopes.get(*fid) {
                        Some((e, fp)) => e == active_env_id && *fp == lp,
                        None => false,
                    });
                    ctx.index
                        .execute(
                            "INSERT OR IGNORE INTO gallery_image_projects (image_id, project_key, project_id, folder_id, added_at)
                             VALUES (?1, ?2, ?3, ?4, ?5)",
                            params![&img.id, lp.as_deref().unwrap_or(""), lp, lf, link.added_at],
                        )
                        .map_err(|e| format!("補回圖片專案關聯失敗：{}", e))?;
                }
            }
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
        let raw_links = image_links_by_id.remove(&img.id).unwrap_or_default();
        let mut resolved_links: Vec<(Option<String>, Option<String>, i64)> = raw_links
            .into_iter()
            .filter_map(|l| {
                let lp = filter_gallery_project(&l.project_id)?;
                let lf = l
                    .folder_id
                    .as_ref()
                    .filter(|fid| match folder_scopes.get(*fid) {
                        Some((env_id, f_pid)) => env_id == active_env_id && *f_pid == lp,
                        None => false,
                    })
                    .cloned();
                Some((lp, lf, l.added_at))
            })
            .collect();
        if resolved_links.is_empty() {
            let lp = filter_gallery_project(&img.project_id).flatten();
            let lf = img
                .folder_id
                .as_ref()
                .filter(|fid| match folder_scopes.get(*fid) {
                    Some((env_id, f_pid)) => env_id == active_env_id && *f_pid == lp,
                    None => false,
                })
                .cloned();
            resolved_links.push((lp, lf, img.created_at));
        }
        let (target_pid, target_folder_id) =
            (resolved_links[0].0.clone(), resolved_links[0].1.clone());
        let owner_shard = shard_key(active_env_id, target_pid.as_deref());
        let (index, shard) = ctx.index_and_shard(&owner_shard)?;

        let insert_res = shard.execute(
            "INSERT INTO gallery_images (
               id, environment_id, project_id, file_path, thumb_path, prompt, negative_prompt, model_name,
               mode, size, steps, seed, guidance_scale, strength, background, loras_json,
               elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json, created_at, folder_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23)",
            params![
                &img.id,
                active_env_id,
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
                target_folder_id,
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

        let idx_res = (|| -> Result<(), String> {
            let tx = index
                .transaction()
                .map_err(|e| format!("開啟還原圖片主索引交易失敗：{}", e))?;
            tx.execute(
                "INSERT INTO gallery_image_index (image_id, owner_shard, environment_id)
                 VALUES (?1, ?2, ?3)",
                params![&img.id, &owner_shard, active_env_id],
            )
            .map_err(|e| format!("還原圖片主索引 {} 失敗：{}", img.id, e))?;
            for (lp, lf, added_at) in resolved_links {
                tx.execute(
                    "INSERT OR IGNORE INTO gallery_image_projects (image_id, project_key, project_id, folder_id, added_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![&img.id, lp.as_deref().unwrap_or(""), lp, lf, added_at],
                )
                .map_err(|e| format!("還原圖片專案關聯 {} 失敗：{}", img.id, e))?;
            }
            tx.commit()
                .map_err(|e| format!("提交還原圖片主索引交易失敗：{}", e))?;
            Ok(())
        })();
        if let Err(e) = idx_res {
            let _ = shard.execute("DELETE FROM gallery_images WHERE id = ?1", params![&img.id]);
            for f in written_files {
                let _ = fs::remove_file(f);
            }
            if created_ref_dir {
                let _ = fs::remove_dir_all(&ref_dir);
            }
            return Err(e);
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
            .run_ctx(|ctx| {
                ctx.index
                    .execute(
                        "INSERT INTO environments (id, name, sort_order, created_at, updated_at)
                         VALUES ('env_work', '工作', 1, 100, 100)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO projects (id, environment_id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at)
                         VALUES ('proj_pub', 'public', 'Public Project', 'be helpful', 0, '', '', 0, 100, 100),
                                ('proj_work', 'env_work', 'Work Project', 'secret', 1, '', '', 0, 101, 101)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO workspace_settings (key, value, updated_at) VALUES ('general_tab_prefs', '{}', 100)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO prompt_templates (id, name, description, content, created_at, updated_at)
                         VALUES ('tpl_1', 'Coder', 'code helper', 'Write Rust', 100, 100)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO project_repos (id, environment_id, project_id, display_name, storage_mode, local_path, remote_name, remote_url, remote_history_json, default_branch, created_at, updated_at)
                         VALUES ('repo_pub', 'public', 'proj_pub', 'pub-repo', 'linked', 'C:/tmp/pub', 'origin', 'https://example.com/pub.git', '[]', 'main', 100, 200),
                                ('repo_work', 'env_work', 'proj_work', 'work-repo', 'linked', 'C:/tmp/work', 'origin', 'https://example.com/work.git', '[]', 'main', 101, 201)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO chat_session_index (session_id, owner_shard, environment_id)
                         VALUES ('ses_pub', 'proj_pub', 'public'),
                                ('ses_gen', '_general', 'public'),
                                ('ses_work', 'proj_work', 'env_work')",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO chat_session_projects (session_id, project_key, project_id, added_at)
                         VALUES ('ses_pub', 'proj_pub', 'proj_pub', 100),
                                ('ses_gen', '', NULL, 101),
                                ('ses_work', 'proj_work', 'proj_work', 102)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO media_item_index (media_id, owner_shard, environment_id, kind)
                         VALUES ('med_1', 'proj_pub', 'public', 'speech'),
                                ('med_2', '_general', 'public', 'music')",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO media_item_projects (media_id, project_key, project_id, added_at)
                         VALUES ('med_1', 'proj_pub', 'proj_pub', 100),
                                ('med_2', '', NULL, 101)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO writing_work_index (work_id, owner_shard, environment_id)
                         VALUES ('wrk_1', 'proj_pub', 'public')",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO writing_work_projects (work_id, project_key, project_id, added_at)
                         VALUES ('wrk_1', 'proj_pub', 'proj_pub', 100)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO writing_chapter_index (chapter_id, work_id) VALUES ('ch_1', 'wrk_1')",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO writing_lore_index (lore_id, work_id) VALUES ('lore_1', 'wrk_1')",
                        [],
                    )
                    .unwrap();
                ctx.open_shard("proj_pub")
                    .unwrap()
                    .execute_batch(
                        "INSERT INTO chat_sessions (id, environment_id, project_id, title, system_prompt, model_name, pinned, created_at, updated_at)
                         VALUES ('ses_pub', 'public', 'proj_pub', 'Public Chat', '', 'qwen', 1, 100, 200);
                         INSERT INTO chat_messages (id, session_id, seq, role, content, is_error, exclude_from_context, timestamp)
                         VALUES ('m1', 'ses_pub', 0, 'user', 'Hello pub', 0, 0, 100);
                         INSERT INTO media_items (id, environment_id, kind, project_id, prompt, format, details_json, elapsed_ms, created_at)
                         VALUES ('med_1', 'public', 'speech', 'proj_pub', 'Say hi', 'wav', '{}', 500, 100);
                         INSERT INTO writing_works (id, environment_id, project_id, title, kind, summary, style_prompt, tags_json, status, pinned, created_at, updated_at, format)
                         VALUES ('wrk_1', 'public', 'proj_pub', 'My Novel', 'book', 'sum', '', '[]', 'draft', 0, 100, 200, 'game_script');
                         INSERT INTO writing_chapters (id, work_id, title, content, synopsis, status, seq, created_at, updated_at)
                         VALUES ('ch_1', 'wrk_1', 'Ch 1', 'Once upon a time', 'syn', 'draft', 0, 100, 200);
                         INSERT INTO writing_lore_entries (id, work_id, category, title, aliases, content, seq, created_at, updated_at)
                         VALUES ('lore_1', 'wrk_1', 'character', 'Alice', 'Ali', 'Hero', 0, 100, 200);",
                    )
                    .unwrap();
                ctx.open_shard("_general")
                    .unwrap()
                    .execute_batch(
                        "INSERT INTO chat_sessions (id, environment_id, project_id, title, system_prompt, model_name, pinned, created_at, updated_at)
                         VALUES ('ses_gen', 'public', NULL, 'General Chat', '', 'qwen', 0, 101, 201);
                         INSERT INTO chat_messages (id, session_id, seq, role, content, is_error, exclude_from_context, timestamp)
                         VALUES ('m2', 'ses_gen', 0, 'user', 'Hello gen', 0, 0, 101);
                         INSERT INTO media_items (id, environment_id, kind, project_id, prompt, format, details_json, elapsed_ms, created_at)
                         VALUES ('med_2', 'public', 'music', NULL, 'Lo-fi beat', 'mp3', '{}', 900, 101);",
                    )
                    .unwrap();
                ctx.open_shard("proj_work")
                    .unwrap()
                    .execute_batch(
                        "INSERT INTO chat_sessions (id, environment_id, project_id, title, system_prompt, model_name, pinned, created_at, updated_at)
                         VALUES ('ses_work', 'env_work', 'proj_work', 'Work Chat', '', 'qwen', 0, 102, 202);
                         INSERT INTO chat_messages (id, session_id, seq, role, content, is_error, exclude_from_context, timestamp)
                         VALUES ('m3', 'ses_work', 0, 'user', 'Hello work', 0, 0, 102);",
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO agent_folders (id, parent_id, name, sort_order, created_at, updated_at)
                         VALUES ('fld_root', NULL, 'Root', 0, 100, 100),
                                ('fld_child', 'fld_root', 'Child', 1, 101, 101)",
                        [],
                    )
                    .unwrap();
                ctx.index
                    .execute(
                        "INSERT INTO agent_conversations (
                           id, source, source_id, title, preview, workspace_paths_json, parent_source_id,
                           message_count, source_step_count, source_size, started_at, last_activity_at,
                           imported_at, messages_json, handoff_summary, repo_id, linked_at,
                           continued_session_id, folder_id
                         ) VALUES (
                           'ag_1', 'claude', 'src-1', 'Ext Pub', 'prev', '[]', '', 2, 2, 128, 100, 200, 300,
                           '[{\"role\":\"user\",\"content\":\"hi\"}]', 'summary', 'repo_pub', 400, 'ses_pub', 'fld_child'
                         ), (
                           'ag_2', 'antigravity', 'src-2', 'Ext Work Link', 'prev2', '[]', '', 1, 1, 64, 101, 201, 301,
                           '[]', '', 'repo_work', 401, 'ses_work', 'fld_root'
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
            .run_ctx(move |ctx| {
                ctx.index
                    .execute_batch(
                        "INSERT INTO gallery_folder_index (folder_id, owner_shard, environment_id, project_id)
                         VALUES ('imgfld_1', 'proj_pub', 'public', 'proj_pub'),
                                ('imgfld_2', 'proj_pub', 'public', 'proj_pub');
                         INSERT INTO gallery_image_index (image_id, owner_shard, environment_id)
                         VALUES ('img_1', 'proj_pub', 'public');
                         INSERT INTO gallery_image_projects (image_id, project_key, project_id, folder_id, added_at)
                         VALUES ('img_1', 'proj_pub', 'proj_pub', 'imgfld_2', 100);",
                    )
                    .unwrap();
                let shard = ctx.open_shard("proj_pub").unwrap();
                shard
                    .execute_batch(
                        "INSERT INTO gallery_folders (id, environment_id, project_id, parent_id, name, sort_order, created_at, updated_at)
                         VALUES ('imgfld_1', 'public', 'proj_pub', NULL, '角色', 0, 10, 10),
                                ('imgfld_2', 'public', 'proj_pub', 'imgfld_1', '草稿', 0, 11, 11);",
                    )
                    .unwrap();
                shard
                    .execute(
                        "INSERT INTO gallery_images (
                           id, environment_id, project_id, file_path, thumb_path, prompt, negative_prompt, model_name,
                           mode, size, steps, seed, guidance_scale, strength, background, loras_json,
                           elapsed_ms, favorite, source_ref_thumb, refs_json, tags_json, created_at, folder_id
                         ) VALUES (
                           'img_1', 'public', 'proj_pub', ?1, ?2, 'a cat', '', 'flux', 'generate', '512x512', 8, 42,
                           1.0, 1.0, 'auto', NULL, 1200, 1, NULL, ?3, '[\"cat\"]', 100, 'imgfld_2'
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

        let backup_file = src.dir.join("pub.gufobak");
        let export_res = export_backup(
            &src.chat,
            &src.gallery,
            backup_file.clone(),
            BackupExportOptions::default(),
            "public".to_string(),
            "公開".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(export_res.manifest.environment_name.as_deref(), Some("公開"));
        // 僅含 public 環境資料，不包含 env_work 的 proj_work/ses_work/repo_work
        assert_eq!(export_res.manifest.counts.projects, 1);
        assert_eq!(export_res.manifest.counts.chat_sessions, 2);
        assert_eq!(export_res.manifest.counts.gallery_images, 1);
        assert_eq!(export_res.manifest.counts.media_items, 2);
        assert_eq!(export_res.manifest.counts.writing_works, 1);
        assert_eq!(export_res.manifest.counts.project_repos, 1);
        assert_eq!(export_res.manifest.counts.prompt_templates, 1);
        assert_eq!(export_res.manifest.counts.agent_folders, 2);
        assert_eq!(export_res.manifest.counts.agent_conversations, 2);
        assert!(export_res.warnings.is_empty());

        let r1 = restore_backup(
            &dst.chat,
            &dst.gallery,
            backup_file.clone(),
            BackupRestoreOptions::default(),
            "public".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(r1.projects_imported, 1);
        assert_eq!(r1.chat_sessions_imported, 2);
        assert_eq!(r1.gallery_images_imported, 1);
        assert_eq!(r1.media_items_imported, 2);
        assert_eq!(r1.writing_works_imported, 1);
        assert_eq!(r1.project_repos_imported, 1);
        assert_eq!(r1.prompt_templates_imported, 1);
        assert_eq!(r1.agent_folders_imported, 2);
        assert_eq!(r1.agent_conversations_imported, 2);
        assert!(dst.chat.audio_dir().join("med_1.wav").is_file());
        assert!(dst.chat.audio_dir().join("med_2.mp3").is_file());
        assert!(dst.img_dir.join("gufo-sample.png").is_file());
        assert!(dst.img_dir.join(".thumbs").join("img_1.jpg").is_file());
        assert!(dst.img_dir.join(".refs").join("img_1").join("ref-0.png").is_file());
        assert!(dst.img_dir.join(".refs").join("img_1").join("mask-0.png").is_file());

        // 畫廊巢狀資料夾與圖片 folder_id 必須完整還原
        let restored_folders = dst
            .gallery
            .list_folders("public".into(), Some("proj_pub".into()))
            .await
            .unwrap();
        assert_eq!(restored_folders.len(), 2);
        let child_folder = restored_folders.iter().find(|f| f.id == "imgfld_2").unwrap();
        assert_eq!(child_folder.parent_id.as_deref(), Some("imgfld_1"));
        let restored_images = dst
            .gallery
            .list_items(
                "public".into(),
                Some("proj_pub".into()),
                None,
                None,
                None,
                None,
                None,
                Some("imgfld_2".into()),
                Some(false),
                None,
                None,
            )
            .await
            .unwrap();
        assert_eq!(restored_images.len(), 1);
        assert_eq!(restored_images[0].id, "img_1");

        // 作品格式必須隨備份保留
        let restored_work = dst.chat.get_writing_work("wrk_1".into()).await.unwrap().work;
        assert_eq!(
            restored_work.format,
            crate::writing_store::WritingWorkFormat::GameScript
        );

        // 跨環境外部對話連結必須被遮蔽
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

        // 第二次重複還原必須完全冪等
        let r2 = restore_backup(
            &dst.chat,
            &dst.gallery,
            backup_file,
            BackupRestoreOptions::default(),
            "public".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(r2.projects_imported, 0);
        assert_eq!(r2.projects_skipped, 1);
        assert_eq!(r2.chat_sessions_imported, 0);
        assert_eq!(r2.chat_sessions_skipped, 2);
        assert_eq!(r2.gallery_images_imported, 0);
        assert_eq!(r2.gallery_images_skipped, 1);
        assert_eq!(r2.agent_conversations_imported, 0);
        assert_eq!(r2.agent_conversations_skipped, 2);
    }

    #[tokio::test]
    async fn test_backup_shared_lore_without_works_roundtrip() {
        let src = TempEnv::new("shared-lore-src");
        let dst = TempEnv::new("shared-lore-dst");
        src.chat
            .run_ctx(|ctx| {
                ctx.index
                    .execute_batch(
                        "INSERT INTO projects (id, environment_id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at)
                         VALUES ('p_kept', 'public', '三國', '', 0, '', '', 0, 1, 1),
                                ('p_other', 'public', '不備份', '', 0, '', '', 0, 1, 1);
                         INSERT INTO writing_shared_lore_index (lore_id, owner_shard, environment_id)
                         VALUES ('sl_1', 'p_kept', 'public'),
                                ('sl_2', 'p_other', 'public'),
                                ('sl_3', '_general', 'public');",
                    )
                    .map_err(|e| e.to_string())?;
                ctx.open_shard("p_kept")?
                    .execute_batch(
                        "INSERT INTO writing_shared_lore_entries (id, environment_id, project_id, category, title, aliases, content, seq, created_at, updated_at)
                         VALUES ('sl_1', 'public', 'p_kept', 'character', '曹操', '孟德', '魏王', 0, 10, 20);",
                    )
                    .map_err(|e| e.to_string())?;
                ctx.open_shard("p_other")?
                    .execute_batch(
                        "INSERT INTO writing_shared_lore_entries (id, environment_id, project_id, category, title, aliases, content, seq, created_at, updated_at)
                         VALUES ('sl_2', 'public', 'p_other', 'character', '不應匯出', '', '', 0, 10, 20);",
                    )
                    .map_err(|e| e.to_string())?;
                ctx.open_shard("_general")?
                    .execute_batch(
                        "INSERT INTO writing_shared_lore_entries (id, environment_id, project_id, category, title, aliases, content, seq, created_at, updated_at)
                         VALUES ('sl_3', 'public', NULL, 'note', '一般不應匯出', '', '', 0, 10, 20);",
                    )
                    .map_err(|e| e.to_string())
            })
            .await
            .unwrap();

        let file = src.dir.join("shared.gufobak");
        let exported = export_backup(
            &src.chat,
            &src.gallery,
            file.clone(),
            BackupExportOptions {
                include_general: false,
                project_ids: Some(vec!["p_kept".into()]),
                include_agent_history: false,
                include_prompt_templates: false,
                ..Default::default()
            },
            "public".to_string(),
            "公開".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(exported.manifest.counts.writing_works, 0);
        assert_eq!(exported.manifest.counts.writing_shared_lore, 1);

        for (imported, skipped) in [(1, 0), (0, 1)] {
            let res = restore_backup(
                &dst.chat,
                &dst.gallery,
                file.clone(),
                BackupRestoreOptions::default(),
                "public".to_string(),
            )
            .await
            .unwrap();
            assert_eq!(res.writing_shared_lore_imported, imported);
            assert_eq!(res.writing_shared_lore_skipped, skipped);
        }
        let restored = dst
            .chat
            .list_writing_shared_lore("public".into(), Some("p_kept".into()))
            .await
            .unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(
            (restored[0].title.as_str(), restored[0].aliases.as_str(), restored[0].content.as_str()),
            ("曹操", "孟德", "魏王")
        );
        assert_eq!(restored[0].updated_at, 20);
    }

    #[test]
    fn test_old_backup_without_shared_lore_is_readable() {
        // 加入共用設定集之前建立的備份沒有這些欄位
        let mut counts = serde_json::to_value(BackupCounts::default()).unwrap();
        counts.as_object_mut().unwrap().remove("writingSharedLore").unwrap();
        let counts: BackupCounts = serde_json::from_value(counts).unwrap();
        assert_eq!(counts.writing_shared_lore, 0);
        let data: BackupWorkspaceData = serde_json::from_str("{}").unwrap();
        assert!(data.writing_shared_lore.is_empty());
    }

    #[test]
    fn test_backup_writing_work_without_format_reads_as_prose() {
        // 加入作品格式之前建立的備份沒有 format 欄位
        let row: BackupWritingWorkRow = serde_json::from_value(serde_json::json!({
            "id": "w1",
            "projectId": null,
            "title": "舊備份作品",
            "kind": "book",
            "summary": "",
            "stylePrompt": "",
            "tagsJson": "[]",
            "status": "draft",
            "pinned": false,
            "createdAt": 1,
            "updatedAt": 2
        }))
        .unwrap();
        assert_eq!(row.format, "prose");
    }

    #[tokio::test]
    async fn test_backup_environment_isolation_and_cross_env_restore() {
        let src = TempEnv::new("env-iso-src");
        let dst = TempEnv::new("env-iso-dst");
        seed_sample_data(&src).await;

        let work_file = src.dir.join("work.gufobak");
        let res = export_backup(
            &src.chat,
            &src.gallery,
            work_file.clone(),
            BackupExportOptions {
                include_prompt_templates: false,
                include_agent_history: false,
                ..Default::default()
            },
            "env_work".to_string(),
            "工作".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(res.manifest.counts.projects, 1);
        assert_eq!(res.manifest.counts.chat_sessions, 1);
        assert_eq!(res.manifest.counts.project_repos, 1);
        assert_eq!(res.manifest.counts.gallery_images, 0);

        let inspected = inspect_backup(work_file.clone()).await.unwrap();
        assert_eq!(inspected.manifest.environment_name.as_deref(), Some("工作"));

        dst.chat
            .run_db(|conn| {
                conn.execute(
                    "INSERT INTO environments (id, name, sort_order, created_at, updated_at)
                     VALUES ('env_target', '目標環境', 1, 100, 100)",
                    [],
                )
                .unwrap();
                Ok(())
            })
            .await
            .unwrap();
        restore_backup(
            &dst.chat,
            &dst.gallery,
            work_file,
            BackupRestoreOptions {
                include_projects: true,
                include_agent_history: false,
            },
            "env_target".to_string(),
        )
        .await
        .unwrap();

        dst.chat
            .run_db(|conn| {
                let env_id: String = conn
                    .query_row(
                        "SELECT environment_id FROM projects WHERE id = 'proj_work'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(env_id, "env_target");
                Ok(())
            })
            .await
            .unwrap();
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
                environment_name: Some("公開".to_string()),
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
                folders: Vec::new(),
                image_projects: Vec::new(),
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
                    folder_id: None,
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
            "public".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(res.gallery_images_imported, 0);
        assert!(!res.warnings.is_empty());
        assert!(!outside_marker.exists());
    }

    #[tokio::test]
    async fn test_backup_roundtrip_preserves_multi_project_memberships() {
        let src = TempEnv::new("shared-src");
        let dst = TempEnv::new("shared-dst");
        let p1 = src
            .chat
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "專案一".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;
        let p2 = src
            .chat
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "專案二".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap()
            .id;

        let ses = src
            .chat
            .create_session("public".into(), Some(p1.clone()), Some("共享對話".into()), None, None)
            .await
            .unwrap();
        src.chat
            .set_session_projects(ses.id.clone(), vec![Some(p1.clone()), Some(p2.clone())])
            .await
            .unwrap();

        let backup_file = src.dir.join("shared.gufobak");
        let export_res = export_backup(
            &src.chat,
            &src.gallery,
            backup_file.clone(),
            BackupExportOptions::default(),
            "public".to_string(),
            "公開".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(export_res.manifest.counts.chat_sessions, 1);

        let restore_res = restore_backup(
            &dst.chat,
            &dst.gallery,
            backup_file,
            BackupRestoreOptions::default(),
            "public".to_string(),
        )
        .await
        .unwrap();
        assert_eq!(restore_res.chat_sessions_imported, 1);
        assert_eq!(dst.chat.list_sessions("public".into(), Some(p1), None).await.unwrap().len(), 1);
        assert_eq!(dst.chat.list_sessions("public".into(), Some(p2), None).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn test_backup_roundtrip_preserves_session_kind_and_repo_id_with_missing_repo_fallback() {
        let src = TempEnv::new("code-ses-src");
        let dst_with_repo = TempEnv::new("code-ses-dst-repo");
        let dst_without_repo = TempEnv::new("code-ses-dst-norepo");

        src.chat
            .run_db(|conn| {
                conn.execute_batch(
                    "INSERT INTO projects (id, environment_id, name, instructions, incognito_default, workspace_path, tab_prefs_json, is_private, created_at, updated_at)
                     VALUES ('p_code', 'public', '程式專案', '', 0, '', '', 0, 10, 10);
                     INSERT INTO project_repos (id, environment_id, project_id, display_name, storage_mode, local_path, remote_name, remote_url, remote_history_json, default_branch, created_at, updated_at)
                     VALUES ('repo_code', 'public', 'p_code', 'demo', 'linked', 'D:/Code/Demo', 'origin', '', '[]', 'main', 10, 10);",
                )
                .map_err(|e| e.to_string())
            })
            .await
            .unwrap();

        let code_ses = src
            .chat
            .create_session_with_meta(
                "public".into(),
                Some("p_code".into()),
                Some("Code Agent 對話".into()),
                None,
                None,
                Some("code".into()),
                Some("repo_code".into()),
            )
            .await
            .unwrap();

        let backup_file = src.dir.join("code_ses.gufobak");
        export_backup(
            &src.chat,
            &src.gallery,
            backup_file.clone(),
            BackupExportOptions::default(),
            "public".to_string(),
            "公開".to_string(),
        )
        .await
        .unwrap();

        // 還原包含 repo 時，session_kind 與 repo_id 均完整保留
        restore_backup(
            &dst_with_repo.chat,
            &dst_with_repo.gallery,
            backup_file.clone(),
            BackupRestoreOptions::default(),
            "public".to_string(),
        )
        .await
        .unwrap();
        let detail = dst_with_repo
            .chat
            .get_session(code_ses.id.clone())
            .await
            .unwrap();
        assert_eq!(detail.session_kind, "code");
        assert_eq!(detail.repo_id.as_deref(), Some("repo_code"));

        // 還原缺少 repo 時，session_kind 保留為 code，repo_id 回退為 None
        let backup_no_repo = src.dir.join("code_ses_norepo.gufobak");
        export_backup(
            &src.chat,
            &src.gallery,
            backup_no_repo.clone(),
            BackupExportOptions {
                include_repos: false,
                ..Default::default()
            },
            "public".to_string(),
            "公開".to_string(),
        )
        .await
        .unwrap();
        restore_backup(
            &dst_without_repo.chat,
            &dst_without_repo.gallery,
            backup_no_repo,
            BackupRestoreOptions::default(),
            "public".to_string(),
        )
        .await
        .unwrap();
        let detail_no_repo = dst_without_repo
            .chat
            .get_session(code_ses.id)
            .await
            .unwrap();
        assert_eq!(detail_no_repo.session_kind, "code");
        assert_eq!(detail_no_repo.repo_id, None);
    }

    #[tokio::test]
    async fn test_backup_upgrades_v1_shard_and_roundtrips_compaction() {
        let src = TempEnv::new("compaction-src");
        let dst = TempEnv::new("compaction-dst");
        let proj = src
            .chat
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "壓縮".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        let ses = src
            .chat
            .create_session("public".into(), Some(proj.id.clone()), Some("長對話".into()), None, None)
            .await
            .unwrap();
        let message = |compaction: Option<serde_json::Value>| -> crate::chat_store::StoredChatMessage {
            serde_json::from_value(serde_json::json!({
                "id": "m1",
                "role": "user",
                "content": "原有訊息",
                "timestamp": 1000,
                "compaction": compaction
            }))
            .unwrap()
        };
        src.chat
            .save_messages(ses.id.clone(), vec![message(None)], None, None)
            .await
            .unwrap();

        // 改成舊版分片的樣子
        let pid = proj.id.clone();
        let shard_db = src
            .chat
            .run_ctx(move |ctx| Ok(ctx.shard_db_path(&pid)))
            .await
            .unwrap();
        rusqlite::Connection::open(&shard_db)
            .unwrap()
            .execute_batch(
                "ALTER TABLE chat_messages DROP COLUMN compaction_json; PRAGMA user_version = 1;",
            )
            .unwrap();

        // 重新啟動後不先讀取對話，直接匯出備份
        let chat = ChatStore::with_db_path(src.dir.join("chat.db"));
        let export = |name: &'static str| {
            export_backup(
                &chat,
                &src.gallery,
                src.dir.join(name),
                BackupExportOptions::default(),
                "public".to_string(),
                "公開".to_string(),
            )
        };
        assert!(export("v1.gufobak").await.unwrap().warnings.is_empty());

        let summary = serde_json::json!({"summary": "先前摘要"});
        chat.save_messages(ses.id.clone(), vec![message(Some(summary.clone()))], None, None)
            .await
            .unwrap();
        let copied = chat.copy_session(ses.id.clone(), None).await.unwrap();
        assert_eq!(
            chat.get_session(copied.id).await.unwrap().messages[0].compaction,
            Some(summary.clone())
        );

        export("v2.gufobak").await.unwrap();
        restore_backup(
            &dst.chat,
            &dst.gallery,
            src.dir.join("v2.gufobak"),
            BackupRestoreOptions::default(),
            "public".to_string(),
        )
        .await
        .unwrap();
        let restored = dst.chat.get_session(ses.id).await.unwrap();
        assert_eq!(restored.messages[0].content, "原有訊息");
        assert_eq!(restored.messages[0].compaction, Some(summary));
    }

    #[tokio::test]
    async fn test_backup_chat_media_external_roundtrip_and_legacy_inline_restore() {
        let src = TempEnv::new("chat-media-src");
        let dst = TempEnv::new("chat-media-dst");
        let png_bytes = minimal_png();
        let data_url = format!(
            "data:image/png;base64,{}",
            crate::image_gallery::encode_base64(&png_bytes)
        );

        let proj = src
            .chat
            .create_project(
                "public".into(),
                crate::projects::ProjectInput {
                    name: "媒體測試".into(),
                    instructions: String::new(),
                    incognito_default: false,
                    workspace_path: String::new(),
                    tab_prefs: None,
                },
            )
            .await
            .unwrap();
        let ses = src
            .chat
            .create_session("public".into(), Some(proj.id.clone()), Some("含圖對話".into()), None, None)
            .await
            .unwrap();
        let msg: crate::chat_store::StoredChatMessage = serde_json::from_value(serde_json::json!({
            "id": "msg_img_1",
            "role": "user",
            "content": "看看這張圖",
            "images": [{ "url": data_url, "name": "shot.png" }],
            "timestamp": 1000
        }))
        .unwrap();
        src.chat
            .save_messages(ses.id.clone(), vec![msg], None, None)
            .await
            .unwrap();

        let backup_file = src.dir.join("with_media.gufobak");
        let exp = export_backup(
            &src.chat,
            &src.gallery,
            backup_file.clone(),
            BackupExportOptions::default(),
            "public".to_string(),
            "公開".to_string(),
        )
        .await
        .unwrap();
        assert!(exp.warnings.is_empty());

        // 確認 ZIP 內含 assets/chat-media/<session_id>/<hash>.png
        {
            let mut archive = open_zip_archive(&backup_file).unwrap();
            let prefix = format!("assets/chat-media/{}/", ses.id);
            let has_asset = (0..archive.len()).any(|i| {
                archive
                    .by_index(i)
                    .map(|f| f.name().starts_with(&prefix) && f.name().ends_with(".png"))
                    .unwrap_or(false)
            });
            assert!(has_asset);
        }

        restore_backup(
            &dst.chat,
            &dst.gallery,
            backup_file,
            BackupRestoreOptions::default(),
            "public".to_string(),
        )
        .await
        .unwrap();

        let restored = dst.chat.get_session(ses.id.clone()).await.unwrap();
        assert_eq!(
            restored.messages[0].images.as_ref().unwrap()[0]["url"]
                .as_str()
                .unwrap(),
            data_url
        );
        // 目標分片 SQLite 內不應殘留 Base64，改為 mediaFile
        let proj_id = proj.id;
        dst.chat
            .run_ctx(move |ctx| {
                let raw: String = ctx
                    .open_shard(&proj_id)
                    .unwrap()
                    .query_row(
                        "SELECT images_json FROM chat_messages WHERE id = 'msg_img_1'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert!(!raw.contains("data:image/"));
                assert!(raw.contains("mediaFile"));
                Ok(())
            })
            .await
            .unwrap();

        // 舊版備份若含內嵌 data:image/png;base64,...，還原時應自動外部化
        let legacy_zip = src.dir.join("legacy_inline.gufobak");
        {
            let file = File::create(&legacy_zip).unwrap();
            let mut zip = ZipWriter::new(BufWriter::new(file));
            let manifest = BackupManifest {
                format_version: BACKUP_FORMAT_VERSION,
                created_at: 100,
                environment_name: Some("公開".to_string()),
                includes: BackupIncludes {
                    projects: true,
                    general: true,
                    chat: true,
                    ..Default::default()
                },
                counts: BackupCounts {
                    chat_sessions: 1,
                    chat_messages: 1,
                    ..Default::default()
                },
                projects: Vec::new(),
            };
            let legacy_ws = BackupWorkspaceData {
                chat_sessions: vec![BackupChatSessionRow {
                    id: "ses_legacy_inline".into(),
                    project_id: None,
                    title: "舊版內嵌圖".into(),
                    system_prompt: String::new(),
                    model_name: String::new(),
                    pinned: false,
                    session_kind: "chat".into(),
                    repo_id: None,
                    created_at: 100,
                    updated_at: 200,
                }],
                chat_messages: vec![BackupChatMessageRow {
                    id: "m_legacy_inline".into(),
                    session_id: "ses_legacy_inline".into(),
                    seq: 0,
                    role: "user".into(),
                    content: "old".into(),
                    reasoning: None,
                    reasoning_duration_ms: None,
                    images_json: Some(
                        serde_json::json!([{ "url": data_url, "name": "old.png" }]).to_string(),
                    ),
                    attachments_json: None,
                    metrics_json: None,
                    rag_meta_json: None,
                    web_meta_json: None,
                    tool_traces_json: None,
                    is_error: false,
                    compaction_json: None,
                    exclude_from_context: false,
                    timestamp: 100,
                }],
                ..Default::default()
            };
            write_json_to_zip(&mut zip, MANIFEST_ENTRY, &manifest).unwrap();
            write_json_to_zip(&mut zip, WORKSPACE_ENTRY, &legacy_ws).unwrap();
            zip.finish().unwrap();
        }

        let dst2 = TempEnv::new("chat-media-legacy-dst");
        restore_backup(
            &dst2.chat,
            &dst2.gallery,
            legacy_zip,
            BackupRestoreOptions::default(),
            "public".to_string(),
        )
        .await
        .unwrap();
        let detail = dst2
            .chat
            .get_session("ses_legacy_inline".into())
            .await
            .unwrap();
        assert_eq!(
            detail.messages[0].images.as_ref().unwrap()[0]["url"]
                .as_str()
                .unwrap(),
            data_url
        );
        dst2.chat
            .run_ctx(|ctx| {
                let raw: String = ctx
                    .open_shard("_general")
                    .unwrap()
                    .query_row(
                        "SELECT images_json FROM chat_messages WHERE id = 'm_legacy_inline'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert!(!raw.contains("data:image/"));
                assert!(raw.contains("mediaFile"));
                Ok(())
            })
            .await
            .unwrap();
    }
}
