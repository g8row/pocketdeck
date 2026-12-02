use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_autostart::ManagerExt;

use crate::api::{self, StatusSnapshot, TrayState};
use crate::sidecar::DaemonState;
use crate::window;

pub const TRAY_ID: &str = "pocketdeck-tray";

#[cfg(target_os = "macos")]
const ICON_IDLE: &[u8] = include_bytes!("../icons/tray-template-idle.png");
#[cfg(target_os = "macos")]
const ICON_CONNECTED: &[u8] = include_bytes!("../icons/tray-template-connected.png");
#[cfg(target_os = "macos")]
const ICON_ATTENTION: &[u8] = include_bytes!("../icons/tray-template-attention.png");
#[cfg(target_os = "macos")]
const ICON_PAUSED: &[u8] = include_bytes!("../icons/tray-template-paused.png");

#[cfg(not(target_os = "macos"))]
const ICON_IDLE: &[u8] = include_bytes!("../icons/tray-idle.png");
#[cfg(not(target_os = "macos"))]
const ICON_CONNECTED: &[u8] = include_bytes!("../icons/tray-connected.png");
#[cfg(not(target_os = "macos"))]
const ICON_ATTENTION: &[u8] = include_bytes!("../icons/tray-attention.png");
#[cfg(not(target_os = "macos"))]
const ICON_PAUSED: &[u8] = include_bytes!("../icons/tray-paused.png");

fn tray_image(state: TrayState) -> Image<'static> {
    let bytes = match state {
        TrayState::Idle => ICON_IDLE,
        TrayState::Connected => ICON_CONNECTED,
        TrayState::Attention => ICON_ATTENTION,
        TrayState::Paused => ICON_PAUSED,
    };
    Image::from_bytes(bytes).expect("valid embedded PNG tray icon")
}

