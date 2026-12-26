//! Local History + ảnh chụp trước / sau mỗi lượt AI.
//!
//! Mỗi project có một kho Git "bóng" riêng trong thư mục dữ liệu của app (KHÔNG ghi gì vào .git của người dùng):
//! mỗi ảnh chụp là một tree object, danh sách ảnh chụp nằm trong snapshots.jsonl. Kho bóng mượn object của repo
//! thật qua `alternates` và chép index ban đầu, nên lần chụp đầu không phải băm lại toàn bộ project.
//! File bị .gitignore và file > 5 MB không được lưu.

use crate::git::{git, git_cmd};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

const MAX_FILE: u64 = 5 * 1024 * 1024;
const MAX_ENTRIES: usize = 3000;
const PRUNE_EVERY: Duration = Duration::from_secs(24 * 3600);

/// Khoá theo kho: không chụp song song trên cùng một index
#[derive(Default)]
pub struct HistoryState(Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>);

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Entry {
    /// ms từ epoch
    pub time: u64,
    pub tree: String,
    /// open = mở project, edit = có thay đổi, prompt = trước lượt AI, stop = hết lượt AI, manual = trước khi khôi phục
    pub kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub session: String,
}

pub struct Store {
    dir: PathBuf,
    top: PathBuf,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn text(out: Vec<u8>) -> String {
    String::from_utf8_lossy(&out).trim().to_string()
}

/// FNV-1a: tên thư mục ổn định giữa các lần chạy
fn stable_hash(s: &str) -> u64 {
    s.bytes().fold(0xcbf29ce484222325, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3))
}

fn native(p: &str) -> PathBuf {
    PathBuf::from(p.replace('/', std::path::MAIN_SEPARATOR_STR))
}

impl Store {
    pub fn locate(base: &Path, root: &str) -> Store {
        let top = git(Path::new(root), &["rev-parse", "--show-toplevel"])
            .map(|o| native(&text(o)))
            .unwrap_or_else(|| PathBuf::from(root));
        let key = top.to_string_lossy().trim_end_matches(['\\', '/']).to_lowercase();
        let name: String = top
            .file_name()
            .map(|n| n.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect())
            .unwrap_or_default();
        Store { dir: base.join(format!("{name}-{:016x}", stable_hash(&key))), top }
    }

    fn cmd(&self, args: &[&str]) -> Command {
        let gd = format!("--git-dir={}", self.dir.display());
        let wt = format!("--work-tree={}", self.top.display());
        let mut all = vec![gd.as_str(), wt.as_str()];
        all.extend_from_slice(args);
        git_cmd(&self.top, &all)
    }

    fn run(&self, args: &[&str], stdin: Option<&[u8]>) -> Result<Vec<u8>, String> {
        let mut child = self
            .cmd(args)
            .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Không chạy được git: {e}"))?;
        // Ghi stdin ở luồng khác: git vừa đọc vừa in, ghi hết rồi mới đọc có thể treo khi đầy bộ đệm
        let writer = stdin.zip(child.stdin.take()).map(|(data, mut pipe)| {
            let data = data.to_vec();
            std::thread::spawn(move || {
                let _ = pipe.write_all(&data);
            })
        });
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        if let Some(w) = writer {
            let _ = w.join();
        }
        if out.status.success() {
            Ok(out.stdout)
        } else {
            Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
        }
    }

    fn exists(&self) -> bool {
        self.dir.join("HEAD").is_file()
    }

    fn init(&self) -> Result<(), String> {
        if self.exists() {
            return Ok(());
        }
        std::fs::create_dir_all(&self.dir).map_err(|e| format!("Không tạo được kho Local History: {e}"))?;
        let real = |args: &[&str]| git(&self.top, args).map(text).filter(|s| !s.is_empty());
        let format = real(&["rev-parse", "--show-object-format"]).unwrap_or_else(|| "sha1".into());
        self.run(&["init", "-q", &format!("--object-format={format}")], None)?;

        let mut config = String::from(
            "\n[core]\n\tsafecrlf = false\n\tlongpaths = true\n\tquotepath = false\n\tfsmonitor = false\n[gc]\n\tauto = 0\n",
        );
        // Cùng quy tắc xuống dòng với repo thật để nội dung hai kho khớp nhau
        for key in ["autocrlf", "eol"] {
            if let Some(v) = real(&["config", "--get", &format!("core.{key}")]) {
                config.push_str(&format!("[core]\n\t{key} = {v}\n"));
            }
        }
        let append = |rel: &str, data: &str| -> Result<(), String> {
            let p = self.dir.join(rel);
            if let Some(d) = p.parent() {
                std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
            }
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&p)
                .and_then(|mut f| f.write_all(data.as_bytes()))
                .map_err(|e| e.to_string())
        };
        append("config", &config)?;

