//! Language server (TypeScript 7 native: `tsc --lsp --stdio`), mỗi project một tiến trình.
//! Rust chỉ lo tiến trình + đóng/mở khung `Content-Length`; định tuyến message nằm ở frontend.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tauri::Manager;

struct LspProc {
    child: Child,
    stdin: ChildStdin,
}

#[derive(Default)]
pub struct LspState {
    procs: Mutex<HashMap<u32, LspProc>>,
    next: AtomicU32,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LspEvent {
    /// Một message JSON-RPC (chuỗi JSON nguyên vẹn)
    Message { data: String },
    Exit { code: Option<i32> },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspStarted {
    id: u32,
    /// File thực thi đã chọn (để hiển thị)
    exe: String,
}

/// Ưu tiên TypeScript native của chính project (nếu project đã lên TS 7), sau đó tới bản đi kèm app.
fn find_tsgo(app: &tauri::AppHandle, root: &Path) -> Option<PathBuf> {
    let nm = root.join("node_modules").join("@typescript");
    let mut candidates = vec![
        nm.join("typescript-win32-x64").join("lib").join("tsc.exe"),
        nm.join("native-preview-win32-x64").join("lib").join("tsgo.exe"),
    ];
    if let Ok(res) = app.path().resource_dir() {
        candidates.push(res.join("tsgo").join("tsc.exe"));
    }
    // Khi chạy dev: dùng bản trong node_modules của chính ge
    if cfg!(debug_assertions) {
        candidates.push(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("node_modules")
                .join("@typescript")
                .join("typescript-win32-x64")
                .join("lib")
                .join("tsc.exe"),
        );
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// Đọc từng message theo khung `Content-Length: N\r\n\r\n<N byte>`.
fn read_message(reader: &mut impl BufRead) -> std::io::Result<Option<String>> {
    let mut len: Option<usize> = None;
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        let l = line.trim_end();
        if l.is_empty() {
            break;
        }
        if let Some(v) = l.strip_prefix("Content-Length:").or_else(|| l.strip_prefix("content-length:")) {
            len = v.trim().parse().ok();
        }
    }
    let Some(len) = len else { return Ok(Some(String::new())) };
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

#[tauri::command]
pub fn lsp_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, Arc<LspState>>,
    root: String,
    on_event: Channel<LspEvent>,
) -> Result<LspStarted, String> {
    let exe = find_tsgo(&app, Path::new(&root)).ok_or("Không tìm thấy TypeScript native (tsc.exe)")?;
    let mut cmd = Command::new(&exe);
    cmd.args(["--lsp", "--stdio"])
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| format!("Không chạy được language server: {e}"))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let stdin = child.stdin.take().unwrap();
    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    state.procs.lock().unwrap().insert(id, LspProc { child, stdin });

    // stderr: chỉ đọc cho khỏi đầy bộ đệm
    std::thread::spawn(move || {
        let mut sink = Vec::new();
        let _ = BufReader::new(stderr).read_to_end(&mut sink);
    });

    let st = Arc::clone(state.inner());
    std::thread::spawn(move || {
        let mut reader = BufReader::with_capacity(1 << 16, stdout);
        while let Ok(Some(msg)) = read_message(&mut reader) {
            if msg.is_empty() {
                continue;
            }
            if on_event.send(LspEvent::Message { data: msg }).is_err() {
                break;
            }
        }
        // stdout đóng: tiến trình đã thoát (hoặc bị dừng)
        let code = st
            .procs
            .lock()
            .unwrap()
            .remove(&id)
            .and_then(|mut p| p.child.wait().ok())
            .and_then(|s| s.code());
        let _ = on_event.send(LspEvent::Exit { code });
    });

    let exe = exe.to_string_lossy();
    Ok(LspStarted { id, exe: exe.trim_start_matches(r"\\?\").to_string() })
}

#[tauri::command]
pub fn lsp_send(state: tauri::State<'_, Arc<LspState>>, id: u32, data: String) -> Result<(), String> {
    let mut procs = state.procs.lock().unwrap();
    let p = procs.get_mut(&id).ok_or("Language server đã dừng")?;
    let frame = format!("Content-Length: {}\r\n\r\n", data.len());
    p.stdin
        .write_all(frame.as_bytes())
        .and_then(|_| p.stdin.write_all(data.as_bytes()))
        .and_then(|_| p.stdin.flush())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lsp_stop(state: tauri::State<'_, Arc<LspState>>, id: u32) {
    if let Some(mut p) = state.procs.lock().unwrap().remove(&id) {
        let _ = p.child.kill();
    }
}

#[tauri::command]
pub fn lsp_stop_all(state: tauri::State<'_, Arc<LspState>>) {
    for (_, mut p) in state.procs.lock().unwrap().drain() {
        let _ = p.child.kill();
    }
}
