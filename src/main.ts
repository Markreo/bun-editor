import './styles.css';
import { getCurrentWindow, UserAttentionType } from '@tauri-apps/api/window';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { historySnapshot, nodeStopAll, notify, ptyKillAll, unwatchAll } from './api';
import { BlameView } from './blame';
import { CommitPanel, STATUS_LABEL } from './commit';
import { CloseScope, EditorManager } from './editor';
import { HistoryHooks, openDeletedFiles, openGitFileHistory, openLocalHistory, openTurns } from './filehistory';
import { openFindInFiles } from './findinfiles';
import { GitGutter } from './gitgutter';
import { GitLogPanel } from './gitlog';
import { GitFile, gitHeadContent, readFile } from './api';
import { isDiffOpen, openDiff } from './diffview';
import { JsTools } from './jstools';
import { installWebStormKeymap } from './keymap';
import { lsp } from './lsp';
import { editorTheme, monaco } from './monaco';
import { PreviewPane } from './preview';
import { quickPick } from './quickopen';
import { ScriptRunner } from './scripts';
import { searchSessions } from './sessionsearch';
import { goToSymbol } from './symbols';
import { invoke } from '@tauri-apps/api/core';
import { basename, dirname, pathKey, relative } from './path';
import { settings } from './settings';
import { TerminalPanel } from './terminal';
import { choose, el, explorerItem, MenuItem, openInExplorer, showMenu, toast } from './ui';
import { ClaudeRef, Project, recentProjects, SidebarMode, STATE_TEXT, timeAgo, Workspace } from './workspace';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const LAYOUT_KEY = 'ge.layout';

// ---------- Thành phần chính ----------

const editor = new EditorManager($('editor'), $('tabbar'), {
  onActiveChange(path) {
    workspace?.onActiveFile(path);
    updateStatusPath();
    // Đóng hết file -> quay về khung AI
    if (!path && !editor.hasTabs()) showView('ai');
  },
  onStatus(text) {
    $('status-right').textContent = text;
  },
  onTabsChange(groupKey) {
    workspace?.onTabsChange(groupKey);
    if (workspace) updateProblems();
  },
  onTabMenu: showTabMenu,
  onShow(path, model) {
    preview.show(path, model);
    tools.schedule(model, 200);
  },
});

/** Xem trước Markdown / SVG, xem ảnh */
const preview = new PreviewPane($('editor-host'), (path) => void workspace.openPath(path));

/** ESLint / Prettier của project */
const tools = new JsTools(
  (path) => workspace.projectOf(path)?.root ?? null,
  (path) => editor.modelFor(path),
  (message) => toast(message, 'error'),
);

/** Terminal thường ở panel dưới */
const shells = new TerminalPanel($('term-tabs'), $('term-body'), {
  onEmpty(project) {
    if (project === workspace.active?.key) setTerminalVisible(false);
  },
  onChange() {
    workspace?.save();
    scripts?.render();
  },
  onOpenLink: openTerminalLink,
});

/** Khung AI chính: mỗi project hiển thị một phiên Claude Code */
const ai = new TerminalPanel($('ai-tabs'), $('ai-body'), {
  onEmpty() {},
  onChange() {
    workspace?.onTerminalsChange();
  },
  onOpenLink: openTerminalLink,
});

/** Thanh trạng thái: đường dẫn file đang mở, chưa mở file thì là thư mục project. */
function updateStatusPath() {
  const path = editor.activePath ?? workspace?.active?.root;
  const s = $('status-left');
  // <bdi>: khung ngoài là rtl để cắt "…" ở đầu, đường dẫn vẫn đọc từ trái sang
  s.replaceChildren(el('bdi', '', path ?? 'Chưa mở project'));
  s.title = path ?? '';
}

/** Ctrl+click "file:dòng:cột" trong terminal */
function openTerminalLink(path: string, line?: number, column?: number) {
  void workspace.openPath(path, line ? { lineNumber: line, column: column ?? 1 } : undefined);
}

const workspace: Workspace = new Workspace(editor, shells, ai, $('files-view'), $('agents-view'), {
  onActiveChange(p) {
    // Mỗi project nhớ lần cuối đang xem khung AI hay editor
    showView(p ? viewByProject.get(p.key) ?? 'ai' : 'ai', false);
    updateStatusPath();
    commitPanel.show(p, p?.git);
    gitLog.show(p, p?.git);
    updateCommitBadge();
    updateLspStatus();
    updateProblems();
    $('ai-project').textContent = p ? p.name : '';
    renderTitleProject(p);
    scripts.show(p);
    void getCurrentWindow().setTitle(p ? `${p.name} — Bún Editor` : 'Bún Editor');
  },
  setTerminalVisible,
  onAgentsRunningChange(total, waiting) {
    const b = $('agent-badge');
    b.classList.toggle('waiting', waiting > 0);
    b.title = waiting ? `${waiting} phiên chờ bạn trả lời` : '';
    b.textContent = total ? String(total) : '';
    b.style.display = total ? '' : 'none';
  },
  onAgentAttention(p, title, s) {
    if (document.hasFocus() || !settings.current['claude.notifications']) return;
    // Yêu cầu quyền có thể được tự duyệt ngay: chờ một chút rồi mới báo
    const state = s.state;
    window.setTimeout(() => {
      if (s.state !== state || s.exited || document.hasFocus()) return;
      const head = { waiting: 'Claude cần bạn trả lời', done: 'Claude đã xong', error: 'Claude dừng vì lỗi' }[state as 'waiting'];
      notify(`${head} — ${p.name}`, title).catch(() => {});
      void getCurrentWindow().requestUserAttention(UserAttentionType.Informational).catch(() => {});
    }, 1500);
  },
  onFiles(p, paths) {
    scheduleHistory(p);
    tools.onFiles(p.root, paths);
    preview.onFiles(paths);
  },
  onClosed(p) {
    tools.closeProject(p.root);
  },
  pathMenu,
  renderAiPlaceholder,
  showView: (v) => showView(v),
  onGitInfo(p) {
    if (p === workspace.active) {
      commitPanel.show(p, p.git);
      gitLog.show(p, p.git);
      updateCommitBadge();
      updateTitleTrack();
      if (p.git?.head !== blameHead) {
        blameHead = p.git?.head;
        blame.refresh();
      }
    }
    gutter.refresh();
  },
  onGitBranch(branch) {
    const b = $('status-branch');
    b.style.display = branch ? '' : 'none';
    b.querySelector('span')!.textContent = branch ?? '';
    $('tb-branch').style.display = branch ? '' : 'none';
    $('tb-branch-name').textContent = branch ?? '';
    queueMicrotask(updateTitleTrack); // hook có thể chạy khi workspace chưa khởi tạo xong
  },
  async onBranchClick(p, x, y) {
    if (workspace.active !== p) await workspace.activate(p, false);
    commitPanel.branchMenu(x, y);
  },
  onAiChange(title, state) {
    const st = $('ai-state');
    st.textContent = STATE_TEXT[state];
    st.dataset.state = state;
    $('ai-title-text').textContent = title ?? 'Claude Code';
    $('btn-ai-stop').style.display = title ? '' : 'none';
  },
});

