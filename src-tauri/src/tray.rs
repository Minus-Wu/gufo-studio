use crate::gufo_manager::ServerStateEnum;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Wry,
};

#[derive(Debug, Clone)]
pub struct TrayEnginesSnapshot {
    pub primary_state: ServerStateEnum,
    pub primary_port: u16,
    pub https_port: Option<u16>,
    pub image_state: ServerStateEnum,
    pub image_port: u16,
    pub rerank_state: ServerStateEnum,
    pub rerank_port: u16,
    pub embedding_state: ServerStateEnum,
    pub embedding_port: u16,
    pub asr_state: ServerStateEnum,
    pub asr_port: u16,
    pub tts_state: ServerStateEnum,
    pub tts_port: u16,
    pub music_state: ServerStateEnum,
    pub music_port: u16,
}

#[allow(dead_code)]
pub struct TrayMenuState {
    pub status_item: MenuItem<Wry>,
    pub image_status_item: MenuItem<Wry>,
    pub rerank_status_item: MenuItem<Wry>,
    pub embedding_status_item: MenuItem<Wry>,
    pub asr_status_item: MenuItem<Wry>,
    pub tts_status_item: MenuItem<Wry>,
    pub music_status_item: MenuItem<Wry>,
    pub toggle_server_item: MenuItem<Wry>,
    pub stop_all_item: MenuItem<Wry>,
}

pub fn format_tray_labels(
    server_state: &ServerStateEnum,
    port: u16,
    https_port: Option<u16>,
) -> (String, &'static str, String) {
    let port_desc = match https_port {
        Some(hp) => format!("HTTP {} / HTTPS {}", port, hp),
        None => format!("Port {}", port),
    };
    match server_state {
        ServerStateEnum::Running => (
            format!("對話引擎: 運行中 ({})", port_desc),
            "停止推理伺服器",
            format!("Gufo Studio - 運行中 ({})", port_desc),
        ),
        ServerStateEnum::Starting => (
            format!("對話引擎: 啟動中... ({})", port_desc),
            "停止推理伺服器",
            format!("Gufo Studio - 啟動中... ({})", port_desc),
        ),
        ServerStateEnum::Error => (
            format!("對話引擎: 發生錯誤 ({})", port_desc),
            "啟動推理伺服器",
            format!("Gufo Studio - 發生錯誤 ({})", port_desc),
        ),
        ServerStateEnum::Stopped => (
            format!("對話引擎: 已停止 ({})", port_desc),
            "啟動推理伺服器",
            format!("Gufo Studio - 已停止 ({})", port_desc),
        ),
    }
}

pub fn format_sidecar_tray_label(name: &str, state: &ServerStateEnum, port: u16) -> String {
    match state {
        ServerStateEnum::Running => format!("{}: 運行中 (Port {})", name, port),
        ServerStateEnum::Starting => format!("{}: 啟動中... (Port {})", name, port),
        ServerStateEnum::Error => format!("{}: 發生錯誤 (Port {})", name, port),
        ServerStateEnum::Stopped => format!("{}: 已停止 (Port {})", name, port),
    }
}

fn is_state_active(state: &ServerStateEnum) -> bool {
    matches!(state, ServerStateEnum::Running | ServerStateEnum::Starting)
}

pub fn any_engine_active(snap: &TrayEnginesSnapshot) -> bool {
    is_state_active(&snap.primary_state)
        || is_state_active(&snap.image_state)
        || is_state_active(&snap.rerank_state)
        || is_state_active(&snap.embedding_state)
        || is_state_active(&snap.asr_state)
        || is_state_active(&snap.tts_state)
        || is_state_active(&snap.music_state)
}

pub fn format_tray_tooltip(snap: &TrayEnginesSnapshot) -> String {
    let (_, _, base) = format_tray_labels(&snap.primary_state, snap.primary_port, snap.https_port);
    let mut sidecars = Vec::new();
    if is_state_active(&snap.image_state) {
        sidecars.push(format!("生圖 :{}", snap.image_port));
    }
    if is_state_active(&snap.rerank_state) {
        sidecars.push(format!("重排 :{}", snap.rerank_port));
    }
    if is_state_active(&snap.embedding_state) {
        sidecars.push(format!("嵌入 :{}", snap.embedding_port));
    }
    if is_state_active(&snap.asr_state) {
        sidecars.push(format!("語音辨識 :{}", snap.asr_port));
    }
    if is_state_active(&snap.tts_state) {
        sidecars.push(format!("語音合成 :{}", snap.tts_port));
    }
    if is_state_active(&snap.music_state) {
        sidecars.push(format!("音樂生成 :{}", snap.music_port));
    }
    if sidecars.is_empty() {
        base
    } else {
        format!("{} | 其他引擎: {}", base, sidecars.join(", "))
    }
}