fn title_case(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        None => String::new(),
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

pub fn build_tray_menu<R: Runtime>(
    app: &AppHandle<R>,
    snap: &StatusSnapshot,
    foreign_daemon: bool,
) -> tauri::Result<Menu<R>> {
    let is_mac = cfg!(target_os = "macos") || snap.platform == "darwin";
    let status_text = if foreign_daemon {
        "PocketDeck · External deckd on :7778".to_string()
    } else if snap.paused {
        "PocketDeck · Paused".to_string()
    } else if snap.tablet {
        match snap.via.as_deref() {
            Some(v) => format!("PocketDeck · Connected ({})", v.to_uppercase()),
            None => "PocketDeck · Connected".to_string(),
        }
    } else {
        "PocketDeck · Tablet Offline".to_string()
    };

    let status_item = MenuItemBuilder::with_id("status", status_text)
        .enabled(false)
        .build(app)?;
    let open_item = MenuItemBuilder::with_id("open-studio", "Open Customizer…").build(app)?;

    let mut menu = MenuBuilder::new(app).item(&status_item);

    let ag = snap.agent_summary();
    if ag.total > 0 || ag.waiting > 0 {
        let host_note = if ag.hosts.len() > 1 {
            format!(" · {} hosts", ag.hosts.len())
        } else {
            String::new()
        };
        let agent_lbl = if ag.waiting > 0 {
            format!("Agents · {} active · {} waiting{}", ag.total, ag.waiting, host_note)
        } else {
            format!("Agents · {} active{}", ag.total, host_note)
        };
        let agent_item = MenuItemBuilder::with_id("agents-info", agent_lbl)
            .enabled(false)
            .build(app)?;
        menu = menu.item(&agent_item);
    }

    menu = menu.item(&open_item).separator();

    // OS-adaptive Quick Controls (only shown when connected to our managed daemon)
    if !foreign_daemon {
        let ctrl = snap.controls.as_ref();
        let mic_muted = ctrl.map(|c| c.mic_muted).unwrap_or(false);
        let audio_muted = ctrl.map(|c| c.muted).unwrap_or(false);
        let vol_lbl = match ctrl {
            Some(c) if c.muted => "Audio Muted".to_string(),
            Some(c) => format!("Mute Audio ({}%)", c.out),
            None => "Mute Audio".to_string(),
        };

        let mic_item = CheckMenuItemBuilder::with_id("ctrl:mic.toggle", "Mic Muted")
            .checked(mic_muted)
            .build(app)?;
        let audio_item = CheckMenuItemBuilder::with_id("ctrl:vol.mute", vol_lbl)
            .checked(audio_muted)
            .build(app)?;
        menu = menu.item(&mic_item).item(&audio_item);

        if let Some(caf) = ctrl.and_then(|c| c.caffeine) {
            let item = CheckMenuItemBuilder::with_id("ctrl:caffeine.toggle", "Caffeine (Keep Awake)")
                .checked(caf)
                .build(app)?;
            menu = menu.item(&item);
        }

        if let Some(dnd) = ctrl.and_then(|c| c.dnd) {
            let label = if is_mac { "Focus (Do Not Disturb)" } else { "Do Not Disturb" };
            let item = CheckMenuItemBuilder::with_id("ctrl:dnd.toggle", label)
                .checked(dnd)
                .build(app)?;
            menu = menu.item(&item);
        }

        if let Some(nl) = ctrl.and_then(|c| c.night_light) {
            let label = if is_mac { "Night Shift" } else { "Night Light" };
            let item = CheckMenuItemBuilder::with_id("ctrl:nightlight.toggle", label)
                .checked(nl)
                .build(app)?;
            menu = menu.item(&item);
        }

        let approvals_item =
            CheckMenuItemBuilder::with_id("ctrl:agents.approvals.toggle", "Agent Tablet Approvals")
                .checked(snap.approvals)
                .build(app)?;
        menu = menu.item(&approvals_item);

        if let Some(f) = snap.focus.as_ref() {
            let running = f.mode == "running";
            let lbl = if f.left.is_empty() {
                "Focus Timer".to_string()
            } else {
                format!("Focus Timer ({})", f.left)
            };
            let item = CheckMenuItemBuilder::with_id("ctrl:focus.toggle", lbl)
                .checked(running)
                .build(app)?;
            menu = menu.item(&item);
        }

        // Host Actions submenu
        let host_sub = SubmenuBuilder::new(app, if is_mac { "macOS Actions" } else { "Host Actions" })
            .item(&MenuItemBuilder::with_id("ctrl:screenshot", "Take Screenshot").build(app)?)
            .item(&MenuItemBuilder::with_id("ctrl:lock", "Lock Screen").build(app)?)
            .item(&MenuItemBuilder::with_id("ctrl:display.sleep", "Sleep Display").build(app)?)
            .item(&MenuItemBuilder::with_id("ctrl:music.toggle", "Media Play / Pause").build(app)?)
            .build()?;
        menu = menu.item(&host_sub);

        // Tablet Pane Jump + Reconnect submenu
        let panes = if snap.panes.is_empty() {
            vec![
                "board".into(),
                "deck".into(),
                "agents".into(),
                "usage".into(),
                "music".into(),
                "settings".into(),
            ]
        } else {
            snap.panes.clone()
        };
        let mut tab_sub = SubmenuBuilder::new(app, "Tablet");
        for p in &panes {
            let item = MenuItemBuilder::with_id(format!("nav:{p}"), format!("Show {}", title_case(p)))
                .build(app)?;
            tab_sub = tab_sub.item(&item);
        }
        tab_sub = tab_sub
            .separator()
            .item(&MenuItemBuilder::with_id("reconnect", "Reconnect Tablet").build(app)?);
        menu = menu.item(&tab_sub.build()?);

        menu = menu.separator();

        let pause_lbl = if snap.paused { "Resume Daemon" } else { "Pause Daemon" };
        let pause_id = if snap.paused { "daemon-resume" } else { "daemon-pause" };
        menu = menu
            .item(&MenuItemBuilder::with_id(pause_id, pause_lbl).build(app)?)
            .item(&MenuItemBuilder::with_id("daemon-restart", "Restart Daemon").build(app)?);
    }

    let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
    let autostart_item = CheckMenuItemBuilder::with_id("toggle-autostart", "Launch at Login")
        .checked(autostart_on)
        .build(app)?;

    menu = menu
        .item(&autostart_item)
        .separator()
        .item(&MenuItemBuilder::with_id("quit", "Quit PocketDeck").build(app)?);

    menu.build()
}

pub fn init_tray(app: &AppHandle, stop_flag: Arc<AtomicBool>) -> tauri::Result<()> {
    let daemon = app.state::<DaemonState>();
    let initial = StatusSnapshot::default();
    let menu = build_tray_menu(app, &initial, daemon.foreign_daemon)?;

    #[allow(unused_mut)]
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(tray_image(TrayState::Idle))
        .tooltip("PocketDeck — starting…")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"));

    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_as_template(true);
    }

    builder
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            let daemon = app.state::<DaemonState>();
            let port = daemon.port;
            let token = daemon.token.clone();

            match id {
                "open-studio" => window::open_customizer(app, port),
                "reconnect" => {
                    std::thread::spawn(move || {
                        let _ = api::post_json(port, &token, "/api/transport/reconnect", "{}");
                    });
                }
                "daemon-pause" => {
                    std::thread::spawn(move || {
                        let _ = api::post_json(port, &token, "/api/daemon/pause", "{}");
                    });
                }
                "daemon-resume" => {
                    std::thread::spawn(move || {
                        let _ = api::post_json(port, &token, "/api/daemon/resume", "{}");
                    });
                }
                "daemon-restart" => {
                    let handle = app.clone();
                    std::thread::spawn(move || {
                        let d = handle.state::<DaemonState>();
                        let _ = d.restart(&handle);
                    });
                }
                "toggle-autostart" => {
                    let al = app.autolaunch();
                    if al.is_enabled().unwrap_or(false) {
                        let _ = al.disable();
                    } else {
                        let _ = al.enable();
                    }
                }
                "quit" => {
                    app.state::<DaemonState>().stop();
                    app.exit(0);
                }
                other if other.starts_with("ctrl:") => {
                    let ctrl_id = other.trim_start_matches("ctrl:").to_string();
                    std::thread::spawn(move || {
                        let body = serde_json::json!({ "id": ctrl_id }).to_string();
                        let _ = api::post_json(port, &token, "/api/control", &body);
                    });
                }
                other if other.starts_with("nav:") => {
                    let pane = other.trim_start_matches("nav:").to_string();
                    std::thread::spawn(move || {
                        let body = serde_json::json!({ "pane": pane }).to_string();
                        let _ = api::post_json(port, &token, "/api/nav", &body);
                    });
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            #[cfg(not(target_os = "macos"))]
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                let port = app.state::<DaemonState>().port;
                window::open_customizer(app, port);
            }
            let _ = (tray, event);
        })
        .build(app)?;

    // Background SSE thread: keeps tray icon, tooltip, and native checkmarks live with zero polling.
    if !daemon.foreign_daemon {
        let handle = app.clone();
        let port = daemon.port;
        let token = daemon.token.clone();
        std::thread::spawn(move || {
            let mut last_state: Option<TrayState> = None;
            let mut last_snap: Option<StatusSnapshot> = None;
            api::subscribe_events(port, token, stop_flag, |snap| {
                let next_state = snap.tray_state();
                if last_snap.as_ref() == Some(&snap) {
                    return;
                }
                last_snap = Some(snap.clone());
                let state_changed = last_state != Some(next_state);
                last_state = Some(next_state);

                let app_ui = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if let Some(tray) = app_ui.tray_by_id(TRAY_ID) {
                        if state_changed {
                            let _ = tray.set_icon(Some(tray_image(next_state)));
                            #[cfg(target_os = "macos")]
                            let _ = tray.set_icon_as_template(true);
                        }
                        let tip = if snap.paused {
                            "PocketDeck — paused".to_string()
                        } else if snap.tablet {
                            format!(
                                "PocketDeck — connected{}",
                                snap.via
                                    .as_deref()
                                    .map(|v| format!(" ({v})"))
                                    .unwrap_or_default()
                            )
                        } else {
                            "PocketDeck — tablet offline".to_string()
                        };
                        let _ = tray.set_tooltip(Some(&tip));
                        if let Ok(new_menu) = build_tray_menu(&app_ui, &snap, false) {
                            let _ = tray.set_menu(Some(new_menu));
                        }
                    }
                });
            });
        });
    }

    Ok(())
}