        let git_path = |name: &str| real(&["rev-parse", "--path-format=absolute", "--git-path", name]);
        let user_exclude = git_path("info/exclude").and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
        append("info/exclude", &format!("\n{user_exclude}\nnode_modules/\n"))?;
        if let Some(objects) = git_path("objects") {
            append("objects/info/alternates", &format!("{}\n", objects.replace('\\', "/")))?;
            if let Some(index) = git_path("index") {
                let _ = std::fs::copy(index, self.dir.join("index"));
            }
        } else {
            append("info/exclude", "dist/\nbuild/\ntarget/\n.next/\n.cache/\n")?;
        }
        Ok(())
    }

    /// Đưa mọi thay đổi trên đĩa vào index của kho bóng rồi trả về hash của tree.
    fn write_tree(&self) -> Result<String, String> {
        let out = self.run(&["ls-files", "-z", "-o", "-m", "-d", "--exclude-standard"], None)?;
        let mut seen = HashSet::new();
        let mut feed: Vec<u8> = Vec::new();
        for raw in out.split(|&b| b == 0).filter(|p| !p.is_empty()) {
            // "dir/" = repo lồng bên trong: bỏ qua
            if raw.ends_with(b"/") || !seen.insert(raw) {
                continue;
            }
            let rel = String::from_utf8_lossy(raw);
            if let Ok(meta) = std::fs::symlink_metadata(self.top.join(native(&rel))) {
                if meta.is_dir() || meta.len() > MAX_FILE {
                    continue;
                }
            }
            feed.extend_from_slice(raw);
            feed.push(0);
        }
        if !feed.is_empty() {
            // Một file đang bị khoá làm hỏng cả lô: thử lại bằng git add bỏ qua lỗi
            if self.run(&["update-index", "--add", "--remove", "--replace", "-z", "--stdin"], Some(&feed)).is_err() {
                let _ = self.run(&["add", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(&feed));
            }
        }
        self.run(&["write-tree"], None).map(text)
    }

    pub fn entries(&self) -> Vec<Entry> {
        std::fs::read_to_string(self.dir.join("snapshots.jsonl"))
            .map(|s| s.lines().filter_map(|l| serde_json::from_str(l).ok()).collect())
            .unwrap_or_default()
    }

    pub fn take(&self, kind: &str, label: &str, session: &str) -> Result<Entry, String> {
        self.init()?;
        let tree = match self.write_tree() {
            Ok(t) => t,
            Err(_) => {
                // Index chép từ repo thật không dùng được (split index, đang xung đột…): dựng lại từ đầu
                let _ = std::fs::remove_file(self.dir.join("index.lock"));
                let _ = std::fs::remove_file(self.dir.join("index"));
                self.write_tree()?
            }
        };
        let entry = Entry { time: now_ms(), tree, kind: kind.into(), label: label.into(), session: session.into() };
        if matches!(kind, "open" | "edit") {
            if let Some(last) = self.entries().pop() {
                if last.tree == entry.tree {
                    return Ok(last);
                }
            }
        }
        let line = serde_json::to_string(&entry).map_err(|e| e.to_string())? + "\n";
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join("snapshots.jsonl"))
            .and_then(|mut f| f.write_all(line.as_bytes()))
            .map_err(|e| format!("Không ghi được Local History: {e}"))?;
        Ok(entry)
    }

    /// `git cat-file --batch-check` cho nhiều đối tượng: Some(hash) nếu tồn tại.
    fn resolve(&self, specs: &[String]) -> Result<Vec<Option<String>>, String> {
        let input = specs.join("\n") + "\n";
        let out = self.run(&["cat-file", "--batch-check=%(objectname) %(objecttype)"], Some(input.as_bytes()))?;
        Ok(String::from_utf8_lossy(&out)
            .lines()
            .map(|l| {
                let (hash, kind) = l.rsplit_once(' ')?;
                matches!(kind, "blob" | "tree").then(|| hash.to_string())
            })
            .collect())
    }

    fn rel(&self, path: &str) -> Result<String, String> {
        crate::git_ops::relative_to(&self.top, path).ok_or_else(|| "File nằm ngoài project".into())
    }

    pub fn file_versions(&self, path: &str) -> Result<Vec<Version>, String> {
        let rel = self.rel(path)?;
        let entries = self.entries();
        if entries.is_empty() {
            return Ok(vec![]);
        }
        let specs: Vec<String> = entries.iter().map(|e| format!("{}:{rel}", e.tree)).collect();
        let hashes = self.resolve(&specs)?;
        let mut out: Vec<Version> = Vec::new();
        for (e, blob) in entries.into_iter().zip(hashes) {
            let same = out.last().map(|v| v.blob == blob).unwrap_or(blob.is_none());
            if !same {
                out.push(Version { time: e.time, blob, kind: e.kind, label: e.label });
            }
        }
        out.reverse();
        Ok(out)
    }

    fn blob(&self, spec: &str) -> Option<String> {
        let out = self.run(&["cat-file", "blob", spec], None).ok()?;
        if out.contains(&0) {
            return None;
        }
        String::from_utf8(out).ok()
    }

    /// File khác nhau của nhiều cặp tree, chỉ một tiến trình git.
    fn diff_pairs(&self, pairs: &[(String, String)], filter: &str) -> Result<HashMap<(String, String), Vec<FileChange>>, String> {
        let mut map = HashMap::new();
        if pairs.is_empty() {
            return Ok(map);
        }
        let input: String = pairs.iter().map(|(a, b)| format!("{a} {b}\n")).collect();
        let mut args = vec!["diff-tree", "--stdin", "-r", "--no-renames", "--name-status"];
        if !filter.is_empty() {
            args.push(filter);
        }
        let out = self.run(&args, Some(input.as_bytes()))?;
        let known: HashSet<&(String, String)> = pairs.iter().collect();
        let mut cur: Option<(String, String)> = None;
        for l in String::from_utf8_lossy(&out).lines() {
            if let Some((status, path)) = l.split_once('\t') {
                if let Some(k) = &cur {
                    let list: &mut Vec<FileChange> = map.entry(k.clone()).or_default();
                    list.push(FileChange { status: status.chars().take(1).collect(), path: path.trim_matches('"').into() });
                }
            } else if let Some((a, b)) = l.split_once(' ') {
                let k = (a.to_string(), b.to_string());
                // Cùng một cặp xuất hiện hai lần: chỉ lấy lần đầu
                cur = (known.contains(&k) && !map.contains_key(&k)).then_some(k);
            }
        }
        Ok(map)
    }

    pub fn turns(&self, limit: usize) -> Result<Vec<Turn>, String> {
        let entries = self.entries();
        let current = entries.last().map(|e| e.tree.clone()).unwrap_or_default();
        let mut turns: Vec<Turn> = Vec::new();
        for (i, e) in entries.iter().enumerate() {
            if e.kind != "prompt" {
                continue;
            }
            // Hết lượt: lần dừng, hoặc prompt kế tiếp của cùng phiên
            let end = entries[i + 1..].iter().find(|x| x.session == e.session && matches!(x.kind.as_str(), "stop" | "prompt"));
            turns.push(Turn {
                time: e.time,
                end: end.map(|x| x.time),
                session: e.session.clone(),
                prompt: e.label.clone(),
                from: e.tree.clone(),
                to: end.map(|x| x.tree.clone()).unwrap_or_else(|| current.clone()),
                files: vec![],
            });
        }
        let skip = turns.len().saturating_sub(limit);
        let mut turns: Vec<Turn> = turns.split_off(skip);
        let pairs: Vec<(String, String)> =
            turns.iter().filter(|t| t.from != t.to).map(|t| (t.from.clone(), t.to.clone())).collect();
        let diffs = self.diff_pairs(&pairs, "")?;
        for t in &mut turns {
            t.files = diffs.get(&(t.from.clone(), t.to.clone())).cloned().unwrap_or_default();
        }
        turns.reverse();
        Ok(turns)
    }

    /// File từng có trong lịch sử nhưng hiện không còn trên đĩa (mới xoá trước).
    fn deleted(&self) -> Result<Vec<DeletedFile>, String> {
        let entries = self.entries();
        let pairs: Vec<(String, String)> = entries
            .windows(2)
            .filter(|w| w[0].tree != w[1].tree)
            .map(|w| (w[0].tree.clone(), w[1].tree.clone()))
            .collect();
        let diffs = self.diff_pairs(&pairs, "--diff-filter=D")?;
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for w in entries.windows(2).rev() {
            let Some(files) = diffs.get(&(w[0].tree.clone(), w[1].tree.clone())) else { continue };
            for f in files {
                if seen.insert(f.path.clone()) && !self.top.join(native(&f.path)).exists() {
                    out.push(DeletedFile { path: f.path.clone(), time: w[1].time, tree: w[0].tree.clone() });
                }
            }
            if out.len() >= 500 {
                break;
            }
        }
        Ok(out)
    }

    /// Đưa các file về đúng bản trong `tree` (không có trong tree thì chuyển vào Thùng rác).
    pub fn restore(&self, tree: &str, rels: &[String]) -> Result<(), String> {
        if !tree.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Bản lưu không hợp lệ".into());
        }
        let label = if rels.len() == 1 { rels[0].clone() } else { format!("{} file", rels.len()) };
        self.take("manual", &format!("Trước khi khôi phục {label}"), "")?;
        let specs: Vec<String> = rels.iter().map(|r| format!("{tree}:{r}")).collect();
        let found = self.resolve(&specs)?;
        let (keep, gone): (Vec<_>, Vec<_>) = rels.iter().zip(found).partition(|(_, f)| f.is_some());
        if !keep.is_empty() {
            // git tự áp dụng quy tắc xuống dòng của project
            let feed: Vec<u8> = keep.iter().flat_map(|(r, _)| format!(":(literal){r}\0").into_bytes()).collect();
            let source = format!("--source={tree}");
            let args = ["restore", &source, "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"];
            self.run(&args, Some(&feed))?;
        }
        for (rel, _) in gone {
            let p = self.top.join(native(rel));
            if p.exists() {
                trash::delete(&p).map_err(|e| format!("Không xoá được {rel}: {e}"))?;
            }
        }
        Ok(())
    }

    /// Bỏ ảnh chụp quá hạn và dọn object (nhiều nhất mỗi ngày một lần).
    fn prune(&self, days: u64) {
        let marker = self.dir.join("pruned");
        let fresh = std::fs::metadata(&marker)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|e| e < PRUNE_EVERY);
        if fresh {
            return;
        }
        let _ = std::fs::write(&marker, "");
        let entries = self.entries();
        let oldest = now_ms().saturating_sub(days.max(1) * 24 * 3600 * 1000);
        let first_kept = entries
            .iter()
            .position(|e| e.time >= oldest)
            .unwrap_or(entries.len().saturating_sub(1))
            .max(entries.len().saturating_sub(MAX_ENTRIES));
        if first_kept == 0 {
            return;
        }
        let kept = &entries[first_kept..];
        let Ok(found) = self.resolve(&kept.iter().map(|e| e.tree.clone()).collect::<Vec<_>>()) else { return };
        let kept: Vec<&Entry> = kept.iter().zip(&found).filter(|(_, f)| f.is_some()).map(|(e, _)| e).collect();
        let lines: String = kept.iter().filter_map(|e| serde_json::to_string(e).ok()).map(|l| l + "\n").collect();
        let tmp = self.dir.join("snapshots.tmp");
        if std::fs::write(&tmp, lines).and_then(|_| std::fs::rename(&tmp, self.dir.join("snapshots.jsonl"))).is_err() {
            return;
        }
        // Ref giữ các tree còn dùng để gc không xoá
        let _ = std::fs::remove_dir_all(self.dir.join("refs/keep"));
        let _ = std::fs::remove_file(self.dir.join("packed-refs"));
        let trees: HashSet<&str> = kept.iter().map(|e| e.tree.as_str()).collect();
        let refs: String = trees.iter().map(|t| format!("create refs/keep/{t} {t}\n")).collect();
        if self.run(&["update-ref", "--stdin"], Some(refs.as_bytes())).is_ok() {
            let _ = self.run(&["gc", "--quiet", "--prune=now"], None);
        }
    }
}

