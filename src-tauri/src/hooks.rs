//! Nhận sự kiện từ Claude Code (HTTP hook) để biết trạng thái từng phiên và chụp project trước / sau mỗi lượt.
//!
//! App mở một cổng ngẫu nhiên trên 127.0.0.1; mỗi phiên có một token riêng nằm trong URL. Hook chỉ được khai báo
//! trong file settings tạm truyền qua `claude --settings`, không đụng tới settings của người dùng.

use crate::history;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{Emitter, Manager};

const MAX_BODY: usize = 64 * 1024 * 1024;

#[derive(Clone)]
struct Registered {
    agent_id: String,
    root: String,
    snapshots: bool,
}

#[derive(Default)]
pub struct HookState {
    port: Mutex<Option<u16>>,
    tokens: Mutex<HashMap<String, Registered>>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HookEvent {
    /// Id lúc app mở phiên
    agent_id: String,
    /// Id phiên hiện tại của Claude (đổi sau /clear, /resume)
    session_id: String,
    event: String,
    /// Tên tool, loại thông báo hoặc lỗi
    detail: String,
}

fn hook_settings(url: &str) -> Value {
    let hook = json!([{ "type": "http", "url": url, "timeout": 15 }]);
    let mut hooks = serde_json::Map::new();
    for ev in [
        "UserPromptSubmit",
        "PermissionRequest",
        "PostToolUse",
        "PostToolUseFailure",
        "Notification",
        "Stop",
        "StopFailure",
        "Interrupt",
        "SessionEnd",
    ] {
        hooks.insert(ev.into(), json!([{ "hooks": hook }]));
    }
    hooks.insert("PreToolUse".into(), json!([{ "matcher": "AskUserQuestion|ExitPlanMode", "hooks": hook }]));
    json!({ "hooks": hooks })
}

/// Tạo file settings có hook cho một phiên sắp mở; trả về đường dẫn (dấu "/") để truyền cho `claude --settings`.
#[tauri::command]
pub async fn claude_hooks_prepare(
    app: tauri::AppHandle,
    agent_id: String,
    token: String,
    root: String,
    snapshots: bool,
) -> Result<String, String> {
    let plain = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !plain(&agent_id) || token.len() < 32 || !plain(&token) {
        return Err("Id phiên không hợp lệ".into());
    }
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("claude-hooks");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let state = app.state::<HookState>();
    let port = {
        let mut port = state.port.lock().unwrap();
        match *port {
            Some(p) => p,
            None => {
                clean_old(&dir);
                let p = serve(app.clone())?;
                *port = Some(p);
                p
            }
        }
    };
    state.tokens.lock().unwrap().insert(token.clone(), Registered { agent_id: agent_id.clone(), root, snapshots });
    let file = dir.join(format!("{agent_id}.json"));
    let content = hook_settings(&format!("http://127.0.0.1:{port}/hook/{token}")).to_string();
    std::fs::write(&file, content).map_err(|e| format!("Không ghi được file hook: {e}"))?;
    Ok(file.to_string_lossy().replace('\\', "/"))
}

/// Xoá file hook của các lần chạy cũ (hơn 3 ngày).
fn clean_old(dir: &std::path::Path) {
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|d| d > Duration::from_secs(3 * 24 * 3600));
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

fn serve(app: tauri::AppHandle) -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("Không mở được cổng nhận hook: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            std::thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
                let status = match read_request(&stream) {
                    Some((path, body)) => handle(&app, &path, &body),
                    None => 400,
                };
                respond(&stream, status);
            });
        }
    });
    Ok(port)
}

fn read_request(stream: &TcpStream) -> Option<(String, Vec<u8>)> {
    let mut r = BufReader::new(stream);
    let mut line = String::new();
    r.by_ref().take(8192).read_line(&mut line).ok()?;
    let mut parts = line.split_whitespace();
    let (method, path) = (parts.next()?, parts.next()?.to_string());
    if method != "POST" {
        return None;
    }
    let mut len = 0usize;
    for _ in 0..100 {
        line.clear();
        r.by_ref().take(8192).read_line(&mut line).ok()?;
        let l = line.trim();
        if l.is_empty() {
            break;
        }
        if let Some((k, v)) = l.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().ok()?;
            }
        }
    }
    if len > MAX_BODY {
        return None;
    }
    let mut body = Vec::new();
    r.take(len as u64).read_to_end(&mut body).ok()?;
    (body.len() == len).then_some((path, body))
}

fn respond(mut stream: &TcpStream, status: u16) {
    let text = if status == 200 { "OK" } else { "Error" };
    let _ = write!(
        stream,
        "HTTP/1.1 {status} {text}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
    );
}

fn handle(app: &tauri::AppHandle, path: &str, body: &[u8]) -> u16 {
    let reg = path.strip_prefix("/hook/").and_then(|t| app.state::<HookState>().tokens.lock().unwrap().get(t).cloned());
    let Some(reg) = reg else { return 404 };
    let Ok(v) = serde_json::from_slice::<Value>(body) else { return 400 };
    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
    let (event, session_id) = (s("hook_event_name"), s("session_id"));
    let detail = [s("notification_type"), s("tool_name"), s("error")].into_iter().find(|d| !d.is_empty()).unwrap_or_default();
    let _ = app.emit(
        "claude-hook",
        HookEvent { agent_id: reg.agent_id, session_id: session_id.clone(), event: event.clone(), detail },
    );
    if reg.snapshots {
        // Trả lời sau khi chụp xong: Claude chờ hook nên chưa thể sửa file trước khi có bản "trước lượt"
        let kind = match event.as_str() {
            "UserPromptSubmit" => Some("prompt"),
            "Stop" | "StopFailure" | "Interrupt" => Some("stop"),
            _ => None,
        };
        if let Some(kind) = kind {
            let label: String = s("prompt").chars().take(400).collect();
            let _ = history::snapshot(app, &reg.root, kind, &label, &session_id);
        }
    }
    200
}
