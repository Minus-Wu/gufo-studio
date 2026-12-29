pub mod agent_import;
mod agent_sources;
pub mod backup;
pub mod chat_media;
pub mod chat_store;
pub mod code_checkpoints;
pub mod code_diagnostics;
pub mod code_pty;
pub mod code_terminal;
pub mod code_workspace;
mod commands;
pub mod config_file;
pub mod engine_role;
pub mod environment_lock;
pub mod environments;
pub mod gufo_manager;
pub mod hardware_monitor;
pub mod https_proxy;
pub mod image_gallery;
pub mod mcp_client;
pub mod media_store;
pub mod model_hub;
mod process_control;
pub mod project_repos;
pub mod project_shards;
pub mod projects;
pub mod rag;
pub mod rag_parser;
pub mod rag_presets;
pub mod rag_store;
pub mod safetensors_inspect;
mod tray;
pub mod web_search;
pub mod window_privacy;
pub mod window_state;
pub mod writing_shared_lore;
pub mod writing_store;

use chat_store::ChatStore;
use code_checkpoints::CodeCheckpointStore;
use code_pty::CodePtyManager;
use code_terminal::CodeTerminalManager;
use gufo_manager::GufoManager;
use hardware_monitor::HardwareMonitor;
use image_gallery::ImageGalleryStore;
use mcp_client::McpManager;
use model_hub::ModelHub;
use environment_lock::{EnvironmentManager, HideLock};
use rag::RagManager;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use web_search::WebSearchManager;

/// 視窗移動/縮放事件會連續大量觸發，延遲 500ms 後只寫入最後一次狀態。
const WINDOW_STATE_SAVE_DEBOUNCE_MS: u64 = 500;

pub struct AppState {
    pub manager: Arc<GufoManager>,
    pub rag: Arc<RagManager>,
    pub web_search: Arc<WebSearchManager>,
    pub hub: Arc<ModelHub>,
    pub chat: Arc<ChatStore>,
    pub gallery: Arc<ImageGalleryStore>,
    pub hardware: Arc<HardwareMonitor>,
    pub mcp: Arc<McpManager>,
    pub checkpoints: Arc<CodeCheckpointStore>,
    pub pty: Arc<CodePtyManager>,
    pub terminal: Arc<CodeTerminalManager>,
    pub environments: Arc<EnvironmentManager>,
    pub preview_privacy: Arc<window_privacy::PreviewPrivacyController>,
}