// Panel terminal dưới khi project chưa có terminal
{
  const box = el('div', 'term-placeholder-box');
  box.append(el('div', '', 'Project này chưa có terminal'));
  const row = el('div', 'term-placeholder-actions');
  const t = el('button', '', 'Terminal mới');
  t.onclick = () => void workspace.newTerminal();
  row.append(t);
  box.append(row);
  shells.setPlaceholder(box);
}

/** Nội dung khung AI khi chưa có phiên nào đang hiển thị. */
function renderAiPlaceholder(p: Project | null) {
  const box = el('div', 'ai-welcome');
  const logo = el('img', 'ai-welcome-icon');
  logo.src = '/icons/bun-icon-256.png';
  logo.alt = '';
  box.append(logo);

  if (!p) {
    box.append(el('h1', '', 'Bún Editor'));
    const openBtn = el('button', 'primary', 'Mở thư mục…');
    openBtn.onclick = () => void pickProject();
    box.append(openBtn);
    const recents = recentProjects();
    if (recents.length) {
      box.append(el('h2', '', 'Gần đây'));
      const list = el('div', 'recent-list');
      for (const r of recents) {
        const row = el('div', 'recent-item');
        row.append(el('span', 'recent-name', basename(r)), el('span', 'recent-path', r));
        row.onclick = () => void workspace.add(r);
        list.append(row);
      }
      box.append(list);
    }
    ai.setPlaceholder(box);
    return;
  }

  box.append(el('h1', '', p.name));
  const actions = el('div', 'ai-welcome-actions');
  const termBtn = el('button', '', 'Terminal mới');
  termBtn.title = 'Mở terminal ở thư mục gốc của project (Ctrl+Shift+`)';
  termBtn.onclick = () => void workspace.newTerminal(p);
  actions.append(termBtn);
  const newBtn = el('button', 'primary', 'Phiên Claude mới');
  newBtn.onclick = () => void workspace.newAgentSession(p);
  actions.append(newBtn);
  const last = workspace.lastSession(p);
  if (last) {
    const resume = el('button', '', 'Tiếp tục phiên gần nhất');
    resume.title = last.title;
    resume.onclick = () => void workspace.openSession(p, last);
    actions.append(resume);
  }
  box.append(actions);

  if (p.sessions.length) {
    box.append(el('h2', '', 'Phiên gần đây'));
    const list = el('div', 'recent-list');
    for (const s of p.sessions.slice(0, 6)) {
      const row = el('div', 'recent-item');
      row.title = s.firstPrompt;
      row.append(el('span', 'recent-session', s.title), el('span', 'recent-path', timeAgo(s.updated)));
      row.onclick = () => void workspace.openSession(p, s);
      list.append(row);
    }
    if (p.sessions.length > 6) {
      const more = el('div', 'recent-more', `Tất cả ${p.sessions.length} phiên…`);
      more.onclick = () => setMode('agents');
      list.append(more);
    }
    box.append(list);
  }
  ai.setPlaceholder(box);
}

// ---------- Bố cục ----------

interface Layout {
  sidebar: number;
  terminal: number;
  terminalVisible: boolean;
  terminalMax: boolean;
  /** Panel dưới đang hiện công cụ nào */
  bottomTool: 'terminal' | 'git';
  mode: SidebarMode;
}

const layout: Layout = {
  sidebar: 280,
  terminal: 260,
  terminalVisible: false,
  terminalMax: false,
  bottomTool: 'terminal',
  mode: 'files',
  ...JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}'),
};

function saveLayout() {
  localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
}

// ---------- Script trong package.json ----------

const scripts = new ScriptRunner(
  $('tb-run'),
  shells,
  async () => (workspace.active ? workspace.fileList(workspace.active) : []),
  () => setTerminalVisible(true),
);

// ---------- Local History, lượt AI, gửi cho Claude ----------

const historyTimers = new Map<string, { timer: number; since: number }>();
const historyOpened = new Set<string>();

/** Chụp Local History sau khi file ngừng đổi 3 giây (đổi liên tục thì tối đa 20 giây một lần). */
function scheduleHistory(p: Project, delay = 3000) {
  if (!settings.current['history.enabled']) return;
  const old = historyTimers.get(p.key);
  const since = old?.since ?? Date.now();
  window.clearTimeout(old?.timer);
  const timer = window.setTimeout(() => {
    historyTimers.delete(p.key);
    const first = !historyOpened.has(p.key);
    historyOpened.add(p.key);
    // Chụp nền: lỗi (không có git, thư mục đã bị xoá…) thì bỏ qua, mở Local History sẽ báo
    historySnapshot(p.root, first ? 'open' : 'edit', settings.current['history.days']).catch(() => {});
  }, Math.max(0, Math.min(delay, since + 20_000 - Date.now())));
  historyTimers.set(p.key, { timer, since });
}

const historyHooks: HistoryHooks = {
  saveAll: () => editor.saveAllAuto(),
  async editable(path) {
    await editor.open(path, { background: true, focus: false, quiet: true });
    return editor.modelFor(path);
  },
  sessionTitle: (id) => (workspace.active ? workspace.sessionTitle(workspace.active, id) : ''),
};

function showTurns() {
  const p = workspace.active;
  if (p) void openTurns(workspace.sessionRoot(p), p.name, historyHooks);
}

function pathMenu(path: string, isDir: boolean): MenuItem[] {
  const p = workspace.projectOf(path);
  if (!p) return [];
  const isRoot = pathKey(path) === p.key;
  const items: MenuItem[] = [];
  if (!isRoot) items.push({ label: 'Gửi cho Claude', hint: 'Alt+K', action: () => void workspace.sendToClaude([{ path }]) });
  if (!isDir) {
    if (p.git) items.push({ label: 'Lịch sử Git của file', action: () => openGitFileHistory(p.root, path, historyHooks) });
    items.push({ label: 'Local History', action: () => void openLocalHistory(p.root, path, historyHooks) });
  } else if (isRoot) items.push({ label: 'Khôi phục file đã xoá…', action: () => void openDeletedFiles(p.root, p.name) });
  return items;
}

