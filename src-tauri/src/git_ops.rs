//! Git nâng cao: rollback file, xung đột, stash, cherry-pick / revert / reset, lịch sử file, blame, worktree.

use crate::git::{current_branch, git, git_cmd, lines, run_visible};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Chỉ nhận hash / tên ref, không nhận tuỳ chọn dòng lệnh
fn safe_rev(rev: &str) -> Result<&str, String> {
    if rev.is_empty() || rev.starts_with('-') {
        Err(format!("Commit không hợp lệ: {rev}"))
    } else {
        Ok(rev)
    }
}

fn split_path(path: &str) -> Result<(PathBuf, String), String> {
    let p = PathBuf::from(path);
    match (p.parent(), p.file_name()) {
        (Some(d), Some(n)) => Ok((d.to_path_buf(), n.to_string_lossy().into_owned())),
        _ => Err("Đường dẫn không hợp lệ".into()),
    }
}

fn top_of(root: &str) -> Result<PathBuf, String> {
    lines(git(Path::new(root), &["rev-parse", "--show-toplevel"]))
        .into_iter()
        .next()
        .map(|t| PathBuf::from(t.replace('/', std::path::MAIN_SEPARATOR_STR)))
        .ok_or_else(|| "Project không nằm trong repo Git".into())
}

/// Đường dẫn tương đối với `top`, dấu "/". Không phân biệt hoa thường; nhận cả tên ngắn 8.3 của Windows.
pub fn relative_to(top: &Path, path: &str) -> Option<String> {
    let strip = |top: String, path: String| -> Option<String> {
        let (top, path) = (top.replace('\\', "/"), path.replace('\\', "/"));
        let top = top.trim_end_matches('/');
        let rest = path.get(top.len()..)?.strip_prefix('/')?;
        (path[..top.len()].to_lowercase() == top.to_lowercase()).then(|| rest.to_string())
    };
    strip(top.to_string_lossy().into_owned(), path.to_string()).or_else(|| {
        // File có thể đã bị xoá: chuẩn hoá thư mục cha gần nhất còn tồn tại
        let p = Path::new(path);
        let parent = p.ancestors().skip(1).find(|a| a.exists())?;
        let full = std::fs::canonicalize(parent).ok()?.join(p.strip_prefix(parent).ok()?);
        let top = std::fs::canonicalize(top).ok()?;
        strip(top.to_string_lossy().into_owned(), full.to_string_lossy().into_owned())
    })
}

/// Pathspec tương đối với gốc repo, không hiểu ký tự đại diện
fn literal(top: &Path, path: &str) -> Result<String, String> {
    relative_to(top, path).map(|r| format!(":(literal){r}")).ok_or_else(|| format!("File nằm ngoài repo: {path}"))
}

fn text_blob(out: Option<Vec<u8>>) -> Option<String> {
    out.filter(|o| o.len() <= 5 * 1024 * 1024 && !o.contains(&0)).and_then(|o| String::from_utf8(o).ok())
}

// ---------- Rollback cả file ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackFile {
    path: String,
    status: String,
    old_path: Option<String>,
}

fn rollback(root: &str, files: &[RollbackFile]) -> Result<String, String> {
    let top = top_of(root)?;
    let mut unstage = Vec::new();
    let mut restore = Vec::new();
    for f in files {
        match f.status.as_str() {
            // File mới: chỉ bỏ khỏi Git, giữ lại trên đĩa
            "A" => unstage.push(literal(&top, &f.path)?),
            "U" => {}
            _ => {
                restore.push(literal(&top, &f.path)?);
                if let Some(old) = &f.old_path {
                    restore.push(literal(&top, old)?);
                }
            }
        }
    }
    let mut out = String::new();
    for (args, specs) in [
        (["rm", "--cached", "-q", "--"].as_slice(), unstage),
        (["restore", "--source=HEAD", "--staged", "--worktree", "--"].as_slice(), restore),
    ] {
        if !specs.is_empty() {
            let mut all = args.to_vec();
            all.extend(specs.iter().map(String::as_str));
            out.push_str(&run_visible(&top, &all, false, None)?);
        }
    }
    Ok(out)
}

