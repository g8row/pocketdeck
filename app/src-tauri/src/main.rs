#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod api;
mod sidecar;
mod tray;
mod window;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{Manager, RunEvent};
use tauri_plugin_autostart::MacosLauncher;

use crate::sidecar::DaemonState;

fn main() {
    let port: u16 = std::env::var("DECKD_HOOK_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(7778);

    let stop_flag = Arc::new(AtomicBool::new(false));
    let stop_for_exit = stop_flag.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            let port = app.state::<DaemonState>().port;
            window::open_customizer(app, port);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--background"]),
        ))
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let mut daemon = DaemonState::new(port);
            if api::health_check(port) {
                daemon.foreign_daemon = true;
            } else {
                daemon.start(app.handle())?;
            }
            let open_on_start = !std::env::args().any(|a| a == "--background");
            app.manage(daemon);

            tray::init_tray(app.handle(), stop_flag)?;

            if open_on_start {
                window::open_customizer(app.handle(), port);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build PocketDeck desktop app");

    app.run(move |app_handle, event| match event {
        RunEvent::ExitRequested { api, code, .. } => {
            // Closing the Customizer window keeps PocketDeck running in the status bar.
            // Only an explicit `app.exit(0)` (Quit menu item) exits the process.
            if code.is_none() {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            stop_for_exit.store(true, Ordering::Relaxed);
            app_handle.state::<DaemonState>().stop();
        }
        _ => {}
    });
}