/** Vùng đang chọn trong editor (không chọn: cả file). */
function editorRef(): ClaudeRef | null {
  const path = editor.activePath;
  if (!path) return null;
  const sel = editor.editor.getSelection();
  if (!sel || sel.isEmpty() || !editor.modelFor(path)) return { path };
  const to = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
  return { path, from: sel.startLineNumber, to };
}

/** Alt+K: gửi thứ đang chọn (code, file trên cây, file trong tab Commit) cho phiên Claude. */
function sendSelection() {
  const tree = workspace.active?.tree.selected;
  let refs: ClaudeRef[] = [];
  if (commitPanel.hasListFocus()) refs = commitPanel.selectedPaths().map((path) => ({ path }));
  else if ($('files-view').contains(document.activeElement) && tree) refs = [{ path: tree.path }];
  else if (view === 'editor') refs = [editorRef()].filter((r) => r !== null);
  if (refs.length) void workspace.sendToClaude(refs);
  else toast('Chọn code trong editor, file trên cây hoặc trong tab Commit để gửi cho Claude');
}

$('btn-ai-turns').onclick = showTurns;
$('btn-search-sessions').onclick = findSessions;
$('btn-worktree').onclick = () => workspace.newWorktreeSession();
$('btn-stash').onclick = () => commitPanel.stash();

function findSessions() {
  const roots = workspace.projects.flatMap((p) => [p.root, ...p.worktrees.map((w) => w.path)]);
  if (!roots.length) return;
  searchSessions([...new Map(roots.map((r) => [pathKey(r), r])).values()], (root, s) => {
    const k = pathKey(root);
    const p = workspace.find(root) ?? workspace.projects.find((x) => x.worktrees.some((w) => pathKey(w.path) === k));
    if (p) void workspace.openSession(p, p.key === k ? s : { ...s, cwd: root });
  });
}

function findSymbol() {
  const p = workspace.active;
  if (p) goToSymbol(p, () => workspace.fileList(p), (s) => void workspace.openPath(s.path, { lineNumber: s.line, column: s.column }));
}

// ---------- Tab Git: Git Log ở panel dưới ----------

const gitLog = new GitLogPanel($('git-panel'), {
  openFile: (path) => void workspace.openPath(path),
  applyCommit: (hash, subject, action) => void commitPanel.applyCommit(hash, subject, action),
  resetTo: (hash, subject) => commitPanel.resetTo(hash, subject),
  newBranch: (from) => commitPanel.newBranch(from),
  toggleMax: () => {
    layout.terminalMax = !layout.terminalMax;
    applyLayout();
    saveLayout();
  },
  close: () => toggleGitPanel(),
});

function applyLayout() {
  $('sidebar').style.width = `${layout.sidebar}px`;
  const center = $('center');
  center.classList.toggle('term-hidden', !layout.terminalVisible);
  center.classList.toggle('term-max', layout.terminalVisible && layout.terminalMax);
  center.classList.toggle('tool-git', layout.bottomTool === 'git');
  $('btn-term-toggle').classList.toggle('on', layout.terminalVisible && layout.bottomTool === 'terminal');
  $('btn-git-toggle').classList.toggle('on', layout.terminalVisible && layout.bottomTool === 'git');
  $('terminal-panel').style.height = `${layout.terminal}px`;
  $('git-panel').style.height = `${layout.terminal}px`;
  gitLog.setMaxIcon(layout.terminalMax);
  gitLog.setVisible(layout.terminalVisible && layout.bottomTool === 'git');
  $('btn-max-term').innerHTML = `<i class="codicon codicon-chevron-${layout.terminalMax ? 'down' : 'up'}"></i>`;
  requestAnimationFrame(() => {
    shells.fitActive();
    ai.fitActive();
  });
}

// ---------- Vùng chính: khung AI hoặc editor ----------

type View = 'ai' | 'editor';
let view: View = 'ai';
const viewByProject = new Map<string, View>();

/** Hiển thị khung AI hoặc editor (chiếm toàn bộ vùng chính). */
function showView(v: View, focus = true) {
  if (v === 'editor' && !editor.hasTabs()) v = 'ai';
  view = v;
  const p = workspace?.active;
  if (p) viewByProject.set(p.key, v);
  const area = $('main-area');
  area.classList.toggle('view-ai', v === 'ai');
  area.classList.toggle('view-editor', v === 'editor');
  requestAnimationFrame(() => {
    if (v === 'ai') {
      ai.fitActive();
      if (focus) ai.focus();
    } else {
      editor.editor.layout();
      if (focus) editor.editor.focus();
    }
  });
}

// Thanh AI đóng vai trò 'tab AI': bấm để quay về khung AI
$('ai-header').addEventListener('click', (e) => {
  if (!(e.target as HTMLElement).closest('button')) showView('ai');
});
// Bấm tab file -> xem editor
$('tabbar').addEventListener('click', (e) => {
  if (!(e.target as HTMLElement).closest('.tab-close')) showView('editor');
});

function dragSplitter(splitter: HTMLElement, onMove: (e: PointerEvent) => void) {
  splitter.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    splitter.setPointerCapture(e.pointerId);
    document.body.classList.add(splitter.classList.contains('vertical') ? 'resizing-col' : 'resizing-row');
    const move = (ev: PointerEvent) => onMove(ev);
    const up = () => {
      splitter.removeEventListener('pointermove', move);
      splitter.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing-col', 'resizing-row');
      saveLayout();
    };
    splitter.addEventListener('pointermove', move);
    splitter.addEventListener('pointerup', up);
  });
}

dragSplitter($('split-side'), (e) => {
  const left = $('sidebar').getBoundingClientRect().left;
  layout.sidebar = Math.max(180, Math.min(e.clientX - left, window.innerWidth - 500));
  applyLayout();
});
dragSplitter($('split-term'), (e) => {
  const rect = $('center').getBoundingClientRect();
  layout.terminal = Math.max(80, Math.min(rect.bottom - e.clientY, rect.height - 80));
  layout.terminalMax = false;
  applyLayout();
});

