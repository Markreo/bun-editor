// Panel terminal: nhiều tab, mỗi tab là một PTY thật, thuộc về một project.
// Chỉ hiển thị terminal của project đang chọn; terminal của project khác vẫn chạy ngầm.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import type { ILink, ILinkProvider } from '@xterm/xterm';
import { filesExist, openUrl, ptyKill, ptyResize, ptySpawn, ptyWrite } from './api';
import { basename, pathKey } from './path';
import { settings, Settings } from './settings';
import { el, toast } from './ui';

/** Trạng thái phiên Claude (theo hook): đang chạy / chờ trả lời / xong / lỗi; idle = chưa rõ */
export type AgentState = 'idle' | 'working' | 'waiting' | 'done' | 'error';

export interface TermSession {
  project: string;
  /** Thư mục làm việc lúc mở (để mở lại khi khởi động, và giải đường dẫn tương đối trong link) */
  cwd: string;
  /** Id phiên Claude Code nếu terminal này chạy một agent session */
  agentId: string | null;
  /** Id lúc mở phiên: hook gửi kèm id này, còn agentId đổi theo khi /clear */
  hookId: string | null;
  state: AgentState;
  /** Tên script nếu terminal này chạy một script của package.json */
  run: string | null;
  search: SearchAddon;
  /** Lần cuối có output (để biết phiên đã sẵn sàng nhận chữ) */
  lastOutput: number;
  createdAt: number;
  ptyId: number | null;
  term: Terminal;
  fit: FitAddon;
  view: HTMLElement;
  tabEl: HTMLElement;
  exited: boolean;
}

export interface CreateOptions {
  command?: string;
  agentId?: string;
  title?: string;
  focus?: boolean;
  /** Chạy thẳng lệnh này (không qua shell); `run` = tên hiển thị */
  exec?: string[];
  run?: string;
}

// Màu terminal theo WebStorm (New UI Dark / Light)
const DARK = {
  background: '#1e1f22',
  foreground: '#bcbec4',
  cursor: '#ced0d6',
  selectionBackground: '#214283',
  black: '#000000', red: '#f0524f', green: '#5c962c', yellow: '#a68a0d',
  blue: '#3993d4', magenta: '#a771bf', cyan: '#00a3a3', white: '#808080',
  brightBlack: '#595959', brightRed: '#ff4050', brightGreen: '#4fc414', brightYellow: '#e5bf00',
  brightBlue: '#1fb0ff', brightMagenta: '#ed7eed', brightCyan: '#00e5e5', brightWhite: '#ffffff',
};

const LIGHT = {
  background: '#ffffff',
  foreground: '#080808',
  cursor: '#000000',
  selectionBackground: '#a6d2ff',
  black: '#000000', red: '#c91b00', green: '#00a600', yellow: '#a68a0d',
  blue: '#0225c7', magenta: '#ca30c7', cyan: '#00a5a5', white: '#808080',
  brightBlack: '#595959', brightRed: '#ff4050', brightGreen: '#2bb800', brightYellow: '#b08f00',
  brightBlue: '#1f4cff', brightMagenta: '#d22fd2', brightCyan: '#00a3a3', brightWhite: '#bfbfbf',
};

const themeFor = (s: Settings) => (s.theme === 'light' ? LIGHT : DARK);

// ---------- Link "file:dòng" trong terminal (Ctrl+click để mở) ----------

/** a/b/c.ts, D:\\x\\y.tsx, ./x.json — kèm :dòng:cột hoặc (dòng,cột) kiểu tsc */
const PATH_RE =
  /(?:[A-Za-z]:[\\/]|\.{1,2}[\\/])?(?:[\w.@\-\[\]]+[\\/])*[\w.@\-\[\]]*[\w\]]\.[A-Za-z][\w]{0,9}(?::(\d+)(?::(\d+))?|\((\d+),(\d+)\))?/g;
const URL_RE = /\b[a-z][\w+.-]*:\/\/\S+/gi;

