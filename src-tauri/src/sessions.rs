//! Đọc danh sách phiên Claude Code của một project từ ~/.claude/projects/<mã hoá>/*.jsonl

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    id: String,
    /// Tiêu đề: tên đặt tay > tiêu đề AI tạo > prompt đầu tiên
    title: String,
    first_prompt: String,
    /// Thời điểm sửa gần nhất (ms từ epoch)
    updated: u64,
    git_branch: Option<String>,
}

/// Cache theo file: (mtime, kích thước) -> thông tin đã phân tích (None = phiên rỗng)
#[derive(Default)]
pub struct SessionCache(Mutex<HashMap<PathBuf, (u64, u64, Option<SessionInfo>)>>);

fn claude_dir() -> Option<PathBuf> {
    if let Some(d) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        return Some(PathBuf::from(d));
    }
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    Some(PathBuf::from(home).join(".claude"))
}

/// Claude Code thay mọi ký tự không phải chữ/số bằng "-": D:\twin\events-api -> D--twin-events-api
fn encode_project(root: &str) -> String {
    root.trim_end_matches(['\\', '/'])
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

/// Tìm thư mục phiên của project (so khớp không phân biệt hoa thường, vì ổ đĩa có thể là "d:" hoặc "D:").
fn sessions_dir(root: &str) -> Option<PathBuf> {
    let base = claude_dir()?.join("projects");
    let want = encode_project(root).to_lowercase();
    std::fs::read_dir(&base)
        .ok()?
        .filter_map(Result::ok)
        .find(|e| e.file_name().to_string_lossy().to_lowercase() == want)
        .map(|e| e.path())
}

fn text_of(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(items) => items.iter().find_map(|it| {
            (it.get("type")?.as_str()? == "text").then(|| it.get("text")?.as_str().map(str::to_owned))?
        }),
        _ => None,
    }
}

fn one_line(s: &str, max: usize) -> String {
    let flat: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() > max {
        flat.chars().take(max).collect::<String>() + "…"
    } else {
        flat
    }
}

