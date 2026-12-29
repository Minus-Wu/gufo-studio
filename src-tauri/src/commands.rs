use crate::agent_import::{
    AgentContinueResult, AgentConversationDetail, AgentConversationSummary, AgentFolder,
    AgentImportResult, AgentImportScan, AgentLinkTarget, default_agent_source_dir_for,
    normalize_agent_source,
};
use crate::backup::{
    BackupExportOptions, BackupExportResult, BackupInspectResult, BackupRestoreOptions,
    BackupRestoreResult, export_backup, inspect_backup, restore_backup, validate_export_options,
};
use crate::chat_store::{
    ChatSessionDetail, ChatSessionSummary, PromptTemplateRecord, StoredChatMessage,
    format_session_json, format_session_markdown, sanitize_export_filename,
};
use crate::code_checkpoints::{
    CodeCheckpointRestorePreview, CodeCheckpointRestoreResult, CodeCheckpointSummary,
};
use crate::code_diagnostics::{CodeCheckerOption, CodeDiagnostic, CodeDiagnosticsReport};
use crate::code_pty::{PtySessionSummary, TerminalShellProfile};
use crate::code_terminal::{CodeTaskOutputPage, CodeTaskSummary};
use crate::code_workspace::{
    CodeCommandResult, CodeEditPreview, CodeGitInfo, CodeListFilesResult, CodeReadFileResult,
    CodeReadImageResult, CodeSearchResult, CodeWriteImageResult, CodeWriteResult,
};
use crate::config_file::{self, ConfigFileIssue};
use crate::engine_role::EngineRole;
use crate::gufo_manager::{
    ConfigResetResult, EngineStatus, GufoBinaryInfo, GufoManager, GufoServerConfig, ImageRecovery,
    InferenceMetrics, RecoveryReason, ServerStateEnum, ServerStatus,
};
use crate::hardware_monitor::{
    ClearCacheResult, DiskCacheStats, EndpointTestResult, HardwareTelemetrySnapshot,
    ImageMemoryCheck, clear_cache_directory, compute_dir_stats,
};
use crate::image_gallery::{
    GalleryFolder, GalleryFolderCounts, GalleryReferenceImage, ImageGalleryItem,
    ImageGallerySettings, ImageMetadataPayload, ParsedImageBundle, SaveGalleryImageRequest,
    build_bundle_bytes, extract_png_metadata, inject_png_metadata, parse_bundle_bytes,
    strip_png_metadata,
};
use crate::mcp_client::{McpConfig, McpServerStatus, McpToolCallResult, McpToolInfo};
use crate::environment_lock::{PUBLIC_ENVIRONMENT_ID, PUBLIC_ENVIRONMENT_NAME};
use crate::environments::{EnvironmentState, EnvironmentSummary};
use crate::media_store::{MediaItem, MediaKind, parse_media_upload};
use crate::model_hub::{ExtensionListResult, HubAction, ModelListResult};
use crate::project_repos::{
    GitBranchListResult, GitRemoteSyncResult, ProjectRepo, RepoRemovalCheck, RepoStorageMode,
};
use crate::projects::{Project, ProjectInput, ProjectOverview, ProjectTabPrefs, RecentItems};
use crate::rag::{
    CodeIndexStatus, CodeIndexSyncResult, EmbeddingTestResult, KnowledgeBaseDetail,
    KnowledgeBaseSummary, RagChunkPreview, RagConfig, RagImportResult, RagReindexResult,
    RagSearchResponse, RerankDocumentsResult, RerankTestResult,
};
use crate::rag_presets::{StarterKbInstallResult, StarterKbPresetInfo};
use crate::safetensors_inspect::{
    ImageModelInspectResult, ScannedImageModel, ScannedLoraFile,
};
use crate::web_search::{LlmRewriteContext, WebSearchConfig, WebSearchResponse};
use crate::writing_shared_lore::{WritingSharedLoreEntry, WritingSharedLoreInput};
use crate::writing_store::{
    WritingChapter, WritingChapterInput, WritingChapterUpdateInput, WritingFullWorkInput,
    WritingImportedFile, WritingLoreEntry, WritingLoreInput, WritingLoreUpdateInput,
    WritingSearchHit, WritingWorkDetail, WritingWorkInput, WritingWorkSummary,
    WritingWorkUpdateInput, sanitize_writing_filename,
};
use crate::AppState;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, State};

const ENV_ACCESS_DENIED_ERR: &str = "目前環境無法存取此項目";