/// Trả file về như ở HEAD.
#[tauri::command]
pub async fn git_rollback(root: String, files: Vec<RollbackFile>) -> Result<String, String> {
    blocking(move || rollback(&root, &files)).await
}

// ---------- Thao tác đang dở (merge / rebase / cherry-pick / revert) và xung đột ----------

/// Tên thao tác đang dở theo các file git để lại trong thư mục .git
pub fn op_in_progress(git_dir: &Path) -> Option<&'static str> {
    let has = |n: &str| git_dir.join(n).exists();
    if has("rebase-merge") || has("rebase-apply") {
        Some("rebase")
    } else if has("MERGE_HEAD") {
        Some("merge")
    } else if has("CHERRY_PICK_HEAD") {
        Some("cherry-pick")
    } else if has("REVERT_HEAD") {
        Some("revert")
    } else {
        None
    }
}

fn git_dir(root: &Path) -> Option<PathBuf> {
    lines(git(root, &["rev-parse", "--absolute-git-dir"])).into_iter().next().map(PathBuf::from)
}

/// action: "continue" | "abort" | "skip"
fn op_action(root: &Path, action: &str) -> Result<String, String> {
    let op = git_dir(root).and_then(|d| op_in_progress(&d)).ok_or("Không có thao tác Git nào đang dở")?;
    let flag = match action {
        "continue" => "--continue",
        "abort" => "--abort",
        "skip" if op != "merge" => "--skip",
        _ => return Err("Thao tác không hợp lệ".into()),
    };
    // Giữ message có sẵn, không mở trình soạn thảo
    run_visible(root, &["-c", "core.editor=true", op, flag], false, None)
}

#[tauri::command]
pub async fn git_op_action(root: String, action: String) -> Result<String, String> {
    blocking(move || op_action(Path::new(&root), &action)).await
}

#[derive(Serialize)]
pub struct ConflictVersions {
    /// None: file không có ở phía đó
    base: Option<String>,
    ours: Option<String>,
    theirs: Option<String>,
    /// Tên hai phía theo thao tác đang dở
    #[serde(rename = "oursLabel")]
    ours_label: String,
    #[serde(rename = "theirsLabel")]
    theirs_label: String,
}

#[tauri::command]
pub async fn git_conflict_versions(root: String, path: String) -> Result<ConflictVersions, String> {
    blocking(move || {
        let top = top_of(&root)?;
        let rel = literal(&top, &path)?.replacen(":(literal)", "", 1);
        let stage = |n: u8| git(&top, &["show", &format!(":{n}:{rel}")]);
        let versions = [stage(1), stage(2), stage(3)];
        if versions.iter().flatten().any(|v| v.contains(&0)) {
            return Err("File nhị phân: hãy chọn giữ hẳn một bên".into());
        }
        let [base, ours, theirs] = versions.map(text_blob);
        let op = git_dir(&top).and_then(|d| op_in_progress(&d));
        let head = current_branch(&top).unwrap_or_else(|| "HEAD".into());
        let name = |r: &str| lines(git(&top, &["log", "-1", "--format=%h %s", r, "--"])).into_iter().next().unwrap_or_default();
        let (ours_label, theirs_label) = match op {
            // Rebase: git coi nhánh đích là "ours", commit của mình là "theirs"
            Some("rebase") => (format!("Nhánh đích — {}", name("HEAD")), format!("Commit của bạn — {}", name("REBASE_HEAD"))),
            Some("cherry-pick") => (format!("Của bạn — {head}"), format!("Commit cherry-pick — {}", name("CHERRY_PICK_HEAD"))),
            Some("revert") => (format!("Của bạn — {head}"), format!("Sau khi revert — {}", name("REVERT_HEAD"))),
            Some("merge") => (format!("Của bạn — {head}"), format!("Nhánh merge vào — {}", name("MERGE_HEAD"))),
            _ => (format!("Của bạn — {head}"), "Bản được đưa vào (stash)".into()),
        };
        Ok(ConflictVersions { base, ours, theirs, ours_label, theirs_label })
    })
    .await
}