/** Hiện / ẩn panel terminal. Ẩn chỉ có tác dụng khi panel dưới đang là terminal (không đụng tới Git Log). */
function setTerminalVisible(visible: boolean) {
  if (visible) {
    if (layout.terminalVisible && layout.bottomTool === 'terminal') return;
    layout.terminalVisible = true;
    layout.bottomTool = 'terminal';
  } else {
    if (!layout.terminalVisible || layout.bottomTool !== 'terminal') return;
    layout.terminalVisible = false;
    layout.terminalMax = false;
  }
  applyLayout();
  saveLayout();
}

/** Alt+9 / nút Git: hiện Git Log ở panel dưới (thay terminal), đang hiện thì ẩn. */
function toggleGitPanel() {
  if (layout.terminalVisible && layout.bottomTool === 'git') {
    const hadFocus = gitLog.hasFocus();
    layout.terminalVisible = false;
    layout.terminalMax = false;
    applyLayout();
    saveLayout();
    if (hadFocus) workspace.focusAi();
    return;
  }
  layout.terminalVisible = true;
  layout.bottomTool = 'git';
  applyLayout();
  saveLayout();
  gitLog.focus();
}

/** Nút terminal ở đáy thanh activity: đang hiện thì ẩn, đang ẩn thì hiện (tạo terminal nếu chưa có). */
async function toggleTerminalPanel() {
  if (layout.terminalVisible && layout.bottomTool === 'terminal') {
    const hadFocus = shells.hasFocus();
    setTerminalVisible(false);
    if (hadFocus) workspace.focusAi();
    return;
  }
  await toggleTerminal();
}

/** Ctrl+`: hiện và focus terminal; nếu đang focus terminal thì ẩn đi. */
async function toggleTerminal() {
  if (layout.terminalVisible && shells.hasFocus()) {
    setTerminalVisible(false);
    workspace.focusAi();
    return;
  }
  setTerminalVisible(true);
  const p = workspace.active;
  if (p && shells.countFor(p.key) === 0) await workspace.newTerminal(p);
  else shells.focus();
}

function setMode(mode: SidebarMode) {
  layout.mode = mode;
  saveLayout();
  $('sidebar').dataset.mode = mode;
  $('sidebar-title').textContent = { files: 'Project', agents: 'Agent Sessions', commit: 'Commit' }[mode];
  $('files-view').style.display = mode === 'files' ? '' : 'none';
  $('agents-view').style.display = mode === 'agents' ? '' : 'none';
  $('commit-view').style.display = mode === 'commit' ? '' : 'none';
  for (const b of document.querySelectorAll<HTMLElement>('#activitybar button[data-mode]')) {
    b.classList.toggle('active', b.dataset.mode === mode);
  }
  workspace.setMode(mode);
}

for (const b of document.querySelectorAll<HTMLElement>('#activitybar button[data-mode]')) {
  b.onclick = () => setMode(b.dataset.mode as SidebarMode);
}
$('btn-term-toggle').onclick = () => void toggleTerminalPanel();
$('btn-git-toggle').onclick = () => toggleGitPanel();

$('btn-new-term').onclick = () => void workspace.newTerminal();
$('btn-hide-term').onclick = () => setTerminalVisible(false);
$('btn-max-term').onclick = () => {
  layout.terminalMax = !layout.terminalMax;
  applyLayout();
  saveLayout();
};
$('btn-ai-new').onclick = () => void workspace.newAgentSession();
$('btn-ai-list').onclick = () => setMode('agents');
$('btn-ai-stop').onclick = () => void workspace.stopCurrentSession();

// ---------- Project ----------

async function pickProject() {
  const picked = await openDialog({ directory: true, multiple: false, title: 'Thêm project' });
  if (typeof picked === 'string') await workspace.add(picked);
}

$('btn-open').onclick = () => void pickProject();
$('btn-refresh').onclick = () => {
  if (workspace.mode === 'files') workspace.refreshTrees();
  else if (workspace.mode === 'commit') {
    if (workspace.active) void workspace.refreshGitNow(workspace.active);
  } else void workspace.refreshAllSessions();
};
$('btn-locate').onclick = () => void locateActiveFile();
$('btn-collapse').onclick = () => workspace.collapseAllTrees();
$('btn-new-branch').onclick = () => commitPanel.newBranch();
$('btn-update-project').onclick = () => commitPanel.updateProject();
$('status-branch').onclick = (e) => {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  commitPanel.branchMenu(r.left, r.top - 4);
};
$('btn-ignored').onclick = () => {
  workspace.setShowIgnored(!workspace.showIgnored);
  $('btn-ignored').innerHTML = `<i class="codicon codicon-${workspace.showIgnored ? 'eye' : 'eye-closed'}"></i>`;
  $('btn-ignored').classList.toggle('on', workspace.showIgnored);
};

// ---------- LSP + Problems ----------

editor.adoptModel = (uri) => lsp.adopt(uri);
lsp.init({
  openFile: (path, at) => void workspace.openPath(path, at),
  openForEdit: (path) => workspace.openForEdit(path),
  onStatusChange: updateLspStatus,
});

function updateLspStatus() {
  const p = workspace?.active;
  const el = $('status-lsp');
  if (!p) {
    el.style.display = 'none';
    return;
  }
  const { status, detail } = lsp.status(p.key);
  el.style.display = status === 'off' ? 'none' : '';
  el.dataset.status = status;
  el.querySelector('span')!.textContent = status === 'starting' ? 'TS…' : 'TS';
  el.title =
    status === 'ready'
      ? `TypeScript language server đang chạy\n${detail}\nBấm để khởi động lại`
      : status === 'error'
        ? `Lỗi: ${detail}\nBấm để thử lại`
        : 'Đang khởi động TypeScript language server…';
}
$('status-lsp').onclick = () => {
  const p = workspace.active;
  if (p) lsp.restart(p.key);
};

/** Lỗi / cảnh báo của các file đang mở trong project đang chọn. */
function currentProblems() {
  const p = workspace?.active;
  if (!p) return [];
  const open = new Set(editor.groupState(p.key).paths.map(pathKey));
  return monaco.editor
    .getModelMarkers({})
    .filter((m) => m.severity >= monaco.MarkerSeverity.Warning && m.resource.scheme === 'file' && !m.resource.query)
    .filter((m) => open.has(pathKey(m.resource.fsPath)))
    .sort((a, b) => b.severity - a.severity || a.resource.fsPath.localeCompare(b.resource.fsPath) || a.startLineNumber - b.startLineNumber);
}

