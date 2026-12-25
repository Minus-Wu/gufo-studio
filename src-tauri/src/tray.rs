use crate::engine_role::EngineRole;
use crate::gufo_manager::{GufoServerConfig, ServerStateEnum};
use tauri::{
    menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Wry,
};

#[derive(Debug, Clone)]
pub struct TrayEngine {
    pub role: EngineRole,
    pub state: ServerStateEnum,
    pub port: u16,
}

#[derive(Debug, Clone)]
pub struct TrayEnginesSnapshot {
    pub primary_state: ServerStateEnum,
    pub primary_port: u16,
    pub https_port: Option<u16>,
    /// 主引擎以外的引擎，依選單順序排列。
    pub sidecars: Vec<TrayEngine>,
}

impl TrayEnginesSnapshot {
    pub fn new(cfg: &GufoServerConfig, state_of: impl Fn(EngineRole) -> ServerStateEnum) -> Self {
        Self {
            primary_state: state_of(EngineRole::Primary),
            primary_port: cfg.port,
            https_port: cfg.https_enabled.then_some(cfg.https_port),
            sidecars: EngineRole::sidecars()
                .map(|role| TrayEngine {
                    role,
                    state: state_of(role),
                    port: cfg.engine_port(role),
                })
                .collect(),
        }
    }
}

#[allow(dead_code)]
pub struct TrayMenuState {
    pub status_item: MenuItem<Wry>,
    /// 與 `TrayEnginesSnapshot::sidecars` 的順序相同。
    pub sidecar_items: Vec<MenuItem<Wry>>,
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
            format!("語言引擎: 運行中 ({})", port_desc),
            "停止推理伺服器",
            format!("Gufo Studio - 運行中 ({})", port_desc),
        ),
        ServerStateEnum::Starting => (
            format!("語言引擎: 啟動中... ({})", port_desc),
            "停止推理伺服器",
            format!("Gufo Studio - 啟動中... ({})", port_desc),
        ),
        ServerStateEnum::Error => (
            format!("語言引擎: 發生錯誤 ({})", port_desc),
            "啟動推理伺服器",
            format!("Gufo Studio - 發生錯誤 ({})", port_desc),
        ),
        ServerStateEnum::Stopped => (
            format!("語言引擎: 已停止 ({})", port_desc),
            "啟動推理伺服器",
            format!("Gufo Studio - 已停止 ({})", port_desc),
        ),
    }
}

pub fn format_sidecar_tray_label(engine: &TrayEngine) -> String {
    let name = format!("{}引擎", engine.role.title());
    let port = engine.port;
    match engine.state {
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
        || snap.sidecars.iter().any(|engine| is_state_active(&engine.state))
}

pub fn format_tray_tooltip(snap: &TrayEnginesSnapshot) -> String {
    let (_, _, base) = format_tray_labels(&snap.primary_state, snap.primary_port, snap.https_port);
    let sidecars: Vec<String> = snap
        .sidecars
        .iter()
        .filter(|engine| is_state_active(&engine.state))
        .map(|engine| format!("{} :{}", engine.role.title(), engine.port))
        .collect();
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
    let sidecar_items = initial
        .sidecars
        .iter()
        .map(|engine| {
            MenuItem::with_id(
                app,
                format!("status_{}", engine.role.key()),
                format_sidecar_tray_label(engine),
                false,
                None::<&str>,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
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
        sidecar_items: sidecar_items.clone(),
        toggle_server_item: toggle_server_item.clone(),
        stop_all_item: stop_all_item.clone(),
    });

    let mut items: Vec<&dyn IsMenuItem<Wry>> = vec![&title_item, &status_item];
    items.extend(sidecar_items.iter().map(|item| item as &dyn IsMenuItem<Wry>));
    items.extend([
        &sep1 as &dyn IsMenuItem<Wry>,
        &open_item,
        &toggle_server_item,
        &stop_all_item,
        &sep2,
        &quit_item,
    ]);
    let menu = Menu::with_items(app, &items)?;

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
                        crate::trigger_auto_lock_on_hide(app);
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
        let tooltip_text = format_tray_tooltip(snap);

        if let Some(tray_state) = app.try_state::<TrayMenuState>() {
            let _ = tray_state.status_item.set_text(&status_text);
            for (item, engine) in tray_state.sidecar_items.iter().zip(&snap.sidecars) {
                let _ = item.set_text(format_sidecar_tray_label(engine));
            }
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
        assert_eq!(status, "語言引擎: 已停止 (Port 12223)");
        assert_eq!(toggle, "啟動推理伺服器");

        let (status, toggle, _) = format_tray_labels(&ServerStateEnum::Starting, 12223, None);
        assert_eq!(status, "語言引擎: 啟動中... (Port 12223)");
        assert_eq!(toggle, "停止推理伺服器");

        let (status, toggle, _) = format_tray_labels(&ServerStateEnum::Running, 12223, Some(12443));
        assert_eq!(status, "語言引擎: 運行中 (HTTP 12223 / HTTPS 12443)");
        assert_eq!(toggle, "停止推理伺服器");

        let (status, toggle, _) = format_tray_labels(&ServerStateEnum::Error, 12223, None);
        assert_eq!(status, "語言引擎: 發生錯誤 (Port 12223)");
        assert_eq!(toggle, "啟動推理伺服器");
    }

    #[test]
    fn test_sidecar_tray_labels_tooltip_and_active() {
        let cfg = GufoServerConfig::default();
        let engine = |role, state| TrayEngine {
            role,
            state,
            port: cfg.engine_port(role),
        };
        assert_eq!(
            format_sidecar_tray_label(&engine(EngineRole::Image, ServerStateEnum::Stopped)),
            "生圖引擎: 已停止 (Port 12225)"
        );
        assert_eq!(
            format_sidecar_tray_label(&engine(EngineRole::Embedding, ServerStateEnum::Running)),
            "嵌入引擎: 運行中 (Port 12224)"
        );

        let snap = TrayEnginesSnapshot::new(&cfg, |_| ServerStateEnum::Stopped);
        let labels: Vec<String> = snap.sidecars.iter().map(format_sidecar_tray_label).collect();
        assert_eq!(
            labels,
            [
                "生圖引擎: 已停止 (Port 12225)",
                "重排引擎: 已停止 (Port 12226)",
                "嵌入引擎: 已停止 (Port 12224)",
                "語音辨識引擎: 已停止 (Port 12227)",
                "語音合成引擎: 已停止 (Port 12228)",
                "音樂生成引擎: 已停止 (Port 12229)",
            ]
        );
        assert!(!any_engine_active(&snap));
        assert_eq!(
            format_tray_tooltip(&snap),
            "Gufo Studio - 已停止 (HTTP 12223 / HTTPS 12443)"
        );

        let snap = TrayEnginesSnapshot::new(&cfg, |role| match role {
            EngineRole::Primary | EngineRole::Image | EngineRole::Asr => ServerStateEnum::Running,
            EngineRole::Embedding => ServerStateEnum::Starting,
            _ => ServerStateEnum::Stopped,
        });
        assert!(any_engine_active(&snap));
        assert_eq!(
            format_tray_tooltip(&snap),
            "Gufo Studio - 運行中 (HTTP 12223 / HTTPS 12443) | 其他引擎: 生圖 :12225, 嵌入 :12224, 語音辨識 :12227"
        );
    }
}
