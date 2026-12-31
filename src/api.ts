// Lớp gọi xuống backend Rust.
import { Channel, invoke } from '@tauri-apps/api/core';

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  ignored: boolean;
}

export interface FileContent {
  content: string;
  bom: boolean;
}

export interface FsBatch {
  paths: string[];
  /** Song song với paths: 1 tạo, 2 sửa, 3 xoá */
  kinds: number[];
  overflow: boolean;
  /** Trạng thái Git có thể đã đổi (commit, checkout, add...) */
  git: boolean;
}

export type PtyEvent = { type: 'data'; data: string } | { type: 'exit'; code: number | null };

export const readDir = (path: string, showIgnored: boolean) =>
  invoke<DirEntry[]>('read_dir', { path, showIgnored });

export const readFile = (path: string) => invoke<FileContent>('read_file', { path });

export const writeFile = (path: string, content: string, bom: boolean) =>
  invoke<void>('write_file', { path, content, bom });

export const createFile = (path: string) => invoke<void>('create_file', { path });
export const createDir = (path: string) => invoke<void>('create_dir', { path });
export const renamePath = (from: string, to: string) => invoke<void>('rename_path', { from, to });
/** Chép file / thư mục, không ghi đè */
export const copyPath = (from: string, to: string) => invoke<void>('copy_path', { from, to });
/** Đưa file / thư mục vào clipboard Windows (dán được trong Explorer), kèm đường dẫn dạng chữ */
export const clipboardWriteFile = (path: string) => invoke<void>('clipboard_write_file', { path });
/** File / thư mục trong clipboard Windows (rỗng nếu không có) */
export const clipboardReadFiles = () => invoke<{ path: string; isDir: boolean }[]>('clipboard_read_files');
export const deletePath = (path: string) => invoke<void>('delete_path', { path });
export const listFiles = (root: string) => invoke<string[]>('list_files', { root });

export interface GitFile {
  path: string;
  status: GitStatus;
  /** Đường dẫn cũ nếu là đổi tên */
  oldPath: string | null;
}
export interface GitInfo {
  /** Thư mục gốc của repo */
  top: string;
  /** Hash của HEAD (null khi chưa có commit) */
  head: string | null;
  branch: string | null;
  /** Số commit chưa push / chưa kéo về so với upstream (theo lần fetch gần nhất) */
  ahead: number;
  behind: number;
  files: GitFile[];
  /** Thao tác Git đang dở (chờ giải quyết xung đột / tiếp tục) */
  op: GitOp | null;
}
export type GitOp = 'merge' | 'rebase' | 'cherry-pick' | 'revert';
/** M sửa, A thêm, U chưa theo dõi, D xoá, R đổi tên, C xung đột */
export type GitStatus = 'M' | 'A' | 'U' | 'D' | 'R' | 'C';
export const gitInfo = (root: string) => invoke<GitInfo | null>('git_info', { root });

export function watchRoot(root: string, onBatch: (b: FsBatch) => void) {
  const ch = new Channel<FsBatch>();
  ch.onmessage = onBatch;
  return invoke<void>('watch_root', { root, onEvent: ch });
}
export const unwatchRoot = (root: string) => invoke<void>('unwatch_root', { root });
export const unwatchAll = () => invoke<void>('unwatch_all');

export interface SessionInfo {
  id: string;
  /** Thư mục của phiên nếu nằm ở worktree khác của project (frontend gán) */
  cwd?: string;
  title: string;
  firstPrompt: string;
  updated: number;
  gitBranch: string | null;
}

export const listClaudeSessions = (root: string) =>
  invoke<SessionInfo[]>('list_claude_sessions', { root });

export function ptySpawn(
  cwd: string,
  cols: number,
  rows: number,
  onEvent: (e: PtyEvent) => void,
  shell?: string,
  /** Chạy thẳng lệnh này (chương trình + tham số) thay vì mở shell */
  command?: string[],
) {
  const ch = new Channel<PtyEvent>();
  ch.onmessage = onEvent;
  return invoke<number>('pty_spawn', { cwd, shell: shell ?? null, command: command ?? null, cols, rows, onEvent: ch });
}

