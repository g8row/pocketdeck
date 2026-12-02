use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

use crate::api;

pub struct DaemonState {
    pub port: u16,
    pub token: String,
    pub foreign_daemon: bool,
    child: Mutex<Option<Child>>,
}

impl DaemonState {
    pub fn new(port: u16) -> Self {
        Self {
            port,
            token: generate_token(),
            foreign_daemon: false,
            child: Mutex::new(None),
        }
    }

    pub fn start(&self, app: &AppHandle) -> Result<(), String> {
        let mut guard = self.child.lock().map_err(|e| e.to_string())?;
        if let Some(ch) = guard.as_mut() {
            if ch.try_wait().ok().flatten().is_none() {
                return Ok(());
            }
        }

        let mut cmd = build_deckd_command(app)?;
        cmd.env("DECKD_APP_MODE", "1")
            .env("DECKD_NO_WATCH", "1")
            .env("DECKD_HOOK_PORT", self.port.to_string())
            .env("DECKD_TOKEN", &self.token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        if let Ok(exe) = std::env::current_exe() {
            cmd.env("DECKD_APP_EXE", exe);
        }

        if let Some((ui_dir, icons_dir)) = resolve_resource_dirs(app) {
            cmd.env("DECKD_UI_DIR", ui_dir);
            if let Some(ic) = icons_dir {
                cmd.env("DECKD_ICONS_DIR", ic);
            }
        }

        let child = cmd.spawn().map_err(|e| format!("failed to launch deckd: {e}"))?;
        *guard = Some(child);
        drop(guard);

        // Wait briefly for deckd's HTTP server to accept connections
        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            if api::health_check(self.port) {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(75));
        }
        Ok(())
    }

    pub fn stop(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                terminate_gracefully(&mut child);
            }
        }
    }

    pub fn restart(&self, app: &AppHandle) -> Result<(), String> {
        self.stop();
        std::thread::sleep(Duration::from_millis(200));
        self.start(app)
    }
}

fn generate_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    // Mix process id, wall clock, and stack address into an unguessable local session token
    let ptr = (&nanos as *const u128) as usize as u128;
    let a = nanos.wrapping_mul(6364136223846793005).wrapping_add(pid);
    let b = (nanos ^ (ptr << 17)).wrapping_mul(1442695040888963407);
    format!("{:016x}{:016x}", a as u64, b as u64)
}

fn find_bundled_binary() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    // 1. Tauri packaged bundle places externalBin next to the main executable as `deckd`
    let direct = dir.join(if cfg!(windows) { "deckd.exe" } else { "deckd" });
    if direct.is_file() {
        return Some(direct);
    }
    // 2. Cargo dev/release builds may find `deckd-<triple>` in `src-tauri/binaries/`
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if s.starts_with("deckd-") && entry.path().is_file() {
                return Some(entry.path());
            }
        }
    }
    // 3. Relative to repo `app/src-tauri/binaries/`
    let mut cur: Option<&Path> = Some(dir);
    while let Some(d) = cur {
        let bins = d.join("binaries");
        if bins.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&bins) {
                for entry in entries.flatten() {
                    if entry.file_name().to_string_lossy().starts_with("deckd-") && entry.path().is_file() {
                        return Some(entry.path());
                    }
                }
            }
        }
        cur = d.parent();
    }
    None
}

fn find_dev_deckd_main() -> Option<PathBuf> {
    let mut cur = std::env::current_dir().ok()?;
    for _ in 0..6 {
        let candidate = cur.join("deckd").join("main.ts");
        if candidate.is_file() {
            return Some(candidate);
        }
        if !cur.pop() {
            break;
        }
    }
    None
}

fn build_deckd_command(_app: &AppHandle) -> Result<Command, String> {
    if let Some(bin) = find_bundled_binary() {
        return Ok(Command::new(bin));
    }
    if let Some(main_ts) = find_dev_deckd_main() {
        let bun = std::env::var("HOME")
            .ok()
            .map(|h| PathBuf::from(h).join(".bun/bin/bun"))
            .filter(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from("bun"));
        let mut c = Command::new(bun);
        c.arg(main_ts);
        return Ok(c);
    }
    Err("could not locate bundled deckd binary or dev deckd/main.ts".into())
}

fn resolve_resource_dirs(app: &AppHandle) -> Option<(PathBuf, Option<PathBuf>)> {
    if let Ok(res_dir) = app.path().resource_dir() {
        let ui = res_dir.join("ui");
        if ui.is_dir() {
            let icons = res_dir.join("icons");
            return Some((ui, icons.is_dir().then_some(icons)));
        }
        let nested_ui = res_dir.join("resources").join("ui");
        if nested_ui.is_dir() {
            let icons = res_dir.join("resources").join("icons");
            return Some((nested_ui, icons.is_dir().then_some(icons)));
        }
    }
    // Fallback when running an uninstalled build from `app/src-tauri/target/release/pocketdeck`
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..4 {
            let Some(d) = cur else { break };
            let res_ui = d.join("resources").join("ui");
            if res_ui.is_dir() {
                let res_icons = d.join("resources").join("icons");
                return Some((res_ui, res_icons.is_dir().then_some(res_icons)));
            }
            cur = d.parent();
        }
    }
    None
}

fn terminate_gracefully(child: &mut Child) {
    #[cfg(unix)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("kill")
            .args(["-TERM", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let deadline = Instant::now() + Duration::from_millis(800);
        while Instant::now() < deadline {
            if child.try_wait().ok().flatten().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}
