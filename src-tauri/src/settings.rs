//! File cài đặt của người dùng: <thư mục cấu hình app>/settings.json

use tauri::Manager;

/// Trả về đường dẫn settings.json; tạo file với nội dung mặc định nếu chưa có.
#[tauri::command]
pub fn settings_path(app: tauri::AppHandle, default_content: String) -> Result<String, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Không tạo được thư mục cấu hình: {e}"))?;
    let path = dir.join("settings.json");
    if !path.exists() {
        std::fs::write(&path, default_content).map_err(|e| format!("Không tạo được settings.json: {e}"))?;
    }
    Ok(path.to_string_lossy().into_owned())
}