export const ptyWrite = (id: number, data: string) => invoke<void>('pty_write', { id, data });
export const ptyResize = (id: number, cols: number, rows: number) =>
  invoke<void>('pty_resize', { id, cols, rows });
export const ptyKill = (id: number) => invoke<void>('pty_kill', { id });
export const ptyKillAll = () => invoke<void>('pty_kill_all');

// ---------- Tìm trong project ----------

export interface SearchQuery {
  root: string;
  pattern: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  /** Glob cách nhau bởi dấu phẩy, "!" để loại trừ */
  fileMask: string;
}
export interface LineMatch {
  line: number;
  text: string;
  /** Khoảng khớp trong `text` (UTF-16) */
  ranges: [number, number][];
  /** Cột của chỗ khớp đầu tiên trong dòng gốc (đếm từ 1) */
  column: number;
}
export interface FileMatches {
  path: string;
  matches: LineMatch[];
}
export type SearchEvent =
  | { type: 'files'; files: FileMatches[] }
  | { type: 'done'; files: number; matches: number; truncated: boolean; cancelled: boolean; millis: number };

export function searchStart(id: number, query: SearchQuery, onEvent: (e: SearchEvent) => void) {
  const ch = new Channel<SearchEvent>();
  ch.onmessage = onEvent;
  return invoke<void>('search_start', { id, query, onEvent: ch });
}
export const searchCancel = (id: number) => invoke<void>('search_cancel', { id });
export const filesExist = (paths: string[]) => invoke<boolean[]>('files_exist', { paths });
export const settingsPath = (defaultContent: string) => invoke<string>('settings_path', { defaultContent });

// ---------- Git: commit / push ----------

/** Nội dung file ở HEAD (null: không có trong HEAD / không thuộc repo / nhị phân) */
export const gitHeadContent = (path: string) => invoke<string | null>('git_head_content', { path });

export interface CommitRequest {
  root: string;
  message: string;
  paths: string[];
  untracked: string[];
  skipHooks: boolean;
  amend: boolean;
}
/** Trả về output của git; lỗi (kể cả hook thất bại) ném ra output */
export const gitCommit = (req: CommitRequest) => invoke<string>('git_commit', { req });

export interface CommitInfo {
  hash: string;
  short: string;
  subject: string;
  author: string;
  /** Unix giây */
  time: number;
}
export interface PushInfo {
  branch: string | null;
  upstream: string | null;
  remotes: string[];
  remote: string | null;
  commits: CommitInfo[];
}
/** branch = null: nhánh hiện tại */
export const gitPushInfo = (root: string, branch: string | null = null) =>
  invoke<PushInfo>('git_push_info', { root, branch });
export const gitCommitFiles = (root: string, hash: string) =>
  invoke<[string, string][]>('git_commit_files', { root, hash });

export interface PushRequest {
  root: string;
  remote: string;
  /** Nhánh local cần push (null = HEAD) */
  branch: string | null;
  target: string;
  setUpstream: boolean;
  force: boolean;
  skipHooks: boolean;
}
export const gitPush = (req: PushRequest) => invoke<string>('git_push', { req });

// ---------- Git: nhánh ----------

export interface BranchInfo {
  name: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  gone: boolean;
}
export interface BranchList {
  current: string | null;
  local: BranchInfo[];
  remote: string[];
  /** Nhánh local checkout gần đây (mới nhất trước, không gồm nhánh hiện tại) */
  recent: string[];
}
export const gitBranches = (root: string) => invoke<BranchList>('git_branches', { root });
export const gitCreateBranch = (req: { root: string; name: string; base: string | null; checkout: boolean }) =>
  invoke<string>('git_create_branch', { req });
/** Fetch mọi remote rồi merge/rebase nhánh hiện tại với upstream */
export const gitUpdateProject = (root: string, rebase: boolean) =>
  invoke<string>('git_update_project', { root, rebase });
