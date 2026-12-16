//! Tìm nội dung trong project (Find in Files) bằng thư viện của ripgrep.
//! Duyệt file song song (tôn trọng .gitignore), gửi kết quả theo từng đợt, huỷ được.

use grep_matcher::Matcher;
use grep_regex::RegexMatcherBuilder;
use grep_searcher::{sinks::Lossy, BinaryDetection, SearcherBuilder};
use ignore::overrides::OverrideBuilder;
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

/// Dừng khi đủ số kết quả này
const MAX_MATCHES: usize = 20_000;
/// Bỏ qua file lớn hơn (file sinh ra, dữ liệu)
const MAX_FILE: u64 = 8 * 1024 * 1024;
/// Dòng dài hơn thì chỉ gửi một đoạn quanh chỗ khớp
const MAX_LINE: usize = 400;

#[derive(Default)]
pub struct SearchState(Mutex<HashMap<u32, Arc<AtomicBool>>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchQuery {
    root: String,
    pattern: String,
    regex: bool,
    case_sensitive: bool,
    whole_word: bool,
    /// Danh sách glob cách nhau bởi dấu phẩy; tiền tố "!" để loại trừ. Ví dụ: "*.ts, !*.spec.ts"
    file_mask: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineMatch {
    /// Dòng (đếm từ 1)
    line: u64,
    text: String,
    /// Vị trí khớp trong `text`, tính theo đơn vị UTF-16 (dùng thẳng trong JS)
    ranges: Vec<(u32, u32)>,
    /// Cột (UTF-16, đếm từ 1) của chỗ khớp đầu tiên trong dòng gốc
    column: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMatches {
    path: String,
    matches: Vec<LineMatch>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SearchEvent {
    Files { files: Vec<FileMatches> },
    Done { files: usize, matches: usize, truncated: bool, cancelled: bool, millis: u64 },
}

fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}

fn floor_char(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// Cắt dòng dài quanh chỗ khớp đầu tiên; trả về (văn bản, khoảng khớp UTF-16 trong văn bản).
fn clip_line(line: &str, byte_ranges: &[(usize, usize)]) -> (String, Vec<(u32, u32)>) {
    let (start, prefix) = if line.len() > MAX_LINE && byte_ranges[0].0 > 80 {
        (floor_char(line, byte_ranges[0].0 - 60), "…")
    } else {
        (0, "")
    };
    let end = floor_char(line, (start + MAX_LINE).min(line.len()));
    let end = if end < start { line.len() } else { end };
    let body = &line[start..end];
    let shift = utf16_len(prefix);
    let ranges = byte_ranges
        .iter()
        .filter(|(s, e)| *s >= start && *e <= end)
        .map(|&(s, e)| (shift + utf16_len(&line[start..s]), shift + utf16_len(&line[start..e])))
        .collect();
    let suffix = if end < line.len() { "…" } else { "" };
    (format!("{prefix}{body}{suffix}"), ranges)
}

#[tauri::command]
pub fn search_start(
    state: tauri::State<'_, SearchState>,
    id: u32,
    query: SearchQuery,
    on_event: Channel<SearchEvent>,
) -> Result<(), String> {
    if query.pattern.is_empty() {
        return Err("Chưa nhập nội dung cần tìm".into());
    }
    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(!query.case_sensitive)
        .word(query.whole_word)
        .fixed_strings(!query.regex)
        .build(&query.pattern)
        .map_err(|e| format!("Biểu thức chính quy không hợp lệ: {e}"))?;

    let root = query.root.clone();
    let mut ob = OverrideBuilder::new(&root);
    for g in query.file_mask.split(',').map(str::trim).filter(|g| !g.is_empty()) {
        ob.add(g).map_err(|e| format!("Mẫu file không hợp lệ '{g}': {e}"))?;
    }
    let overrides = ob.build().map_err(|e| e.to_string())?;

    let cancel = Arc::new(AtomicBool::new(false));
    state.0.lock().unwrap().insert(id, Arc::clone(&cancel));

    std::thread::spawn(move || {
        let started = Instant::now();
        let (tx, rx) = mpsc::channel::<FileMatches>();
        let total = Arc::new(AtomicUsize::new(0));
        let truncated = Arc::new(AtomicBool::new(false));

        // Gom kết quả, gửi mỗi ~80ms để giao diện cập nhật dần
        let collector = {
            let on_event = on_event.clone();
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let mut last = Instant::now();
                let mut files = 0usize;
                loop {
                    match rx.recv_timeout(Duration::from_millis(80)) {
                        Ok(f) => {
                            files += 1;
                            buf.push(f);
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {}
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                    if !buf.is_empty() && (last.elapsed() >= Duration::from_millis(80) || buf.len() >= 200) {
                        let _ = on_event.send(SearchEvent::Files { files: std::mem::take(&mut buf) });
                        last = Instant::now();
                    }
                }
                if !buf.is_empty() {
                    let _ = on_event.send(SearchEvent::Files { files: buf });
                }
                files
            })
        };

        let walker = WalkBuilder::new(&root)
            .hidden(false)
            .git_ignore(true)
            .git_global(true)
            .git_exclude(true)
            .require_git(false)
            .overrides(overrides)
            .filter_entry(|e| e.file_name() != ".git")
            .threads(4)
            .build_parallel();

        walker.run(|| {
            let tx = tx.clone();
            let matcher = matcher.clone();
            let cancel = Arc::clone(&cancel);
            let total = Arc::clone(&total);
            let truncated = Arc::clone(&truncated);
            let mut searcher = SearcherBuilder::new()
                .binary_detection(BinaryDetection::quit(b'\x00'))
                .line_number(true)
                .build();
            Box::new(move |entry| {
                if cancel.load(Ordering::Relaxed) {
                    return WalkState::Quit;
                }
                let Ok(entry) = entry else { return WalkState::Continue };
                if !entry.file_type().is_some_and(|t| t.is_file()) {
                    return WalkState::Continue;
                }
                if entry.metadata().map(|m| m.len() > MAX_FILE).unwrap_or(true) {
                    return WalkState::Continue;
                }
                let mut matches = Vec::new();
                let _ = searcher.search_path(
                    &matcher,
                    entry.path(),
                    Lossy(|lnum, line| {
                        let line = line.trim_end_matches(['\r', '\n']);
                        let mut byte_ranges = Vec::new();
                        let _ = matcher.find_iter(line.as_bytes(), |m| {
                            if m.start() < m.end() {
                                byte_ranges.push((m.start(), m.end()));
                            }
                            true
                        });
                        if byte_ranges.is_empty() {
                            return Ok(true);
                        }
                        let column = utf16_len(&line[..byte_ranges[0].0]) + 1;
                        let (text, ranges) = clip_line(line, &byte_ranges);
                        matches.push(LineMatch { line: lnum, text, ranges, column });
                        Ok(!cancel.load(Ordering::Relaxed))
                    }),
                );
                if matches.is_empty() {
                    return WalkState::Continue;
                }
                let n = matches.len();
                let path = entry.path().to_string_lossy().into_owned();
                let _ = tx.send(FileMatches { path, matches });
                if total.fetch_add(n, Ordering::Relaxed) + n >= MAX_MATCHES {
                    truncated.store(true, Ordering::Relaxed);
                    cancel.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                WalkState::Continue
            })
        });
        drop(tx);
        let files = collector.join().unwrap_or(0);
        let truncated = truncated.load(Ordering::Relaxed);
        let _ = on_event.send(SearchEvent::Done {
            files,
            matches: total.load(Ordering::Relaxed),
            truncated,
            cancelled: cancel.load(Ordering::Relaxed) && !truncated,
            millis: started.elapsed().as_millis() as u64,
        });
    });
    Ok(())
}

#[tauri::command]
pub fn search_cancel(state: tauri::State<'_, SearchState>, id: u32) {
    if let Some(c) = state.0.lock().unwrap().remove(&id) {
        c.store(true, Ordering::Relaxed);
    }
}

/// Kiểm tra nhiều đường dẫn có phải file tồn tại không (cho link trong terminal).
#[tauri::command]
pub fn files_exist(paths: Vec<String>) -> Vec<bool> {
    paths.iter().map(|p| Path::new(p).is_file()).collect()
}