let problemsTimer = 0;
function updateProblems() {
  window.clearTimeout(problemsTimer);
  problemsTimer = window.setTimeout(() => {
    const list = currentProblems();
    const errors = list.filter((m) => m.severity === monaco.MarkerSeverity.Error).length;
    const warnings = list.length - errors;
    const el = $('status-problems');
    el.style.display = list.length ? '' : 'none';
    el.querySelector('.p-err')!.textContent = String(errors);
    el.querySelector('.p-warn')!.textContent = String(warnings);
  }, 150);
}
monaco.editor.onDidChangeMarkers(updateProblems);

/** Problems (Alt+6): danh sách lỗi, chọn để nhảy tới. */
function showProblems() {
  const p = workspace.active;
  if (!p) return;
  quickPick<monaco.editor.IMarker>({
    title: `Problems — ${p.name} (các file đang mở)`,
    placeholder: 'Lọc theo nội dung hoặc tên file · Alt+K: gửi lỗi cho Claude, Alt+Shift+K: gửi tất cả',
    items: (query) => {
      const q = query.trim().toLowerCase();
      return currentProblems()
        .map((m) => ({
          name: m.message.split('\n')[0],
          namePos: [],
          detail: `${relative(p.root, m.resource.fsPath)}:${m.startLineNumber}`,
          icon: (m.severity === monaco.MarkerSeverity.Error ? ['⊗', '#f14c4c'] : ['⚠', '#cca700']) as [string, string],
          data: m,
        }))
        .filter((it) => !q || it.name.toLowerCase().includes(q) || it.detail.toLowerCase().includes(q));
    },
    // Alt+K: gửi lỗi đang chọn cho Claude, Alt+Shift+K: gửi tất cả (theo bộ lọc)
    onKey(e, item, items) {
      if (!e.altKey || e.ctrlKey || e.code !== 'KeyK' || !item) return false;
      const refs = (e.shiftKey ? items.slice(0, 50) : [item]).map(({ data: m }) => ({
        path: m.resource.fsPath,
        from: m.startLineNumber,
        note: m.message.replace(/\s*\n\s*/g, ' '),
      }));
      void workspace.sendToClaude(refs);
      return true;
    },
    onPick: (it) =>
      void workspace.openPath(it.data.resource.fsPath, {
        startLineNumber: it.data.startLineNumber,
        startColumn: it.data.startColumn,
        endLineNumber: it.data.endLineNumber,
        endColumn: it.data.endColumn,
      }),
  });
}
$('status-problems').onclick = showProblems;

// ---------- Git: tab Commit + vạch màu ở lề editor ----------

const commitPanel = new CommitPanel($('commit-view'), {
  openFile: (path) => void workspace.openPath(path),
  showDiff: (f) => void showDiff(f.path, { file: f }),
  refreshGit: async (cp) => {
    const p = workspace.projects.find((x) => x.key === cp.key);
    if (p) await workspace.refreshGitNow(p);
  },
  saveAll: () => editor.saveAll(true),
  renameFile: (path) => workspace.renameFile(path),
  deleteFiles: (paths) => workspace.deleteFiles(paths),
  async snapshot(cp) {
    if (settings.current['history.enabled']) await historySnapshot(cp.root, 'edit', settings.current['history.days']).catch(() => {});
  },
  sendToClaude: (paths) => void workspace.sendToClaude(paths.map((path) => ({ path }))),
});

/** Số file thay đổi của project đang chọn, hiện trên nút Commit ở thanh bên trái */
function updateCommitBadge() {
  const n = workspace.active?.git?.files.length ?? 0;
  const b = $('commit-badge');
  b.textContent = n > 99 ? '99+' : String(n);
  b.style.display = n ? '' : 'none';
}

/** Nội dung ở HEAD theo từng file, gắn với hash của HEAD lúc đọc */
const headCache = new Map<string, { head: string; content: string | null }>();

/**
 * Màn hình so sánh HEAD ↔ bản hiện tại. Bản hiện tại là model của tab nếu file đang mở,
 * nếu không thì đọc từ đĩa (chỉ đọc). `file`: thông tin trạng thái từ tab Commit (đổi tên, xoá, chưa theo dõi).
 */
async function showDiff(path: string, opts: { line?: number; file?: GitFile } = {}) {
  const p = workspace.projectOf(path);
  const key = pathKey(path);
  const file = opts.file ?? p?.git?.files.find((f) => pathKey(f.path) === key);
  try {
    const original =
      file?.status === 'U' ? '' : ((await gitHeadContent(file?.oldPath ?? path)) ?? '');
    let modified: monaco.editor.ITextModel | string = editor.modelFor(path) ?? '';
    if (typeof modified === 'string' && file?.status !== 'D') modified = (await readFile(path)).content;
    const top = p?.git?.top;
    const rel = top ? relative(top, path) : path;
    openDiff({
      path,
      title: file?.oldPath && top ? `${relative(top, file.oldPath)} → ${rel}` : rel,
      original,
      modified,
      line: opts.line,
      status: file ? STATUS_LABEL[file.status] : undefined,
      rightLabel: file?.status === 'D' ? 'File đã bị xoá' : undefined,
      onOpenFile: file?.status === 'D' ? undefined : () => void workspace.openPath(path, opts.line),
      onSend: file?.status === 'D' ? undefined : (from, to) => void workspace.sendToClaude([{ path, from, to }]),
    });
  } catch (e) {
    toast(`Không mở được so sánh: ${e}`, 'error');
  }
}