#[derive(Serialize)]
pub struct Version {
    time: u64,
    /// None: file không tồn tại ở thời điểm này
    blob: Option<String>,
    kind: String,
    label: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct FileChange {
    status: String,
    /// Tương đối với gốc repo, dấu "/"
    path: String,
}

#[derive(Serialize)]
pub struct Turn {
    time: u64,
    end: Option<u64>,
    session: String,
    prompt: String,
    from: String,
    to: String,
    files: Vec<FileChange>,
}

#[derive(Serialize)]
pub struct DeletedFile {
    path: String,
    time: u64,
    tree: String,
}

#[derive(Serialize)]
pub struct TurnList {
    top: String,
    turns: Vec<Turn>,
}

fn store_for(app: &tauri::AppHandle, root: &str) -> Result<Store, String> {
    let base = app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("history");
    Ok(Store::locate(&base, root))
}

fn locked<T>(app: &tauri::AppHandle, store: &Store, f: impl FnOnce() -> T) -> T {
    let state = app.state::<HistoryState>();
    let lock = state.0.lock().unwrap().entry(store.dir.clone()).or_default().clone();
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

/// Chụp trạng thái hiện tại (gọi từ luồng nền).
pub fn snapshot(app: &tauri::AppHandle, root: &str, kind: &str, label: &str, session: &str) -> Result<Entry, String> {
    let store = store_for(app, root)?;
    locked(app, &store, || store.take(kind, label, session))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// kind: "open" (kèm dọn bản quá `days` ngày) hoặc "edit"
#[tauri::command]
pub async fn history_snapshot(app: tauri::AppHandle, root: String, kind: String, days: u64) -> Result<(), String> {
    blocking(move || {
        let store = store_for(&app, &root)?;
        locked(&app, &store, || {
            store.take(&kind, "", "")?;
            if kind == "open" {
                store.prune(days);
            }
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub async fn history_file(app: tauri::AppHandle, root: String, path: String) -> Result<Vec<Version>, String> {
    blocking(move || {
        let store = store_for(&app, &root)?;
        locked(&app, &store, || store.take("edit", "", "")).map(|_| ())?;
        store.file_versions(&path)
    })
    .await
}

/// `spec`: hash blob, hoặc "<tree>:<đường dẫn>". None: không có / nhị phân.
#[tauri::command]
pub async fn history_content(app: tauri::AppHandle, root: String, spec: String) -> Result<Option<String>, String> {
    blocking(move || {
        if spec.starts_with('-') {
            return Ok(None);
        }
        Ok(store_for(&app, &root)?.blob(&spec))
    })
    .await
}

#[tauri::command]
pub async fn history_turns(app: tauri::AppHandle, root: String) -> Result<TurnList, String> {
    blocking(move || {
        let store = store_for(&app, &root)?;
        // Lượt đang chạy so với trạng thái mới nhất
        locked(&app, &store, || store.take("edit", "", "")).map(|_| ())?;
        Ok(TurnList { top: store.top.to_string_lossy().into_owned(), turns: store.turns(60)? })
    })
    .await
}

#[tauri::command]
pub async fn history_restore(app: tauri::AppHandle, root: String, tree: String, paths: Vec<String>) -> Result<(), String> {
    blocking(move || {
        let store = store_for(&app, &root)?;
        locked(&app, &store, || store.restore(&tree, &paths))
    })
    .await
}

#[tauri::command]
pub async fn history_deleted(app: tauri::AppHandle, root: String) -> Result<Vec<DeletedFile>, String> {
    blocking(move || {
        let store = store_for(&app, &root)?;
        locked(&app, &store, || store.take("edit", "", "")).map(|_| ())?;
        store.deleted()
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(name: &str, repo: bool) -> (PathBuf, PathBuf, Store) {
        let base = std::env::temp_dir().join(format!("ge-hist-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let work = base.join("dự án");
        std::fs::create_dir_all(work.join("src")).unwrap();
        if repo {
            assert!(git(&work, &["init", "-q"]).is_some());
        }
        std::fs::write(work.join(".gitignore"), ".env\n").unwrap();
        std::fs::write(work.join(".env"), "SECRET=1").unwrap();
        std::fs::write(work.join("src/a.ts"), "một\n").unwrap();
        let store = Store::locate(&base.join("history"), &work.to_string_lossy());
        (base, work, store)
    }

    #[test]
    fn snapshots_turns_restore() {
        for repo in [true, false] {
            let (base, work, store) = setup(if repo { "git" } else { "plain" }, repo);
            let a = work.join("src/a.ts");
            let user_objects = || walk(&work.join(".git/objects"));
            let before = user_objects();
            store.take("open", "", "").unwrap();
            store.take("edit", "", "").unwrap(); // không đổi gì: không thêm bản
            assert_eq!(store.entries().len(), 1);

            store.take("prompt", "sửa file", "s1").unwrap();
            std::fs::write(&a, "hai\n").unwrap();
            std::fs::write(work.join("src/mới b.ts"), "x\n").unwrap();
            store.take("stop", "", "s1").unwrap();
            // Người dùng sửa sau lượt: không tính vào lượt
            std::fs::write(work.join("c.ts"), "c\n").unwrap();
            store.take("edit", "", "").unwrap();

            let turns = store.turns(10).unwrap();
            assert_eq!(turns.len(), 1);
            let mut files: Vec<_> = turns[0].files.iter().map(|f| format!("{} {}", f.status, f.path)).collect();
            files.sort();
            assert_eq!(files, ["A src/mới b.ts", "M src/a.ts"]);

            let versions = store.file_versions(&a.to_string_lossy()).unwrap();
            assert_eq!(versions.len(), 2);
            assert_eq!(store.blob(versions[1].blob.as_ref().unwrap()).unwrap(), "một\n");
            // File bị gitignore không bao giờ được lưu
            assert!(store.file_versions(&work.join(".env").to_string_lossy()).unwrap().is_empty());

            store.restore(&turns[0].from, &["src/a.ts".to_string()]).unwrap();
            assert_eq!(std::fs::read_to_string(&a).unwrap().trim_end(), "một");

            std::fs::remove_file(work.join("c.ts")).unwrap();
            store.take("edit", "", "").unwrap();
            let del = store.deleted().unwrap();
            assert_eq!(del.len(), 1);
            store.restore(&del[0].tree, &[del[0].path.clone()]).unwrap();
            assert!(work.join("c.ts").exists());

            // Không ghi gì vào kho Git của người dùng
            assert_eq!(before, user_objects());
            let _ = std::fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn prune_keeps_recent() {
        let (base, work, store) = setup("prune", true);
        for i in 0..4 {
            std::fs::write(work.join("src/a.ts"), format!("bản {i}\n")).unwrap();
            store.take("edit", "", "").unwrap();
        }
        let mut entries = store.entries();
        entries[0].time = 1;
        entries[1].time = 2;
        let old_blob = store.resolve(&[format!("{}:src/a.ts", entries[0].tree)]).unwrap()[0].clone().unwrap();
        let text: String = entries.iter().map(|e| serde_json::to_string(e).unwrap() + "\n").collect();
        std::fs::write(store.dir.join("snapshots.jsonl"), text).unwrap();
        store.prune(7);
        assert_eq!(store.entries().len(), 2);
        assert!(store.blob(&old_blob).is_none());
        let v = store.file_versions(&work.join("src/a.ts").to_string_lossy()).unwrap();
        assert_eq!(store.blob(v[1].blob.as_ref().unwrap()).unwrap(), "bản 2\n");
        let _ = std::fs::remove_dir_all(&base);
    }

    fn walk(p: &Path) -> usize {
        std::fs::read_dir(p)
            .map(|d| d.flatten().map(|e| if e.path().is_dir() { walk(&e.path()) } else { 1 }).sum())
            .unwrap_or(0)
    }
}
