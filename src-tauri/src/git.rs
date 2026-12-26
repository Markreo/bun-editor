//! Git của project: trạng thái file (tô màu cây, tab Commit), nội dung ở HEAD (vạch màu ở lề editor),
//! commit các file được chọn và push.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::io::Write;
use std::process::{Command, Stdio};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFile {
    /// Đường dẫn tuyệt đối
    path: String,
    /// M = sửa, A = thêm, U = chưa theo dõi, D = xoá, R = đổi tên, C = xung đột
    status: char,
    /// Đường dẫn cũ (tuyệt đối) nếu là đổi tên
    old_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitInfo {
    /// Thư mục gốc của repo
    top: String,
    /// Hash của HEAD (None khi repo chưa có commit)
    head: Option<String>,
    branch: Option<String>,
    /// Số commit chưa push / chưa kéo về so với upstream (theo lần fetch gần nhất; 0 nếu không có upstream)
    ahead: u32,
    behind: u32,
    files: Vec<GitFile>,
    /// Thao tác đang dở: "merge" | "rebase" | "cherry-pick" | "revert"
    op: Option<&'static str>,
}

pub(crate) fn git(cwd: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let out = git_cmd(cwd, args).output().ok()?;
    out.status.success().then_some(out.stdout)
}

pub(crate) fn git_cmd(cwd: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    // --no-optional-locks: không ghi .git/index (tránh tự kích hoạt watcher, không tranh khoá với git của người dùng)
    cmd.arg("--no-optional-locks").arg("-C").arg(cwd).args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Không hiện cửa sổ console
        cmd.creation_flags(0x0800_0000);
    }
    // Không bao giờ chờ nhập mật khẩu trên terminal (không có terminal)
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd
}