pub fn setup_tray(
    app: &AppHandle,
    initial: &TrayEnginesSnapshot,
) -> Result<(), Box<dyn std::error::Error>> {
    let (initial_status, initial_toggle, _) = format_tray_labels(
        &initial.primary_state,
        initial.primary_port,
        initial.https_port,
    );
    let initial_tooltip = format_tray_tooltip(initial);
    let title_item = MenuItem::with_id(app, "title", "🦉 Gufo Studio", false, None::<&str>)?;
    let status_item = MenuItem::with_id(app, "status", initial_status, false, None::<&str>)?;
    let image_status_item = MenuItem::with_id(
        app,
        "status_image",
        format_sidecar_tray_label("生圖引擎", &initial.image_state, initial.image_port),
        false,
        None::<&str>,
    )?;
    let rerank_status_item = MenuItem::with_id(
        app,
        "status_rerank",
        format_sidecar_tray_label("重排引擎", &initial.rerank_state, initial.rerank_port),
        false,
        None::<&str>,
    )?;
    let embedding_status_item = MenuItem::with_id(
        app,
        "status_embedding",
        format_sidecar_tray_label("嵌入引擎", &initial.embedding_state, initial.embedding_port),
        false,
        None::<&str>,
    )?;
    let asr_status_item = MenuItem::with_id(
        app,
        "status_asr",
        format_sidecar_tray_label("語音辨識引擎", &initial.asr_state, initial.asr_port),
        false,
        None::<&str>,
    )?;
    let tts_status_item = MenuItem::with_id(
        app,
        "status_tts",
        format_sidecar_tray_label("語音合成引擎", &initial.tts_state, initial.tts_port),
        false,
        None::<&str>,
    )?;
    let music_status_item = MenuItem::with_id(
        app,
        "status_music",
        format_sidecar_tray_label("音樂生成引擎", &initial.music_state, initial.music_port),
        false,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let open_item = MenuItem::with_id(app, "open", "開啟主介面", true, None::<&str>)?;
    let toggle_server_item =
        MenuItem::with_id(app, "toggle_server", initial_toggle, true, None::<&str>)?;
    let stop_all_item = MenuItem::with_id(
        app,
        "stop_all",
        "停止全部引擎",
        any_engine_active(initial),
        None::<&str>,
    )?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 Gufo Studio", true, None::<&str>)?;

    app.manage(TrayMenuState {
        status_item: status_item.clone(),
        image_status_item: image_status_item.clone(),
        rerank_status_item: rerank_status_item.clone(),
        embedding_status_item: embedding_status_item.clone(),
        asr_status_item: asr_status_item.clone(),
        tts_status_item: tts_status_item.clone(),
        music_status_item: music_status_item.clone(),
        toggle_server_item: toggle_server_item.clone(),
        stop_all_item: stop_all_item.clone(),
    });

    let menu = Menu::with_items(
        app,
        &[
            &title_item,
            &status_item,
            &image_status_item,
            &rerank_status_item,
            &embedding_status_item,
            &asr_status_item,
            &tts_status_item,
            &music_status_item,
            &sep1,
            &open_item,
            &toggle_server_item,
            &stop_all_item,
            &sep2,
            &quit_item,
        ],
    )?;

    let mut tray_builder = TrayIconBuilder::with_id("gufo-tray")
        .tooltip(initial_tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false);
    if let Some(icon) = app.default_window_icon() {
        tray_builder = tray_builder.icon(icon.clone());
    }
    let _tray = tray_builder
        .on_menu_event(|app, event| {
            match event.id.as_ref() {
                "open" => {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    }
                }
                "toggle_server" => {
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = app_clone.state::<crate::AppState>();
                        let status = state.manager.get_status(Some(&app_clone)).await;
                        match status.state {
                            ServerStateEnum::Running | ServerStateEnum::Starting => {
                                let _ = state.manager.stop(Some(&app_clone)).await;
                            }
                            ServerStateEnum::Stopped | ServerStateEnum::Error => {
                                let _ = state.manager.start(app_clone.clone(), None).await;
                            }
                        }
                    });
                }
                "stop_all" => {
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = app_clone.state::<crate::AppState>();
                        state.manager.stop_all(Some(&app_clone)).await;
                    });
                }
                "quit" => {
                    let app_clone = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(window) = app_clone.get_webview_window("main") {
                            crate::window_state::save_window_state(&window);
                        }
                        let state = app_clone.state::<crate::AppState>();
                        state.manager.stop_all(Some(&app_clone)).await;
                        app_clone.exit(0);
                    });
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main")
                    && let Ok(visible) = window.is_visible()
                {
                    if visible {
                        let _ = window.hide();
                    } else {
                        let _ = window.show();
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    }
                }
            }
        })
        .build(app)?;

    Ok(())
}

