// Làm việc theo cấp project: danh sách project trong sidebar (chỉ project đang chọn mở ra),
// chuyển ngữ cảnh (phiên AI + tab file + terminal) khi đổi project, chế độ xem Tệp / Agent.
//
// Mỗi project có MỘT khung AI chính (phiên Claude Code đang hiển thị). Phiên khác của project
// vẫn có thể chạy ngầm, chọn từ danh sách phiên để đưa lên khung chính.
import { listen } from '@tauri-apps/api/event';
import {
  ClaudeHookEvent,
  claudeHooksPrepare,
  clipboardReadFiles,
  clipboardWriteFile,
  copyPath,
  createDir,
  createFile,
  deletePath,
  FsBatch,
  gitInfo,
  GitInfo,
  gitWorktreeAdd,
  gitWorktreeRemove,
  gitWorktrees,
  listClaudeSessions,
  listFiles,
  readDir,
  renamePath,
  SessionInfo,
  unwatchRoot,
  watchRoot,
  Worktree,
} from './api';
import { buttonsRow, dialog } from './branch';
import { EditorManager, GroupState } from './editor';
import { lsp, Target } from './lsp';
import { basename, dirname, pathKey, relative } from './path';
import { fuzzy, quickPick, searchFiles, splitLine } from './quickopen';
import { settings } from './settings';
import { AgentState, TerminalPanel, TermSession } from './terminal';
import { FileTree, TreeEntry } from './tree';
import { choose, el, explorerItem, MenuItem, promptText, showMenu, toast, withStatus } from './ui';

export type SidebarMode = 'files' | 'agents' | 'commit';

export interface Project {
  root: string;
  key: string;
  name: string;
  tree: FileTree;
  filesHeader: HTMLElement;
  filesBody: HTMLElement;
  agentsHeader: HTMLElement;
  agentsBody: HTMLElement;
  collapsed: boolean;
  sessions: SessionInfo[];
  /** Các worktree khác của repo (không gồm thư mục đang mở) */
  worktrees: Worktree[];
  sessionsLoaded: boolean;
  showAllSessions: boolean;
  /** Đã kích hoạt trong lần chạy này (đã khôi phục tab đã lưu) */
  visited: boolean;
  restoring: boolean;
  /** Danh sách file cho Go to File (null = cần tải lại) */
  files: string[] | null;
  gitBranch: string | null;
  /** Trạng thái Git gần nhất (undefined = chưa đọc, null = không phải repo) */
  git?: GitInfo | null;
  gitTimer?: number;
  gitRunning: boolean;
}

interface Persisted {
  roots: string[];
  active: string | null;
  tabs: Record<string, GroupState>;
  /** Phiên AI hiển thị gần nhất của mỗi project */
  ai: Record<string, string>;
  /** File mở gần đây của mỗi project (mới nhất trước) — cho Recent Files */
  recent: Record<string, string[]>;
  /** Thư mục của các terminal đang mở của mỗi project (mở lại shell mới khi khởi động) */
  terms: Record<string, string[]>;
}

/** Thứ gửi cho Claude: file (kèm khoảng dòng, ghi chú) */
export interface ClaudeRef {
  path: string;
  from?: number;
  to?: number;
  note?: string;
}

export const STATE_TEXT: Record<AgentState, string> = {
  idle: '',
  working: 'đang chạy',
  waiting: 'chờ bạn trả lời',
  done: 'đã xong',
  error: 'dừng vì lỗi',
};

const MAX_RECENT_FILES = 50;

export interface WorkspaceHooks {
  onActiveChange(project: Project | null): void;
  setTerminalVisible(visible: boolean): void;
  onAgentsRunningChange(total: number, waiting: number): void;
  /** Phiên Claude vừa xong / cần trả lời / lỗi */
  onAgentAttention(project: Project, title: string, session: TermSession): void;
  /** File trong project thay đổi trên đĩa (rỗng = quá nhiều, không rõ file nào) */
  onFiles(project: Project, paths: string[]): void;
  onClosed(project: Project): void;
  /** Mục thêm vào menu chuột phải của một file / thư mục (lịch sử, gửi Claude) */
  pathMenu(path: string, isDir: boolean): MenuItem[];
  /** Vẽ nội dung khung AI khi project chưa có phiên nào đang hiển thị */
  renderAiPlaceholder(project: Project | null): void;
  /** Tiêu đề khung AI thay đổi (null = không có phiên) */
  onAiChange(title: string | null, state: AgentState): void;
  /** Vùng chính hiển thị khung AI hay editor */
  showView(view: 'ai' | 'editor'): void;
  /** Nhánh Git của project đang chọn */
  onGitBranch(branch: string | null): void;
  /** Bấm nhãn nhánh ở tiêu đề project (Tệp / Agent sessions): mở menu nhánh */
  onBranchClick(project: Project, x: number, y: number): void;
  /** Đã đọc xong trạng thái Git của một project */
  onGitInfo(project: Project): void;
}

const STORE_KEY = 'ge.workspace';
const SESSIONS_SHOWN = 10;
const POLL_MS = 5000;

export class Workspace {
  projects: Project[] = [];
  active: Project | null = null;
  mode: SidebarMode = 'files';
  showIgnored = false;
  private store: Persisted;
  /** Đang mở lại các project lúc khởi động: chưa ghi trạng thái (tránh xoá tab của project chưa kịp thêm) */
  private loading = false;

  constructor(
    private editor: EditorManager,
    private shells: TerminalPanel,
    private ai: TerminalPanel,
    private filesEl: HTMLElement,
    private agentsEl: HTMLElement,
    private hooks: WorkspaceHooks,
  ) {
    this.store = this.readStore();
    for (const listEl of [filesEl, agentsEl]) {
      listEl.addEventListener('contextmenu', (e) => {
        if (e.target === listEl) e.preventDefault();
      });
    }
    // Bàn phím trên cây thư mục (kiểu IntelliJ)
    filesEl.addEventListener('keydown', (e) => this.onTreeKey(e));
    // Quay lại cửa sổ: trạng thái Git có thể đã đổi từ công cụ khác
    window.addEventListener('focus', () => {
      if (this.active) this.scheduleGit(this.active, 0);
    });
    void listen<ClaudeHookEvent>('claude-hook', (e) => this.onClaudeHook(e.payload));
    // Làm mới danh sách phiên của project đang chọn (để cập nhật tiêu đề phiên, phiên mới)
    window.setInterval(() => {
      if (document.visibilityState === 'visible' && this.active) void this.refreshSessions(this.active);
    }, POLL_MS);
  }

  // ---------- Lưu trạng thái ----------