fn classify(x: u8, y: u8) -> char {
    match (x, y) {
        (b'?', b'?') => 'U',
        (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D') => 'C',
        (b'R', _) | (_, b'R') => 'R',
        (b'A', _) => 'A',
        (b'D', _) | (_, b'D') => 'D',
        _ => 'M',
    }
}

/// None nếu project không nằm trong repo Git (hoặc chưa cài git).
#[tauri::command]
pub async fn git_info(root: String) -> Result<Option<GitInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        let mut dirs = lines(git(&root, &["rev-parse", "--show-toplevel", "--absolute-git-dir"])).into_iter();
        let Some(top) = dirs.next() else { return Ok(None) };
        // git trả về "D:/a/b": đổi sang dấu phân cách của hệ điều hành
        let top = PathBuf::from(top.replace('/', std::path::MAIN_SEPARATOR_STR));
        let op = dirs.next().and_then(|d| crate::git_ops::op_in_progress(Path::new(&d)));

        let head = git(&root, &["rev-parse", "--verify", "-q", "HEAD"])
            .map(|h| String::from_utf8_lossy(&h).trim().to_string())
            .filter(|h| !h.is_empty());
        let branch = git(&root, &["rev-parse", "--abbrev-ref", "HEAD"])
            .map(|b| String::from_utf8_lossy(&b).trim().to_string())
            .filter(|b| !b.is_empty());
        let (ahead, behind) = git(&root, &["rev-list", "--left-right", "--count", "HEAD...@{u}"])
            .and_then(|o| {
                let t = String::from_utf8_lossy(&o).into_owned();
                let mut it = t.split_whitespace().map(|n| n.parse::<u32>().unwrap_or(0));
                Some((it.next()?, it.next()?))
            })
            .unwrap_or((0, 0));

        let mut files = Vec::new();
        if let Some(out) = git(&root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]) {
            let mut parts = out.split(|&b| b == 0).filter(|p| !p.is_empty());
            while let Some(entry) = parts.next() {
                if entry.len() < 4 {
                    continue;
                }
                let status = classify(entry[0], entry[1]);
                let rel = String::from_utf8_lossy(&entry[3..]).into_owned();
                let abs = |r: &str| top.join(r.replace('/', std::path::MAIN_SEPARATOR_STR)).to_string_lossy().into_owned();
                // Bản ghi đổi tên có thêm đường dẫn cũ ngay sau
                let old_path = if entry[0] == b'R' || entry[0] == b'C' {
                    parts.next().map(|o| abs(&String::from_utf8_lossy(o)))
                } else {
                    None
                };
                files.push(GitFile { path: abs(&rel), status, old_path });
            }
        }
        Ok(Some(GitInfo { top: top.to_string_lossy().into_owned(), head, branch, ahead, behind, files, op }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Nội dung file ở HEAD (None: không thuộc repo, chưa có trong HEAD, nhị phân hoặc quá lớn).
#[tauri::command]
pub async fn git_head_content(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        let (Some(dir), Some(name)) = (p.parent(), p.file_name()) else { return Ok(None) };
        let spec = format!("HEAD:./{}", name.to_string_lossy());
        let Some(out) = git(dir, &["show", &spec]) else { return Ok(None) };
        if out.len() > 5 * 1024 * 1024 || out.contains(&0) {
            return Ok(None);
        }
        Ok(String::from_utf8(out).ok())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Kết quả lệnh git chạy cho người dùng xem (commit, push): gộp stdout + stderr.
pub(crate) fn run_visible(cwd: &Path, args: &[&str], skip_hooks: bool, stdin: Option<&str>) -> Result<String, String> {
    let mut cmd = git_cmd(cwd, args);
    if skip_hooks {
        // Husky v5+ bỏ qua hook khi HUSKY=0 (kèm --no-verify ở lệnh)
        cmd.env("HUSKY", "0");
    }
    cmd.stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("Không chạy được git: {e}"))?;
    if let (Some(text), Some(mut input)) = (stdin, child.stdin.take()) {
        input.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    let err = String::from_utf8_lossy(&out.stderr);
    if !err.trim().is_empty() {
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&err);
    }
    let text = text.trim_end().to_string();
    if out.status.success() {
        Ok(text)
    } else {
        Err(if text.is_empty() { format!("git thoát với mã {:?}", out.status.code()) } else { text })
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRequest {
    root: String,
    message: String,
    /// Đường dẫn tuyệt đối của các file được chọn (kể cả đường dẫn cũ của file đổi tên)
    paths: Vec<String>,
    /// File chưa theo dõi trong số đó (cần git add trước)
    untracked: Vec<String>,
    skip_hooks: bool,
    amend: bool,
}

/// Commit đúng các file được chọn (như WebStorm): file khác, kể cả phần đã stage, giữ nguyên.
#[tauri::command]
pub async fn git_commit(req: CommitRequest) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&req.root);
        let top = git(&root, &["rev-parse", "--show-toplevel"]).ok_or("Project không nằm trong repo Git")?;
        let top = PathBuf::from(String::from_utf8_lossy(&top).trim());
        let rel = |p: &String| -> Result<String, String> {
            let p = PathBuf::from(p);
            let r = p
                .strip_prefix(&top)
                .or_else(|_| p.strip_prefix(top.to_string_lossy().replace('/', "\\")))
                .map_err(|_| format!("File nằm ngoài repo: {}", p.display()))?;
            Ok(r.to_string_lossy().replace('\\', "/"))
        };
        // Đang merge / cherry-pick…: git không cho commit một phần, phải commit cả index (đã có thay đổi của lần gộp)
        let op = lines(git(&root, &["rev-parse", "--absolute-git-dir"]))
            .first()
            .and_then(|d| crate::git_ops::op_in_progress(Path::new(d)));
        let to_add = if op.is_some() { &req.paths } else { &req.untracked };
        if !to_add.is_empty() {
            let mut args: Vec<String> = ["--literal-pathspecs", "add", "-A", "--"].map(String::from).into();
            for p in to_add {
                args.push(rel(p)?);
            }
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            run_visible(&top, &args, false, None)?;
        }
        let mut args: Vec<String> = vec!["--literal-pathspecs".into(), "commit".into(), "--cleanup=whitespace".into(), "-F".into(), "-".into()];
        if req.skip_hooks {
            args.push("--no-verify".into());
        }
        if req.amend {
            args.push("--amend".into());
            if req.paths.is_empty() {
                args.push("--only".into()); // chỉ sửa message, không kèm phần đã stage
            }
        }
        if !req.paths.is_empty() && op.is_none() {
            args.push("--".into());
            for p in &req.paths {
                args.push(rel(p)?);
            }
        }
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        run_visible(&top, &args, req.skip_hooks, Some(&req.message))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitInfo {
    hash: String,
    short: String,
    subject: String,
    author: String,
    /// Unix giây
    time: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushInfo {
    branch: Option<String>,
    /// Nhánh upstream, ví dụ "origin/main"
    upstream: Option<String>,
    remotes: Vec<String>,
    /// Remote mặc định để push
    remote: Option<String>,
    /// Các commit chưa có trên remote
    commits: Vec<CommitInfo>,
}

pub(crate) fn lines(out: Option<Vec<u8>>) -> Vec<String> {
    out.map(|o| String::from_utf8_lossy(&o).lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn git_push_info(root: String, branch: Option<String>) -> Result<PushInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        // branch = None: nhánh hiện tại
        let branch = branch.filter(|b| !b.is_empty()).or_else(|| current_branch(&root));
        let local_ref = branch.as_ref().map(|b| format!("refs/heads/{b}"));
        let upstream = local_ref
            .as_ref()
            .and_then(|r| lines(git(&root, &["for-each-ref", "--format=%(upstream:short)", r])).into_iter().next());
        let remotes = lines(git(&root, &["remote"]));
        let remote = upstream
            .as_ref()
            .and_then(|u| remotes.iter().find(|r| u.starts_with(&format!("{r}/"))).cloned())
            .or_else(|| remotes.iter().find(|r| *r == "origin").cloned())
            .or_else(|| remotes.first().cloned());
        let fmt = "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at";
        let tip = local_ref.clone().unwrap_or_else(|| "HEAD".into());
        let out = if let Some(u) = &upstream {
            let range = format!("{u}..{tip}");
            git(&root, &["log", fmt, "-n", "200", &range])
        } else {
            git(&root, &["log", fmt, "-n", "200", &tip, "--not", "--remotes"])
        };
        let commits = lines(out)
            .into_iter()
            .filter_map(|l| {
                let f: Vec<&str> = l.split('\x1f').collect();
                (f.len() == 5).then(|| CommitInfo {
                    hash: f[0].into(),
                    short: f[1].into(),
                    subject: f[2].into(),
                    author: f[3].into(),
                    time: f[4].parse().unwrap_or(0),
                })
            })
            .collect();
        Ok(PushInfo { branch, upstream, remotes, remote, commits })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// File thay đổi trong một commit: [(trạng thái, đường dẫn tương đối)]
#[tauri::command]
pub async fn git_commit_files(root: String, hash: String) -> Result<Vec<(String, String)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // -m --first-parent: commit merge cũng liệt kê file thay đổi so với parent đầu
        let out = git(
            Path::new(&root),
            &["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", "--root", "-M", "-m", "--first-parent", &hash],
        )
            .ok_or("Không đọc được commit")?;
        let mut parts = out.split(|&b| b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned());
        let mut files = Vec::new();
        while let Some(status) = parts.next() {
            let Some(mut path) = parts.next() else { break };
            if status.starts_with('R') || status.starts_with('C') {
                if let Some(new) = parts.next() {
                    path = format!("{path} → {new}");
                }
            }
            files.push((status[..1].to_string(), path));
        }
        Ok(files)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushRequest {
    root: String,
    remote: String,
    /// Nhánh local cần push (None = HEAD)
    branch: Option<String>,
    /// Tên nhánh trên remote
    target: String,
    set_upstream: bool,
    force: bool,
    skip_hooks: bool,
}

#[tauri::command]
pub async fn git_push(req: PushRequest) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = req.branch.as_deref().filter(|b| !b.is_empty()).map(|b| format!("refs/heads/{b}"));
        let refspec = format!("{}:refs/heads/{}", source.as_deref().unwrap_or("HEAD"), req.target);
        let mut args = vec!["push", "--porcelain"];
        if req.set_upstream {
            args.push("--set-upstream");
        }
        if req.force {
            args.push("--force-with-lease");
        }
        if req.skip_hooks {
            args.push("--no-verify");
        }
        args.push(&req.remote);
        args.push(&refspec);
        run_visible(Path::new(&req.root), &args, req.skip_hooks, None)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- Nhánh: liệt kê, tạo, update ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    name: String,
    /// Nhánh upstream, ví dụ "origin/main"
    upstream: Option<String>,
    /// Số commit local chưa có trên upstream / upstream chưa có ở local (theo lần fetch gần nhất)
    ahead: u32,
    behind: u32,
    /// Upstream đã bị xoá trên remote
    gone: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchList {
    /// Nhánh đang checkout (None = detached HEAD)
    current: Option<String>,
    local: Vec<BranchInfo>,
    /// Nhánh remote, ví dụ "origin/develop" (không gồm origin/HEAD)
    remote: Vec<String>,
    /// Nhánh local vừa checkout gần đây (mới nhất trước, không gồm nhánh hiện tại)
    recent: Vec<String>,
}

/// Nhánh checkout gần đây, đọc từ reflog của HEAD ("checkout: moving from a to b").
fn recent_branches(root: &Path, current: Option<&str>, local: &[BranchInfo], max: usize) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for l in lines(git(root, &["reflog", "-n", "1000", "--format=%gs", "HEAD"])) {
        let Some(rest) = l.strip_prefix("checkout: moving from ") else { continue };
        let Some((from, to)) = rest.split_once(" to ") else { continue };
        for name in [to, from] {
            if Some(name) != current && !out.iter().any(|n| n == name) && local.iter().any(|b| b.name == name) {
                out.push(name.to_string());
            }
        }
        if out.len() >= max {
            break;
        }
    }
    out.truncate(max);
    out
}

fn parse_track(track: &str) -> (u32, u32, bool) {
    let (mut ahead, mut behind) = (0, 0);
    for part in track.split(',').map(str::trim) {
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.parse().unwrap_or(0);
        }
    }
    (ahead, behind, track.trim() == "gone")
}

pub(crate) fn current_branch(root: &Path) -> Option<String> {
    lines(git(root, &["symbolic-ref", "--short", "-q", "HEAD"])).into_iter().next()
}

#[tauri::command]
pub async fn git_branches(root: String) -> Result<BranchList, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        let current = current_branch(&root);
        let local: Vec<BranchInfo> = lines(git(
            &root,
            &["for-each-ref", "--format=%(refname:short)%1f%(upstream:short)%1f%(upstream:track,nobracket)", "refs/heads"],
        ))
        .into_iter()
        .map(|l| {
            let f: Vec<&str> = l.split('\x1f').collect();
            let upstream = f.get(1).filter(|u| !u.is_empty()).map(|u| u.to_string());
            let (ahead, behind, gone) = parse_track(f.get(2).copied().unwrap_or(""));
            BranchInfo { name: f[0].to_string(), upstream, ahead, behind, gone }
        })
        .collect();
        let remote = lines(git(&root, &["for-each-ref", "--format=%(refname:short)%1f%(symref)", "refs/remotes"]))
            .into_iter()
            .filter_map(|l| {
                let (name, symref) = l.split_once('\x1f').unwrap_or((&l, ""));
                symref.is_empty().then(|| name.to_string())
            })
            .collect();
        let recent = recent_branches(&root, current.as_deref(), &local, 5);
        Ok(BranchList { current, local, remote, recent })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateBranchRequest {
    root: String,
    name: String,
    /// Tạo từ nhánh / commit này (None = HEAD)
    base: Option<String>,
    checkout: bool,
}

#[tauri::command]
pub async fn git_create_branch(req: CreateBranchRequest) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&req.root);
        let name = req.name.trim();
        if git(&root, &["check-ref-format", "--branch", name]).is_none() || name.starts_with('-') {
            return Err(format!("Tên nhánh không hợp lệ: {name}"));
        }
        let mut args = if req.checkout { vec!["switch", "-c", name] } else { vec!["branch", name] };
        if let Some(base) = req.base.as_deref().filter(|b| !b.is_empty()) {
            args.push(base);
        }
        run_visible(&root, &args, false, None)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Merge (hoặc rebase) nhánh hiện tại với `onto`; thay đổi chưa commit được cất tạm rồi trả lại (--autostash).
fn integrate(root: &Path, onto: &str, rebase: bool) -> Result<String, String> {
    if rebase {
        run_visible(root, &["rebase", "--autostash", onto], false, None)
    } else {
        run_visible(root, &["merge", "--no-edit", "--autostash", onto], false, None)
    }
}

/// Cập nhật nhánh hiện tại từ upstream (sau khi đã fetch).
fn update_current(root: &Path, rebase: bool) -> Result<String, String> {
    let Some(branch) = current_branch(root) else {
        return Err("Đang ở detached HEAD — hãy checkout một nhánh".into());
    };
    let Some(upstream) = lines(git(root, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])).into_iter().next()
    else {
        return Err(format!("Nhánh {branch} chưa có upstream (chưa push lần nào)"));
    };
    integrate(root, &upstream, rebase)
}

/// Update Project (Ctrl+T): fetch mọi remote rồi cập nhật nhánh hiện tại từ upstream.
#[tauri::command]
pub async fn git_update_project(root: String, rebase: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        run_visible(&root, &["fetch", "--all", "--prune"], false, None)?;
        update_current(&root, rebase)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Fetch mọi remote (để thấy nhánh nào đang chậm so với remote).
#[tauri::command]
pub async fn git_fetch(root: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || run_visible(Path::new(&root), &["fetch", "--all", "--prune"], false, None))
        .await
        .map_err(|e| e.to_string())?
}

/// Update một nhánh local từ upstream của nó. Nhánh hiện tại: merge/rebase;
/// nhánh khác: chỉ fast-forward (không cần checkout).
#[tauri::command]
pub async fn git_update_branch(root: String, branch: String, rebase: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        let refname = format!("refs/heads/{branch}");
        let info = lines(git(&root, &["for-each-ref", "--format=%(upstream:remotename)%1f%(upstream:remoteref)", &refname]))
            .into_iter()
            .next()
            .unwrap_or_default();
        let (remote, remote_ref) = info.split_once('\x1f').unwrap_or(("", ""));
        if remote.is_empty() || remote_ref.is_empty() {
            return Err(format!("Nhánh {branch} chưa có upstream"));
        }
        if current_branch(&root).as_deref() == Some(branch.as_str()) {
            run_visible(&root, &["fetch", "--prune", remote], false, None)?;
            return update_current(&root, rebase);
        }
        // git fetch origin refs/heads/x:refs/heads/x — git từ chối nếu không fast-forward được
        let spec = format!("{remote_ref}:{refname}");
        run_visible(&root, &["fetch", remote, &spec], false, None)
            .map_err(|e| format!("{e}\n\n(Nhánh {branch} đã tách khỏi remote nên không fast-forward được — hãy checkout nhánh rồi update)"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Đưa thay đổi của nhánh `from` vào nhánh hiện tại (merge, hoặc rebase nhánh hiện tại lên `from`).
#[tauri::command]
pub async fn git_merge_into_current(root: String, from: String, rebase: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        if current_branch(&root).is_none() {
            return Err("Đang ở detached HEAD — hãy checkout một nhánh".into());
        }
        integrate(&root, &from, rebase)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn ref_exists(root: &Path, refname: &str) -> bool {
    git(root, &["show-ref", "--verify", "--quiet", refname]).is_some()
}

/// Checkout một nhánh local, hoặc nhánh remote "origin/x": chuyển sang nhánh local x nếu đã có,
/// không thì tạo nhánh local x theo dõi origin/x.
#[tauri::command]
pub async fn git_checkout(root: String, branch: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        if ref_exists(&root, &format!("refs/heads/{branch}")) {
            return run_visible(&root, &["switch", &branch], false, None);
        }
        if ref_exists(&root, &format!("refs/remotes/{branch}")) {
            if let Some((_, name)) = branch.split_once('/') {
                if ref_exists(&root, &format!("refs/heads/{name}")) {
                    return run_visible(&root, &["switch", name], false, None);
                }
            }
            return run_visible(&root, &["switch", "--track", &branch], false, None);
        }
        run_visible(&root, &["switch", &branch], false, None)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Đổi tên nhánh local.
#[tauri::command]
pub async fn git_rename_branch(root: String, from: String, to: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        let to = to.trim();
        if git(&root, &["check-ref-format", "--branch", to]).is_none() || to.starts_with('-') {
            return Err(format!("Tên nhánh không hợp lệ: {to}"));
        }
        if !ref_exists(&root, &format!("refs/heads/{from}")) {
            return Err(format!("Không có nhánh {from}"));
        }
        run_visible(&root, &["branch", "-m", &from, to], false, None)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Xoá nhánh local. force = false: git từ chối nếu nhánh chưa được merge (lỗi chứa "not fully merged").
#[tauri::command]
pub async fn git_delete_branch(root: String, branch: String, force: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        if current_branch(&root).as_deref() == Some(branch.as_str()) {
            return Err(format!("Không xoá được nhánh đang checkout ({branch})"));
        }
        if !ref_exists(&root, &format!("refs/heads/{branch}")) {
            return Err(format!("Không có nhánh {branch}"));
        }
        run_visible(&root, &["branch", if force { "-D" } else { "-d" }, &branch], false, None)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ---------- Git Log (tab Git: graph, danh sách commit, chi tiết) ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogCommit {
    hash: String,
    parents: Vec<String>,
    author: String,
    email: String,
    /// Unix giây (ngày tác giả)
    time: i64,
    /// Nhánh / tag trỏ vào commit, ví dụ ["HEAD -> main", "origin/main", "tag: v1.0"]
    refs: Vec<String>,
    subject: String,
}

/// Danh sách commit theo thứ tự ngày (cha luôn sau con) để vẽ graph.
/// `rev`: nhánh cần xem (None = mọi nhánh local, remote, tag).
#[tauri::command]
pub async fn git_log(root: String, rev: Option<String>, skip: u32, limit: u32) -> Result<Vec<LogCommit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root);
        let skip = format!("--skip={skip}");
        let limit = format!("-n{limit}");
        let mut args = vec![
            "log",
            "--date-order",
            "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s",
            &skip,
            &limit,
        ];
        match rev.as_deref().filter(|r| !r.is_empty()) {
            Some(r) => {
                if r.starts_with('-') {
                    return Err(format!("Tên nhánh không hợp lệ: {r}"));
                }
                args.push(r);
            }
            None => args.extend(["--branches", "--remotes", "--tags", "HEAD"]),
        }
        args.push("--");
        // Repo chưa có commit: git log lỗi -> danh sách rỗng
        let Some(out) = git(&root, &args) else { return Ok(Vec::new()) };
        Ok(String::from_utf8_lossy(&out)
            .lines()
            .filter_map(|l| {
                let f: Vec<&str> = l.splitn(7, '\x1f').collect();
                (f.len() == 7).then(|| LogCommit {
                    hash: f[0].into(),
                    parents: f[1].split_whitespace().map(String::from).collect(),
                    author: f[2].into(),
                    email: f[3].into(),
                    time: f[4].parse().unwrap_or(0),
                    refs: f[5].split(", ").filter(|r| !r.is_empty()).map(String::from).collect(),
                    subject: f[6].into(),
                })
            })
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    hash: String,
    parents: Vec<String>,
    author: String,
    email: String,
    time: i64,
    committer: String,
    commit_time: i64,
    /// Message đầy đủ (tiêu đề + nội dung)
    message: String,
}

#[tauri::command]
pub async fn git_commit_detail(root: String, hash: String) -> Result<CommitDetail, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if hash.starts_with('-') {
            return Err("Hash không hợp lệ".into());
        }
        let out = git(
            Path::new(&root),
            &["show", "-s", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ct%x1f%B", &hash, "--"],
        )
        .ok_or("Không đọc được commit")?;
        let text = String::from_utf8_lossy(&out).into_owned();
        let f: Vec<&str> = text.splitn(8, '\x1f').collect();
        if f.len() < 8 {
            return Err("Không đọc được commit".into());
        }
        Ok(CommitDetail {
            hash: f[0].into(),
            parents: f[1].split_whitespace().map(String::from).collect(),
            author: f[2].into(),
            email: f[3].into(),
            time: f[4].parse().unwrap_or(0),
            committer: f[5].into(),
            commit_time: f[6].parse().unwrap_or(0),
            message: f[7].trim_end().into(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Nội dung file ở một commit (`path` tương đối với gốc repo).
/// None: không có ở commit đó, nhị phân hoặc quá lớn.
#[tauri::command]
pub async fn git_file_at(root: String, rev: String, path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if rev.starts_with('-') {
            return Ok(None);
        }
        let spec = format!("{rev}:{path}");
        let Some(out) = git(Path::new(&root), &["show", &spec]) else { return Ok(None) };
        if out.len() > 5 * 1024 * 1024 || out.contains(&0) {
            return Ok(None);
        }
        Ok(String::from_utf8(out).ok())
    })
    .await
    .map_err(|e| e.to_string())?
}
