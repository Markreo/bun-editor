//! Đọc thư mục, đọc / ghi file.

use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const MAX_FILE_SIZE: u64 = 50 * 1024 * 1024;
const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
    /// File/thư mục bị `.gitignore` loại trừ
    ignored: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    content: String,
    bom: bool,
}

/// Tập các mục con trực tiếp của `dir` KHÔNG bị gitignore loại trừ.
fn not_ignored_children(dir: &Path) -> HashSet<PathBuf> {
    ignore::WalkBuilder::new(dir)
        .max_depth(Some(1))
        .hidden(false)
        .parents(true)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .build()
        .filter_map(Result::ok)
        .filter(|e| e.depth() == 1)
        .map(|e| e.into_path())
        .collect()
}

fn read_dir_sync(path: &str, show_ignored: bool) -> Result<Vec<DirEntry>, String> {
    let dir = Path::new(path);
    let allowed = not_ignored_children(dir);
    let mut out = Vec::new();

    for entry in std::fs::read_dir(dir).map_err(|e| format!("Không đọc được thư mục: {e}"))? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let p = entry.path();
        let ignored = !allowed.contains(&p);
        if ignored && !show_ignored {
            continue;
        }
        // metadata() đi theo symlink / junction
        let is_dir = std::fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false);
        out.push(DirEntry { name, path: p.to_string_lossy().into_owned(), is_dir, ignored });
    }

    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

#[tauri::command]
pub async fn read_dir(path: String, show_ignored: bool) -> Result<Vec<DirEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || read_dir_sync(&path, show_ignored))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn read_file(path: String) -> Result<FileContent, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let meta = std::fs::metadata(&path).map_err(|e| format!("Không đọc được file: {e}"))?;
        if meta.len() > MAX_FILE_SIZE {
            return Err(format!("File quá lớn ({} MB)", meta.len() / 1024 / 1024));
        }
        let mut bytes = std::fs::read(&path).map_err(|e| format!("Không đọc được file: {e}"))?;
        if bytes.iter().take(8000).any(|&b| b == 0) {
            return Err("File nhị phân, không mở được trong editor".into());
        }
        let bom = bytes.starts_with(UTF8_BOM);
        if bom {
            bytes.drain(..3);
        }
        let content =
            String::from_utf8(bytes).map_err(|_| "File không phải UTF-8, chưa hỗ trợ".to_string())?;
        Ok(FileContent { content, bom })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Nội dung nhị phân (xem ảnh): frontend nhận ArrayBuffer.
#[tauri::command]
pub async fn read_binary(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let meta = std::fs::metadata(&path).map_err(|e| format!("Không đọc được file: {e}"))?;
        if meta.len() > MAX_FILE_SIZE {
            return Err(format!("File quá lớn ({} MB)", meta.len() / 1024 / 1024));
        }
        std::fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| format!("Không đọc được file: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Mở liên kết http(s) bằng trình duyệt mặc định.
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    let lower = url.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) || url.chars().any(|c| c.is_control() || c == '"') {
        return Err("Chỉ mở được liên kết http / https".into());
    }
    let mut cmd = if cfg!(windows) {
        let mut c = std::process::Command::new("rundll32.exe");
        c.arg("url.dll,FileProtocolHandler");
        c
    } else {
        std::process::Command::new("xdg-open")
    };
    cmd.arg(url).spawn().map(|_| ()).map_err(|e| format!("Không mở được trình duyệt: {e}"))
}

/// Tham số cho explorer.exe: thư mục thì mở ra, file thì mở thư mục chứa nó và chọn sẵn file.
/// Explorer tự tách tham số theo dấu phẩy nên đường dẫn phải nằm trong ngoặc kép.
fn explorer_arg(path: &str) -> Result<String, String> {
    let path = path.replace('/', "\\");
    if path.contains('"') {
        return Err("Đường dẫn không hợp lệ".into());
    }
    // Đường dẫn không tồn tại thì Explorer lặng lẽ mở thư mục Documents
    let meta = std::fs::metadata(&path).map_err(|_| format!("Không còn trên đĩa: {path}"))?;
    Ok(if meta.is_dir() { format!("\"{path}\"") } else { format!("/select,\"{path}\"") })
}

/// Mở file / thư mục trong File Explorer của Windows.
#[tauri::command]
pub async fn show_in_explorer(path: String) -> Result<(), String> {
    #[cfg(windows)]
    return tauri::async_runtime::spawn_blocking(move || {
        use std::os::windows::process::CommandExt;
        // raw_arg: cách đặt ngoặc kép mặc định của Rust làm hỏng `/select,"…"`.
        // Không xét mã thoát: explorer.exe trả về 1 cả khi thành công.
        std::process::Command::new("explorer.exe")
            .raw_arg(explorer_arg(&path)?)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Không mở được File Explorer: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("Chỉ hỗ trợ trên Windows".into())
    }
}

/// Tạo file rỗng (lỗi nếu đã tồn tại).
#[tauri::command]
pub fn create_file(path: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Không tạo được thư mục: {e}"))?;
    }
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map(|_| ())
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => "Đã có file / thư mục cùng tên".to_string(),
            _ => format!("Không tạo được file: {e}"),
        })
}

/// Tạo thư mục (lỗi nếu đã tồn tại).
#[tauri::command]
pub fn create_dir(path: String) -> Result<(), String> {
    if Path::new(&path).exists() {
        return Err("Đã có file / thư mục cùng tên".into());
    }
    std::fs::create_dir_all(&path).map_err(|e| format!("Không tạo được thư mục: {e}"))
}

