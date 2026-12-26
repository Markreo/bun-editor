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
}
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
) {
  const ch = new Channel<PtyEvent>();
  ch.onmessage = onEvent;
  return invoke<number>('pty_spawn', { cwd, shell: shell ?? null, cols, rows, onEvent: ch });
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