fn resolve(root: &str, path: &str, how: &str) -> Result<(), String> {
    let top = top_of(root)?;
    let spec = literal(&top, path)?;
    let rel = spec.replacen(":(literal)", "", 1);
    let (stage, flag) = match how {
        "ours" => (2, "--ours"),
        "theirs" => (3, "--theirs"),
        "mark" => {
            return run_visible(&top, &["add", "-A", "--", &spec], false, None).map(|_| ());
        }
        _ => return Err("Lựa chọn không hợp lệ".into()),
    };
    if git(&top, &["cat-file", "-e", &format!(":{stage}:{rel}")]).is_some() {
        run_visible(&top, &["checkout", flag, "--", &spec], false, None)?;
        run_visible(&top, &["add", "--", &spec], false, None).map(|_| ())
    } else {
        // Phía được chọn đã xoá file
        run_visible(&top, &["rm", "-q", "-f", "--", &spec], false, None).map(|_| ())
    }
}

/// how: "ours" | "theirs" (lấy hẳn một bên) | "mark" (đánh dấu đã giải quyết theo nội dung trên đĩa)
#[tauri::command]
pub async fn git_resolve(root: String, path: String, how: String) -> Result<(), String> {
    blocking(move || resolve(&root, &path, &how)).await
}

// ---------- Commit: amend, cherry-pick, revert, reset ----------

#[tauri::command]
pub async fn git_last_message(root: String) -> Result<String, String> {
    blocking(move || {
        git(Path::new(&root), &["log", "-1", "--format=%B"])
            .map(|o| String::from_utf8_lossy(&o).trim_end().to_string())
            .ok_or_else(|| "Repo chưa có commit nào".into())
    })
    .await
}

/// action: "cherry-pick" | "revert"
#[tauri::command]
pub async fn git_apply_commit(root: String, hash: String, action: String) -> Result<String, String> {
    blocking(move || {
        let root = Path::new(&root);
        let hash = safe_rev(&hash)?;
        if !matches!(action.as_str(), "cherry-pick" | "revert") {
            return Err("Thao tác không hợp lệ".into());
        }
        let parents = lines(git(root, &["log", "-1", "--format=%P", hash, "--"])).into_iter().next().unwrap_or_default();
        let mut args = vec!["-c", "core.editor=true", action.as_str()];
        if parents.split_whitespace().count() > 1 {
            args.extend(["-m", "1"]); // commit merge: lấy thay đổi so với parent đầu
        }
        args.push(hash);
        run_visible(root, &args, false, None)
    })
    .await
}

/// mode: "soft" | "mixed" | "hard"
#[tauri::command]
pub async fn git_reset(root: String, hash: String, mode: String) -> Result<String, String> {
    blocking(move || {
        let flag = match mode.as_str() {
            "soft" => "--soft",
            "mixed" => "--mixed",
            "hard" => "--hard",
            _ => return Err("Kiểu reset không hợp lệ".into()),
        };
        run_visible(Path::new(&root), &["reset", flag, safe_rev(&hash)?], false, None)
    })
    .await
}

// ---------- Stash ----------

#[derive(Serialize)]
pub struct StashEntry {
    /// "stash@{0}"
    name: String,
    hash: String,
    message: String,
    time: i64,
    files: Vec<(String, String)>,
}

fn stash_list(root: &Path) -> Vec<StashEntry> {
    lines(git(root, &["stash", "list", "--format=%gd%x1f%H%x1f%gs%x1f%ct"]))
        .into_iter()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\x1f').collect();
            let [name, hash, message, time] = f[..] else { return None };
            let out = git(root, &["stash", "show", "--include-untracked", "--name-status", "--no-renames", "-z", name]);
            let raw = out.unwrap_or_default();
            let parts: Vec<String> =
                raw.split(|&b| b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect();
            let files = parts.chunks_exact(2).map(|c| (c[0].clone(), c[1].clone())).collect();
            Some(StashEntry {
                name: name.into(),
                hash: hash.into(),
                message: message.into(),
                time: time.parse().unwrap_or(0),
                files,
            })
        })
        .collect()
}