pub fn update_tray_all_status(app: &AppHandle, snap: &TrayEnginesSnapshot) {
    #[cfg(test)]
    {
        let _ = (app, snap);
    }

    #[cfg(not(test))]
    {
        let (status_text, toggle_text, _) =
            format_tray_labels(&snap.primary_state, snap.primary_port, snap.https_port);
        let img_text = format_sidecar_tray_label("生圖引擎", &snap.image_state, snap.image_port);
        let rr_text = format_sidecar_tray_label("重排引擎", &snap.rerank_state, snap.rerank_port);
        let emb_text =
            format_sidecar_tray_label("嵌入引擎", &snap.embedding_state, snap.embedding_port);
        let asr_text =
            format_sidecar_tray_label("語音辨識引擎", &snap.asr_state, snap.asr_port);
        let tts_text =
            format_sidecar_tray_label("語音合成引擎", &snap.tts_state, snap.tts_port);
        let music_text =
            format_sidecar_tray_label("音樂生成引擎", &snap.music_state, snap.music_port);
        let tooltip_text = format_tray_tooltip(snap);

        if let Some(tray_state) = app.try_state::<TrayMenuState>() {
            let _ = tray_state.status_item.set_text(&status_text);
            let _ = tray_state.image_status_item.set_text(&img_text);
            let _ = tray_state.rerank_status_item.set_text(&rr_text);
            let _ = tray_state.embedding_status_item.set_text(&emb_text);
            let _ = tray_state.asr_status_item.set_text(&asr_text);
            let _ = tray_state.tts_status_item.set_text(&tts_text);
            let _ = tray_state.music_status_item.set_text(&music_text);
            let _ = tray_state.toggle_server_item.set_text(toggle_text);
            let _ = tray_state.stop_all_item.set_enabled(any_engine_active(snap));
        }

        if let Some(tray) = app.tray_by_id("gufo-tray") {
            let _ = tray.set_tooltip(Some(&tooltip_text));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_format_tray_labels_by_state() {
        let (status, toggle, _) = format_tray_labels(&ServerStateEnum::Stopped, 12223, None);
        assert_eq!(status, "對話引擎: 已停止 (Port 12223)");
        assert_eq!(toggle, "啟動推理伺服器");

        let (status, toggle, _) = format_tray_labels(&ServerStateEnum::Starting, 12223, None);
        assert_eq!(status, "對話引擎: 啟動中... (Port 12223)");
        assert_eq!(toggle, "停止推理伺服器");

        let (status, toggle, _) = format_tray_labels(&ServerStateEnum::Running, 12223, Some(12443));
        assert_eq!(status, "對話引擎: 運行中 (HTTP 12223 / HTTPS 12443)");
        assert_eq!(toggle, "停止推理伺服器");

        let (status, toggle, _) = format_tray_labels(&ServerStateEnum::Error, 12223, None);
        assert_eq!(status, "對話引擎: 發生錯誤 (Port 12223)");
        assert_eq!(toggle, "啟動推理伺服器");
    }

    #[test]
    fn test_sidecar_tray_labels_tooltip_and_active() {
        assert_eq!(
            format_sidecar_tray_label("生圖引擎", &ServerStateEnum::Stopped, 12225),
            "生圖引擎: 已停止 (Port 12225)"
        );
        assert_eq!(
            format_sidecar_tray_label("嵌入引擎", &ServerStateEnum::Running, 12224),
            "嵌入引擎: 運行中 (Port 12224)"
        );

        let mut snap = TrayEnginesSnapshot {
            primary_state: ServerStateEnum::Stopped,
            primary_port: 12223,
            https_port: Some(12443),
            image_state: ServerStateEnum::Stopped,
            image_port: 12225,
            rerank_state: ServerStateEnum::Stopped,
            rerank_port: 12226,
            embedding_state: ServerStateEnum::Stopped,
            embedding_port: 12224,
            asr_state: ServerStateEnum::Stopped,
            asr_port: 12227,
            tts_state: ServerStateEnum::Stopped,
            tts_port: 12228,
            music_state: ServerStateEnum::Stopped,
            music_port: 12229,
        };
        assert!(!any_engine_active(&snap));
        assert_eq!(
            format_tray_tooltip(&snap),
            "Gufo Studio - 已停止 (HTTP 12223 / HTTPS 12443)"
        );

        snap.primary_state = ServerStateEnum::Running;
        snap.image_state = ServerStateEnum::Running;
        snap.embedding_state = ServerStateEnum::Starting;
        snap.asr_state = ServerStateEnum::Running;
        assert!(any_engine_active(&snap));
        assert_eq!(
            format_tray_tooltip(&snap),
            "Gufo Studio - 運行中 (HTTP 12223 / HTTPS 12443) | 其他引擎: 生圖 :12225, 嵌入 :12224, 語音辨識 :12227"
        );
    }
}