fn parse_session(path: &Path, updated: u64) -> Option<SessionInfo> {
    let id = path.file_stem()?.to_string_lossy().into_owned();
    let data = std::fs::read_to_string(path).ok()?;
    let mut custom_title: Option<String> = None;
    let mut ai_title: Option<String> = None;
    let mut first_prompt: Option<String> = None;
    let mut git_branch: Option<String> = None;

    for line in data.lines() {
        // Chỉ phân tích JSON các dòng cần thiết (file có thể vài MB)
        let is_user = line.contains("\"type\":\"user\"");
        let is_title = line.contains("\"type\":\"ai-title\"")
            || line.contains("\"type\":\"custom-title\"")
            || line.contains("\"type\":\"summary\"");
        if !is_user && !is_title {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v.get("type").and_then(Value::as_str) {
            Some("ai-title") => {
                if let Some(t) = v.get("aiTitle").and_then(Value::as_str) {
                    ai_title = Some(t.to_owned());
                }
            }
            Some("custom-title") => {
                if let Some(t) = v.get("customTitle").and_then(Value::as_str) {
                    custom_title = Some(t.to_owned());
                }
            }
            Some("summary") => {
                if ai_title.is_none() {
                    ai_title = v.get("summary").and_then(Value::as_str).map(str::to_owned);
                }
            }
            Some("user") => {
                if let Some(b) = v.get("gitBranch").and_then(Value::as_str) {
                    if !b.is_empty() {
                        git_branch = Some(b.to_owned());
                    }
                }
                if first_prompt.is_some()
                    || v.get("isMeta").and_then(Value::as_bool) == Some(true)
                    || v.get("isSidechain").and_then(Value::as_bool) == Some(true)
                {
                    continue;
                }
                let Some(text) = v.pointer("/message/content").and_then(text_of) else { continue };
                let t = text.trim();
                // Bỏ qua lệnh slash / output lệnh nội bộ
                if t.is_empty() || t.starts_with('<') {
                    continue;
                }
                first_prompt = Some(one_line(t, 300));
            }
            _ => {}
        }
    }

    let first_prompt = first_prompt?; // phiên chưa có prompt nào -> bỏ qua
    let title = custom_title
        .or(ai_title)
        .map(|t| one_line(&t, 120))
        .unwrap_or_else(|| one_line(&first_prompt, 120));
    Some(SessionInfo { id, title, first_prompt, updated, git_branch })
}

#[tauri::command]
pub async fn list_claude_sessions(
    cache: tauri::State<'_, SessionCache>,
    root: String,
) -> Result<Vec<SessionInfo>, String> {
    let Some(dir) = sessions_dir(&root) else { return Ok(vec![]) };

    let mut files = Vec::new();
    for e in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.filter_map(Result::ok) {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        files.push((p, mtime, meta.len()));
    }

    // Phân tích các file mới / đã thay đổi ngoài khoá, rồi cập nhật cache
    let stale: Vec<(PathBuf, u64, u64)> = {
        let c = cache.0.lock().unwrap();
        files
            .iter()
            .filter(|(p, m, l)| !matches!(c.get(p), Some((cm, cl, _)) if cm == m && cl == l))
            .cloned()
            .collect()
    };
    let parsed = tauri::async_runtime::spawn_blocking(move || {
        stale
            .into_iter()
            .map(|(p, m, l)| {
                let info = parse_session(&p, m);
                (p, m, l, info)
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|e| e.to_string())?;

    let mut c = cache.0.lock().unwrap();
    for (p, m, l, info) in parsed {
        c.insert(p, (m, l, info));
    }
    let mut out: Vec<SessionInfo> = files
        .iter()
        .filter_map(|(p, _, _)| c.get(p).and_then(|(_, _, i)| i.clone()))
        .collect();
    out.sort_by(|a, b| b.updated.cmp(&a.updated));
    Ok(out)
}

// ---------- Tìm trong nội dung các phiên ----------

#[derive(Serialize)]
pub struct SessionHit {
    /// "user" | "assistant"
    role: String,
    /// Đoạn trích quanh chỗ khớp
    text: String,
    /// Khoảng khớp trong `text` (UTF-16)
    start: usize,
    end: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMatches {
    root: String,
    session: SessionInfo,
    /// Tổng số tin nhắn khớp (hits chỉ giữ vài đoạn đầu)
    count: usize,
    hits: Vec<SessionHit>,
}

const MAX_HITS: usize = 5;

fn lower(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

/// Đoạn trích quanh chỗ khớp đầu tiên (không phân biệt hoa thường).
fn excerpt(text: &str, needle: &[char]) -> Option<(String, usize, usize)> {
    let chars: Vec<char> = text.chars().map(|c| if c.is_whitespace() { ' ' } else { c }).collect();
    let low: Vec<char> = chars.iter().map(|&c| lower(c)).collect();
    let at = low.windows(needle.len()).position(|w| w == needle)?;
    let (from, to) = (at.saturating_sub(50), (at + needle.len() + 110).min(chars.len()));
    let prefix: String = if from > 0 { "…".into() } else { String::new() };
    let head: String = prefix + &chars[from..at].iter().collect::<String>();
    let hit: String = chars[at..at + needle.len()].iter().collect();
    let tail: String = chars[at + needle.len()..to].iter().collect();
    let start = head.encode_utf16().count();
    let end = start + hit.encode_utf16().count();
    Some((head + &hit + &tail + if to < chars.len() { "…" } else { "" }, start, end))
}

/// Mọi đoạn chữ của một tin nhắn (bỏ qua tool_use / tool_result).
fn message_text(v: &Value) -> String {
    match v.pointer("/message/content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter(|it| it.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|it| it.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" "),
        _ => String::new(),
    }
}

fn search_file(data: &str, needle: &[char]) -> (usize, Vec<SessionHit>) {
    let mut count = 0;
    let mut hits = Vec::new();
    for line in data.lines() {
        let user = line.contains("\"type\":\"user\"");
        if !user && !line.contains("\"type\":\"assistant\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v.get("isMeta").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(role) = v.get("type").and_then(Value::as_str).filter(|r| matches!(*r, "user" | "assistant")) else { continue };
        if let Some((text, start, end)) = excerpt(&message_text(&v), needle) {
            count += 1;
            if hits.len() < MAX_HITS {
                hits.push(SessionHit { role: role.into(), text, start, end });
            }
        }
    }
    (count, hits)
}

/// Tìm trong tin nhắn của mọi phiên thuộc các project `roots` (mới nhất trước).
#[tauri::command]
pub async fn search_claude_sessions(roots: Vec<String>, query: String) -> Result<Vec<SessionMatches>, String> {
    let needle: Vec<char> = query.trim().chars().map(lower).collect();
    if needle.is_empty() {
        return Ok(vec![]);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        for root in roots {
            let Some(dir) = sessions_dir(&root) else { continue };
            for e in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
                let p = e.path();
                if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                    continue;
                }
                let Ok(data) = std::fs::read_to_string(&p) else { continue };
                let (count, hits) = search_file(&data, &needle);
                if count == 0 {
                    continue;
                }
                let updated = e
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_millis() as u64);
                if let Some(session) = parse_session(&p, updated) {
                    out.push(SessionMatches { root: root.clone(), session, count, hits });
                }
            }
        }
        out.sort_by(|a, b| b.session.updated.cmp(&a.session.updated));
        out.truncate(100);
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_messages() {
        let data = concat!(
            r#"{"type":"user","message":{"content":"Sửa lỗi ĐĂNG NHẬP giúp tôi"}}"#, "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"đăng nhập"},{"type":"text","text":"Đã sửa đăng nhập 😀"}]}}"#, "\n",
            r#"{"type":"user","isMeta":true,"message":{"content":"đăng nhập"}}"#, "\n",
        );
        let needle: Vec<char> = "đăng nhập".chars().collect();
        let (count, hits) = search_file(data, &needle);
        assert_eq!(count, 2);
        let u: Vec<u16> = hits[0].text.encode_utf16().collect();
        assert_eq!(String::from_utf16(&u[hits[0].start..hits[0].end]).unwrap(), "ĐĂNG NHẬP");
    }
}