/// Đổi tên / di chuyển (không ghi đè; cho phép đổi hoa-thường của cùng tên trên Windows).
#[tauri::command]
pub fn rename_path(from: String, to: String) -> Result<(), String> {
    let same_ignoring_case = from.to_lowercase() == to.to_lowercase();
    if Path::new(&to).exists() && !same_ignoring_case {
        return Err("Đã có file / thư mục cùng tên ở đích".into());
    }
    if let Some(parent) = Path::new(&to).parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::rename(&from, &to).map_err(|e| format!("Không đổi tên / di chuyển được: {e}"))
}

/// Chép đệ quy. Symlink / junction bên trong được tạo lại dưới dạng symlink, không đi theo
/// (tránh lặp vô hạn, ví dụ `node_modules` của pnpm).
fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let src = entry.path();
        let dst = to.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            let link = std::fs::read_link(&src)?;
            #[cfg(windows)]
            if std::fs::metadata(&src).is_ok_and(|m| m.is_dir()) {
                std::os::windows::fs::symlink_dir(link, &dst)?;
            } else {
                std::os::windows::fs::symlink_file(link, &dst)?;
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(link, &dst)?;
        } else if kind.is_dir() {
            copy_recursive(&src, &dst)?;
        } else {
            std::fs::copy(&src, &dst)?;
        }
    }
    Ok(())
}

fn copy_sync(from: &str, to: &str) -> Result<(), String> {
    let (src, dst) = (Path::new(from), Path::new(to));
    let meta = std::fs::metadata(src).map_err(|e| format!("Không đọc được mục cần chép: {e}"))?;
    if std::fs::symlink_metadata(dst).is_ok() {
        return Err("Đã có file / thư mục cùng tên ở đích".into());
    }
    if meta.is_dir() && Path::new(&to.to_lowercase()).starts_with(from.to_lowercase()) {
        return Err("Không chép được thư mục vào chính nó".into());
    }
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Không tạo được thư mục: {e}"))?;
    }
    let result = if meta.is_dir() {
        copy_recursive(src, dst)
    } else {
        std::fs::copy(src, dst).map(|_| ())
    };
    result.map_err(|e| format!("Không chép được: {e}"))
}

/// Chép file / thư mục (không ghi đè). Lỗi giữa chừng thì giữ lại phần đã chép.
#[tauri::command]
pub async fn copy_path(from: String, to: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || copy_sync(&from, &to))
        .await
        .map_err(|e| e.to_string())?
}

/// Xoá vào Thùng rác.
#[tauri::command]
pub async fn delete_path(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        trash::delete(&path).map_err(|e| format!("Không xoá được: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

const MAX_LIST: usize = 200_000;

/// Mọi file trong project (tôn trọng .gitignore), đường dẫn tương đối — dùng cho Go to File.
#[tauri::command]
pub async fn list_files(root: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = PathBuf::from(&root);
        let mut out = Vec::new();
        let walker = ignore::WalkBuilder::new(&base)
            .hidden(false)
            .git_ignore(true)
            .git_global(true)
            .git_exclude(true)
            .require_git(false)
            .filter_entry(|e| e.file_name() != ".git")
            .build();
        for entry in walker.filter_map(Result::ok) {
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                continue;
            }
            if let Ok(rel) = entry.path().strip_prefix(&base) {
                out.push(rel.to_string_lossy().into_owned());
                if out.len() >= MAX_LIST {
                    break;
                }
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_file(path: String, content: String, bom: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut bytes = Vec::with_capacity(content.len() + 3);
        if bom {
            bytes.extend_from_slice(UTF8_BOM);
        }
        bytes.extend_from_slice(content.as_bytes());
        std::fs::write(&path, bytes).map_err(|e| format!("Không lưu được file: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn explorer_arg_file_and_dir() {
        let base = std::env::temp_dir().join(format!("ge explorer, thử {}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        let file = base.join("a, b.txt");
        std::fs::write(&file, "").unwrap();
        let (dir, file) = (base.to_string_lossy().into_owned(), file.to_string_lossy().into_owned());

        assert_eq!(explorer_arg(&dir).unwrap(), format!("\"{dir}\""));
        assert_eq!(explorer_arg(&file.replace('\\', "/")).unwrap(), format!("/select,\"{file}\""));
        assert!(explorer_arg(&format!("{dir}\\không có")).is_err());

        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn copy_file_and_dir() {
        let base = std::env::temp_dir().join(format!("ge-copy-test-{}", std::process::id()));
        let p = |s: &str| base.join(s).to_string_lossy().into_owned();
        std::fs::create_dir_all(base.join("a/sub")).unwrap();
        std::fs::write(base.join("a/sub/x.txt"), "xin chào").unwrap();

        copy_sync(&p("a"), &p("b")).unwrap();
        assert_eq!(std::fs::read_to_string(base.join("b/sub/x.txt")).unwrap(), "xin chào");
        copy_sync(&p("a/sub/x.txt"), &p("y.txt")).unwrap();
        assert_eq!(std::fs::read_to_string(base.join("y.txt")).unwrap(), "xin chào");

        // Không ghi đè, không chép vào chính nó; tên chỉ trùng phần đầu thì được
        assert!(copy_sync(&p("a"), &p("b")).is_err());
        assert!(copy_sync(&p("a"), &p("a/sub/a")).is_err());
        assert!(!base.join("a/sub/a").exists());
        copy_sync(&p("a"), &p("a-copy")).unwrap();

        std::fs::remove_dir_all(&base).unwrap();
    }
}