/** Bỏ dấu câu / ngoặc đóng thừa ở cuối URL */
function trimUrl(u: string) {
  u = u.replace(/["'`<>].*$/, '').replace(/[.,;:!?]+$/, '');
  for (const [open, close] of ['()', '[]', '{}']) {
    while (u.endsWith(close) && u.split(close).length > u.split(open).length) u = u.slice(0, -1).replace(/[.,;:!?]+$/, '');
  }
  return u;
}

/** Ghép và chuẩn hoá đường dẫn (xử lý . và ..). */
function resolvePath(base: string, p: string) {
  const abs = /^[A-Za-z]:[\\/]/.test(p) ? p : base.replace(/[\\/]+$/, '') + '\\' + p;
  const out: string[] = [];
  for (const part of abs.split(/[\\/]+/)) {
    if (part === '.' || part === '') continue;
    if (part === '..') out.length > 1 && out.pop();
    else out.push(part);
  }
  return out.join('\\');
}

const existCache = new Map<string, { ok: boolean; at: number }>();

async function existing(paths: string[]): Promise<Set<string>> {
  const now = Date.now();
  const unknown = paths.filter((p) => {
    const c = existCache.get(p);
    return !c || now - c.at > 10_000;
  });
  if (unknown.length) {
    try {
      const res = await filesExist(unknown);
      unknown.forEach((p, i) => existCache.set(p, { ok: res[i], at: now }));
    } catch {
      // bỏ qua
    }
  }
  return new Set(paths.filter((p) => existCache.get(p)?.ok));
}

export interface TerminalEvents {
  /** Project không còn terminal nào */
  onEmpty(project: string): void;
  /** Ctrl+click vào đường dẫn file trong terminal */
  onOpenLink?(path: string, line?: number, column?: number): void;
  /** Có terminal được tạo / kết thúc / đóng */
  onChange(): void;
}

export class TerminalPanel {
  private sessions: TermSession[] = [];
  private activeByProject = new Map<string, TermSession>();
  private project = '';
  private placeholder: HTMLElement;

  constructor(
    private tabsEl: HTMLElement,
    private body: HTMLElement,
    private events: TerminalEvents,
  ) {
    new ResizeObserver(() => this.fitActive()).observe(body);
    settings.onChange((s) => this.applySettings(s));
    this.placeholder = el('div', 'term-placeholder');
    body.append(this.placeholder);
  }

  private get active(): TermSession | null {
    return this.activeByProject.get(this.project) ?? null;
  }

  /** Terminal đang hiển thị của một project. */
  activeFor(project: string): TermSession | null {
    return this.activeByProject.get(project) ?? null;
  }

  /** Placeholder khi project chưa có terminal; nhận nút hành động từ bên ngoài. */
  setPlaceholder(content: HTMLElement) {
    this.placeholder.replaceChildren(content);
  }

  countFor(project: string) {
    return this.sessions.filter((s) => s.project === project).length;
  }

  hasFocus() {
    return this.body.contains(document.activeElement);
  }

  focus() {
    this.active?.term.focus();
  }

  /** Áp dụng font / theme cho mọi terminal. */
  private applySettings(st: Settings) {
    for (const s of this.sessions) {
      s.term.options.fontFamily = st['terminal.fontFamily'];
      s.term.options.fontSize = st['terminal.fontSize'];
      s.term.options.theme = themeFor(st);
    }
    this.fitActive();
  }

  /** Thư mục của các terminal thường (không phải phiên agent) đang mở của project — để mở lại lần sau. */
  cwdsFor(project: string): string[] {
    return this.sessions.filter((s) => s.project === project && !s.agentId && !s.run && !s.exited).map((s) => s.cwd);
  }

  private linkProvider(s: TermSession): ILinkProvider {
    return {
      provideLinks: (y, callback) => {
        const line = s.term.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
        const urls = [...line.matchAll(URL_RE)].map((m) => [m.index, m.index + m[0].length]);
        const found: { start: number; text: string; path: string; line?: number; col?: number }[] = [];
        for (const m of line.matchAll(PATH_RE)) {
          const start = m.index;
          if (urls.some(([a, b]) => start >= a && start < b)) continue;
          const file = m[0].replace(/(?::\d+(?::\d+)?|\(\d+,\d+\))$/, '');
          // Bỏ các chuỗi giống số phiên bản / tên miền không có thư mục và không có số dòng
          if (!/[\\/]/.test(file) && !m[1] && !m[3] && !/\.(tsx?|jsx?|json|md|css|scss|html|env|ya?ml|prisma|sql)$/i.test(file)) continue;
          found.push({
            start,
            text: m[0],
            path: resolvePath(s.cwd, file),
            line: Number(m[1] ?? m[3]) || undefined,
            col: Number(m[2] ?? m[4]) || undefined,
          });
        }
        const web: ILink[] = [...line.matchAll(URL_RE)]
          .filter((m) => /^https?:/i.test(m[0]))
          .map((m) => {
            const url = trimUrl(m[0]);
            return {
              range: { start: { x: m.index + 1, y }, end: { x: m.index + url.length, y } },
              text: url,
              decorations: { underline: true, pointerCursor: true },
              activate: (e) => {
                if (e.ctrlKey) openUrl(url).catch((err) => toast(String(err), 'error'));
              },
            };
          });
        if (!found.length) return callback(web.length ? web : undefined);
        void existing(found.map((f) => f.path)).then((ok) => {
          const links: ILink[] = found
            .filter((f) => ok.has(f.path))
            .map((f) => ({
              range: { start: { x: f.start + 1, y }, end: { x: f.start + f.text.length, y } },
              text: f.text,
              decorations: { underline: true, pointerCursor: true },
              activate: (e) => {
                if (e.ctrlKey) this.events.onOpenLink?.(f.path, f.line, f.col);
              },
            }));
          callback(links.length || web.length ? [...web, ...links] : undefined);
        });
      },
    };
  }

  /** Hiển thị terminal của project khác. */
  setProject(project: string, focus = false) {
    this.project = project;
    const active = this.active;
    for (const s of this.sessions) {
      const mine = s.project === project;
      s.tabEl.style.display = mine ? '' : 'none';
      s.view.style.display = s === active ? '' : 'none';
      s.tabEl.classList.toggle('active', s === active);
    }
    this.placeholder.style.display = active ? 'none' : '';
    if (active) {
      requestAnimationFrame(() => {
        this.fitActive();
        if (focus) active.term.focus();
      });
    }
  }

  /** Id các phiên agent đang chạy (chưa kết thúc) của một project. */
  runningAgents(project?: string): Set<string> {
    return new Set(
      this.sessions
        .filter((s) => s.agentId && !s.exited && (project === undefined || s.project === project))
        .map((s) => s.agentId!),
    );
  }

  /** Phiên agent theo id lúc mở. */
  byHook(id: string) {
    return this.sessions.find((s) => s.hookId === id && !s.exited);
  }

  byAgent(project: string, id: string) {
    return this.sessions.find((s) => s.project === project && s.agentId === id && !s.exited);
  }

  /** Số phiên agent đang chờ người dùng trả lời. */
  waitingCount(project: string) {
    return this.sessions.filter((s) => s.project === project && !s.exited && s.state === 'waiting').length;
  }

  /** Có terminal còn chạy, mở ở trong thư mục này không. */
  usesDir(dir: string) {
    const k = pathKey(dir);
    return this.sessions.some((s) => !s.exited && (pathKey(s.cwd) === k || pathKey(s.cwd).startsWith(k + '\\')));
  }

  /** Terminal đang / vừa chạy script của một project. */
  runs(project: string) {
    return this.sessions.filter((s) => s.project === project && s.run);
  }

  /** Dừng script: Ctrl+C trước, chưa thoát thì kết thúc hẳn. */
  async stopRun(s: TermSession) {
    if (s.exited || s.ptyId === null) return;
    void ptyWrite(s.ptyId, '\x03');
    for (let i = 0; i < 15 && !s.exited; i++) await new Promise((r) => setTimeout(r, 100));
    if (!s.exited) await ptyKill(s.ptyId);
  }

  /** Cập nhật tên tab của terminal đang chạy phiên agent (khi Claude đặt tiêu đề cho phiên). */
  setAgentTitle(project: string, id: string, title: string) {
    for (const s of this.sessions) {
      if (s.project !== project || s.agentId !== id) continue;
      s.tabEl.querySelector('.term-tab-name')!.textContent = shorten(title);
      s.tabEl.title = title;
    }
  }

  /** Chuyển tới terminal đang chạy phiên agent `id` (nếu có). */
  activateAgent(project: string, id: string): boolean {
    const s = this.sessions.find((x) => x.project === project && x.agentId === id && !x.exited);
    if (!s) return false;
    this.activate(s);
    return true;
  }

  async create(project: string, cwd: string, opts: CreateOptions = {}) {
    const view = el('div', 'term-view');
    this.body.append(view);

    const st = settings.current;
    const term = new Terminal({
      fontFamily: st['terminal.fontFamily'],
      fontSize: st['terminal.fontSize'],
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      theme: themeFor(st),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon();
    term.loadAddon(search);

    const tabEl = el('div', 'term-tab');
    tabEl.title = opts.title ? `${opts.title}\n${cwd}` : cwd;
    tabEl.innerHTML = `<i class="codicon codicon-${opts.agentId ? 'sparkle' : opts.run ? 'play' : 'terminal'}"></i>`;
    const nameEl = el('span', 'term-tab-name', shorten(opts.title ?? (basename(cwd) || cwd)));
    tabEl.append(nameEl);
    const closeBtn = el('span', 'tab-close');
    closeBtn.innerHTML = '<i class="codicon codicon-close"></i>';
    tabEl.append(closeBtn);
    if (opts.agentId) tabEl.classList.add('agent');
    this.tabsEl.append(tabEl);

    const s: TermSession = {
      project,
      cwd,
      agentId: opts.agentId ?? null,
      hookId: opts.agentId ?? null,
      state: 'idle',
      run: opts.run ?? null,
      search,
      lastOutput: 0,
      createdAt: Date.now(),
      ptyId: null,
      term,
      fit,
      view,
      tabEl,
      exited: false,
    };
    this.sessions.push(s);
    tabEl.onclick = () => this.activate(s);
    tabEl.onauxclick = (e) => {
      if (e.button === 1) this.close(s);
    };
    closeBtn.onclick = (e) => {
      e.stopPropagation();
      this.close(s);
    };

    // Terminal của project khác (tạo ngầm) thì không hiển thị
    if (project === this.project) {
      this.activate(s, opts.focus ?? true);
    } else {
      tabEl.style.display = 'none';
      view.style.display = 'none';
      if (!this.activeByProject.has(project)) this.activeByProject.set(project, s);
    }
    // xterm cần phần tử đang hiển thị để đo kích thước; mở tạm nếu đang ẩn
    const hidden = view.style.display === 'none';
    if (hidden) view.style.cssText = 'display:block;visibility:hidden';
    term.open(view);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // Không có WebGL: dùng renderer DOM mặc định
    }
    try {
      fit.fit();
    } catch {
      // panel đang ẩn
    }
    if (hidden) view.style.cssText = 'display:none';
    this.installKeys(s);
    term.registerLinkProvider(this.linkProvider(s));

    term.onData((data) => {
      if (s.exited) {
        this.close(s);
        return;
      }
      if (s.ptyId !== null) void ptyWrite(s.ptyId, data);
    });
    term.onResize(({ cols, rows }) => {
      if (s.ptyId !== null && !s.exited) void ptyResize(s.ptyId, cols, rows);
    });
    term.onTitleChange((t) => {
      if (!t || s.agentId || s.run) return; // giữ tiêu đề phiên agent / tên script
      // Shell trên Windows đặt tiêu đề là đường dẫn exe -> chỉ hiện "pwsh"
      nameEl.textContent = shorten(/\.exe$/i.test(t) ? basename(t).replace(/\.exe$/i, '') : t);
    });

    try {
      s.ptyId = await ptySpawn(
        cwd,
        term.cols,
        term.rows,
        (ev) => {
        if (ev.type === 'data') {
          s.lastOutput = Date.now();
          term.write(ev.data);
        } else {
          s.exited = true;
          s.state = 'idle';
          tabEl.classList.add('exited');
          term.write(
            `\r\n\x1b[90m[Tiến trình đã kết thúc${ev.code !== null ? `, mã ${ev.code}` : ''}. Nhấn phím bất kỳ để đóng]\x1b[0m`,
          );
          this.events.onChange();
        }
        },
        settings.current['terminal.shell'] || undefined,
        opts.exec,
      );
      // Đồng bộ kích thước lần nữa phòng khi panel đổi cỡ trong lúc chờ
      void ptyResize(s.ptyId, term.cols, term.rows);
      if (opts.command) void ptyWrite(s.ptyId, opts.command + '\r');
    } catch (e) {
      term.write(`\x1b[31m${String(e)}\x1b[0m\r\n`);
      toast(String(e), 'error');
    }
    this.events.onChange();
    return s;
  }

  /** Phím tắt bên trong terminal. */
  private installKeys(s: TermSession) {
    s.term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
      // Ctrl+C khi có vùng chọn -> copy (không gửi ^C)
      if (ctrl && !e.shiftKey && e.key === 'c' && s.term.hasSelection()) {
        void navigator.clipboard.writeText(s.term.getSelection());
        s.term.clearSelection();
        return false;
      }
      if (ctrl && e.shiftKey && e.key.toLowerCase() === 'c') {
        if (s.term.hasSelection()) void navigator.clipboard.writeText(s.term.getSelection());
        return false;
      }
      // Tìm trong terminal: Ctrl+F; ở khung AI là Ctrl+Shift+F (Ctrl+F để cho Claude Code)
      if (ctrl && e.key.toLowerCase() === 'f' && e.shiftKey === !!s.agentId) {
        e.preventDefault();
        this.openFind(s);
        return false;
      }
      // Ctrl+V / Ctrl+Shift+V -> để trình duyệt phát sự kiện paste cho xterm xử lý
      if (ctrl && e.key.toLowerCase() === 'v') return false;
      // Shift+Enter -> xuống dòng trong Claude Code (gửi ESC + CR như Alt+Enter)
      if (e.key === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey) {
        if (s.ptyId !== null && !s.exited) void ptyWrite(s.ptyId, '\x1b\r');
        e.preventDefault();
        return false;
      }
      return true;
    });
  }

  // ---------- Tìm trong terminal ----------

  private find: { close(): void } | null = null;

  private openFind(s: TermSession) {
    this.find?.close();
    const bar = el('div', 'term-find');
    const input = el('input');
    input.placeholder = 'Tìm trong terminal';
    input.spellcheck = false;
    input.value = s.term.hasSelection() ? s.term.getSelection().split('\n')[0].trim() : '';
    const count = el('span', 'term-find-count');
    const color = settings.current.theme === 'light' ? ['#ffe08a', '#f5a623'] : ['#5a4a1a', '#a8741a'];
    const opts = {
      decorations: {
        matchBackground: color[0],
        matchOverviewRuler: color[0],
        activeMatchBackground: color[1],
        activeMatchColorOverviewRuler: color[1],
      },
    };
    const go = (next: boolean, incremental = false) => {
      if (!input.value) {
        s.search.clearDecorations();
        count.textContent = '';
      } else if (next) s.search.findNext(input.value, { ...opts, incremental });
      else s.search.findPrevious(input.value, opts);
    };
    const sub = s.search.onDidChangeResults(({ resultIndex, resultCount }) => {
      count.textContent = !input.value ? '' : resultCount ? `${resultIndex >= 0 ? resultIndex + 1 : '?'}/${resultCount}` : 'Không thấy';
    });
    const btn = (icon: string, title: string, run: () => void) => {
      const b = el('button');
      b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
      b.title = title;
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = run;
      return b;
    };
    const close = () => {
      this.find = null;
      sub.dispose();
      bar.remove();
      if (this.sessions.includes(s)) {
        s.search.clearDecorations();
        s.term.focus();
      }
    };
    input.oninput = () => go(true, true);
    input.onkeydown = (e) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'Enter' || e.key === 'F3') go(e.key === 'Enter' ? e.shiftKey : !e.shiftKey);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    bar.append(
      input,
      count,
      btn('arrow-up', 'Kết quả phía trên (Enter)', () => go(false)),
      btn('arrow-down', 'Kết quả phía dưới (Shift+Enter)', () => go(true)),
      btn('close', 'Đóng (Esc)', close),
    );
    s.view.append(bar);
    this.find = { close };
    input.focus();
    input.select();
    if (input.value) go(false);
  }

  /**
   * Dán chữ vào phiên agent. Phiên vừa mở thì chờ Claude Code sẵn sàng nhận (bật bracketed paste và hết vẽ màn hình);
   * trả về false nếu chờ quá lâu.
   */
  async paste(s: TermSession, text: string): Promise<boolean> {
    const start = Date.now();
    const ready = () => s.term.modes.bracketedPasteMode && Date.now() - s.lastOutput > 500;
    // Thư mục mới: Claude hỏi có tin cậy không trước khi có ô nhập — chờ người dùng trả lời
    const asking = () => {
      const b = s.term.buffer.active;
      let text = '';
      for (let i = 0; i < s.term.rows; i++) text += b.getLine(b.baseY + i)?.translateToString(true) ?? '';
      return /trust this folder/i.test(text) && /enter to confirm/i.test(text);
    };
    const fresh = Date.now() - s.createdAt < 30_000 || asking();
    while (!s.term.modes.bracketedPasteMode || asking()) {
      if (s.exited || Date.now() - start > (asking() ? 180_000 : 25_000)) return false;
      await new Promise((r) => setTimeout(r, 150));
      // Hộp hỏi vừa đóng / vừa bật: chờ vẽ xong để không dán nhầm chỗ
      while (fresh && !s.exited && !ready() && s.term.modes.bracketedPasteMode && Date.now() - start < 180_000) await new Promise((r) => setTimeout(r, 100));
    }
    // Vừa bật xong: chờ màn hình lặng (tối đa 5 s nữa); phiên đang làm việc thì vẽ liên tục nên không chờ
    const from = Date.now();
    while (fresh && !ready() && Date.now() - from < 5000) await new Promise((r) => setTimeout(r, 100));
    if (s.exited) return false;
    s.term.paste(text);
    s.term.focus();
    return true;
  }

  activate(s: TermSession, focus = true) {
    this.activeByProject.set(s.project, s);
    if (s.project !== this.project) return;
    for (const x of this.sessions) {
      if (x.project !== this.project) continue;
      const on = x === s;
      x.view.style.display = on ? '' : 'none';
      x.tabEl.classList.toggle('active', on);
    }
    this.placeholder.style.display = 'none';
    requestAnimationFrame(() => {
      this.fitActive();
      if (focus) s.term.focus();
    });
  }

  close(s: TermSession) {
    const idx = this.sessions.indexOf(s);
    if (idx < 0) return;
    if (s.view.querySelector('.term-find')) this.find?.close();
    this.sessions.splice(idx, 1);
    if (s.ptyId !== null && !s.exited) void ptyKill(s.ptyId);
    s.term.dispose();
    s.view.remove();
    s.tabEl.remove();
    if (this.activeByProject.get(s.project) === s) {
      this.activeByProject.delete(s.project);
      const same = this.sessions.filter((x) => x.project === s.project);
      // Ưu tiên tab nằm ngay sau tab vừa đóng
      const next = this.sessions.slice(idx).find((x) => x.project === s.project) ?? same[same.length - 1];
      if (next) this.activate(next);
      else {
        if (s.project === this.project) this.placeholder.style.display = '';
        this.events.onEmpty(s.project);
      }
    }
    this.events.onChange();
  }

  /** Đóng mọi terminal của một project (khi đóng project). */
  closeProject(project: string) {
    for (const s of this.sessions.filter((x) => x.project === project)) this.close(s);
  }

  fitActive() {
    const s = this.active;
    if (!s || this.body.clientWidth < 20 || this.body.clientHeight < 20) return;
    try {
      s.fit.fit();
    } catch {
      // terminal chưa sẵn sàng
    }
  }
}

function shorten(t: string, max = 32) {
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}
