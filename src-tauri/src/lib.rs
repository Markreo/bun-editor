mod clipboard;
mod fs_cmds;
mod git;
mod lsp;
mod pty;
mod search;
mod settings;
mod sessions;
mod watch;

use std::sync::Arc;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(pty::PtyState::default()))
        .manage(watch::WatchState::default())
        .manage(sessions::SessionCache::default())
        .manage(Arc::new(lsp::LspState::default()))
        .manage(search::SearchState::default())
        .invoke_handler(tauri::generate_handler![
            fs_cmds::read_dir,
            fs_cmds::read_file,
            fs_cmds::write_file,
            fs_cmds::create_file,
            fs_cmds::create_dir,
            fs_cmds::rename_path,
            fs_cmds::copy_path,
            clipboard::clipboard_write_file,
            clipboard::clipboard_read_files,
            fs_cmds::delete_path,
            fs_cmds::list_files,
            git::git_info,
            git::git_head_content,
            git::git_commit,
            git::git_push_info,
            git::git_commit_files,
            git::git_push,
            git::git_branches,
            git::git_create_branch,
            git::git_update_project,
            git::git_fetch,
            git::git_update_branch,
            git::git_merge_into_current,
            git::git_checkout,
            git::git_rename_branch,
            git::git_delete_branch,
            git::git_log,
            git::git_commit_detail,
            git::git_file_at,
            watch::watch_root,
            watch::unwatch_root,
            watch::unwatch_all,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_kill_all,
            sessions::list_claude_sessions,
            search::search_start,
            search::search_cancel,
            search::files_exist,
            settings::settings_path,
            lsp::lsp_start,
            lsp::lsp_send,
            lsp::lsp_stop,
            lsp::lsp_stop_all,
        ])
        .run(tauri::generate_context!())
        .expect("Lỗi khi chạy ge");
}