#[tauri::command]
pub async fn git_stash_list(root: String) -> Result<Vec<StashEntry>, String> {
    blocking(move || Ok(stash_list(Path::new(&root)))).await
}

fn stash_push(root: &Path, message: &str, untracked: bool) -> Result<String, String> {
    let mut args = vec!["stash", "push"];
    if untracked {
        args.push("--include-untracked");
    }
    if !message.trim().is_empty() {
        args.extend(["-m", message]);
    }
    run_visible(root, &args, false, None)
}

#[tauri::command]
pub async fn git_stash_push(root: String, message: String, untracked: bool) -> Result<String, String> {
    blocking(move || stash_push(Path::new(&root), &message, untracked)).await
}

/// action: "apply" | "pop" | "drop". Nhận hash để không nhầm khi số thứ tự stash đã đổi.
fn stash_action(root: &Path, hash: &str, action: &str) -> Result<String, String> {
    if !matches!(action, "apply" | "pop" | "drop") {
        return Err("Thao tác không hợp lệ".into());
    }
    let name = lines(git(root, &["stash", "list", "--format=%gd%x1f%H"]))
        .into_iter()
        .find_map(|l| l.split_once('\x1f').filter(|(_, h)| *h == hash).map(|(n, _)| n.to_string()))
        .ok_or("Stash này không còn nữa")?;
    run_visible(root, &["stash", action, &name], false, None)
}

#[tauri::command]
pub async fn git_stash_action(root: String, hash: String, action: String) -> Result<String, String> {
    blocking(move || stash_action(Path::new(&root), &hash, &action)).await
}

// ---------- Lịch sử một file, blame ----------

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileCommit {
    hash: String,
    author: String,
    time: i64,
    subject: String,
    status: String,
    /// Tương đối với gốc repo, ở commit này / trước commit này
    path: String,
    old_path: String,
}

fn file_log(path: &str) -> Result<Vec<FileCommit>, String> {
    let (dir, name) = split_path(path)?;
    let spec = format!(":(literal){name}");
    let out = git(
        &dir,
        &["log", "--follow", "-n", "500", "-M", "--name-status", "-z", "--format=%x1e%H%x1f%an%x1f%at%x1f%s%x1f", "--", &spec],
    )
    .ok_or("Không đọc được lịch sử file")?;
    Ok(String::from_utf8_lossy(&out)
        .split('\x1e')
        .filter_map(|rec| {
            let f: Vec<&str> = rec.splitn(5, '\x1f').collect();
            if f.len() < 5 {
                return None;
            }
            let mut parts = f[4].split('\0').map(|p| p.trim_start_matches('\n')).filter(|p| !p.is_empty());
            let status = parts.next()?.chars().next()?.to_string();
            let old_path = parts.next()?.to_string();
            let path = parts.next().map(String::from).unwrap_or_else(|| old_path.clone());
            Some(FileCommit {
                hash: f[0].into(),
                author: f[1].into(),
                time: f[2].parse().unwrap_or(0),
                subject: f[3].into(),
                status,
                path,
                old_path,
            })
        })
        .collect())
}

#[tauri::command]
pub async fn git_file_log(path: String) -> Result<Vec<FileCommit>, String> {
    blocking(move || file_log(&path)).await
}

#[derive(Serialize, Default, Clone, Debug)]
pub struct BlameCommit {
    hash: String,
    author: String,
    time: i64,
    subject: String,
}

#[derive(Serialize, Debug)]
pub struct Blame {
    commits: Vec<BlameCommit>,
    /// Chỉ số trong `commits` của từng dòng; -1 = chưa commit
    lines: Vec<i32>,
}