export const gitFetch = (root: string) => invoke<string>('git_fetch', { root });
/** Nhánh hiện tại: merge/rebase với upstream; nhánh khác: fast-forward */
export const gitUpdateBranch = (root: string, branch: string, rebase: boolean) =>
  invoke<string>('git_update_branch', { root, branch, rebase });
export const gitMergeIntoCurrent = (root: string, from: string, rebase: boolean) =>
  invoke<string>('git_merge_into_current', { root, from, rebase });
/** Nhánh local, hoặc nhánh remote "origin/x" (chuyển sang / tạo nhánh local x theo dõi nó) */
export const gitCheckout = (root: string, branch: string) => invoke<string>('git_checkout', { root, branch });
export const gitRenameBranch = (root: string, from: string, to: string) =>
  invoke<string>('git_rename_branch', { root, from, to });
/** force = false: git từ chối nếu nhánh chưa merge (lỗi chứa "not fully merged") */
export const gitDeleteBranch = (root: string, branch: string, force: boolean) =>
  invoke<string>('git_delete_branch', { root, branch, force });

// ---------- Git Log ----------

export interface LogCommit {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  /** Unix giây */
  time: number;
  /** Ví dụ "HEAD -> main", "origin/main", "tag: v1.0" */
  refs: string[];
  subject: string;
}
export interface CommitDetail {
  hash: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  committer: string;
  commitTime: number;
  message: string;
}
/** rev = null: mọi nhánh local, remote, tag */
export const gitLog = (root: string, rev: string | null, skip: number, limit: number) =>
  invoke<LogCommit[]>('git_log', { root, rev, skip, limit });
export const gitCommitDetail = (root: string, hash: string) => invoke<CommitDetail>('git_commit_detail', { root, hash });
/** Nội dung file ở một commit (path tương đối với gốc repo) */
export const gitFileAt = (root: string, rev: string, path: string) =>
  invoke<string | null>('git_file_at', { root, rev, path });

// ---------- Git: rollback, xung đột, stash, commit cũ ----------

export const gitRollback = (root: string, files: GitFile[]) => invoke<string>('git_rollback', { root, files });
/** Tiếp tục / huỷ / bỏ qua commit của merge, rebase, cherry-pick, revert đang dở */
export const gitOpAction = (root: string, action: 'continue' | 'abort' | 'skip') =>
  invoke<string>('git_op_action', { root, action });

export interface ConflictVersions {
  /** null: file không có ở phía đó */
  base: string | null;
  ours: string | null;
  theirs: string | null;
  oursLabel: string;
  theirsLabel: string;
}
export const gitConflictVersions = (root: string, path: string) =>
  invoke<ConflictVersions>('git_conflict_versions', { root, path });
/** Lấy hẳn một bên, hoặc "mark": đã giải quyết theo nội dung trên đĩa */
export const gitResolve = (root: string, path: string, how: 'ours' | 'theirs' | 'mark') =>
  invoke<void>('git_resolve', { root, path, how });

export const gitLastMessage = (root: string) => invoke<string>('git_last_message', { root });
export const gitApplyCommit = (root: string, hash: string, action: 'cherry-pick' | 'revert') =>
  invoke<string>('git_apply_commit', { root, hash, action });
export type ResetMode = 'soft' | 'mixed' | 'hard';
export const gitReset = (root: string, hash: string, mode: ResetMode) => invoke<string>('git_reset', { root, hash, mode });

export interface StashEntry {
  name: string;
  hash: string;
  message: string;
  /** Unix giây */
  time: number;
  files: [string, string][];
}
export const gitStashList = (root: string) => invoke<StashEntry[]>('git_stash_list', { root });
export const gitStashPush = (root: string, message: string, untracked: boolean) =>
  invoke<string>('git_stash_push', { root, message, untracked });
export const gitStashAction = (root: string, hash: string, action: 'apply' | 'pop' | 'drop') =>
  invoke<string>('git_stash_action', { root, hash, action });

