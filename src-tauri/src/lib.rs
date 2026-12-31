mod clipboard;
mod fs_cmds;
mod git;
mod git_ops;
mod history;
mod hooks;
mod lsp;
mod nodetool;
mod pty;
mod search;
mod settings;
mod sessions;
mod watch;

use std::sync::Arc;
use tauri_plugin_notification::NotificationExt;

/// Thông báo của Windows (phiên Claude xong / cần trả lời khi cửa sổ không được focus).
#[tauri::command]
fn notify(app: tauri::AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(Arc::new(pty::PtyState::default()))
        .manage(watch::WatchState::default())
        .manage(sessions::SessionCache::default())
        .manage(Arc::new(lsp::LspState::default()))
        .manage(search::SearchState::default())
        .manage(history::HistoryState::default())
        .manage(hooks::HookState::default())
        .manage(Arc::new(nodetool::NodeState::default()))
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
            notify,
            fs_cmds::read_binary,
            fs_cmds::open_url,
            fs_cmds::show_in_explorer,
            sessions::search_claude_sessions,
            hooks::claude_hooks_prepare,
            history::history_snapshot,
            history::history_file,
            history::history_content,
            history::history_turns,
            history::history_restore,
            history::history_deleted,
            nodetool::node_start,
            nodetool::node_send,
            nodetool::node_stop,
            nodetool::node_stop_all,
            git_ops::git_rollback,
            git_ops::git_op_action,
            git_ops::git_conflict_versions,
            git_ops::git_resolve,
            git_ops::git_last_message,
            git_ops::git_apply_commit,
            git_ops::git_reset,
            git_ops::git_stash_list,
            git_ops::git_stash_push,
            git_ops::git_stash_action,
            git_ops::git_file_log,
            git_ops::git_blame,
            git_ops::git_worktrees,
            git_ops::git_worktree_add,
            git_ops::git_worktree_remove,
        ])
        .run(tauri::generate_context!())
        .expect("Lỗi khi chạy ge");
}
