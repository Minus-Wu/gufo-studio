pub mod chat_store;
mod commands;
pub mod config_file;
pub mod gufo_manager;
pub mod hardware_monitor;
pub mod https_proxy;
pub mod image_gallery;
pub mod mcp_client;
pub mod model_hub;
mod process_control;
pub mod rag;
pub mod rag_parser;
pub mod rag_store;
pub mod safetensors_inspect;
mod tray;
pub mod web_search;
pub mod window_state;

use chat_store::ChatStore;
use gufo_manager::GufoManager;
use hardware_monitor::HardwareMonitor;
use image_gallery::ImageGalleryStore;
use mcp_client::McpManager;
use model_hub::ModelHub;
use rag::RagManager;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{Manager, WindowEvent};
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
    let manager_for_exit = manager.clone();
    let rag_for_exit = rag.clone();
    let mcp_for_exit = mcp.clone();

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
        })
        .setup(|app| {
            let initial_config =
                tauri::async_runtime::block_on(app.state::<AppState>().manager.get_config());

            // 初始化系統匣 (Tray Icon)
            tray::setup_tray(
                app.handle(),
                &tray::TrayEnginesSnapshot {
                    primary_state: gufo_manager::ServerStateEnum::Stopped,
                    primary_port: initial_config.port,
                    https_port: initial_config.https_enabled.then_some(initial_config.https_port),
                    image_state: gufo_manager::ServerStateEnum::Stopped,
                    image_port: initial_config.image_server.port,
                    rerank_state: gufo_manager::ServerStateEnum::Stopped,
                    rerank_port: initial_config.rerank_server.port,
                    embedding_state: gufo_manager::ServerStateEnum::Stopped,
                    embedding_port: initial_config.embedding_server.port,
                    asr_state: gufo_manager::ServerStateEnum::Stopped,
                    asr_port: initial_config.asr_server.port,
                    tts_state: gufo_manager::ServerStateEnum::Stopped,
                    tts_port: initial_config.tts_server.port,
                    music_state: gufo_manager::ServerStateEnum::Stopped,
                    music_port: initial_config.music_server.port,
                },
            )?;

            // 監聽視窗關閉事件：關閉時隱藏視窗至 Tray，而非直接退出
            if let Some(window) = app.get_webview_window("main") {
                // 啟動時還原上次關閉時的位置與尺寸，若超出螢幕則移動至第一個螢幕
                window_state::restore_window_state(&window);

                // 若設定不自動開啟 GUI，則啟動後自動隱藏至系統匣 (Tray)
                if !initial_config.auto_open_gui {
                    let _ = window.hide();
                }

                let win_clone = window.clone();
                let save_ticket = Arc::new(AtomicU64::new(0));
                window.on_window_event(move |event| {
                    match event {
                        WindowEvent::CloseRequested { api, .. } => {
                            api.prevent_close();
                            // 隱藏至 Tray 前記錄當前視窗狀態
                            save_ticket.fetch_add(1, Ordering::SeqCst);
                            window_state::save_window_state(&win_clone);
                            let _ = win_clone.hide();
                        }
                        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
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
                        _ => {}
                    }
                });
            }

            // 檢查是否啟動後自動啟動推論伺服器，否則主動探測背景是否已有運行中的 Gufo 伺服器以同步狀態
            let app_handle = app.handle().clone();
            let state = app.state::<AppState>();
            let manager_clone = state.manager.clone();
            let rag_clone = state.rag.clone();
            let auto_start = initial_config.auto_start_server;
            let image_auto_start = initial_config.image_server.auto_start;
            let rerank_auto_start = initial_config.rerank_server.auto_start;
            let embedding_auto_start = initial_config.embedding_server.auto_start;
            let asr_auto_start = initial_config.asr_server.auto_start;
            let tts_auto_start = initial_config.tts_server.auto_start;
            let music_auto_start = initial_config.music_server.auto_start;
            tauri::async_runtime::spawn(async move {
                rag_clone.set_app_handle(app_handle.clone()).await;
                rag_clone.set_gufo_manager(manager_clone.clone()).await;
                manager_clone.start_idle_sweeper(app_handle.clone());
                rag_clone.start_saved_watchers().await;
                // 稍微延遲 500ms 確保系統匣、前端與事件通道就緒
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                let primary_fut = {
                    let manager = manager_clone.clone();
                    let app = app_handle.clone();
                    async move {
                        if auto_start {
                            let _ = manager.start(app, None).await;
                        } else {
                            manager.sync_existing_server_on_startup(app).await;
                        }
                    }
                };
                let image_fut = {
                    let manager = manager_clone.clone();
                    let app = app_handle.clone();
                    async move {
                        if image_auto_start {
                            let _ = manager.start_image(app, None).await;
                        } else {
                            manager.sync_existing_image_server_on_startup(app).await;
                        }
                    }
                };
                let rerank_fut = {
                    let manager = manager_clone.clone();
                    let app = app_handle.clone();
                    async move {
                        if rerank_auto_start {
                            let _ = manager.start_rerank(app, None).await;
                        } else {
                            manager.sync_existing_rerank_server_on_startup(app).await;
                        }
                    }
                };
                let embedding_fut = {
                    let manager = manager_clone.clone();
                    let app = app_handle.clone();
                    async move {
                        if embedding_auto_start {
                            let _ = manager.start_embedding(app, None).await;
                        } else {
                            manager.sync_existing_embedding_server_on_startup(app).await;
                        }
                    }
                };
                let asr_fut = {
                    let manager = manager_clone.clone();
                    let app = app_handle.clone();
                    async move {
                        if asr_auto_start {
                            let _ = manager.start_asr(app, None).await;
                        } else {
                            manager.sync_existing_asr_server_on_startup(app).await;
                        }
                    }
                };
                let tts_fut = {
                    let manager = manager_clone.clone();
                    let app = app_handle.clone();
                    async move {
                        if tts_auto_start {
                            let _ = manager.start_tts(app, None).await;
                        } else {
                            manager.sync_existing_tts_server_on_startup(app).await;
                        }
                    }
                };
                let music_fut = {
                    let manager = manager_clone;
                    let app = app_handle;
                    async move {
                        if music_auto_start {
                            let _ = manager.start_music(app, None).await;
                        } else {
                            manager.sync_existing_music_server_on_startup(app).await;
                        }
                    }
                };
                tokio::join!(
                    primary_fut,
                    image_fut,
                    rerank_fut,
                    embedding_fut,
                    asr_fut,
                    tts_fut,
                    music_fut,
                );
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_default_config,
            commands::get_config,
            commands::has_saved_config,
            commands::get_config_file_issues,
            commands::save_config,
            commands::get_server_status,
            commands::start_server,
            commands::stop_server,
            commands::check_health,
            commands::get_image_server_status,
            commands::start_image_server,
            commands::stop_image_server,
            commands::get_rerank_server_status,
            commands::start_rerank_server,
            commands::stop_rerank_server,
            commands::get_embedding_server_status,
            commands::start_embedding_server,
            commands::stop_embedding_server,
            commands::get_asr_server_status,
            commands::start_asr_server,
            commands::stop_asr_server,
            commands::get_tts_server_status,
            commands::start_tts_server,
            commands::stop_tts_server,
            commands::get_music_server_status,
            commands::start_music_server,
            commands::stop_music_server,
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
            commands::chat_list_sessions,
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
            commands::image_gallery_list,
            commands::image_gallery_toggle_favorite,
            commands::image_gallery_delete_item,
            commands::image_gallery_clear,
            commands::image_gallery_get_thumbnail,
            commands::image_gallery_read_full,
            commands::image_gallery_export_png,
            commands::image_read_png_metadata,
            commands::get_hardware_telemetry,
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
            commands::touch_sidecar_activity,
            commands::inspect_image_model_path,
            commands::scan_local_image_models,
            commands::scan_local_lora_files,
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
                tauri::async_runtime::block_on(async move {
                    mcp.disconnect_all().await;
                    rag.stop_all_watchers().await;
                    manager.stop_all(None).await;
                });
            }
        });
}