async fn ensure_project_accessible(
    state: &AppState,
    project_id: Option<&str>,
) -> Result<(), String> {
    let Some(pid) = project_id else {
        return Ok(());
    };
    let active_env = state.environments.active_environment_id();
    if let Some(proj_env) = state.chat.get_project_environment_id(pid.to_string()).await?
        && proj_env != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_session_accessible(state: &AppState, session_id: &str) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state
        .chat
        .get_session_environment_id(session_id.to_string())
        .await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_media_accessible(state: &AppState, id: &str) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state.chat.get_media_environment_id(id.to_string()).await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_media_list_accessible(state: &AppState, ids: &[String]) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if !state
        .chat
        .all_media_in_environment(ids.to_vec(), active_env)
        .await?
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_image_accessible(state: &AppState, id: &str) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state.gallery.get_item_environment_id(id.to_string()).await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_images_accessible(state: &AppState, ids: &[String]) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if !state
        .gallery
        .all_items_in_environment(ids.to_vec(), active_env)
        .await?
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_gallery_folder_accessible(state: &AppState, id: &str) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state
        .gallery
        .get_folder_environment_id(id.to_string())
        .await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_repo_accessible(state: &AppState, repo_id: &str) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state
        .chat
        .get_repo_environment_id(repo_id.to_string())
        .await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_writing_work_accessible(state: &AppState, work_id: &str) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state
        .chat
        .get_writing_work_environment_id(work_id.to_string())
        .await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_writing_chapter_accessible(
    state: &AppState,
    chapter_id: &str,
) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state
        .chat
        .get_writing_chapter_environment_id(chapter_id.to_string())
        .await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_writing_lore_accessible(state: &AppState, lore_id: &str) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state
        .chat
        .get_writing_lore_environment_id(lore_id.to_string())
        .await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

async fn ensure_writing_shared_lore_accessible(
    state: &AppState,
    lore_id: &str,
) -> Result<(), String> {
    let active_env = state.environments.active_environment_id();
    if let Some(env_id) = state
        .chat
        .get_writing_shared_lore_environment_id(lore_id.to_string())
        .await?
        && env_id != active_env
    {
        return Err(ENV_ACCESS_DENIED_ERR.to_string());
    }
    Ok(())
}

// ── 多環境與獨立密碼鎖指令 ──

async fn build_environment_state(state: &AppState) -> Result<EnvironmentState, String> {
    let rows = state.chat.list_environments().await?;
    let environments = rows
        .into_iter()
        .map(|(row, project_count)| {
            let is_default = row.id == PUBLIC_ENVIRONMENT_ID;
            let has_password = !is_default && state.environments.has_password(&row.id);
            EnvironmentSummary {
                id: row.id,
                name: row.name,
                is_default,
                has_password,
                project_count,
                created_at: row.created_at,
                updated_at: row.updated_at,
            }
        })
        .collect();
    Ok(EnvironmentState {
        active_environment_id: state.environments.active_environment_id(),
        environments,
        auto_lock_minutes: state.environments.auto_lock_minutes(),
        lock_on_minimize: state.environments.lock_on_minimize(),
        covered: state.environments.is_covered(),
    })
}

async fn stop_environment_terminals(state: &AppState, env_id: &str) {
    if let Ok(paths) = state
        .chat
        .list_environment_managed_repo_paths(env_id.to_string())
        .await
    {
        for path in paths {
            state.terminal.stop_tasks_for_workspace(&path).await;
        }
    }
}

#[tauri::command]
pub async fn environment_state(state: State<'_, AppState>) -> Result<EnvironmentState, String> {
    build_environment_state(&state).await
}

#[tauri::command]
pub async fn environment_create(
    state: State<'_, AppState>,
    name: String,
    password: Option<String>,
) -> Result<EnvironmentState, String> {
    let row = state.chat.create_environment(name).await?;
    if let Some(pw) = password.as_deref()
        && !pw.trim().is_empty()
        && let Err(err) = state.environments.set_password(&row.id, pw)
    {
        let _ = state.chat.delete_environment(row.id, true).await;
        return Err(err);
    }
    build_environment_state(&state).await
}

#[tauri::command]
pub async fn environment_update(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<EnvironmentState, String> {
    if state.environments.has_password(&id) && state.environments.active_environment_id() != id {
        return Err("請先切換並解鎖此環境後再修改名稱".to_string());
    }
    state.chat.rename_environment(id, name).await?;
    build_environment_state(&state).await
}

#[tauri::command]
pub async fn environment_set_password(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    password: String,
) -> Result<EnvironmentState, String> {
    if !state.chat.environment_exists(id.clone()).await? {
        return Err("找不到指定的環境".to_string());
    }
    state.environments.set_password(&id, &password)?;
    crate::window_privacy::sync_window_preview_privacy(&app);
    build_environment_state(&state).await
}

#[tauri::command]
pub async fn environment_change_password(
    state: State<'_, AppState>,
    id: String,
    old_password: String,
    new_password: String,
) -> Result<EnvironmentState, String> {
    state
        .environments
        .change_password(&id, &old_password, &new_password)?;
    build_environment_state(&state).await
}

#[tauri::command]
pub async fn environment_remove_password(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    password: String,
) -> Result<EnvironmentState, String> {
    state.environments.remove_password(&id, &password)?;
    crate::window_privacy::sync_window_preview_privacy(&app);
    build_environment_state(&state).await
}

#[tauri::command]
pub async fn environment_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    delete_contents: bool,
    password: Option<String>,
) -> Result<EnvironmentState, String> {
    if id == PUBLIC_ENVIRONMENT_ID {
        return Err(format!("預設「{}」環境不可刪除", PUBLIC_ENVIRONMENT_NAME));
    }
    if state.environments.has_password(&id) {
        state
            .environments
            .verify_password_for(&id, password.unwrap_or_default().as_str())?;
    }
    if delete_contents {
        if let Ok(paths) = state
            .chat
            .list_environment_managed_repo_paths(id.clone())
            .await
        {
            for path in paths {
                state.terminal.stop_tasks_for_workspace(&path).await;
                let _ = state.rag.clear_code_index(&path).await;
            }
        }
        state.gallery.delete_environment_images(id.clone(), true).await?;
    } else {
        stop_environment_terminals(&state, &id).await;
        state
            .gallery
            .move_environment_images_to_public(id.clone())
            .await?;
    }
    let _ = state.chat.delete_environment(id.clone(), delete_contents).await?;
    let _ = state.environments.remove_lock_entry_force(&id);
    if state.environments.active_environment_id() == id {
        state.environments.close_to_public();
        let _ = app.emit("environment-locked", "deleted");
    }
    crate::window_privacy::sync_window_preview_privacy(&app);
    build_environment_state(&state).await
}

#[tauri::command]
pub async fn environment_close_current(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<EnvironmentState, String> {
    let prev = state.environments.close_to_public();
    if prev != PUBLIC_ENVIRONMENT_ID {
        stop_environment_terminals(&state, &prev).await;
    }
    let _ = app.emit("environment-locked", "manual");
    crate::window_privacy::sync_window_preview_privacy(&app);
    build_environment_state(&state).await
}

#[tauri::command]
pub async fn environment_switch(
    app: AppHandle,
    state: State<'_, AppState>,
    target_id: String,
    password: Option<String>,
) -> Result<EnvironmentState, String> {
    if !state.chat.environment_exists(target_id.clone()).await? {
        let prev = state.environments.close_to_public();
        if prev != PUBLIC_ENVIRONMENT_ID {
            stop_environment_terminals(&state, &prev).await;
        }
        crate::window_privacy::sync_window_preview_privacy(&app);
        return Err("找不到指定的目標環境".to_string());
    }
    let prev_before = state.environments.active_environment_id();
    if prev_before != PUBLIC_ENVIRONMENT_ID && prev_before != target_id {
        stop_environment_terminals(&state, &prev_before).await;
    }
    match state
        .environments
        .switch_to(&target_id, password.as_deref())
    {
        Ok(_) => {
            crate::window_privacy::sync_window_preview_privacy(&app);
            build_environment_state(&state).await
        }
        Err(err) => {
            if prev_before != PUBLIC_ENVIRONMENT_ID {
                let _ = app.emit("environment-locked", "switch-failed");
            }
            crate::window_privacy::sync_window_preview_privacy(&app);
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn environment_update_lock_settings(
    state: State<'_, AppState>,
    auto_lock_minutes: u32,
    lock_on_minimize: bool,
) -> Result<EnvironmentState, String> {
    state
        .environments
        .update_lock_settings(auto_lock_minutes, lock_on_minimize)?;
    build_environment_state(&state).await
}

/// 前端回報是否有生成工作進行中。工作期間最小化視窗只會遮住畫面，不會關閉環境。
#[tauri::command]
pub fn environment_set_busy(state: State<'_, AppState>, busy: bool) {
    state.environments.set_busy(busy);
}

/// 閒置逾時但仍有工作進行中時，遮住目前環境而不關閉。
#[tauri::command]
pub fn environment_cover(app: AppHandle, state: State<'_, AppState>) {
    state.environments.cover();
    crate::window_privacy::sync_window_preview_privacy(&app);
}

/// 驗證目前環境的密碼並移除遮住的畫面；環境維持開啟，進行中的工作不受影響。
#[tauri::command]
pub async fn environment_uncover(
    app: AppHandle,
    state: State<'_, AppState>,
    password: String,
) -> Result<(), String> {
    let result = state.environments.uncover(&password);
    crate::window_privacy::sync_window_preview_privacy(&app);
    result
}

#[tauri::command]
pub async fn project_move_environment(
    state: State<'_, AppState>,
    project_id: String,
    target_environment_id: String,
) -> Result<(), String> {
    ensure_project_accessible(&state, Some(&project_id)).await?;
    if !state
        .chat
        .environment_exists(target_environment_id.clone())
        .await?
    {
        return Err("找不到指定的目標環境".to_string());
    }
    let managed_paths = state
        .chat
        .move_project_to_environment(project_id.clone(), target_environment_id.clone())
        .await?;
    for path in managed_paths {
        state.terminal.stop_tasks_for_workspace(&path).await;
    }
    state
        .gallery
        .update_project_environment(project_id, target_environment_id)
        .await?;
    Ok(())
}

/// 備份現有設定檔後還原預設配置。
#[tauri::command]
pub async fn reset_config(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigResetResult, String> {
    state.manager.reset_config(Some(&app)).await
}

/// 目前生效的配置 (以 gufo-studio.config.json 為唯一來源)。
#[tauri::command]
pub async fn get_config(state: State<'_, AppState>) -> Result<GufoServerConfig, String> {
    Ok(state.manager.get_config().await)
}

#[tauri::command]
pub fn has_saved_config() -> bool {
    GufoManager::has_saved_config()
}

/// 啟動時損毀或無法讀取的設定檔，供前端提示使用者。
#[tauri::command]
pub fn get_config_file_issues() -> Vec<ConfigFileIssue> {
    config_file::issues()
}

#[tauri::command]
pub async fn save_config(
    app: AppHandle,
    state: State<'_, AppState>,
    config: GufoServerConfig,
) -> Result<(), String> {
    state.manager.save_config(Some(&app), config).await
}

#[tauri::command]
pub async fn get_server_status(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ServerStatus, String> {
    Ok(state.manager.get_status(Some(&app)).await)
}

#[tauri::command]
pub async fn start_server(
    app: AppHandle,
    state: State<'_, AppState>,
    config: Option<GufoServerConfig>,
) -> Result<ServerStatus, String> {
    state.manager.start(app, config).await
}

#[tauri::command]
pub async fn stop_server(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ServerStatus, String> {
    state.manager.stop(Some(&app)).await
}

#[tauri::command]
pub async fn check_health(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.manager.check_health().await)
}

/// 主引擎以外各引擎的狀態。
#[tauri::command]
pub async fn get_engine_status(
    app: AppHandle,
    state: State<'_, AppState>,
    role: EngineRole,
) -> Result<EngineStatus, String> {
    if !role.is_sidecar() {
        return Err("主引擎的狀態請使用 get_server_status".to_string());
    }
    Ok(state.manager.get_sidecar_status(role, Some(&app)).await)
}

/// 以已儲存的設定啟動引擎。
#[tauri::command]
pub async fn start_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    role: EngineRole,
) -> Result<EngineStatus, String> {
    state.manager.start_sidecar(app, role).await
}

#[tauri::command]
pub async fn stop_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    role: EngineRole,
) -> Result<EngineStatus, String> {
    state.manager.stop_sidecar(role, Some(&app)).await
}

/// 採樣系統 RAM、GPU/UMA 顯存與各 Gufo 引擎即時記憶體佔用。
#[tauri::command]
pub async fn get_hardware_telemetry(
    state: State<'_, AppState>,
) -> Result<HardwareTelemetrySnapshot, String> {
    Ok(state.hardware.sample_telemetry(&state.manager).await)
}

/// 檢查剩餘的虛擬記憶體是否足以生成 `pixels` 像素的圖片；無法判斷時回傳 `None`。
#[tauri::command]
pub async fn check_image_memory(
    state: State<'_, AppState>,
    pixels: u64,
) -> Result<Option<ImageMemoryCheck>, String> {
    Ok(state.hardware.check_image_memory(&state.manager, pixels).await)
}

/// 查詢 `gufo-cache` 磁碟快取容量統計。
#[tauri::command]
pub async fn get_disk_cache_stats(
    state: State<'_, AppState>,
) -> Result<DiskCacheStats, String> {
    let cfg = state.manager.get_config().await;
    let resolved = GufoManager::cache_dir(&cfg);
    tokio::task::spawn_blocking(move || compute_dir_stats(&resolved))
        .await
        .map_err(|e| format!("統計磁碟快取失敗：{}", e))
}

/// 清理 `gufo-cache` 磁碟快取檔案（需先停止主引擎以避免破壞使用中前綴快取）。
#[tauri::command]
pub async fn clear_disk_cache(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ClearCacheResult, String> {
    let status = state.manager.get_status(Some(&app)).await;
    if matches!(status.state, ServerStateEnum::Running | ServerStateEnum::Starting) {
        return Err("主引擎目前仍在運行中，請先停止主引擎再清理 gufo-cache 磁碟快取。".to_string());
    }
    let cfg = state.manager.get_config().await;
    let resolved = GufoManager::cache_dir(&cfg);
    tokio::task::spawn_blocking(move || clear_cache_directory(&resolved, &GufoManager::app_base_dir()))
        .await
        .map_err(|e| format!("清理磁碟快取失敗：{}", e))?
}

/// 測試指定本機或外部 API 端點連通性與模型列表回傳狀態。
#[tauri::command]
pub async fn test_api_endpoint(
    state: State<'_, AppState>,
    url: String,
    api_key: Option<String>,
    use_x_api_key: Option<bool>,
) -> Result<EndpointTestResult, String> {
    state
        .hardware
        .test_endpoint(url, api_key, use_x_api_key.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn regenerate_https_cert(
    state: State<'_, AppState>,
    host: Option<String>,
    https_sans: Option<String>,
) -> Result<String, String> {
    state.manager.regenerate_https_cert(host, https_sans).await
}

#[tauri::command]
pub async fn get_recent_logs(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    Ok(state.manager.get_logs().await)
}

#[tauri::command]
pub async fn get_recent_metrics(state: State<'_, AppState>) -> Result<Vec<InferenceMetrics>, String> {
    Ok(state.manager.get_metrics().await)
}

#[tauri::command]
pub async fn check_path_exists(path: String) -> bool {
    // 已中斷的網路磁碟會讓檢查停住，不可在主執行緒執行，否則視窗會卡住
    tokio::task::spawn_blocking(move || path_exists(&path)).await.unwrap_or(false)
}

fn path_exists(path: &str) -> bool {
    let p = std::path::Path::new(path);
    if p.exists() {
        return true;
    }
    if p.is_relative() {
        if let Ok(cwd) = std::env::current_dir()
            && cwd.join(p).exists()
        {
            return true;
        }
        if let Ok(exe) = std::env::current_exe()
            && let Some(parent) = exe.parent()
            && parent.join(p).exists()
        {
            return true;
        }
    }
    false
}

/// 在模型根目錄與執行檔旁的 `models` 中尋找模型，依 `names` 的順序回傳第一個存在的路徑。
#[tauri::command]
pub async fn find_local_model(
    state: State<'_, AppState>,
    names: Vec<String>,
) -> Result<Option<String>, String> {
    let models_root = state.manager.get_config().await.models_root;
    // 根目錄可能在已中斷的網路磁碟上，檢查時會停住一段時間
    tokio::task::spawn_blocking(move || crate::gufo_manager::find_local_model(&models_root, &names))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn inspect_gufo_binary(gufo_path: String) -> Result<GufoBinaryInfo, String> {
    GufoManager::inspect_binary(&gufo_path).await
}

#[tauri::command]
pub async fn select_file(
    title: Option<String>,
    filter_name: Option<String>,
    extensions: Option<Vec<String>>,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new();
        if let Some(t) = title {
            dialog = dialog.set_title(&t);
        }
        if let (Some(name), Some(exts)) = (filter_name, extensions) {
            let str_slices: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
            dialog = dialog.add_filter(&name, &str_slices);
        }
        if let Some(def) = default_path {
            let p = std::path::Path::new(&def);
            if p.exists() {
                if p.is_dir() {
                    dialog = dialog.set_directory(p);
                } else if let Some(parent) = p.parent() {
                    dialog = dialog.set_directory(parent);
                }
            } else if let Ok(cwd) = std::env::current_dir() {
                let full = cwd.join(p);
                if let Some(parent) = full.parent()
                    && parent.exists()
                {
                    dialog = dialog.set_directory(parent);
                }
            }
        } else if let Ok(cwd) = std::env::current_dir() {
            dialog = dialog.set_directory(&cwd);
        }

        let picked = dialog.pick_file();
        if let Some(path_buf) = picked {
            // 若選取檔案位於工作目錄下，優先轉為簡潔的相對路徑
            if let Ok(cwd) = std::env::current_dir()
                && let Ok(rel) = path_buf.strip_prefix(&cwd)
            {
                return Ok(Some(rel.to_string_lossy().to_string()));
            }
            return Ok(Some(path_buf.to_string_lossy().to_string()));
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn select_folder(
    title: Option<String>,
    default_path: Option<String>,
    // 程式會寫入的目錄以資料目錄解析相對路徑，與這裡的目前工作目錄不同，因此要完整路徑
    absolute: Option<bool>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new();
        if let Some(t) = title {
            dialog = dialog.set_title(&t);
        }
        if let Some(def) = default_path {
            let p = std::path::Path::new(&def);
            if p.exists() {
                if p.is_dir() {
                    dialog = dialog.set_directory(p);
                } else if let Some(parent) = p.parent() {
                    dialog = dialog.set_directory(parent);
                }
            } else if let Ok(cwd) = std::env::current_dir() {
                let full = cwd.join(p);
                if full.is_dir() {
                    dialog = dialog.set_directory(&full);
                } else if let Some(parent) = full.parent().filter(|d| d.exists()) {
                    dialog = dialog.set_directory(parent);
                }
            }
        } else if let Ok(cwd) = std::env::current_dir() {
            dialog = dialog.set_directory(&cwd);
        }

        if let Some(path_buf) = dialog.pick_folder() {
            if !absolute.unwrap_or(false)
                && let Ok(cwd) = std::env::current_dir()
                && let Ok(rel) = path_buf.strip_prefix(&cwd)
            {
                return Ok(Some(rel.to_string_lossy().to_string()));
            }
            return Ok(Some(path_buf.to_string_lossy().to_string()));
        }
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 無額外依賴的純 Rust Base64 解碼器（自動剝離 `data:image/...;base64,` 前綴與空白）。
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    let payload = if let Some(rest) = trimmed.strip_prefix("data:") {
        match rest.find(";base64,") {
            Some(idx) => &rest[idx + ";base64,".len()..],
            None => return Err("無效的 data URL：缺少 ;base64, 標記".to_string()),
        }
    } else {
        trimmed
    };

    let mut clean: Vec<u8> = Vec::with_capacity(payload.len());
    for &b in payload.as_bytes() {
        if !b.is_ascii_whitespace() {
            clean.push(b);
        }
    }

    if clean.is_empty() {
        return Ok(Vec::new());
    }
    if !clean.len().is_multiple_of(4) {
        return Err("無效的 Base64 長度".to_string());
    }

    let val_of = |b: u8| -> Result<u8, String> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'+' | b'-' => Ok(62),
            b'/' | b'_' => Ok(63),
            _ => Err(format!("無效的 Base64 字元：0x{:02x}", b)),
        }
    };

    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for (idx, chunk) in clean.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (idx + 1) * 4 == clean.len();
        if chunk[0] == b'=' || chunk[1] == b'=' {
            return Err("無效的 Base64 padding".to_string());
        }
        let a = val_of(chunk[0])?;
        let b = val_of(chunk[1])?;
        let pad_c = chunk[2] == b'=';
        let pad_d = chunk[3] == b'=';

        if (pad_c || pad_d) && !is_last {
            return Err("Base64 padding 僅能位於結尾".to_string());
        }
        if pad_c && !pad_d {
            return Err("無效的 Base64 padding".to_string());
        }

        let c = if pad_c { 0 } else { val_of(chunk[2])? };
        let d = if pad_d { 0 } else { val_of(chunk[3])? };

        out.push((a << 2) | (b >> 4));
        if !pad_c {
            out.push((b << 4) | (c >> 2));
        }
        if !pad_d {
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn save_base64_image(
    default_filename: String,
    base64_data: String,
) -> Result<Option<String>, String> {
    let bytes = decode_base64(&base64_data)?;
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_title("儲存圖片");
        let clean_name = default_filename.trim();
        let ext = std::path::Path::new(clean_name)
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        dialog = match ext.as_str() {
            "jpg" | "jpeg" => dialog.add_filter("JPEG 圖片 (*.jpg;*.jpeg)", &["jpg", "jpeg"]),
            "webp" => dialog.add_filter("WebP 圖片 (*.webp)", &["webp"]),
            "gif" => dialog.add_filter("GIF 圖片 (*.gif)", &["gif"]),
            "bmp" => dialog.add_filter("BMP 圖片 (*.bmp)", &["bmp"]),
            _ => dialog.add_filter("PNG 圖片 (*.png)", &["png"]),
        };
        if !clean_name.is_empty() {
            dialog = dialog.set_file_name(clean_name);
        }
        let Some(path_buf) = dialog.save_file() else {
            return Ok(None);
        };
        std::fs::write(&path_buf, &bytes)
            .map_err(|e| format!("無法寫入圖片檔案 {}: {}", path_buf.display(), e))?;
        Ok(Some(path_buf.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── RAG 知識庫與檢索指令 ──

#[tauri::command]
pub async fn rag_get_config(state: State<'_, AppState>) -> Result<RagConfig, String> {
    Ok(state.rag.get_config().await)
}

#[tauri::command]
pub async fn rag_save_config(
    state: State<'_, AppState>,
    config: RagConfig,
) -> Result<RagConfig, String> {
    state.rag.save_config(config).await
}

#[tauri::command]
pub async fn rag_test_embedding(
    state: State<'_, AppState>,
    config: RagConfig,
) -> Result<EmbeddingTestResult, String> {
    state.rag.test_embedding(config).await
}

#[tauri::command]
pub async fn rag_test_rerank(
    state: State<'_, AppState>,
    config: RagConfig,
) -> Result<RerankTestResult, String> {
    state.rag.test_rerank(config).await
}

#[tauri::command]
pub async fn rag_rerank_documents(
    state: State<'_, AppState>,
    endpoint: String,
    api_key: String,
    model: String,
    query: String,
    documents: Vec<String>,
    top_n: Option<usize>,
) -> Result<RerankDocumentsResult, String> {
    state
        .rag
        .rerank_documents(endpoint, api_key, model, query, documents, top_n)
        .await
}

#[tauri::command]
pub async fn rag_list_kbs(
    state: State<'_, AppState>,
) -> Result<Vec<KnowledgeBaseSummary>, String> {
    Ok(state.rag.list_kbs().await)
}

#[tauri::command]
pub async fn rag_list_starter_presets(
    state: State<'_, AppState>,
) -> Result<Vec<StarterKbPresetInfo>, String> {
    Ok(state.rag.list_starter_presets().await)
}

#[tauri::command]
pub async fn rag_install_starter_presets(
    state: State<'_, AppState>,
    preset_ids: Vec<String>,
) -> Result<StarterKbInstallResult, String> {
    state.rag.install_starter_presets(preset_ids).await
}

#[tauri::command]
pub async fn rag_get_kb(
    state: State<'_, AppState>,
    kb_id: String,
) -> Result<KnowledgeBaseDetail, String> {
    state.rag.get_kb(&kb_id).await
}

#[tauri::command]
pub async fn rag_create_kb(
    state: State<'_, AppState>,
    name: String,
    description: String,
) -> Result<KnowledgeBaseSummary, String> {
    state.rag.create_kb(name, description).await
}

#[tauri::command]
pub async fn rag_delete_kb(state: State<'_, AppState>, kb_id: String) -> Result<(), String> {
    state.rag.delete_kb(&kb_id).await
}

#[tauri::command]
pub async fn rag_pick_files() -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(|| {
        let mut dialog = rfd::FileDialog::new()
            .set_title("選取要匯入知識庫的文件（PDF / Office / 文字 / 程式碼）")
            .add_filter(
                "文件與程式碼 (PDF / Office / 文字)",
                &[
                    "pdf", "docx", "xlsx", "pptx", "html", "htm", "txt", "md", "markdown",
                    "mdx", "json", "jsonl", "csv", "tsv", "yaml", "yml", "toml", "xml", "css",
                    "js", "jsx", "ts", "tsx", "rs", "py", "go", "java", "c", "cpp", "h", "hpp",
                    "cs", "sh", "ps1", "sql", "log",
                ],
            )
            .add_filter("所有檔案", &["*"]);
        if let Ok(cwd) = std::env::current_dir() {
            dialog = dialog.set_directory(&cwd);
        }
        let picked = dialog.pick_files().unwrap_or_default();
        Ok(picked
            .into_iter()
            .map(|p| p.to_string_lossy().to_string())
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rag_pick_folder() -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(|| {
        let mut dialog = rfd::FileDialog::new().set_title("選取要批次匯入知識庫的資料夾");
        if let Ok(cwd) = std::env::current_dir() {
            dialog = dialog.set_directory(&cwd);
        }
        Ok(dialog
            .pick_folder()
            .map(|p| p.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn rag_add_files(
    state: State<'_, AppState>,
    kb_id: String,
    file_paths: Vec<String>,
) -> Result<RagImportResult, String> {
    state.rag.add_files(&kb_id, file_paths).await
}

#[tauri::command]
pub async fn rag_add_folder(
    state: State<'_, AppState>,
    kb_id: String,
    folder_path: String,
) -> Result<RagImportResult, String> {
    state.rag.add_folder(&kb_id, folder_path).await
}

#[tauri::command]
pub async fn rag_add_text(
    state: State<'_, AppState>,
    kb_id: String,
    title: String,
    content: String,
) -> Result<RagImportResult, String> {
    state.rag.add_text(&kb_id, title, content).await
}

#[tauri::command]
pub async fn rag_get_doc_chunks(
    state: State<'_, AppState>,
    kb_id: String,
    doc_id: String,
) -> Result<Vec<RagChunkPreview>, String> {
    state.rag.get_doc_chunks(&kb_id, &doc_id).await
}

#[tauri::command]
pub async fn rag_delete_document(
    state: State<'_, AppState>,
    kb_id: String,
    doc_id: String,
) -> Result<(), String> {
    state.rag.delete_document(&kb_id, &doc_id).await
}

#[tauri::command]
pub async fn rag_reindex_kb(
    state: State<'_, AppState>,
    kb_id: String,
) -> Result<RagReindexResult, String> {
    state.rag.reindex_kb(&kb_id).await
}

#[tauri::command]
pub async fn rag_search(
    state: State<'_, AppState>,
    kb_ids: Vec<String>,
    query: String,
    top_k: Option<u32>,
) -> Result<RagSearchResponse, String> {
    state.rag.search(kb_ids, query, top_k).await
}

#[tauri::command]
pub async fn rag_set_watch_folder(
    state: State<'_, AppState>,
    kb_id: String,
    folder_path: Option<String>,
    enabled: bool,
) -> Result<KnowledgeBaseSummary, String> {
    state
        .rag
        .set_watch_folder(&kb_id, folder_path, enabled)
        .await
}

#[tauri::command]
pub async fn rag_sync_watched_folder(
    state: State<'_, AppState>,
    kb_id: String,
) -> Result<RagImportResult, String> {
    state.rag.sync_watched_folder(&kb_id).await
}

// ── WebSearch 網路搜尋指令 ──

#[tauri::command]
pub async fn web_search_get_config(state: State<'_, AppState>) -> Result<WebSearchConfig, String> {
    Ok(state.web_search.get_config().await)
}

#[tauri::command]
pub async fn web_search_save_config(
    state: State<'_, AppState>,
    config: WebSearchConfig,
) -> Result<WebSearchConfig, String> {
    state.web_search.save_config(config).await
}

#[tauri::command]
pub async fn web_search_clear_cache(state: State<'_, AppState>) -> Result<(), String> {
    state.web_search.clear_cache();
    Ok(())
}

#[tauri::command]
pub async fn web_search_query(
    state: State<'_, AppState>,
    query: String,
    config_override: Option<WebSearchConfig>,
) -> Result<WebSearchResponse, String> {
    let status = state.manager.get_status(None).await;
    let is_chat_llm = status.state == ServerStateEnum::Running
        && !matches!(
            status.model_family.as_str(),
            "qwen-image-2.1" | "qwen-image-turbo"
        );
    let llm_ctx = if is_chat_llm && !status.endpoint.trim().is_empty() {
        Some(LlmRewriteContext {
            endpoint: status.endpoint,
            api_key: status.api_key,
            model: status.served_model_name,
        })
    } else {
        None
    };
    state
        .web_search
        .search_with_llm(query, config_override, llm_ctx)
        .await
}

// ── Model & Extension Hub 指令 ──

async fn resolve_gufo_binary(
    state: &State<'_, AppState>,
) -> Result<(std::path::PathBuf, GufoServerConfig), String> {
    let cfg = state.manager.get_config().await;
    let raw = cfg.gufo_path.trim();
    if raw.is_empty() {
        return Err("尚未指定 Gufo 主程式路徑，請先在「伺服器與網路」設定 gufo.exe。".to_string());
    }
    let resolved = GufoManager::resolve_path(raw);
    if !resolved.exists() {
        return Err(format!("找不到 Gufo 主程式檔案：{}", raw));
    }
    Ok((resolved, cfg))
}

#[tauri::command]
pub async fn hub_list_models(state: State<'_, AppState>) -> Result<ModelListResult, String> {
    let (gufo, cfg) = resolve_gufo_binary(&state).await?;
    state.hub.list_models(&gufo, &cfg).await
}

#[tauri::command]
pub async fn hub_list_extensions(
    state: State<'_, AppState>,
) -> Result<ExtensionListResult, String> {
    let (gufo, cfg) = resolve_gufo_binary(&state).await?;
    state.hub.list_extensions(&gufo, &cfg).await
}

#[tauri::command]
pub async fn hub_diagnose(
    state: State<'_, AppState>,
    section: String,
) -> Result<serde_json::Value, String> {
    let (gufo, cfg) = resolve_gufo_binary(&state).await?;
    state.hub.diagnose(&gufo, &cfg, &section).await
}

#[tauri::command]
pub async fn hub_start_task(
    app: AppHandle,
    state: State<'_, AppState>,
    action: HubAction,
    target: Option<String>,
) -> Result<String, String> {
    let (gufo, cfg) = resolve_gufo_binary(&state).await?;
    state.hub.start_task(app, &gufo, &cfg, action, target).await
}

#[tauri::command]
pub async fn hub_cancel_task(state: State<'_, AppState>) -> Result<bool, String> {
    state.hub.cancel_task().await
}

#[tauri::command]
pub async fn hub_task_running(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.hub.is_running().await)
}

// ── Chat 2.0 對話持久化與匯出指令 ──

#[tauri::command]
pub async fn project_list(state: State<'_, AppState>) -> Result<Vec<Project>, String> {
    let env_id = state.environments.active_environment_id();
    state.chat.list_projects(env_id).await
}

#[tauri::command]
pub async fn project_create(
    state: State<'_, AppState>,
    input: ProjectInput,
) -> Result<Project, String> {
    let env_id = state.environments.active_environment_id();
    state.chat.create_project(env_id, input).await
}

#[tauri::command]
pub async fn project_update(
    state: State<'_, AppState>,
    id: String,
    input: ProjectInput,
) -> Result<Project, String> {
    ensure_project_accessible(&state, Some(&id)).await?;
    state.chat.update_project(id, input).await
}

#[tauri::command]
pub async fn project_get_general_tab_prefs(
    state: State<'_, AppState>,
) -> Result<Option<ProjectTabPrefs>, String> {
    let env_id = state.environments.active_environment_id();
    state.chat.get_general_tab_prefs(env_id).await
}

#[tauri::command]
pub async fn project_set_tab_prefs(
    state: State<'_, AppState>,
    project_id: Option<String>,
    tab_prefs: Option<ProjectTabPrefs>,
) -> Result<Option<ProjectTabPrefs>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .set_project_tab_prefs(env_id, project_id, tab_prefs)
        .await
}

/// 專案總覽：各種內容的總數與最近幾項；`project_id` 為 `None` 代表當前環境的「一般」。
#[tauri::command]
pub async fn project_overview(
    state: State<'_, AppState>,
    project_id: Option<String>,
) -> Result<ProjectOverview, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    const ROWS: usize = 5;
    const IMAGES: usize = 8;
    let env_id = state.environments.active_environment_id();
    let (chat, gallery) = (&state.chat, &state.gallery);
    let id = || project_id.clone();
    Ok(ProjectOverview {
        chat: RecentItems::newest(
            chat.list_sessions_by_kind(env_id.clone(), id(), None, Some("chat".into()))
                .await?,
            ROWS,
        ),
        image: RecentItems {
            total: gallery.count_items(env_id.clone(), id()).await?,
            items: gallery
                .list_items(
                    env_id.clone(),
                    id(),
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some(IMAGES),
                    None,
                )
                .await?,
        },
        speech: RecentItems::newest(
            chat.list_media(env_id.clone(), id(), MediaKind::Speech)
                .await?,
            ROWS,
        ),
        music: RecentItems::newest(
            chat.list_media(env_id.clone(), id(), MediaKind::Music)
                .await?,
            ROWS,
        ),
        repos: RecentItems::newest(chat.list_repos(env_id.clone(), id()).await?, 20),
        writings: RecentItems::newest(
            chat.list_writing_works(env_id.clone(), id(), None).await?,
            ROWS,
        ),
        shared_lore: chat.list_writing_shared_lore(env_id, id()).await?.len(),
    })
}

/// `delete_contents` 為 true 時一併刪除對話、作品、受控儲存庫與其檔案，否則移到當前環境的「一般」。
#[tauri::command]
pub async fn project_delete(
    state: State<'_, AppState>,
    id: String,
    delete_contents: bool,
) -> Result<(), String> {
    ensure_project_accessible(&state, Some(&id)).await?;
    let env_id = state.environments.active_environment_id();
    // 若要連同內容刪除，先停掉受控 Repo 的背景終端任務並清理語意索引，避免 Windows 檔案鎖阻擋刪除
    if delete_contents
        && let Ok(repos) = state.chat.list_repos(env_id.clone(), Some(id.clone())).await
    {
        for repo in repos {
            if repo.storage_mode == RepoStorageMode::Managed {
                state.terminal.stop_tasks_for_workspace(&repo.local_path).await;
                let _ = state.rag.clear_code_index(&repo.local_path).await;
            }
        }
    }
    // 圖庫在另一個資料庫，先處理；失敗時專案還在，可以再試一次
    if delete_contents {
        state
            .gallery
            .clear_project(env_id.clone(), Some(id.clone()), true)
            .await?;
        state
            .gallery
            .delete_project_folders(env_id, Some(id.clone()))
            .await?;
    } else {
        state.gallery.detach_project(id.clone()).await?;
    }
    state.chat.delete_project(id, delete_contents).await
}

// ── 語音與音樂作品 ──

/// 內容的格式見 `parse_media_upload`。
#[tauri::command]
pub async fn media_save_item(
    state: State<'_, AppState>,
    request: Request<'_>,
) -> Result<MediaItem, String> {
    let (input, audio) = match request.body() {
        InvokeBody::Raw(bytes) => {
            parse_media_upload(bytes).map(|(input, audio)| (input, audio.to_vec()))?
        }
        // 自訂通訊協定無法使用時，Tauri 會改以數字陣列傳送
        InvokeBody::Json(value) => {
            let bytes: Vec<u8> = serde_json::from_value(value.clone())
                .map_err(|e| format!("解析作品資料失敗：{}", e))?;
            parse_media_upload(&bytes).map(|(input, audio)| (input, audio.to_vec()))?
        }
    };
    ensure_project_accessible(&state, input.project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.chat.save_media(env_id, input, audio).await
}

#[tauri::command]
pub async fn media_list(
    state: State<'_, AppState>,
    project_id: Option<String>,
    kind: MediaKind,
) -> Result<Vec<MediaItem>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.chat.list_media(env_id, project_id, kind).await
}

#[tauri::command]
pub async fn media_read_audio(state: State<'_, AppState>, id: String) -> Result<Response, String> {
    ensure_media_accessible(&state, &id).await?;
    state.chat.read_media_audio(id).await.map(Response::new)
}

async fn ensure_project_ids_accessible(
    state: &AppState,
    project_ids: &[Option<String>],
) -> Result<(), String> {
    for pid in project_ids {
        ensure_project_accessible(state, pid.as_deref()).await?;
    }
    Ok(())
}

async fn validate_existing_project_ids(
    state: &AppState,
    project_ids: Vec<Option<String>>,
) -> Result<Vec<Option<String>>, String> {
    let env_id = state.environments.active_environment_id();
    let mut out = Vec::with_capacity(project_ids.len());
    for pid in project_ids {
        if let Some(ref id) = pid {
            let trimmed = id.trim();
            if trimmed.is_empty() {
                out.push(None);
                continue;
            }
            let found = state
                .chat
                .existing_project(env_id.clone(), Some(trimmed.to_string()))
                .await?;
            if found.is_none() {
                return Err(format!("找不到指定的專案：{}", trimmed));
            }
            out.push(found);
        } else {
            out.push(None);
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn media_move_item(
    state: State<'_, AppState>,
    id: String,
    project_id: Option<String>,
    from_project_key: Option<String>,
) -> Result<(), String> {
    ensure_media_accessible(&state, &id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    let project_id = state.chat.existing_project(env_id, project_id).await?;
    state
        .chat
        .move_media_from(id, from_project_key, project_id)
        .await
}

#[tauri::command]
pub async fn media_set_item_projects(
    state: State<'_, AppState>,
    id: String,
    project_ids: Vec<Option<String>>,
) -> Result<Vec<Option<String>>, String> {
    ensure_media_accessible(&state, &id).await?;
    ensure_project_ids_accessible(&state, &project_ids).await?;
    let project_ids = validate_existing_project_ids(&state, project_ids).await?;
    state.chat.set_media_projects(id, project_ids).await
}

#[tauri::command]
pub async fn media_remove_item_from_project(
    state: State<'_, AppState>,
    id: String,
    project_id: Option<String>,
) -> Result<(), String> {
    ensure_media_accessible(&state, &id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    state.chat.remove_media_from_project(id, project_id).await
}

#[tauri::command]
pub async fn media_copy_item(
    state: State<'_, AppState>,
    id: String,
    project_id: Option<String>,
) -> Result<MediaItem, String> {
    ensure_media_accessible(&state, &id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    state.chat.copy_media(id, project_id).await
}

#[tauri::command]
pub async fn media_delete_items(state: State<'_, AppState>, ids: Vec<String>) -> Result<(), String> {
    ensure_media_list_accessible(&state, &ids).await?;
    state.chat.delete_media(ids).await
}

#[tauri::command]
pub async fn chat_list_sessions(
    state: State<'_, AppState>,
    project_id: Option<String>,
    query: Option<String>,
    session_kind: Option<String>,
) -> Result<Vec<ChatSessionSummary>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .list_sessions_by_kind(env_id, project_id, query, session_kind)
        .await
}

#[tauri::command]
pub async fn chat_move_session(
    state: State<'_, AppState>,
    session_id: String,
    project_id: Option<String>,
    from_project_key: Option<String>,
) -> Result<(), String> {
    ensure_session_accessible(&state, &session_id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    let project_id = state.chat.existing_project(env_id, project_id).await?;
    state
        .chat
        .move_session_from(session_id, from_project_key, project_id)
        .await
}

#[tauri::command]
pub async fn chat_set_session_projects(
    state: State<'_, AppState>,
    session_id: String,
    project_ids: Vec<Option<String>>,
) -> Result<Vec<Option<String>>, String> {
    ensure_session_accessible(&state, &session_id).await?;
    ensure_project_ids_accessible(&state, &project_ids).await?;
    let project_ids = validate_existing_project_ids(&state, project_ids).await?;
    state
        .chat
        .set_session_projects(session_id, project_ids)
        .await
}

#[tauri::command]
pub async fn chat_remove_session_from_project(
    state: State<'_, AppState>,
    session_id: String,
    project_id: Option<String>,
) -> Result<(), String> {
    ensure_session_accessible(&state, &session_id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    state
        .chat
        .remove_session_from_project(session_id, project_id)
        .await
}

#[tauri::command]
pub async fn chat_copy_session(
    state: State<'_, AppState>,
    session_id: String,
    project_id: Option<String>,
) -> Result<ChatSessionSummary, String> {
    ensure_session_accessible(&state, &session_id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    let project_id = state.chat.existing_project(env_id, project_id).await?;
    state.chat.copy_session(session_id, project_id).await
}

#[tauri::command]
pub async fn chat_get_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<ChatSessionDetail, String> {
    ensure_session_accessible(&state, &session_id).await?;
    state.chat.get_session(session_id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn chat_create_session(
    state: State<'_, AppState>,
    project_id: Option<String>,
    title: Option<String>,
    system_prompt: Option<String>,
    model_name: Option<String>,
    session_kind: Option<String>,
    repo_id: Option<String>,
) -> Result<ChatSessionDetail, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    if let Some(ref rid) = repo_id
        && !rid.trim().is_empty()
    {
        ensure_repo_accessible(&state, rid.trim()).await?;
    }
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .create_session_with_meta(
            env_id,
            project_id,
            title,
            system_prompt,
            model_name,
            session_kind,
            repo_id,
        )
        .await
}

#[tauri::command]
pub async fn chat_update_session(
    state: State<'_, AppState>,
    session_id: String,
    title: Option<String>,
    system_prompt: Option<String>,
    pinned: Option<bool>,
) -> Result<ChatSessionSummary, String> {
    ensure_session_accessible(&state, &session_id).await?;
    state
        .chat
        .update_session(session_id, title, system_prompt, pinned)
        .await
}

#[tauri::command]
pub async fn chat_delete_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    ensure_session_accessible(&state, &session_id).await?;
    state.chat.delete_session(session_id).await
}

#[tauri::command]
pub async fn chat_save_messages(
    state: State<'_, AppState>,
    session_id: String,
    messages: Vec<StoredChatMessage>,
    title_override: Option<String>,
    model_name: Option<String>,
) -> Result<ChatSessionSummary, String> {
    ensure_session_accessible(&state, &session_id).await?;
    state
        .chat
        .save_messages(session_id, messages, title_override, model_name)
        .await
}

#[tauri::command]
pub async fn chat_export_session(
    state: State<'_, AppState>,
    session_id: String,
    format: String,
) -> Result<Option<String>, String> {
    ensure_session_accessible(&state, &session_id).await?;
    let detail = state.chat.get_session(session_id).await?;
    let fmt = format.trim().to_lowercase();
    let (ext, filter_name, content) = match fmt.as_str() {
        "json" => ("json", "JSON 對話紀錄 (*.json)", format_session_json(&detail)?),
        "md" | "markdown" => (
            "md",
            "Markdown 文件 (*.md)",
            format_session_markdown(&detail),
        ),
        other => return Err(format!("不支援的匯出格式：{}", other)),
    };
    let suggested = sanitize_export_filename(&detail.title, ext);

    tokio::task::spawn_blocking(move || {
        let dialog = rfd::FileDialog::new()
            .set_title("匯出對話紀錄")
            .add_filter(filter_name, &[ext])
            .set_file_name(&suggested);
        let Some(path_buf) = dialog.save_file() else {
            return Ok(None);
        };
        std::fs::write(&path_buf, content.as_bytes())
            .map_err(|e| format!("無法寫入匯出檔案 {}: {}", path_buf.display(), e))?;
        Ok(Some(path_buf.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn chat_list_prompt_templates(
    state: State<'_, AppState>,
) -> Result<Vec<PromptTemplateRecord>, String> {
    state.chat.list_prompt_templates().await
}

#[tauri::command]
pub async fn chat_upsert_prompt_template(
    state: State<'_, AppState>,
    id: Option<String>,
    name: String,
    description: String,
    content: String,
) -> Result<PromptTemplateRecord, String> {
    state
        .chat
        .upsert_prompt_template(id, name, description, content)
        .await
}

#[tauri::command]
pub async fn chat_delete_prompt_template(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    state.chat.delete_prompt_template(id).await
}

// ── Image Studio Pro 磁碟畫廊與 PNG Metadata 指令 ──

#[tauri::command]
pub async fn image_gallery_get_settings(
    state: State<'_, AppState>,
) -> Result<ImageGallerySettings, String> {
    state.gallery.get_settings().await
}

#[tauri::command]
pub async fn image_gallery_save_settings(
    state: State<'_, AppState>,
    output_dir: String,
    auto_save: bool,
) -> Result<ImageGallerySettings, String> {
    state.gallery.save_settings(output_dir, auto_save).await
}

#[tauri::command]
pub async fn image_gallery_save_item(
    state: State<'_, AppState>,
    mut req: SaveGalleryImageRequest,
) -> Result<ImageGalleryItem, String> {
    ensure_project_accessible(&state, req.project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    req.project_id = state
        .chat
        .existing_project(env_id.clone(), req.project_id)
        .await?;
    state.gallery.save_item(env_id, req).await
}

#[tauri::command]
pub async fn image_gallery_move_item(
    state: State<'_, AppState>,
    id: String,
    project_id: Option<String>,
    from_project_key: Option<String>,
) -> Result<(), String> {
    ensure_image_accessible(&state, &id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    let project_id = state.chat.existing_project(env_id, project_id).await?;
    state
        .gallery
        .move_item_from(id, from_project_key, project_id)
        .await
}

#[tauri::command]
pub async fn image_gallery_set_item_projects(
    state: State<'_, AppState>,
    id: String,
    project_ids: Vec<Option<String>>,
) -> Result<Vec<Option<String>>, String> {
    ensure_image_accessible(&state, &id).await?;
    ensure_project_ids_accessible(&state, &project_ids).await?;
    let project_ids = validate_existing_project_ids(&state, project_ids).await?;
    state.gallery.set_item_projects(id, project_ids).await
}

#[tauri::command]
pub async fn image_gallery_add_items_to_projects(
    state: State<'_, AppState>,
    ids: Vec<String>,
    project_ids: Vec<Option<String>>,
) -> Result<usize, String> {
    ensure_images_accessible(&state, &ids).await?;
    ensure_project_ids_accessible(&state, &project_ids).await?;
    let project_ids = validate_existing_project_ids(&state, project_ids).await?;
    state.gallery.add_items_to_projects(ids, project_ids).await
}

#[tauri::command]
pub async fn image_gallery_remove_item_from_project(
    state: State<'_, AppState>,
    id: String,
    project_id: Option<String>,
) -> Result<(), String> {
    ensure_image_accessible(&state, &id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    state
        .gallery
        .remove_item_from_project(id, project_id)
        .await
}

#[tauri::command]
pub async fn image_gallery_copy_item(
    state: State<'_, AppState>,
    id: String,
    project_id: Option<String>,
) -> Result<ImageGalleryItem, String> {
    ensure_image_accessible(&state, &id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    let project_id = state.chat.existing_project(env_id, project_id).await?;
    state.gallery.copy_item(id, project_id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn image_gallery_list(
    state: State<'_, AppState>,
    project_id: Option<String>,
    query: Option<String>,
    model: Option<String>,
    favorites_only: Option<bool>,
    tag: Option<String>,
    seed: Option<i64>,
    folder_id: Option<String>,
    include_subfolders: Option<bool>,
    limit: Option<usize>,
    offset: Option<usize>,
) -> Result<Vec<ImageGalleryItem>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .gallery
        .list_items(
            env_id,
            project_id,
            query,
            model,
            favorites_only,
            tag,
            seed,
            folder_id,
            include_subfolders,
            limit,
            offset,
        )
        .await
}

#[tauri::command]
pub async fn image_gallery_folder_list(
    state: State<'_, AppState>,
    project_id: Option<String>,
) -> Result<Vec<GalleryFolder>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.gallery.list_folders(env_id, project_id).await
}

#[tauri::command]
pub async fn image_gallery_folder_counts(
    state: State<'_, AppState>,
    project_id: Option<String>,
) -> Result<GalleryFolderCounts, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .gallery
        .count_items_by_folder(env_id, project_id)
        .await
}

#[tauri::command]
pub async fn image_gallery_folder_create(
    state: State<'_, AppState>,
    project_id: Option<String>,
    name: String,
    parent_id: Option<String>,
) -> Result<GalleryFolder, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    if let Some(ref pid) = parent_id
        && !pid.trim().is_empty()
    {
        ensure_gallery_folder_accessible(&state, pid.trim()).await?;
    }
    let env_id = state.environments.active_environment_id();
    let project_id = state
        .chat
        .existing_project(env_id.clone(), project_id)
        .await?;
    state
        .gallery
        .create_folder(env_id, project_id, name, parent_id)
        .await
}

#[tauri::command]
pub async fn image_gallery_folder_rename(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<GalleryFolder, String> {
    ensure_gallery_folder_accessible(&state, &id).await?;
    state.gallery.rename_folder(id, name).await
}

#[tauri::command]
pub async fn image_gallery_folder_move(
    state: State<'_, AppState>,
    id: String,
    parent_id: Option<String>,
) -> Result<GalleryFolder, String> {
    ensure_gallery_folder_accessible(&state, &id).await?;
    if let Some(ref pid) = parent_id
        && !pid.trim().is_empty()
    {
        ensure_gallery_folder_accessible(&state, pid.trim()).await?;
    }
    state.gallery.move_folder(id, parent_id).await
}

#[tauri::command]
pub async fn image_gallery_folder_delete(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    ensure_gallery_folder_accessible(&state, &id).await?;
    state.gallery.delete_folder(id).await
}

#[tauri::command]
pub async fn image_gallery_move_to_folder(
    state: State<'_, AppState>,
    project_id: Option<String>,
    ids: Vec<String>,
    folder_id: Option<String>,
) -> Result<usize, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    ensure_images_accessible(&state, &ids).await?;
    if let Some(ref fid) = folder_id
        && !fid.trim().is_empty()
    {
        ensure_gallery_folder_accessible(&state, fid.trim()).await?;
    }
    let env_id = state.environments.active_environment_id();
    state
        .gallery
        .move_items_to_folder(env_id, project_id, ids, folder_id)
        .await
}

#[tauri::command]
pub async fn image_gallery_toggle_favorite(
    state: State<'_, AppState>,
    id: String,
    favorite: bool,
) -> Result<bool, String> {
    ensure_image_accessible(&state, &id).await?;
    state.gallery.toggle_favorite(id, favorite).await
}

#[tauri::command]
pub async fn image_gallery_update_tags(
    state: State<'_, AppState>,
    id: String,
    tags: Vec<String>,
) -> Result<Vec<String>, String> {
    ensure_image_accessible(&state, &id).await?;
    state.gallery.update_tags(id, tags).await
}

#[tauri::command]
pub async fn image_gallery_batch_update_tags(
    state: State<'_, AppState>,
    ids: Vec<String>,
    add_tags: Vec<String>,
    remove_tags: Vec<String>,
) -> Result<std::collections::HashMap<String, Vec<String>>, String> {
    ensure_images_accessible(&state, &ids).await?;
    state
        .gallery
        .batch_update_tags(ids, add_tags, remove_tags)
        .await
}

#[tauri::command]
pub async fn image_gallery_list_tags(
    state: State<'_, AppState>,
    project_id: Option<String>,
) -> Result<Vec<String>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.gallery.list_tags(env_id, project_id).await
}

#[tauri::command]
pub async fn image_gallery_delete_item(
    state: State<'_, AppState>,
    id: String,
    delete_file: Option<bool>,
) -> Result<(), String> {
    ensure_image_accessible(&state, &id).await?;
    state
        .gallery
        .delete_item(id, delete_file.unwrap_or(true))
        .await
}

#[tauri::command]
pub async fn image_gallery_clear(
    state: State<'_, AppState>,
    project_id: Option<String>,
    delete_files: Option<bool>,
) -> Result<usize, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .gallery
        .clear_project(env_id, project_id, delete_files.unwrap_or(false))
        .await
}

#[tauri::command]
pub async fn image_gallery_get_thumbnail(
    state: State<'_, AppState>,
    id: String,
) -> Result<String, String> {
    ensure_image_accessible(&state, &id).await?;
    state.gallery.get_thumbnail_data_url(id).await
}

#[tauri::command]
pub async fn image_gallery_read_full(
    state: State<'_, AppState>,
    id: String,
) -> Result<String, String> {
    ensure_image_accessible(&state, &id).await?;
    state.gallery.read_full_data_url(id).await
}

#[tauri::command]
pub async fn image_gallery_export_png(
    state: State<'_, AppState>,
    id: Option<String>,
    default_filename: String,
    base64_data: Option<String>,
    metadata: Option<ImageMetadataPayload>,
    strip_metadata: Option<bool>,
) -> Result<Option<String>, String> {
    let raw_bytes = if let Some(b64) = base64_data {
        decode_base64(&b64)?
    } else if let Some(item_id) = id {
        ensure_image_accessible(&state, &item_id).await?;
        state.gallery.read_raw_png_bytes(item_id).await?
    } else {
        return Err("必須提供圖片資料或畫廊 ID".to_string());
    };

    let strip = strip_metadata.unwrap_or(false);
    let bytes = if strip {
        strip_png_metadata(&raw_bytes)?
    } else {
        match metadata {
            Some(ref meta) => inject_png_metadata(&raw_bytes, meta)?,
            None => raw_bytes,
        }
    };
    let dialog_title = if strip {
        "匯出純圖片 PNG（不含參數）"
    } else {
        "儲存生成圖片（含參數 Metadata）"
    };

    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new()
            .set_title(dialog_title)
            .add_filter("PNG 圖片 (*.png)", &["png"]);
        let clean_name = default_filename.trim();
        if !clean_name.is_empty() {
            dialog = dialog.set_file_name(clean_name);
        }
        let Some(path_buf) = dialog.save_file() else {
            return Ok(None);
        };
        std::fs::write(&path_buf, &bytes)
            .map_err(|e| format!("無法寫入圖片檔案 {}: {}", path_buf.display(), e))?;
        Ok(Some(path_buf.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn image_gallery_read_references(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<GalleryReferenceImage>, String> {
    ensure_image_accessible(&state, &id).await?;
    state.gallery.read_references(id).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn image_gallery_export_bundle(
    state: State<'_, AppState>,
    id: Option<String>,
    default_filename: String,
    base64_data: Option<String>,
    metadata: Option<ImageMetadataPayload>,
    elapsed_ms: Option<u64>,
    references: Option<Vec<GalleryReferenceImage>>,
    tags: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    let (raw_bytes, meta, elapsed, refs, item_tags) = if let Some(b64) = base64_data {
        let m = metadata.ok_or_else(|| "缺少圖片生成參數".to_string())?;
        (
            decode_base64(&b64)?,
            m,
            elapsed_ms.unwrap_or(0),
            references.unwrap_or_default(),
            tags.unwrap_or_default(),
        )
    } else if let Some(item_id) = id {
        ensure_image_accessible(&state, &item_id).await?;
        state.gallery.read_bundle_source(item_id).await?
    } else {
        return Err("必須提供圖片資料或畫廊 ID".to_string());
    };

    let bundle_bytes = tokio::task::spawn_blocking(move || {
        build_bundle_bytes(&raw_bytes, &meta, elapsed, &refs, &item_tags)
    })
    .await
    .map_err(|e| e.to_string())??;

    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new()
            .set_title("匯出完整作品包（含參數與參考圖）")
            .add_filter("Gufo 作品包 (*.gufopkg)", &["gufopkg"]);
        let clean_name = default_filename.trim();
        if !clean_name.is_empty() {
            dialog = dialog.set_file_name(clean_name);
        }
        let Some(path_buf) = dialog.save_file() else {
            return Ok(None);
        };
        std::fs::write(&path_buf, &bundle_bytes)
            .map_err(|e| format!("無法寫入作品包檔案 {}: {}", path_buf.display(), e))?;
        Ok(Some(path_buf.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn image_gallery_read_bundle(base64_data: String) -> Result<ParsedImageBundle, String> {
    tokio::task::spawn_blocking(move || {
        let bytes = decode_base64(&base64_data)?;
        parse_bundle_bytes(&bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn image_read_png_metadata(
    base64_data: String,
) -> Result<Option<ImageMetadataPayload>, String> {
    let bytes = decode_base64(&base64_data)?;
    extract_png_metadata(&bytes)
}

#[tauri::command]
pub async fn mcp_get_config(state: State<'_, AppState>) -> Result<McpConfig, String> {
    Ok(state.mcp.get_config().await)
}

#[tauri::command]
pub async fn mcp_save_config(
    state: State<'_, AppState>,
    config: McpConfig,
) -> Result<McpConfig, String> {
    state.mcp.save_config(config).await
}

#[tauri::command]
pub async fn mcp_list_servers_status(
    state: State<'_, AppState>,
) -> Result<Vec<McpServerStatus>, String> {
    Ok(state.mcp.list_servers_status().await)
}

#[tauri::command]
pub async fn mcp_connect_server(
    state: State<'_, AppState>,
    server_id: String,
) -> Result<McpServerStatus, String> {
    state.mcp.connect_server(&server_id).await
}

#[tauri::command]
pub async fn mcp_disconnect_server(
    state: State<'_, AppState>,
    server_id: String,
) -> Result<(), String> {
    state.mcp.disconnect_server(&server_id).await;
    Ok(())
}

#[tauri::command]
pub async fn mcp_refresh_tools(
    state: State<'_, AppState>,
    server_id: String,
) -> Result<Vec<McpToolInfo>, String> {
    state.mcp.refresh_tools(&server_id).await
}

#[tauri::command]
pub async fn mcp_list_all_tools(state: State<'_, AppState>) -> Result<Vec<McpToolInfo>, String> {
    Ok(state.mcp.list_all_tools().await)
}

#[tauri::command]
pub async fn mcp_call_tool(
    state: State<'_, AppState>,
    server_id: String,
    tool_name: String,
    arguments: serde_json::Value,
) -> Result<McpToolCallResult, String> {
    state.mcp.call_tool(&server_id, &tool_name, arguments).await
}

/// 按需喚醒指定副引擎並等待就緒 (`image` | `rerank` | `embedding` | `asr` | `tts` | `music`)。
#[tauri::command]
pub async fn wake_sidecar_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    role: EngineRole,
) -> Result<(), String> {
    state.manager.wake_sidecar(&app, role).await
}

/// 生圖途中取消或失敗後重新啟動引擎並等待就緒。`pid` 為送出請求時的引擎程序。
#[tauri::command]
pub async fn restart_image_engine(
    app: AppHandle,
    state: State<'_, AppState>,
    role: EngineRole,
    pid: Option<u32>,
    reason: RecoveryReason,
) -> Result<ImageRecovery, String> {
    state.manager.restart_image_engine(&app, role, pid, reason).await
}

/// 更新指定副引擎的最後活動時間，避免主動呼叫期間被閒置自動卸載。
#[tauri::command]
pub fn touch_sidecar_activity(state: State<'_, AppState>, role: EngineRole) {
    state.manager.touch_activity(role);
}

/// 檢視影像模型路徑（官方模型 ID、Diffusers safetensors 目錄或單檔 `.safetensors`），回傳結構與相容性資訊。
#[tauri::command]
pub async fn inspect_image_model_path(path: String) -> Result<ImageModelInspectResult, String> {
    tokio::task::spawn_blocking(move || crate::safetensors_inspect::inspect_image_model_path(&path))
        .await
        .map_err(|e| format!("檢視影像模型失敗：{}", e))
}

/// 掃描指定資料夾下的本機影像模型（Diffusers 目錄與單檔 `.safetensors`）。
#[tauri::command]
pub async fn scan_local_image_models(dir: String) -> Result<Vec<ScannedImageModel>, String> {
    tokio::task::spawn_blocking(move || {
        let p = GufoManager::resolve_path(&dir);
        crate::safetensors_inspect::scan_local_image_models(&p)
    })
    .await
    .map_err(|e| format!("掃描影像模型目錄失敗：{}", e))?
}

/// 掃描指定資料夾下的 `.safetensors` LoRA 適配器檔案。
#[tauri::command]
pub async fn scan_local_lora_files(dir: String) -> Result<Vec<ScannedLoraFile>, String> {
    tokio::task::spawn_blocking(move || {
        let p = GufoManager::resolve_path(&dir);
        crate::safetensors_inspect::scan_local_lora_files(&p)
    })
    .await
    .map_err(|e| format!("掃描 LoRA 目錄失敗：{}", e))?
}

// ── 程式開發工作區（安全沙箱）指令 ──

#[tauri::command]
pub async fn code_list_files(
    workspace_root: String,
    subdir: Option<String>,
    max_depth: Option<usize>,
    max_entries: Option<usize>,
    query: Option<String>,
) -> Result<CodeListFilesResult, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::list_files(
            &workspace_root,
            subdir.as_deref(),
            max_depth,
            max_entries,
            query.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("列出工作區檔案失敗：{}", e))?
}

#[tauri::command]
pub async fn code_read_file(
    workspace_root: String,
    path: String,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<CodeReadFileResult, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::read_file(&workspace_root, &path, start_line, end_line)
    })
    .await
    .map_err(|e| format!("讀取程式碼檔案失敗：{}", e))?
}

#[tauri::command]
pub async fn code_read_image(
    workspace_root: String,
    path: String,
) -> Result<CodeReadImageResult, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::read_image(&workspace_root, &path)
    })
    .await
    .map_err(|e| format!("讀取工作區圖片失敗：{}", e))?
}

#[tauri::command]
pub async fn code_write_image(
    workspace_root: String,
    path: String,
    base64_data: String,
) -> Result<CodeWriteImageResult, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::write_image(&workspace_root, &path, &base64_data)
    })
    .await
    .map_err(|e| format!("寫入工作區圖片失敗：{}", e))?
}

#[tauri::command]
pub async fn code_search(
    workspace_root: String,
    query: String,
    subdir: Option<String>,
    case_sensitive: Option<bool>,
    file_ext: Option<String>,
    max_results: Option<usize>,
) -> Result<CodeSearchResult, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::search_code(
            &workspace_root,
            &query,
            subdir.as_deref(),
            case_sensitive,
            file_ext.as_deref(),
            max_results,
        )
    })
    .await
    .map_err(|e| format!("搜尋程式碼失敗：{}", e))?
}

#[tauri::command]
pub async fn code_preview_edit(
    workspace_root: String,
    path: String,
    old_text: String,
    new_text: String,
    replace_all: Option<bool>,
) -> Result<CodeEditPreview, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::preview_edit(
            &workspace_root,
            &path,
            &old_text,
            &new_text,
            replace_all.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("預覽檔案修改失敗：{}", e))?
}

#[tauri::command]
pub async fn code_edit_file(
    workspace_root: String,
    path: String,
    old_text: String,
    new_text: String,
    replace_all: Option<bool>,
) -> Result<CodeWriteResult, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::edit_file(
            &workspace_root,
            &path,
            &old_text,
            &new_text,
            replace_all.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("修改程式碼檔案失敗：{}", e))?
}

#[tauri::command]
pub async fn code_preview_write(
    workspace_root: String,
    path: String,
    content: String,
) -> Result<CodeEditPreview, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::preview_write(&workspace_root, &path, &content)
    })
    .await
    .map_err(|e| format!("預覽檔案寫入失敗：{}", e))?
}

#[tauri::command]
pub async fn code_write_file(
    workspace_root: String,
    path: String,
    content: String,
) -> Result<CodeWriteResult, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::write_file(&workspace_root, &path, &content)
    })
    .await
    .map_err(|e| format!("寫入程式碼檔案失敗：{}", e))?
}

#[tauri::command]
pub async fn code_git_info(
    workspace_root: String,
    include_diff: Option<bool>,
    diff_path: Option<String>,
) -> Result<CodeGitInfo, String> {
    tokio::task::spawn_blocking(move || {
        crate::code_workspace::git_info(
            &workspace_root,
            include_diff.unwrap_or(false),
            diff_path.as_deref(),
        )
    })
    .await
    .map_err(|e| format!("讀取 Git 狀態失敗：{}", e))?
}

#[tauri::command]
pub async fn code_run_command(
    workspace_root: String,
    command: String,
    timeout_secs: Option<u64>,
) -> Result<CodeCommandResult, String> {
    crate::code_workspace::run_command(&workspace_root, &command, timeout_secs).await
}

#[tauri::command]
pub async fn code_save_snippet(
    default_filename: String,
    content: String,
    workspace_root: Option<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_title("儲存程式碼片段");
        let clean_name = default_filename.trim();
        if !clean_name.is_empty() {
            dialog = dialog.set_file_name(clean_name);
        }
        if let Some(root) = workspace_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let p = std::path::Path::new(root);
            if p.is_dir() {
                dialog = dialog.set_directory(p);
            }
        }
        let Some(path_buf) = dialog.save_file() else {
            return Ok(None);
        };
        std::fs::write(&path_buf, content.as_bytes())
            .map_err(|e| format!("無法寫入檔案 {}: {}", path_buf.display(), e))?;
        Ok(Some(path_buf.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("儲存程式碼片段失敗：{}", e))?
}

// ── Phase 2：Repo 級語意索引與工作區變更快照指令 ──

#[tauri::command]
pub async fn code_get_index_status(
    state: State<'_, AppState>,
    workspace_root: String,
) -> Result<CodeIndexStatus, String> {
    state.rag.get_code_index_status(&workspace_root).await
}

#[tauri::command]
pub async fn code_sync_index(
    state: State<'_, AppState>,
    workspace_root: String,
    enable_watch: Option<bool>,
) -> Result<CodeIndexSyncResult, String> {
    state.rag.sync_code_index(&workspace_root, enable_watch).await
}

#[tauri::command]
pub async fn code_search_index(
    state: State<'_, AppState>,
    workspace_root: String,
    query: String,
    top_k: Option<u32>,
) -> Result<RagSearchResponse, String> {
    state.rag.search_code_index(&workspace_root, &query, top_k).await
}

#[tauri::command]
pub async fn code_clear_index(
    state: State<'_, AppState>,
    workspace_root: String,
) -> Result<(), String> {
    state.rag.clear_code_index(&workspace_root).await
}

#[tauri::command]
pub async fn code_create_checkpoint(
    state: State<'_, AppState>,
    workspace_root: String,
    label: String,
    source: String,
    paths: Vec<String>,
) -> Result<CodeCheckpointSummary, String> {
    let store = state.checkpoints.clone();
    tokio::task::spawn_blocking(move || store.create_checkpoint(&workspace_root, &label, &source, &paths))
        .await
        .map_err(|e| format!("建立工作區快照失敗：{}", e))?
}

#[tauri::command]
pub async fn code_append_checkpoint_file(
    state: State<'_, AppState>,
    workspace_root: String,
    checkpoint_id: String,
    path: String,
) -> Result<CodeCheckpointSummary, String> {
    let store = state.checkpoints.clone();
    tokio::task::spawn_blocking(move || store.append_file(&workspace_root, &checkpoint_id, &path))
        .await
        .map_err(|e| format!("更新工作區快照失敗：{}", e))?
}

#[tauri::command]
pub async fn code_list_checkpoints(
    state: State<'_, AppState>,
    workspace_root: String,
) -> Result<Vec<CodeCheckpointSummary>, String> {
    let store = state.checkpoints.clone();
    tokio::task::spawn_blocking(move || store.list_checkpoints(&workspace_root))
        .await
        .map_err(|e| format!("讀取工作區快照列表失敗：{}", e))?
}

#[tauri::command]
pub async fn code_preview_restore_checkpoint(
    state: State<'_, AppState>,
    workspace_root: String,
    checkpoint_id: String,
    path: Option<String>,
) -> Result<Vec<CodeCheckpointRestorePreview>, String> {
    let store = state.checkpoints.clone();
    tokio::task::spawn_blocking(move || {
        store.preview_restore(&workspace_root, &checkpoint_id, path.as_deref())
    })
    .await
    .map_err(|e| format!("預覽快照回復失敗：{}", e))?
}

#[tauri::command]
pub async fn code_restore_checkpoint(
    state: State<'_, AppState>,
    workspace_root: String,
    checkpoint_id: String,
    path: Option<String>,
    create_backup: Option<bool>,
) -> Result<CodeCheckpointRestoreResult, String> {
    let store = state.checkpoints.clone();
    tokio::task::spawn_blocking(move || {
        store.restore_checkpoint(
            &workspace_root,
            &checkpoint_id,
            path.as_deref(),
            create_backup.unwrap_or(true),
        )
    })
    .await
    .map_err(|e| format!("回復工作區快照失敗：{}", e))?
}

#[tauri::command]
pub async fn code_delete_checkpoint(
    state: State<'_, AppState>,
    workspace_root: String,
    checkpoint_id: String,
) -> Result<(), String> {
    let store = state.checkpoints.clone();
    tokio::task::spawn_blocking(move || store.delete_checkpoint(&workspace_root, &checkpoint_id))
        .await
        .map_err(|e| format!("刪除工作區快照失敗：{}", e))?
}

// ── 真實互動式 PTY 終端機指令 ──

#[tauri::command]
pub async fn code_pty_shells(
    state: State<'_, AppState>,
) -> Result<Vec<TerminalShellProfile>, String> {
    let pty = state.pty.clone();
    tokio::task::spawn_blocking(move || pty.list_profiles())
        .await
        .map_err(|e| format!("偵測終端機 Shell 失敗：{}", e))
}

#[tauri::command]
pub async fn code_pty_create(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_root: String,
    shell_id: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<PtySessionSummary, String> {
    let pty = state.pty.clone();
    tokio::task::spawn_blocking(move || {
        pty.create_session(Some(app), &workspace_root, shell_id.as_deref(), cols, rows)
    })
    .await
    .map_err(|e| format!("建立終端機失敗：{}", e))?
}

#[tauri::command]
pub async fn code_pty_write(
    state: State<'_, AppState>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    let pty = state.pty.clone();
    tokio::task::spawn_blocking(move || pty.write_input(&session_id, &data))
        .await
        .map_err(|e| format!("寫入終端機失敗：{}", e))?
}

#[tauri::command]
pub async fn code_pty_resize(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let pty = state.pty.clone();
    tokio::task::spawn_blocking(move || pty.resize(&session_id, cols, rows))
        .await
        .map_err(|e| format!("調整終端機大小失敗：{}", e))?
}

#[tauri::command]
pub async fn code_pty_close(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let pty = state.pty.clone();
    tokio::task::spawn_blocking(move || pty.close_session(&session_id))
        .await
        .map_err(|e| format!("關閉終端機失敗：{}", e))?
}

#[tauri::command]
pub async fn code_pty_list(
    state: State<'_, AppState>,
    workspace_root: Option<String>,
) -> Result<Vec<PtySessionSummary>, String> {
    let pty = state.pty.clone();
    tokio::task::spawn_blocking(move || pty.list_sessions(workspace_root.as_deref()))
        .await
        .map_err(|e| format!("查詢終端機清單失敗：{}", e))
}

#[tauri::command]
pub async fn code_pty_read_replay(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<String, String> {
    let pty = state.pty.clone();
    tokio::task::spawn_blocking(move || pty.read_replay(&session_id))
        .await
        .map_err(|e| format!("讀取終端機緩衝失敗：{}", e))?
}

// ── Phase 3：互動式串流終端任務與多語言診斷解析指令 ──

#[tauri::command]
pub async fn code_task_start(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_root: String,
    command: String,
    label: Option<String>,
) -> Result<CodeTaskSummary, String> {
    state
        .terminal
        .start_task(Some(app), &workspace_root, &command, label.as_deref())
        .await
}

#[tauri::command]
pub async fn code_task_send_input(
    app: AppHandle,
    state: State<'_, AppState>,
    task_id: String,
    input: String,
) -> Result<(), String> {
    state
        .terminal
        .send_input(Some(&app), &task_id, &input)
        .await
}

#[tauri::command]
pub async fn code_task_stop(
    state: State<'_, AppState>,
    task_id: String,
) -> Result<CodeTaskSummary, String> {
    state.terminal.stop_task(&task_id).await
}

#[tauri::command]
pub async fn code_task_list(
    state: State<'_, AppState>,
    workspace_root: Option<String>,
) -> Result<Vec<CodeTaskSummary>, String> {
    Ok(state.terminal.list_tasks(workspace_root.as_deref()).await)
}

#[tauri::command]
pub async fn code_task_read_output(
    state: State<'_, AppState>,
    task_id: String,
    since_seq: Option<u64>,
) -> Result<CodeTaskOutputPage, String> {
    state.terminal.read_output(&task_id, since_seq).await
}

#[tauri::command]
pub async fn code_task_remove(
    state: State<'_, AppState>,
    task_id: String,
) -> Result<(), String> {
    state.terminal.remove_task(&task_id).await
}

#[tauri::command]
pub async fn code_detect_checkers(
    workspace_root: String,
) -> Result<Vec<CodeCheckerOption>, String> {
    tokio::task::spawn_blocking(move || crate::code_diagnostics::detect_checkers(&workspace_root))
        .await
        .map_err(|e| format!("偵測檢查器失敗：{}", e))?
}

#[tauri::command]
pub async fn code_parse_diagnostics(
    workspace_root: String,
    output: String,
) -> Result<Vec<CodeDiagnostic>, String> {
    tokio::task::spawn_blocking(move || {
        let root = crate::code_workspace::canonicalize_workspace_root(&workspace_root)?;
        Ok(crate::code_diagnostics::parse_diagnostics(&output, &root))
    })
    .await
    .map_err(|e| format!("解析診斷輸出失敗：{}", e))?
}

#[tauri::command]
pub async fn code_run_diagnostics(
    workspace_root: String,
    checker: Option<String>,
    command: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<CodeDiagnosticsReport, String> {
    crate::code_diagnostics::run_diagnostics(
        &workspace_root,
        checker.as_deref(),
        command.as_deref(),
        timeout_secs,
    )
    .await
}

// ── 專案受控多 Git Repo 管理指令 ──

#[tauri::command]
pub async fn code_list_repos(
    state: State<'_, AppState>,
    project_id: Option<String>,
) -> Result<Vec<ProjectRepo>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.chat.list_repos(env_id, project_id).await
}

#[tauri::command]
pub async fn code_clone_repo(
    state: State<'_, AppState>,
    project_id: Option<String>,
    remote_url: String,
    display_name: Option<String>,
    branch: Option<String>,
) -> Result<ProjectRepo, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .clone_repo(env_id, project_id, remote_url, display_name, branch)
        .await
}

#[tauri::command]
pub async fn code_init_repo(
    state: State<'_, AppState>,
    project_id: Option<String>,
    display_name: String,
    remote_url: Option<String>,
    default_branch: Option<String>,
) -> Result<ProjectRepo, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .init_repo(env_id, project_id, display_name, remote_url, default_branch)
        .await
}

#[tauri::command]
pub async fn code_link_repo(
    state: State<'_, AppState>,
    project_id: Option<String>,
    local_path: String,
    display_name: Option<String>,
) -> Result<ProjectRepo, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .link_local_repo(env_id, project_id, local_path, display_name)
        .await
}

#[tauri::command]
pub async fn code_update_repo(
    state: State<'_, AppState>,
    repo_id: String,
    display_name: Option<String>,
    remote_name: Option<String>,
    remote_url: Option<String>,
    apply_git_remote: Option<bool>,
) -> Result<ProjectRepo, String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    state
        .chat
        .update_repo_metadata(
            repo_id,
            display_name,
            remote_name,
            remote_url,
            apply_git_remote.unwrap_or(true),
        )
        .await
}

#[tauri::command]
pub async fn code_sync_repo_remote(
    state: State<'_, AppState>,
    repo_id: String,
) -> Result<ProjectRepo, String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    state.chat.sync_repo_remote_from_git(repo_id).await
}

#[tauri::command]
pub async fn code_move_repo(
    state: State<'_, AppState>,
    repo_id: String,
    project_id: Option<String>,
) -> Result<ProjectRepo, String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    state.chat.move_repo(repo_id, project_id).await
}

#[tauri::command]
pub async fn code_inspect_repo_removal(
    state: State<'_, AppState>,
    repo_id: String,
) -> Result<RepoRemovalCheck, String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    state.chat.inspect_repo_removal(repo_id).await
}

#[tauri::command]
pub async fn code_remove_repo(
    state: State<'_, AppState>,
    repo_id: String,
    delete_files: Option<bool>,
) -> Result<(), String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    let delete = delete_files.unwrap_or(false);
    if delete
        && let Ok(repo) = state.chat.get_repo(repo_id.clone()).await
        && repo.storage_mode == RepoStorageMode::Managed
    {
        state.terminal.stop_tasks_for_workspace(&repo.local_path).await;
        let _ = state.rag.clear_code_index(&repo.local_path).await;
    }
    let _ = state.chat.remove_repo(repo_id, delete).await?;
    Ok(())
}

#[tauri::command]
pub async fn code_git_fetch(
    state: State<'_, AppState>,
    repo_id: String,
) -> Result<GitRemoteSyncResult, String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    state.chat.fetch_repo(repo_id).await
}

#[tauri::command]
pub async fn code_git_pull(
    state: State<'_, AppState>,
    repo_id: String,
) -> Result<GitRemoteSyncResult, String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    state.chat.pull_repo(repo_id).await
}

#[tauri::command]
pub async fn code_git_branches(
    state: State<'_, AppState>,
    repo_id: String,
) -> Result<GitBranchListResult, String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    state.chat.list_branches(repo_id).await
}

#[tauri::command]
pub async fn code_git_checkout(
    state: State<'_, AppState>,
    repo_id: String,
    branch: String,
    create_new: Option<bool>,
) -> Result<GitRemoteSyncResult, String> {
    ensure_repo_accessible(&state, &repo_id).await?;
    state
        .chat
        .checkout_branch(repo_id, branch, create_new.unwrap_or(false))
        .await
}

// ── 文本創作管理（Writing Studio）指令 ──

#[tauri::command]
pub async fn writing_list_works(
    state: State<'_, AppState>,
    project_id: Option<String>,
    query: Option<String>,
) -> Result<Vec<WritingWorkSummary>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .list_writing_works(env_id, project_id, query)
        .await
}

#[tauri::command]
pub async fn writing_get_work(
    state: State<'_, AppState>,
    work_id: String,
) -> Result<WritingWorkDetail, String> {
    ensure_writing_work_accessible(&state, &work_id).await?;
    state.chat.get_writing_work(work_id).await
}

#[tauri::command]
pub async fn writing_create_work(
    state: State<'_, AppState>,
    input: WritingWorkInput,
) -> Result<WritingWorkDetail, String> {
    ensure_project_accessible(&state, input.project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.chat.create_writing_work(env_id, input).await
}

#[tauri::command]
pub async fn writing_save_full_work(
    state: State<'_, AppState>,
    input: WritingFullWorkInput,
) -> Result<WritingWorkDetail, String> {
    ensure_project_accessible(&state, input.project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.chat.save_full_writing_work(env_id, input).await
}

#[tauri::command]
pub async fn writing_update_work(
    state: State<'_, AppState>,
    work_id: String,
    input: WritingWorkUpdateInput,
) -> Result<WritingWorkSummary, String> {
    ensure_writing_work_accessible(&state, &work_id).await?;
    state.chat.update_writing_work(work_id, input).await
}

#[tauri::command]
pub async fn writing_move_work(
    state: State<'_, AppState>,
    work_id: String,
    project_id: Option<String>,
    from_project_key: Option<String>,
) -> Result<(), String> {
    ensure_writing_work_accessible(&state, &work_id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    let project_id = state.chat.existing_project(env_id, project_id).await?;
    state
        .chat
        .move_writing_work_from(work_id, from_project_key, project_id)
        .await
}

#[tauri::command]
pub async fn writing_set_work_projects(
    state: State<'_, AppState>,
    work_id: String,
    project_ids: Vec<Option<String>>,
) -> Result<Vec<Option<String>>, String> {
    ensure_writing_work_accessible(&state, &work_id).await?;
    ensure_project_ids_accessible(&state, &project_ids).await?;
    let project_ids = validate_existing_project_ids(&state, project_ids).await?;
    state
        .chat
        .set_writing_work_projects(work_id, project_ids)
        .await
}

#[tauri::command]
pub async fn writing_remove_work_from_project(
    state: State<'_, AppState>,
    work_id: String,
    project_id: Option<String>,
) -> Result<(), String> {
    ensure_writing_work_accessible(&state, &work_id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    state
        .chat
        .remove_writing_work_from_project(work_id, project_id)
        .await
}

#[tauri::command]
pub async fn writing_copy_work(
    state: State<'_, AppState>,
    work_id: String,
    project_id: Option<String>,
) -> Result<WritingWorkSummary, String> {
    ensure_writing_work_accessible(&state, &work_id).await?;
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    let project_id = state.chat.existing_project(env_id, project_id).await?;
    state.chat.copy_writing_work(work_id, project_id).await
}

#[tauri::command]
pub async fn writing_delete_work(
    state: State<'_, AppState>,
    work_id: String,
) -> Result<(), String> {
    ensure_writing_work_accessible(&state, &work_id).await?;
    state.chat.delete_writing_work(work_id).await
}

#[tauri::command]
pub async fn writing_create_chapter(
    state: State<'_, AppState>,
    input: WritingChapterInput,
) -> Result<WritingChapter, String> {
    ensure_writing_work_accessible(&state, &input.work_id).await?;
    state.chat.create_writing_chapter(input).await
}

#[tauri::command]
pub async fn writing_update_chapter(
    state: State<'_, AppState>,
    chapter_id: String,
    input: WritingChapterUpdateInput,
) -> Result<WritingChapter, String> {
    ensure_writing_chapter_accessible(&state, &chapter_id).await?;
    state.chat.update_writing_chapter(chapter_id, input).await
}

#[tauri::command]
pub async fn writing_reorder_chapters(
    state: State<'_, AppState>,
    work_id: String,
    chapter_ids: Vec<String>,
) -> Result<Vec<WritingChapter>, String> {
    ensure_writing_work_accessible(&state, &work_id).await?;
    state.chat.reorder_writing_chapters(work_id, chapter_ids).await
}

#[tauri::command]
pub async fn writing_delete_chapter(
    state: State<'_, AppState>,
    chapter_id: String,
) -> Result<(), String> {
    ensure_writing_chapter_accessible(&state, &chapter_id).await?;
    state.chat.delete_writing_chapter(chapter_id).await
}

#[tauri::command]
pub async fn writing_create_lore(
    state: State<'_, AppState>,
    input: WritingLoreInput,
) -> Result<WritingLoreEntry, String> {
    ensure_writing_work_accessible(&state, &input.work_id).await?;
    state.chat.create_writing_lore(input).await
}

#[tauri::command]
pub async fn writing_update_lore(
    state: State<'_, AppState>,
    lore_id: String,
    input: WritingLoreUpdateInput,
) -> Result<WritingLoreEntry, String> {
    ensure_writing_lore_accessible(&state, &lore_id).await?;
    state.chat.update_writing_lore(lore_id, input).await
}

#[tauri::command]
pub async fn writing_delete_lore(
    state: State<'_, AppState>,
    lore_id: String,
) -> Result<(), String> {
    ensure_writing_lore_accessible(&state, &lore_id).await?;
    state.chat.delete_writing_lore(lore_id).await
}

#[tauri::command]
pub async fn writing_list_shared_lore(
    state: State<'_, AppState>,
    project_id: Option<String>,
) -> Result<Vec<WritingSharedLoreEntry>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.chat.list_writing_shared_lore(env_id, project_id).await
}

#[tauri::command]
pub async fn writing_create_shared_lore(
    state: State<'_, AppState>,
    input: WritingSharedLoreInput,
) -> Result<WritingSharedLoreEntry, String> {
    ensure_project_accessible(&state, input.project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.chat.create_writing_shared_lore(env_id, input).await
}

#[tauri::command]
pub async fn writing_update_shared_lore(
    state: State<'_, AppState>,
    lore_id: String,
    input: WritingLoreUpdateInput,
) -> Result<WritingSharedLoreEntry, String> {
    ensure_writing_shared_lore_accessible(&state, &lore_id).await?;
    state.chat.update_writing_shared_lore(lore_id, input).await
}

#[tauri::command]
pub async fn writing_delete_shared_lore(
    state: State<'_, AppState>,
    lore_id: String,
) -> Result<(), String> {
    ensure_writing_shared_lore_accessible(&state, &lore_id).await?;
    state.chat.delete_writing_shared_lore(lore_id).await
}

/// 把作品的設定卡移到同專案的共用設定集。
#[tauri::command]
pub async fn writing_share_lore(
    state: State<'_, AppState>,
    lore_id: String,
) -> Result<WritingSharedLoreEntry, String> {
    ensure_writing_lore_accessible(&state, &lore_id).await?;
    state.chat.share_writing_lore(lore_id).await
}

#[tauri::command]
pub async fn writing_search(
    state: State<'_, AppState>,
    project_id: Option<String>,
    query: String,
) -> Result<Vec<WritingSearchHit>, String> {
    ensure_project_accessible(&state, project_id.as_deref()).await?;
    let env_id = state.environments.active_environment_id();
    state.chat.search_writing(env_id, project_id, query).await
}

#[tauri::command]
pub async fn writing_pick_import_files() -> Result<Vec<WritingImportedFile>, String> {
    const MAX_IMPORT_BYTES: u64 = 10 * 1024 * 1024;
    tokio::task::spawn_blocking(move || {
        let Some(paths) = rfd::FileDialog::new()
            .set_title("匯入文本檔案")
            .add_filter("Markdown / 純文字 (*.md, *.txt)", &["md", "markdown", "txt"])
            .pick_files()
        else {
            return Ok(Vec::new());
        };
        let mut results = Vec::with_capacity(paths.len());
        for path in paths {
            let meta = std::fs::metadata(&path)
                .map_err(|e| format!("讀取檔案資訊失敗 ({}): {}", path.display(), e))?;
            if meta.len() > MAX_IMPORT_BYTES {
                return Err(format!("檔案過大（上限 10 MiB）：{}", path.display()));
            }
            let bytes = std::fs::read(&path)
                .map_err(|e| format!("讀取檔案失敗 ({}): {}", path.display(), e))?;
            let text = String::from_utf8(bytes)
                .map_err(|_| format!("檔案不是有效的 UTF-8 編碼：{}", path.display()))?;
            let content = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
            let filename = path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "imported.md".to_string());
            let stem = path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "未命名文稿".to_string());
            results.push(WritingImportedFile {
                filename,
                stem,
                content,
            });
        }
        Ok(results)
    })
    .await
    .map_err(|e| format!("匯入檔案作業異常：{}", e))?
}

#[tauri::command]
pub async fn writing_export_file(
    suggested_name: String,
    format: String,
    content: String,
) -> Result<Option<String>, String> {
    let fmt = format.trim().to_lowercase();
    let (ext, filter_name) = match fmt.as_str() {
        "md" | "markdown" => ("md", "Markdown 文件 (*.md)"),
        "txt" | "text" => ("txt", "純文字檔案 (*.txt)"),
        other => return Err(format!("不支援的匯出格式：{}", other)),
    };
    let file_name = sanitize_writing_filename(&suggested_name, ext);

    tokio::task::spawn_blocking(move || {
        let Some(path_buf) = rfd::FileDialog::new()
            .set_title("匯出文本創作")
            .add_filter(filter_name, &[ext])
            .set_file_name(&file_name)
            .save_file()
        else {
            return Ok(None);
        };
        std::fs::write(&path_buf, content.as_bytes())
            .map_err(|e| format!("無法寫入匯出檔案 {}: {}", path_buf.display(), e))?;
        Ok(Some(path_buf.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("匯出檔案作業異常：{}", e))?
}

// ── 外部代理（Antigravity / OpenCode / Claude Code / GitHub Copilot）對話匯入、檢視與交接接續 ──

#[tauri::command]
pub fn agent_import_default_source(source: Option<String>) -> Result<String, String> {
    let key = normalize_agent_source(source.as_deref())?;
    Ok(default_agent_source_dir_for(key))
}

#[tauri::command]
pub async fn agent_import_scan(
    state: State<'_, AppState>,
    source: Option<String>,
    source_dir: String,
) -> Result<AgentImportScan, String> {
    state.chat.scan_agent_source(source, source_dir).await
}

#[tauri::command]
pub async fn agent_import_run(
    state: State<'_, AppState>,
    source: Option<String>,
    source_dir: String,
    source_ids: Vec<String>,
    folder_id: Option<String>,
    force: Option<bool>,
) -> Result<AgentImportResult, String> {
    state
        .chat
        .import_agent_conversations(
            source,
            source_dir,
            source_ids,
            folder_id,
            force.unwrap_or(false),
        )
        .await
}

#[tauri::command]
pub async fn agent_media_read(
    state: State<'_, AppState>,
    media_id: String,
) -> Result<Response, String> {
    state
        .chat
        .read_agent_media(media_id)
        .await
        .map(Response::new)
}

#[tauri::command]
pub async fn agent_folder_list(state: State<'_, AppState>) -> Result<Vec<AgentFolder>, String> {
    state.chat.list_agent_folders().await
}

#[tauri::command]
pub async fn agent_folder_create(
    state: State<'_, AppState>,
    name: String,
    parent_id: Option<String>,
) -> Result<AgentFolder, String> {
    state.chat.create_agent_folder(name, parent_id).await
}

#[tauri::command]
pub async fn agent_folder_rename(
    state: State<'_, AppState>,
    id: String,
    name: String,
) -> Result<AgentFolder, String> {
    state.chat.rename_agent_folder(id, name).await
}

#[tauri::command]
pub async fn agent_folder_move(
    state: State<'_, AppState>,
    id: String,
    parent_id: Option<String>,
) -> Result<AgentFolder, String> {
    state.chat.move_agent_folder(id, parent_id).await
}

#[tauri::command]
pub async fn agent_folder_delete(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    state.chat.delete_agent_folder(id).await
}

#[tauri::command]
pub async fn agent_conversation_move(
    state: State<'_, AppState>,
    ids: Vec<String>,
    folder_id: Option<String>,
) -> Result<usize, String> {
    state.chat.move_agent_conversations(ids, folder_id).await
}

#[tauri::command]
pub async fn agent_conversation_list(
    state: State<'_, AppState>,
    query: Option<String>,
    linked: Option<bool>,
    include_subagents: bool,
    source: Option<String>,
) -> Result<Vec<AgentConversationSummary>, String> {
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .list_agent_conversations_for_env(
            query,
            linked,
            include_subagents,
            Some(env_id),
            source,
        )
        .await
}

#[tauri::command]
pub async fn agent_conversation_get(
    state: State<'_, AppState>,
    id: String,
) -> Result<AgentConversationDetail, String> {
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .get_agent_conversation_for_env(id, Some(env_id))
        .await
}

#[tauri::command]
pub async fn agent_conversation_delete(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    state.chat.delete_agent_conversation(id).await
}

#[tauri::command]
pub async fn agent_conversation_delete_many(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<usize, String> {
    state.chat.delete_agent_conversations(ids).await
}

#[tauri::command]
pub async fn agent_conversation_link(
    state: State<'_, AppState>,
    id: String,
    repo_id: Option<String>,
) -> Result<AgentConversationSummary, String> {
    if let Some(ref rid) = repo_id {
        ensure_repo_accessible(&state, rid).await?;
    }
    state.chat.link_agent_conversation(id, repo_id).await
}

#[tauri::command]
pub async fn agent_conversation_link_many(
    state: State<'_, AppState>,
    ids: Vec<String>,
    repo_id: Option<String>,
) -> Result<usize, String> {
    if let Some(ref rid) = repo_id {
        ensure_repo_accessible(&state, rid).await?;
    }
    state.chat.link_agent_conversations(ids, repo_id).await
}

#[tauri::command]
pub async fn agent_conversation_link_targets(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<AgentLinkTarget>, String> {
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .agent_link_targets_for_env(id, Some(env_id))
        .await
}

#[tauri::command]
pub async fn agent_conversation_batch_link_targets(
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<Vec<AgentLinkTarget>, String> {
    let env_id = state.environments.active_environment_id();
    state
        .chat
        .agent_batch_link_targets_for_env(ids, Some(env_id))
        .await
}

#[tauri::command]
pub async fn agent_conversation_handoff(
    state: State<'_, AppState>,
    id: String,
    budget_chars: Option<usize>,
) -> Result<String, String> {
    state.chat.agent_handoff(id, budget_chars).await
}

#[tauri::command]
pub async fn agent_conversation_continue(
    state: State<'_, AppState>,
    id: String,
    budget_chars: Option<usize>,
) -> Result<AgentContinueResult, String> {
    let detail = state.chat.get_agent_conversation(id.clone()).await?;
    if let Some(ref rid) = detail.summary.repo_id {
        ensure_repo_accessible(&state, rid).await?;
    }
    state.chat.continue_agent_conversation(id, budget_chars).await
}

#[tauri::command]
pub async fn backup_export(
    state: State<'_, AppState>,
    options: BackupExportOptions,
    default_filename: Option<String>,
) -> Result<Option<BackupExportResult>, String> {
    validate_export_options(&options)?;
    let chosen_path = tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new()
            .set_title("匯出專案與外部對話備份")
            .add_filter("Gufo 備份檔 (*.gufobak)", &["gufobak"])
            .add_filter("ZIP 壓縮檔 (*.zip)", &["zip"]);
        if let Some(name) = default_filename.as_deref() {
            let clean = name.trim();
            if !clean.is_empty() {
                dialog = dialog.set_file_name(clean);
            }
        }
        dialog.save_file()
    })
    .await
    .map_err(|e| format!("開啟儲存對話框失敗：{}", e))?;

    let Some(path) = chosen_path else {
        return Ok(None);
    };

    let env_id = state.environments.active_environment_id();
    let env_name = state
        .chat
        .get_environment_name(env_id.clone())
        .await?
        .unwrap_or_else(|| PUBLIC_ENVIRONMENT_NAME.to_string());
    let result = export_backup(
        &state.chat,
        &state.gallery,
        path,
        options,
        env_id,
        env_name,
    )
    .await?;
    Ok(Some(result))
}

#[tauri::command]
pub async fn backup_pick_and_inspect() -> Result<Option<BackupInspectResult>, String> {
    let chosen_path = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("選擇 Gufo 備份檔")
            .add_filter("Gufo 備份檔 (*.gufobak, *.zip)", &["gufobak", "zip"])
            .pick_file()
    })
    .await
    .map_err(|e| format!("開啟檔案選擇對話框失敗：{}", e))?;

    let Some(path) = chosen_path else {
        return Ok(None);
    };

    let result = inspect_backup(path).await?;
    Ok(Some(result))
}

#[tauri::command]
pub async fn backup_restore(
    state: State<'_, AppState>,
    file_path: String,
    options: BackupRestoreOptions,
) -> Result<BackupRestoreResult, String> {
    let env_id = state.environments.active_environment_id();
    restore_backup(
        &state.chat,
        &state.gallery,
        std::path::PathBuf::from(file_path),
        options,
        env_id,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_decode_base64_plain_and_data_url() {
        assert_eq!(decode_base64("SGVsbG8=").unwrap(), b"Hello");
        assert_eq!(decode_base64("SGVsbG8h").unwrap(), b"Hello!");
        assert_eq!(decode_base64("  SGVs\nbG8sIFdvcmxkIQ==  ").unwrap(), b"Hello, World!");
        assert_eq!(
            decode_base64("data:image/png;base64,iVBORw0KGgo=").unwrap(),
            vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
        );
        assert_eq!(decode_base64("").unwrap(), Vec::<u8>::new());

        assert!(decode_base64("abc").is_err());
        assert!(decode_base64("data:image/png,abc").is_err());
        assert!(decode_base64("SGVs!G8=").is_err());
        assert!(decode_base64("SG==bG8=").is_err());
    }
}