  private readStore(): Persisted {
    const empty: Persisted = { roots: [], active: null, tabs: {}, ai: {}, recent: {}, terms: {} };
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) return { ...empty, ...JSON.parse(raw) };
      // Chuyển từ bản M1 (chỉ một project)
      const recent: string[] = JSON.parse(localStorage.getItem('ge.recent') ?? '[]');
      if (recent[0]) return { ...empty, roots: [recent[0]], active: recent[0] };
    } catch {
      // dữ liệu hỏng -> bắt đầu lại
    }
    return empty;
  }

  /** Lưu trạng thái ngay (gọi khi rời cửa sổ / đóng app để giữ vị trí con trỏ mới nhất). */
  save() {
    this.persist();
  }

  private persist() {
    if (this.loading) return;
    this.store.terms ??= {};
    this.store.roots = this.projects.map((p) => p.root);
    this.store.active = this.active?.root ?? null;
    for (const p of this.projects) {
      if (p.visited && !p.restoring) {
        this.store.tabs[p.key] = this.editor.groupState(p.key);
        this.store.terms[p.key] = this.shells.cwdsFor(p.key);
      }
    }
    const keys = new Set(this.projects.map((p) => p.key));
    for (const k of Object.keys(this.store.tabs)) if (!keys.has(k)) delete this.store.tabs[k];
    for (const k of Object.keys(this.store.ai)) if (!keys.has(k)) delete this.store.ai[k];
    for (const k of Object.keys(this.store.recent)) if (!keys.has(k)) delete this.store.recent[k];
    for (const k of Object.keys(this.store.terms)) if (!keys.has(k)) delete this.store.terms[k];
    localStorage.setItem(STORE_KEY, JSON.stringify(this.store));
  }

  /** Mở lại các project của lần chạy trước. */
  async load() {
    const { roots, active } = this.store;
    this.loading = true;
    for (const r of roots) await this.add(r, false);
    this.loading = false;
    const target = this.projects.find((p) => p.key === pathKey(active ?? '')) ?? this.projects[0];
    if (target) await this.activate(target);
    else this.noProject();
  }

  private noProject() {
    this.editor.setGroup('', false);
    this.shells.setProject('');
    this.ai.setProject('');
    this.hooks.renderAiPlaceholder(null);
    this.hooks.onAiChange(null, 'idle');
    this.hooks.onActiveChange(null);
  }

  // ---------- Thêm / chọn / đóng project ----------

  find(root: string) {
    const k = pathKey(root);
    return this.projects.find((p) => p.key === k);
  }

  /** Project chứa đường dẫn (project có gốc dài nhất nếu lồng nhau). */
  projectOf(path: string) {
    const k = pathKey(path);
    return this.projects
      .filter((p) => k === p.key || k.startsWith(p.key + '\\'))
      .sort((a, b) => b.key.length - a.key.length)[0];
  }

  /** Phiên AI gần nhất của project (để gợi ý tiếp tục). */
  lastSession(p: Project): SessionInfo | undefined {
    const id = this.store.ai[p.key];
    return (id && p.sessions.find((s) => s.id === id)) || p.sessions[0];
  }

  async add(root: string, activate = true): Promise<Project> {
    const existing = this.find(root);
    if (existing) {
      if (activate) await this.activate(existing);
      return existing;
    }
    const key = pathKey(root);
    const p: Project = {
      root,
      key,
      name: basename(root),
      tree: null!,
      filesHeader: el('div', 'project-header'),
      filesBody: el('div', 'project-body'),
      agentsHeader: el('div', 'project-header'),
      agentsBody: el('div', 'project-body agent-list'),
      collapsed: true,
      sessions: [],
      worktrees: [],
      sessionsLoaded: false,
      showAllSessions: false,
      visited: false,
      restoring: false,
      files: null,
      gitBranch: null,
      gitRunning: false,
    };
    p.tree = new FileTree(p.filesBody, {
      onOpenFile: (path) => void this.openFile(p, path),
      onContextMenu: (entry, x, y) => this.treeMenu(p, entry, x, y),
      onMove: (from, toDir) => void this.moveEntry(p, from, toDir),
    });
    p.tree.showIgnored = this.showIgnored;

    this.buildHeader(p, 'files');
    this.buildHeader(p, 'agents');
    const fs = el('section', 'project-section');
    fs.append(p.filesHeader, p.filesBody);
    const as = el('section', 'project-section');
    as.append(p.agentsHeader, p.agentsBody);
    this.filesEl.append(fs);
    this.agentsEl.append(as);
    this.projects.push(p);
    this.syncLsp();
    this.applyCollapsed(p);
    this.renderAgents(p);

    watchRoot(root, (b) => this.onFsBatch(p, b)).catch(() => {
      // Thư mục không tồn tại: cây sẽ hiện lỗi đọc thư mục
    });
    pushRecent(root);
    this.updateHeaders();
    if (activate) await this.activate(p);
    else this.persist();
    return p;
  }

  async activate(p: Project, focus = true) {
    if (this.active === p) {
      if (p.collapsed) this.setCollapsed(p, false);
      return;
    }
    this.active = p;
    lsp.activeKey = p.key;
    // Chỉ project đang chọn được mở ra trong sidebar
    for (const x of this.projects) this.setCollapsed(x, x !== p);

    this.editor.setGroup(p.key, false);
    this.shells.setProject(p.key);
    this.ai.setProject(p.key, focus);
    // Lần đầu chọn project sau khi khởi động: mở lại terminal ở đúng thư mục cũ (shell mới)
    if (!p.visited) {
      for (const cwd of this.store.terms?.[p.key] ?? []) void this.shells.create(p.key, cwd, { focus: false });
    }
    if (this.shells.countFor(p.key) === 0) this.hooks.setTerminalVisible(false);
    for (const x of this.projects) x.tree.setActive(x === p ? this.editor.activePath : null);
    this.updateHeaders();
    this.hooks.renderAiPlaceholder(p);
    this.renderAiHeader();
    this.hooks.onActiveChange(p);
    this.hooks.onGitBranch(p.gitBranch);
    void this.refreshWorktrees(p);
    this.scheduleGit(p, 0);

    if (!p.visited) {
      p.visited = true;
      const saved = this.store.tabs[p.key];
      if (saved?.paths.length) {
        p.restoring = true;
        const views = saved.views ?? {};
        for (const path of saved.paths) {
          await this.editor.open(path, { quiet: true, focus: false, viewState: views[path] });
        }
        if (saved.active && this.active === p) await this.editor.open(saved.active, { quiet: true, focus: false });
        p.restoring = false;
      }
    }
    if (this.mode !== 'commit') (this.mode === 'files' ? p.filesHeader : p.agentsHeader).scrollIntoView({ block: 'nearest' });
    this.persist();
  }

  async openFile(p: Project, path: string, at?: number | Target) {
    await this.activate(p, false);
    await this.editor.open(path, typeof at === 'number' ? { line: at } : { at });
    // Chuyển sang editor sau khi file đã mở (mở lỗi -> không có tab thì showView tự giữ khung AI)
    this.hooks.showView('editor');
  }

  /** Mở file theo đường dẫn bất kỳ: tự chuyển sang project chứa nó. */
  async openPath(path: string, at?: number | Target) {
    const p = this.projectOf(path);
    if (p) await this.openFile(p, path, at);
    else {
      await this.editor.open(path, typeof at === 'number' ? { line: at } : { at });
      this.hooks.showView('editor');
    }
  }

  /** Mở file thành tab nền (không chuyển tab) để nhận chỉnh sửa từ LSP; chỉ trong project đang chọn. */
  async openForEdit(path: string) {
    if (!this.active || this.projectOf(path) !== this.active) return null;
    await this.editor.open(path, { background: true, focus: false, quiet: true });
    return this.editor.modelFor(path);
  }

  private syncLsp() {
    lsp.setProjects(this.projects.map((p) => ({ key: p.key, root: p.root })));
  }

  async close(p: Project) {
    const runningAi = this.ai.runningAgents(p.key).size;
    if (runningAi) {
      const ok = await choose(
        'Đóng project',
        `"${p.name}" còn ${runningAi} phiên Claude đang chạy. Đóng project sẽ dừng các phiên này.`,
        [
          { label: 'Đóng project', value: true, primary: true },
          { label: 'Huỷ', value: false },
        ],
        false,
      );
      if (!ok) return;
    }
    if (!(await this.editor.closeGroup(p.key))) return;
    this.shells.closeProject(p.key);
    this.ai.closeProject(p.key);
    void unwatchRoot(p.root);
    p.filesHeader.parentElement?.remove();
    p.agentsHeader.parentElement?.remove();
    const idx = this.projects.indexOf(p);
    this.projects.splice(idx, 1);
    this.syncLsp();
    this.hooks.onClosed(p);
    if (this.active === p) {
      this.active = null;
      const next = this.projects[idx] ?? this.projects[idx - 1];
      if (next) await this.activate(next);
      else this.noProject();
    }
    this.updateHeaders();
    this.persist();
  }

  // ---------- Tiêu đề project (dùng chung cho 2 chế độ) ----------

  private buildHeader(p: Project, mode: SidebarMode) {
    const h = mode === 'files' ? p.filesHeader : p.agentsHeader;
    h.title = p.root;
    const twist = el('span', 'twist');
    twist.innerHTML = '<i class="codicon codicon-chevron-right"></i>';
    const name = el('span', 'project-name', p.name);
    const branch = el('span', 'project-branch');
    branch.style.display = 'none';
    branch.onclick = (e) => {
      e.stopPropagation();
      const r = branch.getBoundingClientRect();
      this.hooks.onBranchClick(p, r.left, r.bottom + 2);
    };
    const badges = el('span', 'project-badges');
    const actions = el('span', 'project-actions');

    const btn = (icon: string, title: string, fn: () => void) => {
      const b = el('button');
      b.title = title;
      b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
      b.onclick = (e) => {
        e.stopPropagation();
        fn();
      };
      actions.append(b);
    };
    btn('sparkle', 'Phiên Claude mới', () => void this.newAgentSession(p));
    if (mode === 'files') btn('terminal', 'Terminal mới', () => void this.newTerminal(p));
    else btn('refresh', 'Làm mới danh sách phiên', () => void this.refreshWorktrees(p));
    btn('close', 'Đóng project', () => void this.close(p));

    h.append(twist, name, branch, badges, actions);
    h.addEventListener('click', () => {
      if (this.active !== p) void this.activate(p);
      else this.setCollapsed(p, !p.collapsed);
    });
    h.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showMenu(e.clientX, e.clientY, [
        { label: 'Phiên Claude mới', action: () => void this.newAgentSession(p) },
        { label: 'Phiên Claude mới trong worktree…', action: () => this.newWorktreeSession(p) },
        { label: 'Terminal mới', action: () => void this.newTerminal(p) },
        explorerItem(p.root),
        { label: 'Sao chép đường dẫn', action: () => void navigator.clipboard.writeText(p.root) },
        { label: 'Đóng project', action: () => void this.close(p) },
      ]);
    });
  }

  private setCollapsed(p: Project, collapsed: boolean) {
    if (p.collapsed === collapsed) return;
    p.collapsed = collapsed;
    if (!collapsed && !p.tree.loadedOnce) void p.tree.setRoot(p.root);
    this.applyCollapsed(p);
  }

  private applyCollapsed(p: Project) {
    for (const [h, body] of [
      [p.filesHeader, p.filesBody],
      [p.agentsHeader, p.agentsBody],
    ] as const) {
      body.style.display = p.collapsed ? 'none' : '';
      h.querySelector('.twist i')!.className = `codicon codicon-chevron-${p.collapsed ? 'right' : 'down'}`;
    }
  }

  /** Nhãn nhánh Git ở tiêu đề project: tên nhánh, ↓ chậm so với remote, ↑ chưa push. */
  private renderBranch(p: Project) {
    const info = p.git;
    for (const h of [p.filesHeader, p.agentsHeader]) {
      const b = h.querySelector<HTMLElement>('.project-branch')!;
      if (!info?.branch) {
        b.style.display = 'none';
        continue;
      }
      b.style.display = '';
      b.innerHTML = '<i class="codicon codicon-git-branch"></i>';
      b.append(el('span', 'project-branch-name', info.branch));
      if (info.behind) b.append(el('span', 'behind', `↓${info.behind}`));
      if (info.ahead) b.append(el('span', 'ahead', `↑${info.ahead}`));
      b.title =
        `Nhánh ${info.branch}` +
        (info.behind ? `\nChậm ${info.behind} commit so với remote — Update Project (Ctrl+T) để kéo về` : '') +
        (info.ahead ? `\nCó ${info.ahead} commit chưa push` : '') +
        '\nBấm: Update nhánh / Checkout, Nhánh mới, Push';
    }
  }

  /** Cập nhật đánh dấu project đang chọn và các huy hiệu (file chưa lưu, agent đang chạy). */
  updateHeaders() {
    let totalAgents = 0;
    let totalWaiting = 0;
    for (const p of this.projects) {
      const dirty = this.editor.dirtyCount(p.key);
      const agents = this.ai.runningAgents(p.key).size;
      const waiting = this.ai.waitingCount(p.key);
      totalAgents += agents;
      totalWaiting += waiting;
      for (const h of [p.filesHeader, p.agentsHeader]) {
        h.classList.toggle('active', p === this.active);
        const b = h.querySelector('.project-badges')!;
        b.replaceChildren();
        if (agents) {
          const s = el('span', 'badge-agents', `✳ ${agents}`);
          s.title = `${agents} phiên Claude đang mở${waiting ? `, ${waiting} phiên chờ bạn trả lời` : ''}`;
          s.classList.toggle('waiting', waiting > 0);
          b.append(s);
        }
        if (dirty) {
          const s = el('span', 'badge-dirty', `● ${dirty}`);
          s.title = `${dirty} file chưa lưu`;
          b.append(s);
        }
      }
    }
    this.hooks.onAgentsRunningChange(totalAgents, totalWaiting);
  }

  // ---------- Sự kiện từ editor / terminal ----------

  onTabsChange(groupKey: string) {
    if (this.projects.some((p) => p.key === groupKey)) {
      this.updateHeaders();
      this.persist();
    }
  }

  onActiveFile(path: string | null) {
    const p = this.active;
    if (!p) return;
    p.tree.setActive(path);
    if (path && !p.restoring) {
      // Ghi nhận cho Recent Files
      const k = pathKey(path);
      const list = (this.store.recent[p.key] ?? []).filter((x) => pathKey(x) !== k);
      list.unshift(path);
      this.store.recent[p.key] = list.slice(0, MAX_RECENT_FILES);
      this.persist();
    }
  }

  onTerminalsChange() {
    this.updateHeaders();
    this.renderAiHeader();
    if (this.active) this.renderAgents(this.active);
  }

  private onFsBatch(p: Project, batch: FsBatch) {
    lsp.onFsBatch(p.key, batch);
    if (batch.paths.length || batch.overflow) {
      p.files = null; // danh sách file cho Go to File cần tải lại
      this.scheduleGit(p, 400);
    } else if (batch.git) {
      // Commit / checkout / add từ terminal hoặc AI
      this.scheduleGit(p, 200);
    }
    if (batch.paths.length || batch.overflow) this.hooks.onFiles(p, batch.overflow ? [] : batch.paths);
    if (p.tree.loadedOnce) p.tree.onFsBatch(batch);
    const paths = batch.overflow
      ? this.editor.allOpenPaths().filter((x) => this.projectOf(x) === p)
      : batch.paths;
    for (const path of paths) void this.editor.onDiskChanged(path);
  }

  // ---------- Cây thư mục ----------

  setShowIgnored(v: boolean) {
    this.showIgnored = v;
    for (const p of this.projects) {
      p.tree.showIgnored = v;
      if (p.tree.loadedOnce) void p.tree.refresh();
    }
  }

  refreshTrees() {
    for (const p of this.projects) if (p.tree.loadedOnce) void p.tree.refresh();
  }

  collapseAllTrees() {
    for (const p of this.projects) if (p.tree.loadedOnce) p.tree.collapseAll();
  }

  private treeMenu(p: Project, entry: TreeEntry | null, x: number, y: number) {
    const target = entry ?? { path: p.root, isDir: true };
    const dir = target.isDir ? target.path : dirname(target.path);
    const atRoot = pathKey(dir) === p.key;
    const isRoot = pathKey(target.path) === p.key;
    const items: MenuItem[] = [];
    if (!target.isDir) items.push({ label: 'Mở trong editor', hint: 'F4', action: () => void this.openFile(p, target.path) });
    items.push(
      { label: 'File mới…', hint: 'Alt+Insert', action: () => void this.newEntry(p, dir, false), separator: !target.isDir },
      { label: 'Thư mục mới…', action: () => void this.newEntry(p, dir, true) },
    );
    if (!isRoot) {
      items.push(
        { label: 'Sao chép', hint: 'Ctrl+C', action: () => void this.copyEntry(target), separator: true },
      );
    }
    items.push({ label: 'Dán', hint: 'Ctrl+V', action: () => void this.pasteEntry(p, dir), separator: isRoot });
    if (!isRoot) {
      items.push(
        { label: 'Đổi tên…', hint: 'F2', action: () => void this.renameEntry(p, target), separator: true },
        { label: 'Xoá', hint: 'Delete', action: () => void this.deleteEntry(p, target) },
      );
    }
    const extra = this.hooks.pathMenu(target.path, target.isDir);
    if (extra.length) items.push({ ...extra[0], separator: true }, ...extra.slice(1));
    items.push({ label: 'Mở terminal tại đây', action: () => void this.newTerminal(p, dir), separator: true });
    if (atRoot) {
      items.push({ label: 'Phiên Claude mới', action: () => void this.newAgentSession(p) });
    } else {
      // Phiên ở thư mục con được Claude lưu theo thư mục đó -> chạy trong terminal thường
      items.push({ label: 'Chạy Claude Code tại đây (terminal)', action: () => void this.newTerminal(p, dir, 'claude') });
    }
    items.push(
      { ...explorerItem(target.path), separator: true },
      { label: 'Sao chép đường dẫn', hint: 'Ctrl+Shift+C', action: () => void navigator.clipboard.writeText(target.path) },
      {
        label: 'Sao chép đường dẫn tương đối',
        action: () => void navigator.clipboard.writeText(relative(p.root, target.path) || '.'),
      },
    );
    showMenu(x, y, items);
  }

  /** Phím trên cây thư mục: điều hướng + thao tác file kiểu IntelliJ. */
  private onTreeKey(e: KeyboardEvent) {
    const p = this.active;
    if (!p || p.collapsed) return;
    let handled = p.tree.handleKey(e);
    const sel = p.tree.selected;
    if (!handled) {
      handled = true;
      const dirOfSel = sel ? (sel.isDir ? sel.path : dirname(sel.path)) : p.root;
      if (e.key === 'Delete' && sel) void this.deleteEntry(p, sel);
      else if (((e.key === 'F2' && !e.shiftKey) || (e.key === 'F6' && e.shiftKey)) && sel) void this.renameEntry(p, sel);
      else if (e.key === 'Insert' && e.altKey) {
        const r = (e.target as HTMLElement).getBoundingClientRect();
        showMenu(r.left + 40, r.top + 40, [
          { label: 'File mới…', action: () => void this.newEntry(p, dirOfSel, false) },
          { label: 'Thư mục mới…', action: () => void this.newEntry(p, dirOfSel, true) },
        ]);
      } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c' && sel) {
        void navigator.clipboard.writeText(sel.path);
        toast('Đã sao chép đường dẫn');
      } else if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c' && sel) void this.copyEntry(sel);
      else if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v') {
        if (!e.repeat) void this.pasteEntry(p, dirOfSel);
      } else handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  // ---------- Thao tác file ----------

  /** Đưa mục vào clipboard Windows: dán được trên cây, trong Explorer; terminal nhận đường dẫn. */
  private async copyEntry(entry: TreeEntry) {
    try {
      await clipboardWriteFile(entry.path);
      toast(`Đã sao chép ${entry.isDir ? 'thư mục' : 'file'} "${basename(entry.path)}"`);
    } catch (e) {
      toast(String(e), 'error');
    }
  }

  /** Dán các file trong clipboard Windows vào `dir`; mục nào trùng tên thì hỏi tên mới. */
  private async pasteEntry(p: Project, dir: string) {
    let last: string | null = null;
    try {
      const sources = await clipboardReadFiles();
      if (!sources.length) {
        toast('Clipboard không có file để dán');
        return;
      }
      // Thư mục vừa chép vẫn đang được chọn: nhân bản nó ngay bên cạnh, không dán vào trong nó
      if (sources.some((s) => s.isDir && pathKey(s.path) === pathKey(dir))) dir = dirname(dir);
      const taken = new Set((await readDir(dir, true)).map((x) => x.name.toLowerCase()));
      for (const src of sources) {
        const name = await this.pasteName(src, taken);
        if (!name) continue; // bỏ qua riêng mục này
        const to = dir.replace(/[\\/]+$/, '') + '\\' + name;
        try {
          await copyPath(src.path, to);
          taken.add(name.toLowerCase());
          last = to;
        } catch (e) {
          toast(`${basename(src.path)}: ${e}`, 'error');
        }
      }
    } catch (e) {
      toast(String(e), 'error');
    }
    if (!last) return;
    const to = last;
    p.files = null;
    // Đợi watcher làm mới cây rồi chọn bản sao
    window.setTimeout(() => void p.tree.reveal(to), 400);
  }

  /** Tên khi dán: giữ nguyên nếu chưa bị trùng, không thì hỏi (null = bỏ qua). */
  private async pasteName(src: TreeEntry, taken: Set<string>): Promise<string | null> {
    const name = basename(src.path);
    if (!taken.has(name.toLowerCase())) return name;
    const dot = src.isDir ? -1 : name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let suggest = `${stem}-copy`;
    for (let i = 2; taken.has((suggest + ext).toLowerCase()); i++) suggest = `${stem}-copy${i}`;
    const input = await promptText(`Đã có "${name}". Tên bản sao`, suggest + ext, suggest.length);
    return input && input.replace(/\//g, '\\');
  }

  private async newEntry(p: Project, dir: string, isDir: boolean) {
    const name = await promptText(isDir ? 'Thư mục mới' : 'File mới (có thể gồm thư mục con: a/b/c.ts)');
    if (!name) return;
    const path = dir.replace(/[\\/]+$/, '') + '\\' + name.replace(/\//g, '\\');
    try {
      await (isDir ? createDir(path) : createFile(path));
    } catch (e) {
      toast(String(e), 'error');
      return;
    }
    p.files = null;
    // Đợi watcher làm mới cây rồi chọn mục mới
    window.setTimeout(() => void p.tree.reveal(path), 400);
    if (!isDir) await this.openFile(p, path);
  }

  /** Trả về đường dẫn mới nếu đổi tên thành công. */
  private async renameEntry(p: Project, entry: TreeEntry): Promise<string | null> {
    const old = basename(entry.path);
    const dot = old.lastIndexOf('.');
    const name = await promptText('Đổi tên', old, !entry.isDir && dot > 0 ? dot : undefined);
    if (!name || name === old) return null;
    const to = dirname(entry.path).replace(/[\\/]+$/, '') + '\\' + name;
    return (await this.doMove(p, entry.path, to)) ? to : null;
  }

  private async moveEntry(p: Project, from: string, toDir: string) {
    await this.doMove(p, from, toDir.replace(/[\\/]+$/, '') + '\\' + basename(from));
  }

  private async doMove(p: Project, from: string, to: string) {
    try {
      await renamePath(from, to);
    } catch (e) {
      toast(String(e), 'error');
      return false;
    }
    p.files = null;
    this.editor.renamePath(from, to);
    window.setTimeout(() => void p.tree.reveal(to), 400);
    return true;
  }

  private async deleteEntry(p: Project, entry: TreeEntry): Promise<boolean> {
    const ok = await choose(
      'Xoá',
      `Chuyển ${entry.isDir ? 'thư mục' : 'file'} "${basename(entry.path)}" vào Thùng rác?`,
      [
        { label: 'Xoá', value: true, primary: true },
        { label: 'Huỷ', value: false },
      ],
      false,
    );
    if (!ok) return false;
    try {
      await deletePath(entry.path);
    } catch (e) {
      toast(String(e), 'error');
      return false;
    }
    p.files = null;
    await this.editor.pathDeleted(entry.path);
    return true;
  }

  /** Đổi tên file (dùng từ tab Commit). Trả về đường dẫn mới, null nếu huỷ / lỗi. */
  async renameFile(path: string) {
    const p = this.projectOf(path) ?? this.active;
    return p ? this.renameEntry(p, { path, isDir: false }) : null;
  }

  /** Xoá file vào Thùng rác (dùng từ menu của tab). */
  async deleteFile(path: string) {
    const p = this.projectOf(path) ?? this.active;
    return p ? this.deleteEntry(p, { path, isDir: false }) : false;
  }

  /** Xoá nhiều file vào Thùng rác, chỉ hỏi một lần (dùng từ tab Commit). Trả về true nếu có file đã xoá. */
  async deleteFiles(paths: string[]) {
    if (paths.length <= 1) return paths.length ? this.deleteFile(paths[0]) : false;
    const shown = paths.slice(0, 10).map((x) => `• ${basename(x)}`);
    if (paths.length > shown.length) shown.push(`… và ${paths.length - shown.length} file khác`);
    const ok = await choose(
      'Xoá',
      `Chuyển ${paths.length} file vào Thùng rác?\n${shown.join('\n')}`,
      [
        { label: `Xoá ${paths.length} file`, value: true, primary: true },
        { label: 'Huỷ', value: false },
      ],
      false,
    );
    if (!ok) return false;
    const deleted: string[] = [];
    const errors: string[] = [];
    await withStatus(
      `Đang xoá ${paths.length} file…`,
      (async () => {
        for (const path of paths) {
          try {
            await deletePath(path);
            deleted.push(path);
          } catch (e) {
            errors.push(`${basename(path)}: ${e}`);
          }
        }
      })(),
    );
    for (const path of deleted) {
      const p = this.projectOf(path) ?? this.active;
      if (p) p.files = null;
      await this.editor.pathDeleted(path);
    }
    if (errors.length) toast(`Không xoá được ${errors.length} / ${paths.length} file. ${errors[0]}`, 'error');
    else toast(`Đã chuyển ${deleted.length} file vào Thùng rác`);
    return deleted.length > 0;
  }

  /** Chọn file đang mở trên cây thư mục. */
  async revealActiveFile() {
    return this.revealFile(this.editor.activePath);
  }

  /** Chọn file trên cây thư mục của project đang chọn. Trả về false nếu cây không có file đó. */
  async revealFile(path: string | null): Promise<boolean> {
    const p = this.active;
    if (!p || !path) return false;
    if (p.collapsed) this.setCollapsed(p, false);
    return p.tree.reveal(path);
  }

  // ---------- Git ----------

  /** Lên lịch cập nhật trạng thái Git (gom nhiều lần gọi gần nhau). */
  private scheduleGit(p: Project, delay: number) {
    window.clearTimeout(p.gitTimer);
    p.gitTimer = window.setTimeout(() => void this.refreshGit(p), delay);
  }

  /** Đọc lại trạng thái Git ngay (sau commit / push). */
  async refreshGitNow(p: Project) {
    // Lượt đọc đang chạy có thể bắt đầu trước thay đổi vừa rồi: chờ xong rồi đọc lại
    while (p.gitRunning) await new Promise((r) => setTimeout(r, 30));
    window.clearTimeout(p.gitTimer);
    await this.refreshGit(p);
  }

  private async refreshGit(p: Project) {
    if (p.gitRunning) {
      this.scheduleGit(p, 300);
      return;
    }
    p.gitRunning = true;
    try {
      const info = await gitInfo(p.root);
      p.git = info;
      p.gitBranch = info?.branch ?? null;
      p.tree.setGitStatus(info?.files ?? []);
      this.renderBranch(p);
      if (p === this.active) this.hooks.onGitBranch(p.gitBranch);
      this.hooks.onGitInfo(p);
    } catch {
      // git lỗi: bỏ qua
    } finally {
      p.gitRunning = false;
    }
  }

  // ---------- Go to File / Recent Files ----------

  /** Go to File (Ctrl+Shift+N / Shift hai lần): tìm file theo tên trong project đang chọn. */
  async goToFile() {
    const p = this.active;
    if (!p) return;
    const picker = quickPick<string>({
      title: `Go to File — ${p.name}`,
      placeholder: 'Tên file (có thể thêm :dòng, hoặc dùng a/b để khớp theo đường dẫn)',
      items: (query) => {
        if (!p.files) return [];
        const [q] = splitLine(query);
        if (!q.trim()) return this.recentItems(p, '');
        return searchFiles(p.files, q).map((h) => ({
          name: basename(h.rel),
          namePos: h.namePos,
          detail: dirname(h.rel) === h.rel ? '' : dirname(h.rel),
          // Khớp theo đường dẫn: tô trên phần thư mục (bỏ phần tên)
          detailPos: h.pathPos.filter((i) => i < h.rel.length - basename(h.rel).length - 1),
          data: p.root.replace(/[\\/]+$/, '') + '\\' + h.rel,
        }));
      },
      onPick: (item, query) => void this.openFile(p, item.data, splitLine(query)[1]),
    });
    if (!p.files) {
      try {
        p.files = await listFiles(p.root);
      } catch (e) {
        toast(String(e), 'error');
        p.files = [];
      }
      picker.refresh();
    }
  }

  /** Danh sách file của project (tương đối với gốc). */
  async fileList(p: Project): Promise<string[]> {
    return (p.files ??= await listFiles(p.root));
  }

  /** Recent Files (Ctrl+E). */
  recentFiles() {
    const p = this.active;
    if (!p) return;
    quickPick<string>({
      title: `Recent Files — ${p.name}`,
      placeholder: 'Lọc theo tên',
      items: (query) => this.recentItems(p, query),
      onPick: (item) => void this.openFile(p, item.data),
      // Như WebStorm: chọn sẵn file trước đó (file đầu danh sách là file đang mở)
      initialIndex: (items) => {
        const cur = this.editor.activePath;
        return cur && items[0] && pathKey(items[0].data) === pathKey(cur) ? 1 : 0;
      },
    });
  }

  private recentItems(p: Project, query: string) {
    const list = this.store.recent[p.key] ?? [];
    const out = [];
    for (const path of list) {
      const name = basename(path);
      const m = fuzzy(query.trim(), name);
      if (!m) continue;
      const rel = relative(p.root, path);
      out.push({ name, namePos: m.positions, detail: dirname(rel) === rel ? '' : dirname(rel), data: path, score: m.score });
    }
    if (query.trim()) out.sort((a, b) => b.score - a.score);
    return out;
  }

  // ---------- Terminal thường (panel dưới) ----------

  async newTerminal(p: Project | null = this.active, cwd?: string, command?: string) {
    if (!p) {
      toast('Hãy mở một project trước');
      return;
    }
    await this.activate(p, false);
    this.hooks.setTerminalVisible(true);
    await this.shells.create(p.key, cwd ?? p.root, { command });
  }

  // ---------- Phiên AI (khung chính) ----------

  /** Lệnh chạy Claude Code, kèm file settings có hook để app biết trạng thái và chụp trước / sau mỗi lượt. */
  private async claudeCommand(args: string, id: string, cwd: string) {
    try {
      const file = await claudeHooksPrepare(id, cwd, settings.current['history.enabled']);
      return `claude ${args} --settings "${file}"`;
    } catch (e) {
      toast(`Phiên này sẽ không báo trạng thái: ${e}`, 'error');
      return `claude ${args}`;
    }
  }

  /** `cwd`: thư mục chạy (mặc định gốc project; worktree khác cho phiên tách riêng). */
  async newAgentSession(p: Project | null = this.active, cwd = p?.root ?? ''): Promise<TermSession | null> {
    if (!p) {
      toast('Hãy mở một project trước');
      return null;
    }
    await this.activate(p, false);
    this.hooks.showView('ai');
    const id = crypto.randomUUID();
    this.store.ai[p.key] = id;
    this.persist();
    const s = await this.ai.create(p.key, cwd, {
      command: await this.claudeCommand(`--session-id ${id}`, id, cwd),
      agentId: id,
      title: 'Phiên Claude mới',
    });
    this.renderAgents(p);
    return s;
  }

  /** Đưa một phiên lên khung AI chính (tiếp tục phiên nếu chưa chạy). */
  async openSession(p: Project, s: SessionInfo) {
    await this.activate(p, false);
    this.hooks.showView('ai');
    this.store.ai[p.key] = s.id;
    this.persist();
    if (!this.ai.activateAgent(p.key, s.id)) {
      const cwd = s.cwd ?? p.root;
      await this.ai.create(p.key, cwd, {
        command: await this.claudeCommand(`--resume ${s.id}`, s.id, cwd),
        agentId: s.id,
        title: s.title,
      });
    }
    this.renderAiHeader();
    this.renderAgents(p);
  }

  /** Sự kiện hook của Claude Code: cập nhật trạng thái phiên. */
  private onClaudeHook(ev: ClaudeHookEvent) {
    const s = this.ai.byHook(ev.agentId);
    const p = s && this.projects.find((x) => x.key === s.project);
    if (!s || !p) return;
    // /clear, /resume trong phiên: Claude chuyển sang id khác
    if (ev.sessionId && ev.sessionId !== s.agentId && ev.event !== 'SessionEnd') {
      if (this.store.ai[p.key] === s.agentId) this.store.ai[p.key] = ev.sessionId;
      s.agentId = ev.sessionId;
      this.persist();
      void this.refreshSessions(p);
    }
    let next: AgentState = s.state;
    switch (ev.event) {
      case 'UserPromptSubmit':
        next = 'working';
        break;
      case 'PostToolUse':
      case 'PostToolUseFailure':
        // Sau khi đã xong, việc chạy nền vẫn có thể gửi sự kiện: giữ "đã xong"
        if (s.state !== 'done') next = 'working';
        break;
      case 'PermissionRequest':
      case 'PreToolUse':
        next = 'waiting';
        break;
      case 'Notification':
        if (/permission|elicitation|needs_input/.test(ev.detail)) next = 'waiting';
        break;
      case 'Stop':
        next = 'done';
        break;
      case 'StopFailure':
        next = 'error';
        break;
      case 'Interrupt':
      case 'SessionEnd':
        next = 'idle';
    }
    if (next === s.state) return;
    s.state = next;
    if (next === 'waiting' || next === 'done' || next === 'error') this.hooks.onAgentAttention(p, this.sessionTitle(p, s.agentId), s);
    this.updateHeaders();
    this.renderAgents(p);
    if (p === this.active) this.renderAiHeader();
  }

  /** Chèn file / khoảng dòng vào ô nhập của phiên đang hiển thị (chưa có phiên thì mở phiên mới). */
  async sendToClaude(refs: ClaudeRef[]) {
    const p = this.active;
    if (!p || !refs.length) return;
    await this.editor.saveAllAuto(); // Claude đọc file trên đĩa
    let s = this.ai.activeFor(p.key);
    if (!s || s.exited || !s.agentId) s = await this.newAgentSession(p);
    if (!s) return;
    const cwd = s.cwd;
    const text = refs
      .map((r) => {
        const lines = r.from ? `#L${r.from}${r.to && r.to !== r.from ? `-${r.to}` : ''}` : '';
        const rel = (relative(cwd, r.path) || '.').replace(/\\/g, '/') + lines;
        return (/\s/.test(rel) ? `@"${rel}"` : `@${rel}`) + (r.note ? ` ${r.note}` : '');
      })
      .join(refs.some((r) => r.note) ? '\n' : ' ');
    this.hooks.showView('ai');
    if (!(await this.ai.paste(s, text + ' '))) {
      void navigator.clipboard.writeText(text);
      toast('Phiên Claude chưa sẵn sàng — nội dung đã được chép vào clipboard', 'error');
    }
  }

  /** Thư mục của phiên đang hiển thị (worktree hoặc gốc project). */
  sessionRoot(p: Project) {
    return this.ai.activeFor(p.key)?.cwd ?? p.root;
  }

  // ---------- Worktree ----------

  private async refreshWorktrees(p: Project) {
    try {
      const inside = (dir: string) => p.key === pathKey(dir) || p.key.startsWith(pathKey(dir) + '\\');
      p.worktrees = (await gitWorktrees(p.root)).filter((w) => !w.main && !inside(w.path));
    } catch {
      p.worktrees = [];
    }
    await this.refreshSessions(p);
  }

  newWorktreeSession(p: Project | null = this.active) {
    if (!p) return;
    if (!p.git) {
      toast('Project không nằm trong repo Git');
      return;
    }
    const d = dialog('Phiên Claude trong worktree mới', 'branch-new');
    const name = el('input', 'modal-input');
    name.spellcheck = false;
    name.value = 'claude/';
    const env = el('label', 'cm-option');
    const copyEnv = el('input');
    copyEnv.type = 'checkbox';
    copyEnv.checked = true;
    env.append(copyEnv, 'Chép các file .env* bị gitignore sang worktree');
    const ok = el('button', 'primary', 'Tạo và mở phiên');
    const cancel = el('button', '', 'Huỷ');
    d.box.append(
      el(
        'div',
        'modal-message',
        `Tạo nhánh mới từ commit hiện tại của ${p.git.branch ?? 'HEAD'} trong thư mục riêng cạnh repo, để phiên này không đụng tới file bạn đang sửa. Thay đổi chưa commit và node_modules không được mang theo.`,
      ),
      name,
      env,
      buttonsRow(ok, cancel),
    );
    const submit = async () => {
      const branch = name.value.trim().replace(/\s+/g, '-');
      if (!branch || branch.endsWith('/')) return name.focus();
      d.close();
      try {
        const path = await withStatus(`Đang tạo worktree ${branch}…`, gitWorktreeAdd(p.root, branch, '', copyEnv.checked));
        await this.refreshWorktrees(p);
        await this.newAgentSession(p, path);
      } catch (e) {
        toast(String(e), 'error');
      }
    };
    ok.onclick = () => void submit();
    cancel.onclick = d.close;
    d.onEnter = () => void submit();
    name.focus();
    name.setSelectionRange(name.value.length, name.value.length);
  }

  private async removeWorktree(p: Project, w: Worktree) {
    if (this.ai.usesDir(w.path) || this.shells.usesDir(w.path)) {
      toast('Còn phiên / terminal đang chạy trong worktree này — hãy dừng trước', 'error');
      return;
    }
    const ask = (message: string, label: string) =>
      choose('Xoá worktree', message, [
        { label, value: true, primary: true },
        { label: 'Huỷ', value: false },
      ], false);
    if (!(await ask(`Xoá thư mục ${w.path}?\nNhánh ${w.branch ?? ''} và các commit của nó vẫn còn.`, 'Xoá worktree'))) return;
    try {
      try {
        await withStatus('Đang xoá worktree…', gitWorktreeRemove(p.root, w.path, false));
      } catch (e) {
        if (!/modified or untracked/.test(String(e))) throw e;
        if (!(await ask(`Worktree còn thay đổi CHƯA COMMIT (${w.path}). Xoá là mất hẳn các thay đổi này.`, 'Vẫn xoá'))) return;
        await withStatus('Đang xoá worktree…', gitWorktreeRemove(p.root, w.path, true));
      }
      toast('Đã xoá worktree');
    } catch (e) {
      toast(String(e), 'error');
    }
    await this.refreshWorktrees(p);
  }

  private worktreeMenu(p: Project, w: Worktree): MenuItem[] {
    return [
      { label: 'Phiên Claude mới ở đây', action: () => void this.newAgentSession(p, w.path) },
      { label: 'Terminal ở đây', action: () => void this.newTerminal(p, w.path) },
      { label: 'Mở như một project', action: () => void this.add(w.path) },
      explorerItem(w.path),
      { label: 'Sao chép đường dẫn', action: () => void navigator.clipboard.writeText(w.path) },
      { label: 'Xoá worktree…', action: () => void this.removeWorktree(p, w), separator: true },
    ];
  }

  /** Dừng phiên đang hiển thị trong khung AI. */
  async stopCurrentSession() {
    const p = this.active;
    const s = p && this.ai.activeFor(p.key);
    if (!p || !s) return;
    if (!s.exited) {
      const ok = await choose(
        'Dừng phiên Claude',
        'Dừng phiên đang hiển thị? Lịch sử hội thoại vẫn được lưu, có thể tiếp tục lại sau.',
        [
          { label: 'Dừng phiên', value: true, primary: true },
          { label: 'Huỷ', value: false },
        ],
        false,
      );
      if (!ok) return;
    }
    this.ai.close(s);
  }

  focusAi() {
    this.hooks.showView('ai');
    if (this.active && this.ai.activeFor(this.active.key)) this.ai.focus();
  }

  sessionTitle(p: Project, id: string | null) {
    if (!id) return 'Claude Code';
    return p.sessions.find((s) => s.id === id)?.title ?? 'Phiên Claude mới';
  }

  private renderAiHeader() {
    const p = this.active;
    const s = p && this.ai.activeFor(p.key);
    this.hooks.onAiChange(p && s ? this.sessionTitle(p, s.agentId) : null, s?.state ?? 'idle');
    if (p && !s) this.hooks.renderAiPlaceholder(p);
  }

  setMode(mode: SidebarMode) {
    this.mode = mode;
    if (mode === 'agents' && this.active) void this.refreshWorktrees(this.active);
    if (mode === 'commit' && this.active) this.scheduleGit(this.active, 0);
    const p = this.active;
    if (p && mode !== 'commit') (mode === 'files' ? p.filesHeader : p.agentsHeader).scrollIntoView({ block: 'nearest' });
  }

  async refreshAllSessions() {
    await Promise.all(this.projects.filter((p) => !p.collapsed).map((p) => this.refreshWorktrees(p)));
  }

  async refreshSessions(p: Project) {
    try {
      const lists = await Promise.all([
        listClaudeSessions(p.root),
        ...p.worktrees.map(async (w) => (await listClaudeSessions(w.path)).map((x) => ({ ...x, cwd: w.path }))),
      ]);
      p.sessions = lists.length > 1 ? lists.flat().sort((a, b) => b.updated - a.updated) : lists[0];
    } catch (e) {
      p.sessions = [];
      toast(String(e), 'error');
    }
    p.sessionsLoaded = true;
    for (const s of p.sessions) this.ai.setAgentTitle(p.key, s.id, s.title);
    this.renderAgents(p);
    if (p === this.active) this.renderAiHeader();
  }

  private renderAgents(p: Project) {
    const body = p.agentsBody;
    const running = this.ai.runningAgents(p.key);
    const current = this.ai.activeFor(p.key)?.agentId ?? null;
    const rows: HTMLElement[] = [];

    const newRow = el('div', 'agent-row agent-new');
    newRow.innerHTML = '<i class="codicon codicon-add"></i>';
    newRow.append(el('span', 'agent-title', 'Phiên Claude mới'));
    newRow.onclick = () => void this.newAgentSession(p);
    rows.push(newRow);
    const byPath = new Map(p.worktrees.map((w) => [pathKey(w.path), w]));

    const mark = (row: HTMLElement, id: string) => {
      const live = this.ai.byAgent(p.key, id);
      if (live) {
        row.classList.add('running');
        row.dataset.state = live.state;
      }
      if (id === current) row.classList.add('current');
    };

    // Phiên vừa tạo nhưng chưa có tin nhắn (Claude chưa ghi file)
    const known = new Set(p.sessions.map((s) => s.id));
    for (const id of running) {
      if (known.has(id)) continue;
      const row = el('div', 'agent-row');
      mark(row, id);
      row.append(el('span', 'agent-dot'), el('span', 'agent-title', 'Phiên mới (chưa có tin nhắn)'));
      row.onclick = async () => {
        await this.activate(p, false);
        this.hooks.showView('ai');
        this.ai.activateAgent(p.key, id);
        this.renderAiHeader();
        this.renderAgents(p);
      };
      rows.push(row);
    }

    if (!p.sessionsLoaded) {
      rows.push(el('div', 'agent-empty', 'Đang tải…'));
    } else if (!p.sessions.length && !running.size) {
      rows.push(el('div', 'agent-empty', 'Chưa có phiên nào'));
    }

    const shown = p.showAllSessions ? p.sessions : p.sessions.slice(0, SESSIONS_SHOWN);
    for (const s of shown) {
      const row = el('div', 'agent-row');
      mark(row, s.id);
      row.title = `${s.title}\n\n${s.firstPrompt}\n\n${s.id}${s.gitBranch ? `\nNhánh: ${s.gitBranch}` : ''}`;
      const state = this.ai.byAgent(p.key, s.id)?.state ?? 'idle';
      const wt = s.cwd ? byPath.get(pathKey(s.cwd)) : undefined;
      row.append(el('span', 'agent-dot'), el('span', 'agent-title', s.title));
      if (wt) {
        const b = el('span', 'agent-wt', wt.branch ?? basename(wt.path));
        b.title = `Worktree: ${wt.path}`;
        row.append(b);
      }
      row.append(el('span', 'agent-time', STATE_TEXT[state] || timeAgo(s.updated)));
      row.onclick = () => void this.openSession(p, s);
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showMenu(e.clientX, e.clientY, [
          { label: running.has(s.id) ? 'Hiển thị phiên' : 'Tiếp tục phiên', action: () => void this.openSession(p, s) },
          { label: 'Sao chép session ID', action: () => void navigator.clipboard.writeText(s.id) },
          { label: 'Sao chép lệnh resume', action: () => void navigator.clipboard.writeText(`claude --resume ${s.id}`) },
          ...(wt ? this.worktreeMenu(p, wt).map((m, i) => ({ ...m, separator: i === 0 || m.separator })) : []),
        ]);
      });
      rows.push(row);
    }
    if (p.sessions.length > SESSIONS_SHOWN) {
      const more = el(
        'div',
        'agent-more',
        p.showAllSessions ? 'Thu gọn' : `Xem thêm ${p.sessions.length - SESSIONS_SHOWN} phiên`,
      );
      more.onclick = () => {
        p.showAllSessions = !p.showAllSessions;
        this.renderAgents(p);
      };
      rows.push(more);
    }
    if (p.worktrees.length) {
      rows.push(el('div', 'agent-section', 'Worktree'));
      for (const w of p.worktrees) {
        const row = el('div', 'agent-row agent-worktree');
        row.innerHTML = '<i class="codicon codicon-git-branch"></i>';
        row.append(el('span', 'agent-title', w.branch ?? basename(w.path)));
        row.title = `${w.path}\nBấm: chọn thao tác`;
        const menu = (e: MouseEvent) => {
          e.preventDefault();
          showMenu(e.clientX, e.clientY, this.worktreeMenu(p, w));
        };
        row.onclick = menu;
        row.oncontextmenu = menu;
        rows.push(row);
      }
    }
    body.replaceChildren(...rows);
  }
}

// ---------- Tiện ích ----------

const RECENT_KEY = 'ge.recent';

export function recentProjects(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
  } catch {
    return [];
  }
}

function pushRecent(path: string) {
  const list = recentProjects().filter((p) => pathKey(p) !== pathKey(path));
  list.unshift(path);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 12)));
}

export function timeAgo(ms: number) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'vừa xong';
  if (s < 3600) return `${Math.floor(s / 60)} phút`;
  if (s < 86400) return `${Math.floor(s / 3600)} giờ`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} ngày`;
  return new Date(ms).toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' });
}