/// 視窗最小化或隱藏至系統匣時，若使用者啟用「最小化自動上鎖」且目前環境有密碼保護，
/// 立即關閉目前環境退回「公開」並通知前端清場。
/// 有生成工作進行中時改為遮住畫面，關閉環境會中斷工作並遺失結果。
pub(crate) fn trigger_auto_lock_on_hide(app: &AppHandle) {
    let state = app.state::<AppState>();
    match state.environments.lock_on_hide() {
        HideLock::None => {}
        HideLock::Covered => {
            let _ = app.emit("environment-covered", ());
        }
        HideLock::Closed(prev_env) => {
            let chat = state.chat.clone();
            let pty = state.pty.clone();
            let terminal = state.terminal.clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(paths) = chat.list_environment_managed_repo_paths(prev_env).await {
                    for path in paths {
                        pty.close_sessions_for_workspace(&path);
                        terminal.stop_tasks_for_workspace(&path).await;
                    }
                }
            });
            let _ = app.emit("environment-locked", "minimize");
        }
    }
    window_privacy::sync_window_preview_privacy(app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let manager = Arc::new(GufoManager::new());
    let rag = Arc::new(RagManager::new());
    let web_search = Arc::new(WebSearchManager::new());
    let hub = Arc::new(ModelHub::new());
    let chat = Arc::new(ChatStore::new());
    let gallery = Arc::new(ImageGalleryStore::new());
    let hardware = Arc::new(HardwareMonitor::new());
    let mcp = Arc::new(McpManager::new());
    let checkpoints = Arc::new(CodeCheckpointStore::new());
    let pty = Arc::new(CodePtyManager::new());
    let terminal = Arc::new(CodeTerminalManager::new());
    let environments = Arc::new(EnvironmentManager::new());
    let preview_privacy = Arc::new(window_privacy::PreviewPrivacyController::new());
    let manager_for_exit = manager.clone();
    let rag_for_exit = rag.clone();
    let mcp_for_exit = mcp.clone();
    let pty_for_exit = pty.clone();
    let terminal_for_exit = terminal.clone();

    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    builder
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            manager: manager.clone(),
            rag,
            web_search,
            hub,
            chat,
            gallery,
            hardware,
            mcp,
            checkpoints,
            pty,
            terminal,
            environments,
            preview_privacy,
        })
        .setup(|app| {
            let initial_config =
                tauri::async_runtime::block_on(app.state::<AppState>().manager.get_config());

            // 初始化系統匣 (Tray Icon)
            tray::setup_tray(
                app.handle(),
                &tray::TrayEnginesSnapshot::new(&initial_config, |_| {
                    gufo_manager::ServerStateEnum::Stopped
                }),
            )?;

            // 監聽視窗關閉事件：關閉時隱藏視窗至 Tray，而非直接退出
            if let Some(window) = app.get_webview_window("main") {
                // 安裝 Windows 工作列／Alt+Tab 縮圖預覽隱私保護子類別
                window_privacy::install_window_preview_guard(&window);

                // 啟動時還原上次關閉時的位置與尺寸，若超出螢幕則移動至第一個螢幕
                window_state::restore_window_state(&window);

                // 若設定不自動開啟 GUI，則啟動後自動隱藏至系統匣 (Tray)
                if !initial_config.auto_open_gui {
                    let _ = window.hide();
                }

                let win_clone = window.clone();
                let app_for_win = app.handle().clone();
                let save_ticket = Arc::new(AtomicU64::new(0));
                window.on_window_event(move |event| {
                    match event {
                        WindowEvent::CloseRequested { api, .. } => {
                            api.prevent_close();
                            // 隱藏至 Tray 前記錄當前視窗狀態並依設定鎖定隱私空間
                            save_ticket.fetch_add(1, Ordering::SeqCst);
                            window_state::save_window_state(&win_clone);
                            trigger_auto_lock_on_hide(&app_for_win);
                            let _ = win_clone.hide();
                        }
                        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                            if matches!(event, WindowEvent::Resized(_)) {
                                if win_clone.is_minimized().unwrap_or(false) {
                                    trigger_auto_lock_on_hide(&app_for_win);
                                }
                                window_privacy::sync_window_preview_privacy(&app_for_win);
                            }
                            let ticket = save_ticket.fetch_add(1, Ordering::SeqCst) + 1;
                            let ticket_ref = save_ticket.clone();
                            let win = win_clone.clone();
                            tauri::async_runtime::spawn(async move {
                                tokio::time::sleep(std::time::Duration::from_millis(
                                    WINDOW_STATE_SAVE_DEBOUNCE_MS,
                                ))
                                .await;
                                if ticket_ref.load(Ordering::SeqCst) == ticket {
                                    window_state::save_window_state(&win);
                                }
                            });
                        }
                        WindowEvent::Focused(true) => {
                            window_privacy::sync_window_preview_privacy(&app_for_win);
                        }
                        _ => {}
                    }
                });
            }

            // 檢查是否啟動後自動啟動推論伺服器，否則主動探測背景是否已有運行中的 Gufo 伺服器以同步狀態
            let app_handle = app.handle().clone();
            let state = app.state::<AppState>();
            let manager_clone = state.manager.clone();
            let rag_clone = state.rag.clone();
            tauri::async_runtime::spawn(async move {
                rag_clone.set_app_handle(app_handle.clone()).await;
                rag_clone.set_gufo_manager(manager_clone.clone()).await;
                manager_clone.start_idle_sweeper(app_handle.clone());
                rag_clone.start_saved_watchers().await;
                // 稍微延遲 500ms 確保系統匣、前端與事件通道就緒
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                manager_clone.launch_engines_on_startup(&app_handle).await;
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::reset_config,
            commands::get_config,
            commands::has_saved_config,
            commands::get_config_file_issues,
            commands::save_config,
            commands::get_server_status,
            commands::start_server,
            commands::stop_server,
            commands::check_health,
            commands::find_local_model,
            commands::get_engine_status,
            commands::start_engine,
            commands::stop_engine,
            commands::regenerate_https_cert,
            commands::get_recent_logs,
            commands::get_recent_metrics,
            commands::check_path_exists,
            commands::inspect_gufo_binary,
            commands::select_file,
            commands::select_folder,
            commands::save_base64_image,
            commands::rag_get_config,
            commands::rag_save_config,
            commands::rag_test_embedding,
            commands::rag_test_rerank,
            commands::rag_rerank_documents,
            commands::rag_list_kbs,
            commands::rag_list_starter_presets,
            commands::rag_install_starter_presets,
            commands::rag_get_kb,
            commands::rag_create_kb,
            commands::rag_delete_kb,
            commands::rag_pick_files,
            commands::rag_pick_folder,
            commands::rag_add_files,
            commands::rag_add_folder,
            commands::rag_add_text,
            commands::rag_get_doc_chunks,
            commands::rag_delete_document,
            commands::rag_reindex_kb,
            commands::rag_search,
            commands::rag_set_watch_folder,
            commands::rag_sync_watched_folder,
            commands::web_search_get_config,
            commands::web_search_save_config,
            commands::web_search_clear_cache,
            commands::web_search_query,
            commands::hub_list_models,
            commands::hub_list_extensions,
            commands::hub_diagnose,
            commands::hub_start_task,
            commands::hub_cancel_task,
            commands::hub_task_running,
            commands::environment_state,
            commands::environment_create,
            commands::environment_update,
            commands::environment_set_password,
            commands::environment_change_password,
            commands::environment_remove_password,
            commands::environment_delete,
            commands::environment_close_current,
            commands::environment_switch,
            commands::environment_update_lock_settings,
            commands::environment_set_busy,
            commands::environment_cover,
            commands::environment_uncover,
            commands::project_move_environment,
            commands::project_list,
            commands::project_create,
            commands::project_update,
            commands::project_get_general_tab_prefs,
            commands::project_set_tab_prefs,
            commands::project_overview,
            commands::project_delete,
            commands::media_save_item,
            commands::media_list,
            commands::media_read_audio,
            commands::media_move_item,
            commands::media_set_item_projects,
            commands::media_remove_item_from_project,
            commands::media_copy_item,
            commands::media_delete_items,
            commands::chat_list_sessions,
            commands::chat_move_session,
            commands::chat_set_session_projects,
            commands::chat_remove_session_from_project,
            commands::chat_copy_session,
            commands::chat_get_session,
            commands::chat_create_session,
            commands::chat_update_session,
            commands::chat_delete_session,
            commands::chat_save_messages,
            commands::chat_export_session,
            commands::chat_list_prompt_templates,
            commands::chat_upsert_prompt_template,
            commands::chat_delete_prompt_template,
            commands::image_gallery_get_settings,
            commands::image_gallery_save_settings,
            commands::image_gallery_save_item,
            commands::image_gallery_move_item,
            commands::image_gallery_set_item_projects,
            commands::image_gallery_add_items_to_projects,
            commands::image_gallery_remove_item_from_project,
            commands::image_gallery_copy_item,
            commands::image_gallery_list,
            commands::image_gallery_folder_list,
            commands::image_gallery_folder_counts,
            commands::image_gallery_folder_create,
            commands::image_gallery_folder_rename,
            commands::image_gallery_folder_move,
            commands::image_gallery_folder_delete,
            commands::image_gallery_move_to_folder,
            commands::image_gallery_toggle_favorite,
            commands::image_gallery_update_tags,
            commands::image_gallery_batch_update_tags,
            commands::image_gallery_list_tags,
            commands::image_gallery_delete_item,
            commands::image_gallery_clear,
            commands::image_gallery_get_thumbnail,
            commands::image_gallery_read_full,
            commands::image_gallery_read_references,
            commands::image_gallery_export_png,
            commands::image_gallery_export_bundle,
            commands::image_gallery_read_bundle,
            commands::image_read_png_metadata,
            commands::get_hardware_telemetry,
            commands::check_image_memory,
            commands::get_disk_cache_stats,
            commands::clear_disk_cache,
            commands::test_api_endpoint,
            commands::mcp_get_config,
            commands::mcp_save_config,
            commands::mcp_list_servers_status,
            commands::mcp_connect_server,
            commands::mcp_disconnect_server,
            commands::mcp_refresh_tools,
            commands::mcp_list_all_tools,
            commands::mcp_call_tool,
            commands::wake_sidecar_engine,
            commands::restart_image_engine,
            commands::touch_sidecar_activity,
            commands::inspect_image_model_path,
            commands::scan_local_image_models,
            commands::scan_local_lora_files,
            commands::code_list_files,
            commands::code_read_file,
            commands::code_read_image,
            commands::code_write_image,
            commands::code_search,
            commands::code_preview_edit,
            commands::code_edit_file,
            commands::code_preview_write,
            commands::code_write_file,
            commands::code_git_info,
            commands::code_run_command,
            commands::code_save_snippet,
            commands::code_get_index_status,
            commands::code_sync_index,
            commands::code_search_index,
            commands::code_clear_index,
            commands::code_create_checkpoint,
            commands::code_append_checkpoint_file,
            commands::code_list_checkpoints,
            commands::code_preview_restore_checkpoint,
            commands::code_restore_checkpoint,
            commands::code_delete_checkpoint,
            commands::code_pty_shells,
            commands::code_pty_create,
            commands::code_pty_write,
            commands::code_pty_resize,
            commands::code_pty_close,
            commands::code_pty_list,
            commands::code_pty_read_replay,
            commands::code_task_start,
            commands::code_task_send_input,
            commands::code_task_stop,
            commands::code_task_list,
            commands::code_task_read_output,
            commands::code_task_remove,
            commands::code_detect_checkers,
            commands::code_parse_diagnostics,
            commands::code_run_diagnostics,
            commands::code_list_repos,
            commands::code_clone_repo,
            commands::code_init_repo,
            commands::code_link_repo,
            commands::code_update_repo,
            commands::code_sync_repo_remote,
            commands::code_move_repo,
            commands::code_inspect_repo_removal,
            commands::code_remove_repo,
            commands::code_git_fetch,
            commands::code_git_pull,
            commands::code_git_branches,
            commands::code_git_checkout,
            commands::writing_list_works,
            commands::writing_get_work,
            commands::writing_create_work,
            commands::writing_save_full_work,
            commands::writing_update_work,
            commands::writing_move_work,
            commands::writing_set_work_projects,
            commands::writing_remove_work_from_project,
            commands::writing_copy_work,
            commands::writing_delete_work,
            commands::writing_create_chapter,
            commands::writing_update_chapter,
            commands::writing_reorder_chapters,
            commands::writing_delete_chapter,
            commands::writing_create_lore,
            commands::writing_update_lore,
            commands::writing_delete_lore,
            commands::writing_list_shared_lore,
            commands::writing_create_shared_lore,
            commands::writing_update_shared_lore,
            commands::writing_delete_shared_lore,
            commands::writing_share_lore,
            commands::writing_search,
            commands::writing_pick_import_files,
            commands::writing_export_file,
            commands::agent_import_default_source,
            commands::agent_import_scan,
            commands::agent_import_run,
            commands::agent_media_read,
            commands::agent_folder_list,
            commands::agent_folder_create,
            commands::agent_folder_rename,
            commands::agent_folder_move,
            commands::agent_folder_delete,
            commands::agent_conversation_move,
            commands::agent_conversation_list,
            commands::agent_conversation_get,
            commands::agent_conversation_delete,
            commands::agent_conversation_delete_many,
            commands::agent_conversation_link,
            commands::agent_conversation_link_many,
            commands::agent_conversation_link_targets,
            commands::agent_conversation_batch_link_targets,
            commands::agent_conversation_handoff,
            commands::agent_conversation_continue,
            commands::backup_export,
            commands::backup_pick_and_inspect,
            commands::backup_restore,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                // 退出前確保儲存最新視窗狀態
                if let Some(window) = app_handle.get_webview_window("main") {
                    window_state::save_window_state(&window);
                }
                // 當 App 徹底退出時，確保終止所有 gufo.exe 子程序與資料夾監看器，避免 GPU 顯存與執行緒殘留
                let manager = manager_for_exit.clone();
                let rag = rag_for_exit.clone();
                let mcp = mcp_for_exit.clone();
                let pty = pty_for_exit.clone();
                let terminal = terminal_for_exit.clone();
                tauri::async_runtime::block_on(async move {
                    pty.close_all();
                    terminal.stop_all().await;
                    mcp.disconnect_all().await;
                    rag.stop_all_watchers().await;
                    manager.stop_all(None).await;
                });
            }
        });
}