/** Menu chuột phải trên tab file */
function showTabMenu(path: string, x: number, y: number) {
  const p = workspace.active;
  const rel = p ? relative(p.root, path) : path;
  const inProject = !!p && rel !== path;
  const items: MenuItem[] = [
    // Ctrl+F4 đóng tab đang xem nên chỉ nhắc phím ở đúng tab đó
    { label: 'Đóng', hint: path === editor.activePath ? 'Ctrl+F4' : undefined, action: () => void editor.closeScope(path, 'this') },
  ];
  const addClose = (label: string, scope: CloseScope) => {
    if (editor.countIn(path, scope)) items.push({ label, action: () => void editor.closeScope(path, scope) });
  };
  addClose('Đóng các tab khác', 'others');
  addClose('Đóng các tab bên trái', 'left');
  addClose('Đóng các tab bên phải', 'right');
  if (editor.countIn(path, 'others')) addClose('Đóng tất cả', 'all');

  const copy = (text: string) => {
    void navigator.clipboard.writeText(text);
    toast('Đã sao chép đường dẫn');
  };
  items.push({ label: 'Sao chép đường dẫn', action: () => copy(path), separator: true });
  if (inProject) items.push({ label: 'Sao chép đường dẫn tương đối', action: () => copy(rel) });

  const key = pathKey(path);
  const changed = workspace.projectOf(path)?.git?.files.some((f) => pathKey(f.path) === key);
  const tools: MenuItem[] = [];
  if (inProject)
    tools.push({
      label: 'Chọn trên cây thư mục',
      hint: path === editor.activePath ? 'Alt+F1' : undefined,
      action: () => {
        setMode('files');
        void workspace.revealFile(path);
      },
    });
  if (changed) tools.push({ label: 'Xem thay đổi (diff)', action: () => void showDiff(path) });
  tools.push(explorerItem(path));
  if (p) tools.push({ label: 'Mở terminal tại thư mục này', action: () => void workspace.newTerminal(p, dirname(path)) });
  if (tools.length) tools[0].separator = true;
  items.push(...tools);

  const history = pathMenu(path, false);
  if (history.length) items.push({ ...history[0], separator: true }, ...history.slice(1));

  if (inProject)
    items.push(
      { label: 'Đổi tên…', action: () => void workspace.renameFile(path), separator: true },
      { label: 'Xoá', action: () => void workspace.deleteFile(path) },
    );
  showMenu(x, y, items);
}

const gutter = new GitGutter(editor.editor, {
  showDiff: (path, line) => void showDiff(path, { line }),
  async baseFor(path) {
    const p = workspace.projectOf(path);
    const git = p?.git;
    if (!git?.head) return undefined;
    const key = pathKey(path);
    const status = git.files.find((f) => pathKey(f.path) === key)?.status;
    if (status === 'U') return undefined;
    let cached = headCache.get(key);
    if (!cached || cached.head !== git.head) {
      cached = { head: git.head, content: await gitHeadContent(path) };
      headCache.set(key, cached);
    }
    if (cached.content !== null) return cached.content;
    // Không có ở HEAD: file mới đã git add thì tô xanh cả file, còn lại (bị ignore, ngoài repo) thì không tô
    return status === 'A' ? null : undefined;
  },
});

// ---------- Blame, định dạng, menu chuột phải của editor ----------

let blameHead: string | null | undefined;
const blame = new BlameView(
  editor.editor,
  () => (editor.activePath && editor.modelFor(editor.activePath) ? editor.activePath : null),
  (hash) => {
    if (!(layout.terminalVisible && layout.bottomTool === 'git')) toggleGitPanel();
    void gitLog.reveal(hash);
  },
);

/** Prettier của project nếu có dùng, không thì formatter của ngôn ngữ / LSP. */
async function formatEditor() {
  const model = editor.editor.getModel();
  if (!model || (await tools.format(editor.editor, model))) return;
  const action = editor.editor.getAction('editor.action.formatDocument');
  if (action?.isSupported()) await action.run();
}

{
  const { KeyMod: M, KeyCode: K } = monaco;
  const add = (id: string, label: string, order: number, run: () => unknown, keybindings?: number[]) =>
    editor.editor.addAction({ id, label, keybindings, contextMenuGroupId: '8_ge', contextMenuOrder: order, run: () => void run() });
  const withFile = (f: (p: Project, path: string) => void) => () => {
    const path = editor.activePath;
    const p = path && workspace.projectOf(path);
    if (p) f(p, path);
  };
  add('ge.sendToClaude', 'Gửi cho Claude', 1, sendSelection, [M.Alt | K.KeyK]);
  add('ge.gitHistory', 'Lịch sử Git của file', 2, withFile((p, path) => openGitFileHistory(p.root, path, historyHooks)));
  add('ge.localHistory', 'Local History', 3, withFile((p, path) => void openLocalHistory(p.root, path, historyHooks)));
  add('ge.blame', 'Bật / tắt Git Blame', 4, () => blame.toggle());
  add('ge.format', 'Định dạng file', 5, formatEditor, [M.CtrlCmd | M.Alt | K.KeyL]);
  add('ge.eslintFix', 'ESLint: sửa mọi lỗi tự sửa được', 6, () => tools.fixAll(editor.editor));
  add('ge.showInExplorer', 'Mở trong File Explorer', 7, () => editor.activePath && openInExplorer(editor.activePath));
  monaco.editor.registerCommand('ge.eslint.fixAll', () => void tools.fixAll(editor.editor));
}

// ---------- Cài đặt (settings.json) ----------

settings.onChange((s) => {
  document.documentElement.dataset.theme = s.theme;
  monaco.editor.setTheme(editorTheme(s.theme));
  editor.editor.updateOptions({
    fontFamily: s['editor.fontFamily'],
    fontSize: s['editor.fontSize'],
    lineHeight: s['editor.lineHeight'],
    minimap: { enabled: s['editor.minimap'] },
    wordWrap: s['editor.wordWrap'],
    tabSize: s['editor.tabSize'],
    insertSpaces: s['editor.insertSpaces'],
  });
  const delay = Number(s['editor.autoSaveDelay']);
  editor.autoSaveDelay = Number.isFinite(delay) && delay > 0 ? Math.max(200, delay) : 0;
  for (const m of monaco.editor.getModels()) {
    tools.schedule(m);
    m.updateOptions({ tabSize: s['editor.tabSize'], insertSpaces: s['editor.insertSpaces'] });
  }
});

// Format on save: chỉ với file đang hiển thị (dùng formatter của ngôn ngữ / LSP)
editor.beforeSave = async (model, shown) => {
  if (!shown || !settings.current['editor.formatOnSave'] || settings.isSettingsFile(model.uri.fsPath)) return;
  await formatEditor();
};
// settings.json không tự động lưu: lưu là áp dụng ngay, lưu lúc đang gõ dở sẽ báo lỗi JSON
editor.autoSaveExclude = (path) => settings.isSettingsFile(path);
// Lưu settings.json trong app = áp dụng ngay
editor.afterSave = (path) => {
  if (settings.isSettingsFile(path)) void settings.reload();
  if (path === editor.activePath) blame.refresh();
};
monaco.editor.onDidCreateModel((m) => m.onDidChangeContent(() => tools.schedule(m)));

function openSettings() {
  if (settings.path) void workspace.openPath(settings.path);
}

