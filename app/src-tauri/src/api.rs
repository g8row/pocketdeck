use serde::Deserialize;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub struct HostControls {
    #[serde(default)]
    pub out: u32,
    #[serde(default)]
    pub muted: bool,
    #[serde(rename = "micMuted", default)]
    pub mic_muted: bool,
    #[serde(default)]
    pub caffeine: Option<bool>,
    #[serde(default)]
    pub dnd: Option<bool>,
    #[serde(rename = "nightLight", default)]
    pub night_light: Option<bool>,
    #[serde(default)]
    pub brightness: Option<u32>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub struct ClaudeSummary {
    #[serde(default)]
    pub total: usize,
    #[serde(default)]
    pub waiting: usize,
    #[serde(default)]
    pub pending: usize,
    #[serde(default)]
    pub hosts: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub struct FocusSummary {
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub left: String,
}

#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub struct StatusSnapshot {
    #[serde(default)]
    pub tablet: bool,
    #[serde(default)]
    pub via: Option<String>,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub platform: String,
    #[serde(default)]
    pub panes: Vec<String>,
    #[serde(default)]
    pub approvals: bool,
    #[serde(default)]
    pub controls: Option<HostControls>,
    #[serde(default)]
    pub focus: Option<FocusSummary>,
    #[serde(default)]
    pub claude: ClaudeSummary,
    #[serde(default)]
    pub agents: Option<ClaudeSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayState {
    Idle,
    Connected,
    Attention,
    Paused,
}

impl StatusSnapshot {
    pub fn agent_summary(&self) -> &ClaudeSummary {
        self.agents.as_ref().unwrap_or(&self.claude)
    }

    pub fn tray_state(&self) -> TrayState {
        let ag = self.agent_summary();
        if self.paused {
            TrayState::Paused
        } else if ag.waiting > 0 || ag.pending > 0 {
            TrayState::Attention
        } else if self.tablet {
            TrayState::Connected
        } else {
            TrayState::Idle
        }
    }
}

fn addr(port: u16) -> SocketAddr {
    SocketAddr::from(([127, 0, 0, 1], port))
}

pub fn health_check(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr(port), Duration::from_millis(350)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    let req = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 64];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => std::str::from_utf8(&buf[..n])
            .map(|s| s.contains("200"))
            .unwrap_or(false),
        _ => false,
    }
}

