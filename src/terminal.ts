// Panel terminal: nhiều tab, mỗi tab là một PTY thật, thuộc về một project.
// Chỉ hiển thị terminal của project đang chọn; terminal của project khác vẫn chạy ngầm.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import type { ILink, ILinkProvider } from '@xterm/xterm';
import { filesExist, ptyKill, ptyResize, ptySpawn, ptyWrite } from './api';
import { basename } from './path';
import { settings, Settings } from './settings';
import { el, toast } from './ui';

export interface TermSession {
  project: string;
  /** Thư mục làm việc lúc mở (để mở lại khi khởi động, và giải đường dẫn tương đối trong link) */
  cwd: string;
  /** Id phiên Claude Code nếu terminal này chạy một agent session */
  agentId: string | null;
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
    return this.sessions.filter((s) => s.project === project && !s.agentId && !s.exited).map((s) => s.cwd);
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
        if (!found.length) return callback(undefined);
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
          callback(links.length ? links : undefined);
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

    const tabEl = el('div', 'term-tab');
    tabEl.title = opts.title ? `${opts.title}\n${cwd}` : cwd;
    tabEl.innerHTML = `<i class="codicon codicon-${opts.agentId ? 'sparkle' : 'terminal'}"></i>`;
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
      if (!t || s.agentId) return; // giữ tiêu đề phiên agent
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
          term.write(ev.data);
        } else {
          s.exited = true;
          tabEl.classList.add('exited');
          term.write(
            `\r\n\x1b[90m[Tiến trình đã kết thúc${ev.code !== null ? `, mã ${ev.code}` : ''}. Nhấn phím bất kỳ để đóng]\x1b[0m`,
          );
          this.events.onChange();
        }
        },
        settings.current['terminal.shell'] || undefined,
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
