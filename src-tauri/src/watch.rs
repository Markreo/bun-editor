//! Theo dõi thay đổi file của từng project, gom sự kiện (debounce) rồi gửi cho frontend.

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

/// Hết khoảng lặng này (tính từ sự kiện gần nhất) thì gửi lô sự kiện
const QUIET: Duration = Duration::from_millis(150);
/// Gửi lô sự kiện chậm nhất sau khoảng này kể từ sự kiện đầu tiên
const MAX_WAIT: Duration = Duration::from_millis(600);
/// Quá số đường dẫn này thì chỉ báo "overflow" để frontend làm mới toàn bộ
const MAX_PATHS: usize = 2000;

/// Mỗi project một watcher, khoá theo đường dẫn gốc (chữ thường).
#[derive(Default)]
pub struct WatchState(Mutex<HashMap<String, RecommendedWatcher>>);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FsBatch {
    paths: Vec<String>,
    /// Song song với `paths`: 1 = tạo, 2 = sửa, 3 = xoá (theo mã của LSP FileChangeType)
    kinds: Vec<u8>,
    overflow: bool,
    /// Trạng thái Git có thể đã đổi (index / HEAD / refs thay đổi: commit, checkout, add...)
    git: bool,
}

fn in_git_dir(p: &Path) -> bool {
    p.components().any(|c| matches!(c, Component::Normal(n) if n == ".git"))
}

/// Thay đổi trong .git làm đổi trạng thái file / nhánh
fn affects_git_status(p: &Path) -> bool {
    let s = p.to_string_lossy().replace('\\', "/");
    s.ends_with(".git/index") || s.ends_with(".git/HEAD") || s.contains(".git/refs/heads")
}

fn root_key(root: &str) -> String {
    root.trim_end_matches(['\\', '/']).to_lowercase()
}

#[tauri::command]
pub fn watch_root(
    state: tauri::State<'_, WatchState>,
    root: String,
    on_event: Channel<FsBatch>,
) -> Result<(), String> {
    let (tx, rx) = mpsc::channel::<notify::Result<notify::Event>>();
    let mut watcher = notify::recommended_watcher(tx).map_err(|e| e.to_string())?;
    watcher
        .watch(Path::new(&root), RecursiveMode::Recursive)
        .map_err(|e| format!("Không theo dõi được thư mục: {e}"))?;

    // Thay watcher cũ của cùng project (nếu có); drop watcher cũ làm luồng cũ kết thúc.
    state.0.lock().unwrap().insert(root_key(&root), watcher);

    std::thread::spawn(move || {
        let mut paths: HashSet<String> = HashSet::new();
        let mut created: HashSet<String> = HashSet::new();
        let mut overflow = false;
        let mut git_changed = false;
        // thời điểm sự kiện đầu tiên / gần nhất của lô đang gom
        let mut first: Option<Instant> = None;
        let mut last = Instant::now();

        loop {
            let timeout = match first {
                None => Duration::from_secs(3600),
                Some(f) => QUIET
                    .saturating_sub(last.elapsed())
                    .min(MAX_WAIT.saturating_sub(f.elapsed())),
            };
            match rx.recv_timeout(timeout) {
                Ok(Ok(ev)) => {
                    if matches!(ev.kind, EventKind::Access(_)) {
                        continue;
                    }
                    for p in ev.paths {
                        if in_git_dir(&p) {
                            if affects_git_status(&p) {
                                git_changed = true;
                                first.get_or_insert_with(Instant::now);
                                last = Instant::now();
                            }
                            continue;
                        }
                        if paths.len() >= MAX_PATHS {
                            overflow = true;
                        } else {
                            let s = p.to_string_lossy().into_owned();
                            if matches!(ev.kind, EventKind::Create(_)) {
                                created.insert(s.clone());
                            }
                            paths.insert(s);
                        }
                        first.get_or_insert_with(Instant::now);
                        last = Instant::now();
                    }
                }
                Ok(Err(_)) => {
                    // Lỗi từ watcher (ví dụ tràn bộ đệm): yêu cầu làm mới toàn bộ
                    overflow = true;
                    first.get_or_insert_with(Instant::now);
                    last = Instant::now();
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }

            if let Some(f) = first {
                if f.elapsed() >= MAX_WAIT || last.elapsed() >= QUIET {
                    let list: Vec<String> = paths.drain().collect();
                    let kinds = list
                        .iter()
                        .map(|p| {
                            if !Path::new(p).exists() {
                                3
                            } else if created.contains(p) {
                                1
                            } else {
                                2
                            }
                        })
                        .collect();
                    created.clear();
                    let batch = FsBatch { paths: list, kinds, overflow, git: git_changed };
                    overflow = false;
                    git_changed = false;
                    first = None;
                    if on_event.send(batch).is_err() {
                        break;
                    }
                }
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub fn unwatch_root(state: tauri::State<'_, WatchState>, root: String) {
    state.0.lock().unwrap().remove(&root_key(&root));
}

/// Bỏ mọi watcher (khi frontend khởi động lại).
#[tauri::command]
pub fn unwatch_all(state: tauri::State<'_, WatchState>) {
    state.0.lock().unwrap().clear();
}
