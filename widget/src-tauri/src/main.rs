// Claude Monitor widget — reads state files written by the emitters (native
// Windows home and/or the WSL share) and hands them to the frontend.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// One place monitor state can live: the native-Windows ~/.claude/monitor or
/// the same inside a WSL distro. `root` carries the `\\wsl.localhost\<distro>`
/// prefix needed to translate Linux transcript paths (None for native paths).
#[derive(Clone)]
struct Source {
    monitor: PathBuf,
    root: Option<String>,
}

/// WSL detection is expensive (spawns wsl.exe, which can boot the distro), so
/// the result is cached; a dropped share clears it for a later re-probe.
struct WslProbe {
    source: Option<Source>,
    checked: Option<Instant>,
}

static WSL: Mutex<WslProbe> = Mutex::new(WslProbe { source: None, checked: None });
const WSL_RETRY: Duration = Duration::from_secs(10);

/// Locate ~/.claude/monitor inside the default WSL distro.
fn detect_wsl() -> Option<Source> {
    let mut cmd = std::process::Command::new("wsl.exe");
    cmd.args(["-e", "sh", "-c", "printf '%s|%s' \"$WSL_DISTRO_NAME\" \"$HOME\""]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flash
    }
    let out = cmd.output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    let (distro, home) = s.trim().split_once('|')?;
    if distro.is_empty() || home.is_empty() {
        return None;
    }
    let root = format!(r"\\wsl.localhost\{}", distro);
    let monitor = PathBuf::from(format!(r"{}{}\.claude\monitor", root, home.replace('/', "\\")));
    if monitor.exists() {
        Some(Source { monitor, root: Some(root) })
    } else {
        None
    }
}

/// All monitor directories to read this poll: the CLAUDE_MONITOR_DIR override
/// alone, or the native-Windows home plus the (cached) WSL share.
fn sources() -> Vec<Source> {
    if let Ok(p) = std::env::var("CLAUDE_MONITOR_DIR") {
        return vec![Source { monitor: PathBuf::from(p), root: None }];
    }
    let mut out = Vec::new();
    if let Ok(home) = std::env::var("USERPROFILE") {
        let monitor = Path::new(&home).join(".claude").join("monitor");
        if monitor.exists() {
            out.push(Source { monitor, root: None });
        }
    }
    let mut probe = WSL.lock().unwrap();
    if probe.source.is_none() && probe.checked.map_or(true, |t| t.elapsed() >= WSL_RETRY) {
        probe.source = detect_wsl();
        probe.checked = Some(Instant::now());
    }
    if let Some(s) = &probe.source {
        out.push(s.clone());
    }
    out
}

fn drop_wsl_source() {
    let mut probe = WSL.lock().unwrap();
    probe.source = None;
    // full retry delay before re-probing — an immediate probe would reboot the
    // distro that just shut down
    probe.checked = Some(Instant::now());
}

// States where the session is actively working — a Stop hook would normally
// end them. None of these transition on a user interrupt / permission denial
// (no hook fires), so they're the ones we reconcile against the transcript.
fn is_busy(state: &str) -> bool {
    matches!(state, "thinking" | "bash" | "editing" | "reading" | "tool" | "permission")
}

/// True when the last entry of the transcript is a "[Request interrupted by
/// user]" / "…for tool use" marker — the tail of an interrupted turn.
fn ends_with_interrupt(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else { return false };
    let Ok(meta) = f.metadata() else { return false };
    let size = meta.len();
    let len = size.min(65536);
    if f.seek(SeekFrom::Start(size - len)).is_err() {
        return false;
    }
    let mut buf = vec![0u8; len as usize];
    if f.read_exact(&mut buf).is_err() {
        return false;
    }
    let text = String::from_utf8_lossy(&buf);
    // last non-empty line is the newest entry; earlier lines (and a possibly
    // truncated first line from the read window) are irrelevant
    let Some(line) = text.lines().rev().find(|l| !l.trim().is_empty()) else {
        return false;
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
        return false;
    };
    if v.get("type").and_then(|t| t.as_str()) != Some("user") {
        return false;
    }
    let msg = match v.pointer("/message/content") {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(a)) => a
            .iter()
            .find_map(|e| e.get("text").and_then(|t| t.as_str()))
            .unwrap_or("")
            .to_string(),
        _ => return false,
    };
    msg.starts_with("[Request interrupted by user")
}

