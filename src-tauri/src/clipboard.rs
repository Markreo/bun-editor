//! Clipboard file của Windows (CF_HDROP): chép / dán file qua lại với Explorer.

use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipEntry {
    path: String,
    is_dir: bool,
}

#[cfg(windows)]
mod imp {
    use clipboard_win::{formats, options::NoClear, raw, Clipboard};

    /// Ứng dụng khác có thể đang giữ clipboard trong chốc lát
    const ATTEMPTS: usize = 10;

    pub fn write(path: &str) -> Result<(), String> {
        let path = path.replace('/', "\\");
        let err = |e| format!("Không ghi được clipboard: {e}");
        let _clip = Clipboard::new_attempts(ATTEMPTS).map_err(err)?;
        raw::empty().map_err(err)?;
        raw::set_file_list_with(&[path.as_str()], NoClear).map_err(err)?;
        // Kèm đường dẫn dạng chữ để dán được vào terminal / khung AI
        raw::set_string_with(&path, NoClear).map_err(err)
    }

    pub fn read() -> Result<Vec<String>, String> {
        let err = |e| format!("Không đọc được clipboard: {e}");
        let _clip = Clipboard::new_attempts(ATTEMPTS).map_err(err)?;
        let mut out = Vec::new();
        if raw::is_format_avail(formats::CF_HDROP) {
            raw::get_file_list(&mut out).map_err(err)?;
        }
        Ok(out)
    }
}

#[cfg(not(windows))]
mod imp {
    const UNSUPPORTED: &str = "Chép / dán file chỉ hỗ trợ trên Windows";

    pub fn write(_: &str) -> Result<(), String> {
        Err(UNSUPPORTED.into())
    }

    pub fn read() -> Result<Vec<String>, String> {
        Err(UNSUPPORTED.into())
    }
}

#[tauri::command]
pub async fn clipboard_write_file(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || imp::write(&path))
        .await
        .map_err(|e| e.to_string())?
}

/// File / thư mục đang có trong clipboard (rỗng nếu clipboard không chứa file).
#[tauri::command]
pub async fn clipboard_read_files() -> Result<Vec<ClipEntry>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let entry = |path: String| ClipEntry { is_dir: std::path::Path::new(&path).is_dir(), path };
        Ok(imp::read()?.into_iter().map(entry).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(all(test, windows))]
mod tests {
    // Ghi đè clipboard thật của người dùng nên chỉ chạy khi gọi đích danh:
    // cargo test clipboard -- --ignored --test-threads=1
    #[test]
    #[ignore]
    fn write_then_read() {
        let path = std::env::temp_dir().join("ge chép thử.txt").to_string_lossy().into_owned();
        super::imp::write(&path).unwrap();
        assert_eq!(super::imp::read().unwrap(), [path.clone()]);
        assert_eq!(clipboard_win::get_clipboard_string().unwrap(), path);
    }

    /// Đọc danh sách file do chương trình khác đặt (GE_CLIP_EXPECT, ngăn bằng "|")
    #[test]
    #[ignore]
    fn read_external() {
        let expect = std::env::var("GE_CLIP_EXPECT").unwrap();
        assert_eq!(super::imp::read().unwrap(), expect.split('|').collect::<Vec<_>>());
    }
}