fn blame(path: &str) -> Result<Blame, String> {
    let (dir, name) = split_path(path)?;
    let out = git_cmd(&dir, &["blame", "--porcelain", "--", &name]).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let mut commits: Vec<BlameCommit> = Vec::new();
    let mut index: HashMap<String, i32> = HashMap::new();
    let mut result = Vec::new();
    let mut cur = -1i32;
    let mut header = true;
    for l in String::from_utf8_lossy(&out.stdout).split('\n') {
        if l.starts_with('\t') {
            result.push(cur);
            header = true;
        } else if header {
            let hash = l.split(' ').next().unwrap_or_default();
            if hash.len() < 40 {
                continue;
            }
            header = false;
            cur = if hash.bytes().all(|b| b == b'0') {
                -1
            } else {
                *index.entry(hash.to_string()).or_insert_with(|| {
                    commits.push(BlameCommit { hash: hash.into(), ..Default::default() });
                    commits.len() as i32 - 1
                })
            };
        } else if cur >= 0 {
            let c = &mut commits[cur as usize];
            if let Some(v) = l.strip_prefix("author ") {
                c.author = v.into();
            } else if let Some(v) = l.strip_prefix("author-time ") {
                c.time = v.parse().unwrap_or(0);
            } else if let Some(v) = l.strip_prefix("summary ") {
                c.subject = v.into();
            }
        }
    }
    Ok(Blame { commits, lines: result })
}

#[tauri::command]
pub async fn git_blame(path: String) -> Result<Blame, String> {
    blocking(move || blame(&path)).await
}

// ---------- Worktree (phiên Claude chạy song song) ----------

#[derive(Serialize, Debug)]
pub struct Worktree {
    path: String,
    branch: Option<String>,
    /// Worktree gốc của repo
    main: bool,
}

fn worktrees(root: &Path) -> Vec<Worktree> {
    let Some(out) = git(root, &["worktree", "list", "--porcelain"]) else { return vec![] };
    let mut list: Vec<Worktree> = Vec::new();
    for l in String::from_utf8_lossy(&out).lines() {
        if let Some(p) = l.strip_prefix("worktree ") {
            let main = list.is_empty();
            list.push(Worktree { path: p.replace('/', std::path::MAIN_SEPARATOR_STR), branch: None, main });
        } else if let (Some(b), Some(w)) = (l.strip_prefix("branch refs/heads/"), list.last_mut()) {
            w.branch = Some(b.into());
        }
    }
    list.retain(|w| Path::new(&w.path).is_dir());
    list
}

#[tauri::command]
pub async fn git_worktrees(root: String) -> Result<Vec<Worktree>, String> {
    blocking(move || Ok(worktrees(Path::new(&root)))).await
}

/// Tạo worktree cạnh repo (`<repo>-worktrees/<tên>`) trên nhánh mới; chép kèm các file .env* bị gitignore.
fn worktree_add(root: &str, branch: &str, base: &str, copy_env: bool) -> Result<String, String> {
    let top = top_of(root)?;
    if git(&top, &["check-ref-format", "--branch", branch]).is_none() || branch.starts_with('-') {
        return Err(format!("Tên nhánh không hợp lệ: {branch}"));
    }
    // Đang ở trong một worktree: đặt worktree mới cạnh repo gốc
    let main = worktrees(&top).into_iter().find(|w| w.main).map(|w| PathBuf::from(w.path)).unwrap_or_else(|| top.clone());
    let (Some(parent), Some(name)) = (main.parent(), main.file_name()) else {
        return Err("Repo nằm ở gốc ổ đĩa, không tạo được worktree bên cạnh".into());
    };
    let folder: String = branch.chars().map(|c| if c.is_alphanumeric() || "-_.".contains(c) { c } else { '-' }).collect();
    let dest = parent.join(format!("{}-worktrees", name.to_string_lossy())).join(folder);
    if dest.exists() {
        return Err(format!("Đã có thư mục {}", dest.display()));
    }
    let dest_s = dest.to_string_lossy().into_owned();
    let mut args = vec!["worktree", "add", "--no-track", "-b", branch, dest_s.as_str()];
    if !base.is_empty() {
        args.push(safe_rev(base)?);
    }
    run_visible(&top, &args, false, None)?;
    if copy_env {
        let out = git(&top, &["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory", "--", ":(glob)**/.env*"]);
        for rel in out.unwrap_or_default().split(|&b| b == 0).filter(|p| !p.is_empty() && !p.ends_with(b"/")) {
            let rel = String::from_utf8_lossy(rel).into_owned();
            if rel.split('/').any(|c| c == "node_modules") {
                continue;
            }
            let to = dest.join(&rel);
            if let (Some(d), false) = (to.parent(), to.exists()) {
                let _ = std::fs::create_dir_all(d);
                let _ = std::fs::copy(top.join(&rel), &to);
            }
        }
    }
    Ok(dest_s)
}