pub fn post_json(port: u16, token: &str, path: &str, body: &str) -> Result<(), String> {
    let mut stream = TcpStream::connect_timeout(&addr(port), Duration::from_secs(2))
        .map_err(|e| format!("connect failed: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Deck-Token: {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("write failed: {e}"))?;
    let mut resp = String::new();
    let _ = stream.read_to_string(&mut resp);
    if resp.starts_with("HTTP/1.1 2") || resp.starts_with("HTTP/1.0 2") {
        Ok(())
    } else {
        Err(resp.lines().next().unwrap_or("request failed").to_string())
    }
}

/// Reads an HTTP/1.1 chunked or raw SSE stream from `GET /api/events` on loopback.
pub fn subscribe_events<F>(port: u16, token: String, stop: Arc<AtomicBool>, mut on_status: F)
where
    F: FnMut(StatusSnapshot),
{
    while !stop.load(Ordering::Relaxed) {
        if let Err(_e) = read_sse_session(port, &token, &stop, &mut on_status) {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            std::thread::sleep(Duration::from_millis(1200));
        }
    }
}

fn read_sse_session<F>(
    port: u16,
    token: &str,
    stop: &Arc<AtomicBool>,
    on_status: &mut F,
) -> Result<(), String>
where
    F: FnMut(StatusSnapshot),
{
    let mut stream = TcpStream::connect_timeout(&addr(port), Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let req = format!(
        "GET /api/events?token={token} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/event-stream\r\nConnection: keep-alive\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader.read_line(&mut status_line).map_err(|e| e.to_string())?;
    if !status_line.contains("200") {
        return Err(format!("sse status: {}", status_line.trim()));
    }

    let mut chunked = false;
    loop {
        let mut hdr = String::new();
        let n = reader.read_line(&mut hdr).map_err(|e| e.to_string())?;
        if n == 0 || hdr == "\r\n" || hdr == "\n" {
            break;
        }
        if hdr.to_ascii_lowercase().starts_with("transfer-encoding:")
            && hdr.to_ascii_lowercase().contains("chunked")
        {
            chunked = true;
        }
    }

    let mut pending = String::new();
    let mut current_event = String::new();
    let mut data_buf = String::new();

    let mut feed = |text: &str, on_status: &mut F| {
        pending.push_str(text);
        while let Some(pos) = pending.find('\n') {
            let line = pending[..pos].trim_end_matches('\r').to_string();
            pending.drain(..=pos);
            if line.is_empty() {
                if current_event == "status" && !data_buf.is_empty() {
                    if let Ok(snap) = serde_json::from_str::<StatusSnapshot>(&data_buf) {
                        on_status(snap);
                    }
                }
                current_event.clear();
                data_buf.clear();
            } else if let Some(ev) = line.strip_prefix("event:") {
                current_event = ev.trim().to_string();
            } else if let Some(d) = line.strip_prefix("data:") {
                if !data_buf.is_empty() {
                    data_buf.push('\n');
                }
                data_buf.push_str(d.trim());
            }
        }
    };

    if chunked {
        loop {
            if stop.load(Ordering::Relaxed) {
                return Ok(());
            }
            let mut size_line = String::new();
            match reader.read_line(&mut size_line) {
                Ok(0) => return Err("eof".into()),
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => continue,
                Err(e) => return Err(e.to_string()),
            }
            let hex = size_line.trim().split(';').next().unwrap_or("");
            if hex.is_empty() {
                continue;
            }
            let size = usize::from_str_radix(hex, 16).map_err(|e| e.to_string())?;
            if size == 0 {
                return Err("stream ended".into());
            }
            let mut buf = vec![0u8; size];
            reader.read_exact(&mut buf).map_err(|e| e.to_string())?;
            let mut crlf = [0u8; 2];
            let _ = reader.read_exact(&mut crlf);
            if let Ok(s) = std::str::from_utf8(&buf) {
                feed(s, on_status);
            }
        }
    } else {
        loop {
            if stop.load(Ordering::Relaxed) {
                return Ok(());
            }
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) => return Err("eof".into()),
                Ok(_) => feed(&line, on_status),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => continue,
                Err(e) => return Err(e.to_string()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_status_snapshot_and_derives_tray_state() {
        let json = r#"{
            "tablet": true,
            "via": "ssh",
            "paused": false,
            "host": "Linux (KDE, Wayland)",
            "platform": "linux",
            "panes": ["board", "deck", "claude"],
            "approvals": true,
            "controls": { "out": 64, "muted": false, "micMuted": true, "caffeine": true, "dnd": false, "nightLight": true },
            "focus": { "mode": "running", "left": "24:10" },
            "claude": { "total": 2, "waiting": 1, "pending": 0 }
        }"#;
        let snap: StatusSnapshot = serde_json::from_str(json).unwrap();
        assert!(snap.tablet);
        assert_eq!(snap.via.as_deref(), Some("ssh"));
        assert_eq!(snap.tray_state(), TrayState::Attention);
        assert_eq!(snap.controls.as_ref().unwrap().out, 64);
        assert_eq!(snap.controls.as_ref().unwrap().caffeine, Some(true));
    }

    #[test]
    fn paused_overrides_attention() {
        let snap = StatusSnapshot {
            tablet: true,
            paused: true,
            claude: ClaudeSummary { total: 1, waiting: 1, pending: 1, hosts: vec![] },
            ..Default::default()
        };
        assert_eq!(snap.tray_state(), TrayState::Paused);
    }

    #[test]
    fn prefers_agents_summary_when_present() {
        let json = r#"{
            "tablet": true,
            "panes": ["board", "deck", "agents"],
            "agents": { "total": 3, "waiting": 1, "pending": 0, "hosts": ["workstation", "buildbox"] }
        }"#;
        let snap: StatusSnapshot = serde_json::from_str(json).unwrap();
        assert_eq!(snap.tray_state(), TrayState::Attention);
        assert_eq!(snap.agent_summary().hosts.len(), 2);
    }
}
