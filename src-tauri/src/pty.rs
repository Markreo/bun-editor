//! Terminal: PTY thật (ConPTY trên Windows) qua portable-pty.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct PtyState {
    sessions: Mutex<HashMap<u32, Session>>,
    next_id: AtomicU32,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum PtyEvent {
    Data { data: String },
    Exit { code: Option<u32> },
}

fn find_in_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|dir| dir.join(exe))
        .find(|p| p.is_file())
}

/// Shell mặc định: PowerShell 7 nếu có, không thì Windows PowerShell.
fn default_shell() -> String {
    if cfg!(windows) {
        for exe in ["pwsh.exe", "powershell.exe"] {
            if let Some(p) = find_in_path(exe) {
                return p.to_string_lossy().into_owned();
            }
        }
        "cmd.exe".into()
    } else {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into())
    }
}

/// Tách phần UTF-8 hợp lệ ra khỏi `pending`, giữ lại byte của ký tự bị cắt dở ở cuối.
fn take_utf8(pending: &mut Vec<u8>) -> String {
    match std::str::from_utf8(pending) {
        Ok(s) => {
            let out = s.to_owned();
            pending.clear();
            out
        }
        Err(e) if e.error_len().is_none() => {
            let valid = e.valid_up_to();
            let out = String::from_utf8_lossy(&pending[..valid]).into_owned();
            pending.drain(..valid);
            out
        }
        Err(_) => {
            let out = String::from_utf8_lossy(pending).into_owned();
            pending.clear();
            out
        }
    }
}

#[tauri::command]
pub fn pty_spawn(
    state: tauri::State<'_, Arc<PtyState>>,
    cwd: String,
    shell: Option<String>,
    command: Option<Vec<String>>,
    cols: u16,
    rows: u16,
    on_event: Channel<PtyEvent>,
) -> Result<u32, String> {
    let size = PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 };
    let pair = native_pty_system().openpty(size).map_err(|e| e.to_string())?;

    // `command`: chạy thẳng một lệnh (script của package.json), terminal kết thúc khi lệnh xong
    let mut command = command.unwrap_or_default().into_iter();
    let program = command.next();
    let shell = program.clone().or(shell.filter(|s| !s.is_empty())).unwrap_or_else(default_shell);
    let mut cmd = CommandBuilder::new(&shell);
    let lower = shell.to_lowercase();
    if program.is_some() {
        cmd.args(command);
    } else if lower.ends_with("pwsh.exe") || lower.ends_with("powershell.exe") {
        cmd.arg("-NoLogo");
    }
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "ge");

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Không chạy được shell '{shell}': {e}"))?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let killer = child.clone_killer();

    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    state
        .sessions
        .lock()
        .unwrap()
        .insert(id, Session { master: pair.master, writer, killer });

    // Luồng đọc output
    let out = on_event.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let data = take_utf8(&mut pending);
                    if !data.is_empty() && out.send(PtyEvent::Data { data }).is_err() {
                        break;
                    }
                }
            }
        }
    });

    // Luồng chờ tiến trình kết thúc
    let st = state.inner().clone();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code());
        // Bỏ session -> đóng pseudo console -> luồng đọc nhận EOF
        st.sessions.lock().unwrap().remove(&id);
        let _ = on_event.send(PtyEvent::Exit { code });
    });

    Ok(id)
}

#[tauri::command]
pub fn pty_write(state: tauri::State<'_, Arc<PtyState>>, id: u32, data: String) -> Result<(), String> {
    let mut sessions = state.sessions.lock().unwrap();
    let s = sessions.get_mut(&id).ok_or("Terminal không tồn tại")?;
    s.writer.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
    s.writer.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_resize(
    state: tauri::State<'_, Arc<PtyState>>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let sessions = state.sessions.lock().unwrap();
    let s = sessions.get(&id).ok_or("Terminal không tồn tại")?;
    s.master
        .resize(PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

/// Dừng mọi terminal (khi frontend khởi động lại, ví dụ tải lại trang lúc dev).
#[tauri::command]
pub fn pty_kill_all(state: tauri::State<'_, Arc<PtyState>>) {
    let sessions: Vec<Session> = state.sessions.lock().unwrap().drain().map(|(_, s)| s).collect();
    for mut s in sessions {
        let _ = s.killer.kill();
    }
}

#[tauri::command]
pub fn pty_kill(state: tauri::State<'_, Arc<PtyState>>, id: u32) -> Result<(), String> {
    let session = state.sessions.lock().unwrap().remove(&id);
    if let Some(mut s) = session {
        let _ = s.killer.kill();
    }
    Ok(())
}