export interface FileCommit {
  hash: string;
  author: string;
  time: number;
  subject: string;
  status: string;
  path: string;
  oldPath: string;
}
export const gitFileLog = (path: string) => invoke<FileCommit[]>('git_file_log', { path });

export interface Blame {
  commits: { hash: string; author: string; time: number; subject: string }[];
  /** Chỉ số commit của từng dòng, -1 = chưa commit */
  lines: number[];
}
export const gitBlame = (path: string) => invoke<Blame>('git_blame', { path });

export interface Worktree {
  path: string;
  branch: string | null;
  main: boolean;
}
export const gitWorktrees = (root: string) => invoke<Worktree[]>('git_worktrees', { root });
export const gitWorktreeAdd = (root: string, branch: string, base: string, copyEnv: boolean) =>
  invoke<string>('git_worktree_add', { root, branch, base, copyEnv });
export const gitWorktreeRemove = (root: string, path: string, force: boolean) =>
  invoke<string>('git_worktree_remove', { root, path, force });

// ---------- Local History / lượt AI ----------

export interface HistoryVersion {
  /** ms */
  time: number;
  /** null: file không tồn tại ở thời điểm này */
  blob: string | null;
  kind: 'open' | 'edit' | 'prompt' | 'stop' | 'manual';
  label: string;
}
export interface Turn {
  time: number;
  /** null: lượt đang chạy */
  end: number | null;
  session: string;
  prompt: string;
  from: string;
  to: string;
  files: { status: string; path: string }[];
}
export const historySnapshot = (root: string, kind: 'open' | 'edit', days: number) =>
  invoke<void>('history_snapshot', { root, kind, days });
export const historyFile = (root: string, path: string) => invoke<HistoryVersion[]>('history_file', { root, path });
/** spec: hash của bản lưu, hoặc "<tree>:<đường dẫn>" */
export const historyContent = (root: string, spec: string) => invoke<string | null>('history_content', { root, spec });
export const historyTurns = (root: string) => invoke<{ top: string; turns: Turn[] }>('history_turns', { root });
export const historyRestore = (root: string, tree: string, paths: string[]) =>
  invoke<void>('history_restore', { root, tree, paths });
export const historyDeleted = (root: string) =>
  invoke<{ path: string; time: number; tree: string }[]>('history_deleted', { root });

// ---------- Claude Code ----------

export interface ClaudeHookEvent {
  agentId: string;
  sessionId: string;
  event: string;
  detail: string;
}
/** Tạo file settings có hook cho phiên sắp mở; trả về đường dẫn để truyền cho `claude --settings` */
export const claudeHooksPrepare = (agentId: string, root: string, snapshots: boolean) =>
  invoke<string>('claude_hooks_prepare', { agentId, token: crypto.randomUUID(), root, snapshots });

export interface SessionMatches {
  root: string;
  session: SessionInfo;
  count: number;
  hits: { role: string; text: string; start: number; end: number }[];
}
export const searchClaudeSessions = (roots: string[], query: string) =>
  invoke<SessionMatches[]>('search_claude_sessions', { roots, query });

// ---------- Khác ----------

export const readBinary = (path: string) => invoke<ArrayBuffer>('read_binary', { path });
export const openUrl = (url: string) => invoke<void>('open_url', { url });
/** Mở trong File Explorer: thư mục thì mở ra, file thì chọn sẵn trong thư mục chứa nó */
export const showInExplorer = (path: string) => invoke<void>('show_in_explorer', { path });
export const notify = (title: string, body: string) => invoke<void>('notify', { title, body });

export type NodeEvent = { type: 'message'; data: string } | { type: 'exit' };
export function nodeStart(root: string, onEvent: (e: NodeEvent) => void) {
  const ch = new Channel<NodeEvent>();
  ch.onmessage = onEvent;
  return invoke<number>('node_start', { root, onEvent: ch });
}
export const nodeSend = (id: number, data: string) => invoke<void>('node_send', { id, data });
export const nodeStop = (id: number) => invoke<void>('node_stop', { id });
export const nodeStopAll = () => invoke<void>('node_stop_all');
