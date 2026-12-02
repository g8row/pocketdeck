use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

pub const STUDIO_LABEL: &str = "studio";

/// Opens (or focuses) the Customizer window lazily.
/// Closing the window destroys the WebView so idle memory stays minimal in the status bar.
pub fn open_customizer(app: &AppHandle, port: u16) {
    #[cfg(target_os = "macos")]
    let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);

    if let Some(win) = app.get_webview_window(STUDIO_LABEL) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    let url = format!("http://127.0.0.1:{port}/");
    let Ok(parsed) = url.parse() else { return };

    if let Ok(win) = WebviewWindowBuilder::new(app, STUDIO_LABEL, WebviewUrl::External(parsed))
        .title("PocketDeck Studio")
        .inner_size(1060.0, 760.0)
        .min_inner_size(680.0, 520.0)
        .center()
        .build()
    {
        let app_handle = app.clone();
        win.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                #[cfg(target_os = "macos")]
                let _ = app_handle.set_activation_policy(tauri::ActivationPolicy::Accessory);
                let _ = &app_handle;
            }
        });
    }
}
