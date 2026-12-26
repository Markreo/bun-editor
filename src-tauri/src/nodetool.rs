//! Tiến trình Node chạy ESLint / Prettier của chính project (nodetool.cjs): mỗi dòng stdin / stdout là một JSON.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;

const SCRIPT: &str = include_str!("nodetool.cjs");

#[derive(Default)]
pub struct NodeState {
    procs: Mutex<HashMap<u32, (Child, ChildStdin)>>,
    next: AtomicU32,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum NodeEvent {
    Message { data: String },
    Exit,
}

#[tauri::command]
pub fn node_start(state: tauri::State<'_, Arc<NodeState>>, root: String, on_event: Channel<NodeEvent>) -> Result<u32, String> {
    let mut cmd = Command::new("node");
    cmd.args(["-e", SCRIPT]).current_dir(&root).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("Không chạy được node: {e}"))?;
    let (stdin, stdout, stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    state.procs.lock().unwrap().insert(id, (child, stdin));
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut BufReader::new(stderr).by_ref(), &mut std::io::sink());
    });
    let st = Arc::clone(state.inner());
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(data) = line else { break };
            if on_event.send(NodeEvent::Message { data }).is_err() {
                break;
            }
        }
        if let Some((mut child, _)) = st.procs.lock().unwrap().remove(&id) {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = on_event.send(NodeEvent::Exit);
    });
    Ok(id)
}

#[tauri::command]
pub fn node_send(state: tauri::State<'_, Arc<NodeState>>, id: u32, data: String) -> Result<(), String> {
    let mut procs = state.procs.lock().unwrap();
    let (_, stdin) = procs.get_mut(&id).ok_or("Tiến trình Node đã dừng")?;
    stdin.write_all(data.as_bytes()).and_then(|_| stdin.write_all(b"\n")).and_then(|_| stdin.flush()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn node_stop(state: tauri::State<'_, Arc<NodeState>>, id: u32) {
    if let Some((mut child, _)) = state.procs.lock().unwrap().remove(&id) {
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[tauri::command]
pub fn node_stop_all(state: tauri::State<'_, Arc<NodeState>>) {
    for (_, (mut child, _)) in state.procs.lock().unwrap().drain() {
        let _ = child.kill();
        let _ = child.wait();
    }
}