#[tauri::command]
pub async fn git_worktree_add(root: String, branch: String, base: String, copy_env: bool) -> Result<String, String> {
    blocking(move || worktree_add(&root, branch.trim(), base.trim(), copy_env)).await
}

/// force = false: git từ chối nếu worktree còn thay đổi chưa commit.
#[tauri::command]
pub async fn git_worktree_remove(root: String, path: String, force: bool) -> Result<String, String> {
    blocking(move || {
        let root = Path::new(&root);
        let same = |a: &str, b: &str| a.trim_end_matches('\\').eq_ignore_ascii_case(b.trim_end_matches('\\'));
        let w = worktrees(root).into_iter().find(|w| same(&w.path, &path)).ok_or("Không tìm thấy worktree")?;
        if w.main {
            return Err("Không xoá được worktree gốc".into());
        }
        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(&w.path);
        run_visible(root, &args, false, None)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Repo(PathBuf);
    impl Repo {
        fn new(name: &str) -> Repo {
            let base = std::env::temp_dir().join(format!("ge-gitops-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&base);
            let r = Repo(base.join("repo"));
            std::fs::create_dir_all(&r.0).unwrap();
            r.git(&["init", "-q", "-b", "main"]);
            for (k, v) in [("user.name", "Test"), ("user.email", "t@example.com"), ("core.autocrlf", "false"), ("commit.gpgsign", "false")] {
                r.git(&["config", k, v]);
            }
            r
        }
        fn git(&self, args: &[&str]) -> String {
            run_visible(&self.0, args, false, None).unwrap_or_else(|e| panic!("git {args:?}: {e}"))
        }
        fn write(&self, rel: &str, s: &str) {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, s).unwrap();
        }
        fn read(&self, rel: &str) -> String {
            std::fs::read_to_string(self.0.join(rel)).unwrap()
        }
        fn commit(&self, msg: &str) {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", msg]);
        }
        fn path(&self, rel: &str) -> String {
            self.0.join(rel).to_string_lossy().into_owned()
        }
        fn root(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }
    }
    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
        }
    }

    #[test]
    fn rollback_all_kinds() {
        let r = Repo::new("rollback");
        r.write("[id].ts", "1\n");
        r.write("i.ts", "khác\n");
        r.write("del.ts", "d\n");
        r.write("old.ts", "nội dung đủ dài để git nhận ra đổi tên\n");
        r.commit("a");
        r.write("[id].ts", "2\n");
        r.write("i.ts", "giữ nguyên thay đổi này\n");
        std::fs::remove_file(r.0.join("del.ts")).unwrap();
        r.git(&["mv", "old.ts", "new.ts"]);
        r.write("added.ts", "n\n");
        r.git(&["add", "added.ts"]);
        let f = |p: &str, s: &str, old: Option<&str>| RollbackFile { path: r.path(p), status: s.into(), old_path: old.map(|o| r.path(o)) };
        rollback(&r.root(), &[f("[id].ts", "M", None), f("del.ts", "D", None), f("new.ts", "R", Some("old.ts")), f("added.ts", "A", None)]).unwrap();
        assert_eq!(r.read("[id].ts"), "1\n");
        assert_eq!(r.read("del.ts"), "d\n");
        assert!(r.0.join("old.ts").exists() && !r.0.join("new.ts").exists());
        assert!(r.0.join("added.ts").exists());
        // "[id].ts" không được hiểu là mẫu khớp "i.ts"
        assert_eq!(r.git(&["status", "--porcelain"]), " M i.ts\n?? added.ts");
    }

    #[test]
    fn conflict_and_continue() {
        let r = Repo::new("conflict");
        r.write("a.ts", "gốc\n");
        r.write("b.ts", "gốc\n");
        r.commit("gốc");
        r.git(&["switch", "-q", "-c", "khac"]);
        r.write("a.ts", "họ\n");
        std::fs::remove_file(r.0.join("b.ts")).unwrap();
        r.commit("của họ");
        r.git(&["switch", "-q", "main"]);
        r.write("a.ts", "mình\n");
        r.write("b.ts", "mình\n");
        r.commit("của mình");
        assert!(run_visible(&r.0, &["merge", "khac"], false, None).is_err());
        assert_eq!(op_in_progress(&git_dir(&r.0).unwrap()), Some("merge"));
        r.write("a.ts", "gộp\n");
        resolve(&r.root(), &r.path("a.ts"), "mark").unwrap();
        resolve(&r.root(), &r.path("b.ts"), "theirs").unwrap();
        assert!(!r.0.join("b.ts").exists());
        op_action(&r.0, "continue").unwrap();
        assert_eq!(op_in_progress(&git_dir(&r.0).unwrap()), None);
        assert_eq!(r.git(&["log", "-1", "--format=%P"]).split(' ').count(), 2);
    }

    #[test]
    fn stash_log_blame() {
        let r = Repo::new("stash");
        r.write("a.ts", "một\nhai\n");
        r.commit("đầu");
        r.git(&["mv", "a.ts", "b.ts"]);
        r.commit("đổi tên");
        r.write("b.ts", "một\nhai\nba\n");
        r.commit("thêm");
        let log = file_log(&r.path("b.ts")).unwrap();
        assert_eq!(log.len(), 3, "{log:?}");
        assert_eq!((log[1].old_path.as_str(), log[1].path.as_str(), log[2].path.as_str()), ("a.ts", "b.ts", "a.ts"));

        r.write("b.ts", "một\nhai\nba\nbốn\n");
        let b = blame(&r.path("b.ts")).unwrap();
        assert_eq!(b.lines.len(), 4);
        assert_eq!(b.lines[3], -1);
        assert_eq!(b.commits[b.lines[2] as usize].subject, "thêm");

        r.write("mới.ts", "x\n");
        stash_push(&r.0, "cất tạm", true).unwrap();
        assert_eq!(r.git(&["status", "--porcelain"]), "");
        let list = stash_list(&r.0);
        assert_eq!(list.len(), 1);
        assert!(list[0].message.contains("cất tạm"));
        assert_eq!(list[0].files.len(), 2, "{:?}", list[0].files);
        stash_action(&r.0, &list[0].hash, "pop").unwrap();
        assert!(r.0.join("mới.ts").exists());
        assert!(stash_list(&r.0).is_empty());
    }

    #[test]
    fn worktree_with_env() {
        let r = Repo::new("wt");
        r.write(".gitignore", ".env*\nnode_modules/\n");
        r.write("a.ts", "a\n");
        r.commit("a");
        r.write(".env", "A=1");
        r.write("apps/web/.env.local", "B=2");
        r.write("node_modules/x/.env", "C=3");
        let p = worktree_add(&r.root(), "claude/thử", "", true).unwrap();
        assert!(Path::new(&p).join(".env").exists() && Path::new(&p).join("apps/web/.env.local").exists());
        assert!(!Path::new(&p).join("node_modules").exists());
        let list = worktrees(&r.0);
        assert_eq!(list.len(), 2);
        assert_eq!(list[1].branch.as_deref(), Some("claude/thử"));
    }
}