#[tauri::command]
fn read_state() -> serde_json::Value {
    let sources = sources();
    if sources.is_empty() {
        return serde_json::json!({ "error": "unavailable" });
    }

    let mut limits = serde_json::Value::Null;
    let mut limits_ts = i64::MIN;
    let mut sessions: Vec<serde_json::Value> = Vec::new();

    for src in &sources {
        // both sides see the same account — the freshest limits write wins
        let parsed = std::fs::read_to_string(src.monitor.join("limits.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
        if let Some(v) = parsed {
            let ts = v.get("updated_at").and_then(|t| t.as_i64()).unwrap_or(0);
            if ts > limits_ts {
                limits_ts = ts;
                limits = v;
            }
        }

        match std::fs::read_dir(src.monitor.join("sessions")) {
            Ok(rd) => {
                for entry in rd.flatten() {
                    let path = entry.path();
                    if path.extension().and_then(|e| e.to_str()) != Some("json") {
                        continue;
                    }
                    if let Ok(s) = std::fs::read_to_string(&path) {
                        if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&s) {
                            maybe_mark_interrupted(&mut v, src);
                            sessions.push(v);
                        }
                    }
                }
            }
            // A share that stopped resolving means WSL shut down — forget it
            // and let the probe timer rediscover it.
            Err(_) if src.root.is_some() && !src.monitor.exists() => drop_wsl_source(),
            Err(_) => {}
        }
    }

    serde_json::json!({ "limits": limits, "sessions": sessions })
}

/// A busy session whose transcript ends on an interrupt marker was interrupted
/// or had a tool denied — surface that instead of the frozen "busy" state.
fn maybe_mark_interrupted(v: &mut serde_json::Value, src: &Source) {
    let busy = v.get("state").and_then(|s| s.as_str()).map(is_busy).unwrap_or(false);
    if !busy {
        return;
    }
    let Some(tp) = v.get("transcript_path").and_then(|t| t.as_str()) else {
        return;
    };
    // Linux transcript paths need the \\wsl.localhost prefix; native Windows
    // paths are readable as-is.
    let path = if tp.starts_with('/') {
        let Some(root) = src.root.as_deref() else { return };
        format!("{}{}", root, tp.replace('/', "\\"))
    } else {
        tp.to_string()
    };
    if ends_with_interrupt(Path::new(&path)) {
        v["state"] = serde_json::json!("interrupted");
        v["detail"] = serde_json::json!({});
    }
}

/// Cursor position relative to the window's top-left, in physical pixels.
/// The frontend polls this for click-through hit-testing — it can't use mouse
/// events, since none arrive while the window is ignoring the cursor.
#[tauri::command]
fn cursor_probe(window: tauri::Window) -> serde_json::Value {
    let (Ok(cur), Ok(pos)) = (window.cursor_position(), window.outer_position()) else {
        return serde_json::Value::Null;
    };
    serde_json::json!({ "x": cur.x - pos.x as f64, "y": cur.y - pos.y as f64 })
}

#[tauri::command]
fn set_click_through(window: tauri::Window, on: bool) {
    let _ = window.set_ignore_cursor_events(on);
}

fn main() {
    // Let the ringtone play without a prior user gesture in the webview.
    std::env::set_var(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "--autoplay-policy=no-user-gesture-required",
    );
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![read_state, cursor_probe, set_click_through])
        .run(tauri::generate_context!())
        .expect("error while running claude-monitor");
}