/** Ctrl+Shift+F / Ctrl+Shift+R: tìm / thay thế trong project; chữ đang chọn (1 dòng) làm nội dung tìm. */
function findInFiles(replace: boolean) {
  if (!workspace.active) {
    toast('Chưa chọn project');
    return;
  }
  let initial: string | undefined;
  if (view === 'editor' && editor.editor.hasTextFocus()) {
    const sel = editor.editor.getSelection();
    const text = sel && !sel.isEmpty() ? editor.editor.getModel()?.getValueInRange(sel) : undefined;
    if (text && !text.includes('\n') && text.length < 200) initial = text;
  }
  openFindInFiles(
    {
      project: () => workspace.active,
      openAt: (path, range) =>
        void workspace.openPath(path, range).then(() => {
          if (editor.activePath && pathKey(editor.activePath) === pathKey(path)) editor.editor.setSelection(range);
        }),
      modelFor: (path) => editor.modelFor(path),
      savePath: (path) => editor.savePath(path),
    },
    replace,
    initial,
  );
}

// ---------- Phím tắt toàn cục (theo keymap WebStorm) ----------
// Phím tắt trong editor (Ctrl+W mở rộng lựa chọn, Ctrl+D, Ctrl+Y, ...) nằm trong keymap.ts.

/** Alt+1: focus cây thư mục; nhấn lại khi đang ở cây thì quay về vùng chính. */
function toggleProjectView(mode: SidebarMode) {
  const sidebar = $('sidebar');
  if (layout.mode === mode && sidebar.contains(document.activeElement)) {
    showView(view);
    return;
  }
  setMode(mode);
  if (mode === 'commit') {
    commitPanel.focusList();
    return;
  }
  const target = mode === 'files' ? $('files-view') : $('agents-view');
  target.focus();
  if (mode === 'files') void workspace.revealActiveFile();
}

/** Nút "Chọn file đang mở" / Alt+F1: chuyển sang cây thư mục, mở các thư mục cha và chọn file. */
async function locateActiveFile() {
  const path = editor.activePath;
  if (!path) {
    toast('Chưa có file nào đang mở');
    return;
  }
  if (layout.mode !== 'files') setMode('files');
  $('files-view').focus({ preventScroll: true });
  if (await workspace.revealFile(path)) return;
  toast(
    workspace.projectOf(path) === workspace.active
      ? `Không thấy ${basename(path)} trên cây (có thể đang ẩn do .gitignore)`
      : `${basename(path)} nằm ngoài project đang chọn`,
  );
}

// Shift hai lần liên tiếp = Search Everywhere (ở đây: Go to File)
let lastShift = 0;
window.addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'Shift') {
      lastShift = 0;
      return;
    }
    if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
    const now = Date.now();
    if (now - lastShift < 400) {
      lastShift = 0;
      void workspace.goToFile();
    } else lastShift = now;
  },
  true,
);

window.addEventListener(
  'keydown',
  (e) => {
    if (e.metaKey) return;
    const key = e.key.toLowerCase();
    const ctrl = e.ctrlKey && !e.altKey;
    const alt = e.altKey && !e.ctrlKey;
    const plain = !e.ctrlKey && !e.altKey;
    const inTerminal = shells.hasFocus() || ai.hasFocus();
    const inEditor = editor.editor.hasTextFocus();
    // Đang gõ trong ô nhập (hộp thoại, Go to File, find widget...)
    const inInput = !inEditor && (e.target as HTMLElement).matches?.('input, textarea') && !inTerminal;
    let handled = true;

    // --- Phím dùng được ở mọi nơi (kể cả terminal / Claude Code) ---
    if (alt && !e.shiftKey && e.key === 'F12') void toggleTerminal();
    else if (alt && !e.shiftKey && e.code === 'Digit1') toggleProjectView('files');
    else if (alt && !e.shiftKey && e.code === 'Digit2') toggleProjectView('agents');
    else if (alt && !e.shiftKey && e.code === 'Digit0') toggleProjectView('commit');
    else if (alt && !e.shiftKey && e.code === 'Digit9') toggleGitPanel(); // WebStorm: Git
    else if (plain && e.shiftKey && e.key === 'Escape' && gitLog.hasFocus()) toggleGitPanel();
    else if (alt && !e.shiftKey && e.code === 'Digit3') showTurns();
    else if (alt && e.shiftKey && e.key === 'F10') void scripts.pick();
    else if (ctrl && !e.shiftKey && e.key === 'F2') void scripts.stop(); // WebStorm: Stop
    else if (e.ctrlKey && e.altKey && e.shiftKey && key === 'n') findSymbol();
    else if (ctrl && !e.shiftKey && e.code === 'Digit1') workspace.focusAi();
    else if (ctrl && !e.shiftKey && e.code === 'Digit2') showView('editor');
    else if (ctrl && e.code === 'Backquote') void (e.shiftKey ? workspace.newTerminal() : toggleTerminal());
    else if (ctrl && e.shiftKey && key === 'n') void workspace.goToFile();
    else if (alt && !e.shiftKey && e.code === 'Digit6') showProblems();
    else if (ctrl && e.shiftKey && key === 't' && shells.hasFocus()) void workspace.newTerminal();
    else if (plain && e.shiftKey && e.key === 'Escape' && shells.hasFocus()) {
      // Shift+Esc: ẩn cửa sổ công cụ đang focus (terminal)
      setTerminalVisible(false);
      showView(view);
    } else if (e.ctrlKey && e.altKey && !e.shiftKey && key === 's') openSettings();
    else if (e.ctrlKey && e.altKey && !e.shiftKey && key === 'k' && !inTerminal) commitPanel.commitAndPush();
    else if (inTerminal || inInput) handled = false; // còn lại để cho shell / Claude Code / ô nhập
    else if (alt && !e.shiftKey && e.code === 'KeyK' && !isDiffOpen()) sendSelection();
    else if (plain && e.shiftKey && e.key === 'F10' && !$('sidebar').contains(document.activeElement)) void scripts.runLast(); // WebStorm: Run
    else if (ctrl && e.shiftKey && key === 'v' && view === 'editor' && preview.toggle()) {
      // đã bật / tắt xem trước Markdown
    } else if (ctrl && !e.shiftKey && key === 'f' && $('agents-view').contains(document.activeElement)) findSessions();
    else if (ctrl && e.shiftKey && (key === 'f' || key === 'r')) findInFiles(key === 'r');
    else if (ctrl && !e.shiftKey && key === 'k') {
      // WebStorm: Ctrl+K = Commit, Ctrl+Shift+K = Push
      setMode('commit');
      commitPanel.focusMessage();
    } else if (ctrl && e.shiftKey && key === 'k') commitPanel.openPush();
    else if (ctrl && !e.shiftKey && key === 't') commitPanel.updateProject(); // WebStorm: Update Project
    // --- Phím ngoài terminal ---
    else if (ctrl && !e.shiftKey && key === 'e') workspace.recentFiles();
    else if (ctrl && key === 's') void editor.saveAll(true); // WebStorm: Ctrl+S = Save All
    else if (ctrl && e.key === 'F4') {
      if (view === 'editor') void editor.closeActive();
    } else if (ctrl && e.key === 'Tab') editor.cycle(e.shiftKey ? -1 : 1);
    else if (alt && !e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && view === 'editor')
      editor.cycle(e.key === 'ArrowLeft' ? -1 : 1);
    else if (alt && !e.shiftKey && e.key === 'F1') void locateActiveFile();
    else if (plain && !e.shiftKey && e.key === 'Escape' && $('sidebar').contains(document.activeElement)) {
      showView(view); // Esc trên sidebar: quay về vùng chính
    } else if (!inEditor && ctrl && (key === 'p' || key === 'r' || key === 'f' || key === 'w')) {
      // Ngoài editor: chặn in trang / tải lại / tìm của WebView
    } else if (!inEditor && plain && e.key === 'F5') {
      // chặn tải lại WebView
    } else handled = false;

    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  },
  true,
);

// Chặn menu chuột phải mặc định của WebView (trừ trong editor / terminal)
window.addEventListener('contextmenu', (e) => {
  const t = e.target as HTMLElement;
  if (!t.closest('#editor') && !t.closest('#term-body') && !t.closest('#ai-body')) e.preventDefault();
});

// ---------- Đóng cửa sổ khi còn file chưa lưu ----------

type QuitChoice = 'save' | 'discard' | 'cancel';

// Lưu vị trí con trỏ / tab / terminal khi rời cửa sổ hoặc đóng app
window.addEventListener('blur', () => {
  workspace.save();
  editor.flushAutoSave();
});
window.addEventListener('beforeunload', () => workspace.save());

void getCurrentWindow().onCloseRequested(async (event) => {
  workspace.save();
  if (editor.dirtyCount()) {
    // Tự động lưu: lưu luôn những file được phép rồi mới hỏi về phần còn lại
    event.preventDefault();
    await editor.saveAllAuto();
    if (!editor.dirtyCount()) {
      await getCurrentWindow().destroy();
      return;
    }
  }
  const dirty = editor.dirtyCount();
  if (!dirty) return;
  event.preventDefault();
  const choice = await choose<QuitChoice>(
    'Còn file chưa lưu',
    `Có ${dirty} file chưa lưu (trong tất cả project). Lưu trước khi thoát?`,
    [
      { label: 'Lưu tất cả và thoát', value: 'save', primary: true },
      { label: 'Thoát không lưu', value: 'discard' },
      { label: 'Huỷ', value: 'cancel' },
    ],
    'cancel',
  );
  if (choice === 'cancel') return;
  if (choice === 'save') {
    await editor.saveAll(true);
    if (editor.dirtyCount()) {
      toast('Có file không lưu được, chưa thoát', 'error');
      return;
    }
  }
  await getCurrentWindow().destroy();
});

// ---------- Widget project / nhánh trên thanh tiêu đề (kiểu WebStorm) ----------
function renderTitleProject(p: Project | null) {
  $('tb-project-name').textContent = p ? p.name : 'Bún Editor';
  const av = $('tb-avatar');
  const words = (p?.name ?? 'Bún').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  av.textContent = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? 'B').slice(0, 2)).toUpperCase();
  // Màu ô chữ cái theo tên project, như WebStorm
  let h = 0;
  for (const c of p?.name ?? '') h = (h * 31 + c.charCodeAt(0)) >>> 0;
  av.style.setProperty('--av1', `hsl(${h % 360} 55% 48%)`);
  av.style.setProperty('--av2', `hsl(${(h + 50) % 360} 55% 40%)`);
}
/** Số commit chậm (↓) / chưa push (↑) cạnh tên nhánh trên thanh tiêu đề */
function updateTitleTrack() {
  const g = workspace.active?.git;
  $('tb-branch-track').textContent = g ? [g.behind ? `↓${g.behind}` : '', g.ahead ? `↑${g.ahead}` : ''].filter(Boolean).join(' ') : '';
}
$('tb-project').onclick = () => {
  const r = $('tb-project').getBoundingClientRect();
  const items: MenuItem[] = workspace.projects.map((p) => ({
    label: (p === workspace.active ? '✓ ' : '\u2003') + p.name,
    hint: p.root,
    action: () => void workspace.activate(p),
  }));
  items.push({ label: 'Thêm project…', hint: 'Ctrl+O', action: () => void pickProject(), separator: true });
  showMenu(r.left, r.bottom + 4, items);
};
$('tb-branch').onclick = () => {
  const r = $('tb-branch').getBoundingClientRect();
  commitPanel.branchMenu(r.left, r.bottom + 4);
};

// ---------- Thanh tiêu đề tự vẽ (cửa sổ không viền) ----------
{
  const win = getCurrentWindow();
  const bar = $('titlebar');
  bar.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    if (e.detail === 2) void win.toggleMaximize();
    else void win.startDragging();
  });
  $('tb-min').addEventListener('click', () => void win.minimize());
  $('tb-max').addEventListener('click', () => void win.toggleMaximize());
  $('tb-close').addEventListener('click', () => void win.close());
  const syncMax = async () => {
    const max = await win.isMaximized();
    document.body.classList.toggle('win-max', max);
    $('tb-max').title = max ? 'Khôi phục' : 'Phóng to';
    $('tb-max').innerHTML = `<i class="codicon codicon-chrome-${max ? 'restore' : 'maximize'}"></i>`;
  };
  void win.onResized(() => void syncMax());
  void syncMax();
}

// ---------- Khởi động ----------

installWebStormKeymap(editor.editor);
applyLayout();
showView('ai', false);
setMode(layout.mode);
renderAiPlaceholder(null);
// Dọn shell / watcher còn sót lại nếu trang được tải lại
await Promise.all([
  ptyKillAll().catch(() => {}),
  unwatchAll().catch(() => {}),
  nodeStopAll().catch(() => {}),
  invoke('lsp_stop_all').catch(() => {}),
]);
await settings.load();
await workspace.load();

// Chỉ khi dev: cho script kiểm thử truy cập trạng thái
if (import.meta.env.DEV) Object.assign(window, { __ge: { workspace, editor, monaco, lsp } });
