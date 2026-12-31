// Cây thư mục: lazy-load, tự làm mới theo sự kiện file, điều hướng bàn phím,
// kéo thả để di chuyển, tô màu theo trạng thái Git.
import { DirEntry, FsBatch, GitStatus, readDir } from './api';
import { dirname, pathKey } from './path';
import { el, toast } from './ui';

export interface TreeEntry {
  path: string;
  isDir: boolean;
}

export interface TreeEvents {
  onOpenFile(path: string): void;
  onContextMenu(entry: TreeEntry | null, x: number, y: number): void;
  /** Kéo thả `from` vào thư mục `toDir` */
  onMove(from: string, toDir: string): void;
}

const FILE_BADGES: Record<string, [string, string]> = {
  ts: ['TS', '#3178c6'], mts: ['TS', '#3178c6'], cts: ['TS', '#3178c6'],
  tsx: ['TSX', '#4fc1ff'], jsx: ['JSX', '#4fc1ff'],
  js: ['JS', '#cbcb41'], mjs: ['JS', '#cbcb41'], cjs: ['JS', '#cbcb41'],
  json: ['{}', '#cbcb41'], html: ['<>', '#e37933'], css: ['#', '#519aba'], scss: ['#', '#f55385'],
  md: ['M↓', '#519aba'], yml: ['YML', '#a074c4'], yaml: ['YML', '#a074c4'],
  svg: ['SVG', '#ffb13b'], png: ['IMG', '#a074c4'], jpg: ['IMG', '#a074c4'], ico: ['IMG', '#a074c4'],
  sql: ['SQL', '#e37933'], prisma: ['◭', '#5a67d8'], lock: ['🔒', '#888'],
};

export function badgeFor(name: string): [string, string] {
  const lower = name.toLowerCase();
  if (lower === '.env' || lower.startsWith('.env.')) return ['ENV', '#e5c07b'];
  if (lower.startsWith('.git')) return ['GIT', '#f14c28'];
  if (lower === 'dockerfile') return ['🐳', '#2496ed'];
  const ext = lower.slice(lower.lastIndexOf('.') + 1);
  return FILE_BADGES[ext] ?? ['·', '#888'];
}

const DRAG_TYPE = 'application/x-ge-path';

interface RowInfo {
  entry: DirEntry;
  row: HTMLElement;
  depth: number;
}

export class FileTree {
  root: string | null = null;
  showIgnored = false;
  private expanded = new Set<string>();
  /** Thư mục đã tải: key -> phần tử chứa các con */
  private loaded = new Map<string, HTMLElement>();
  private rows = new Map<string, RowInfo>();
  private generation = new Map<string, number>();
  private activeKey: string | null = null;
  private selectedKey: string | null = null;
  /** Trạng thái Git: key file / thư mục -> trạng thái */
  private git = new Map<string, GitStatus>();

  constructor(
    private container: HTMLElement,
    private events: TreeEvents,
  ) {
    container.addEventListener('contextmenu', (e) => {
      if (e.target === container && this.root) {
        e.preventDefault();
        this.events.onContextMenu(null, e.clientX, e.clientY);
      }
    });
  }

  get loadedOnce() {
    return this.loaded.size > 0;
  }

  async setRoot(root: string | null) {
    this.root = root;
    this.expanded.clear();
    this.loaded.clear();
    this.rows.clear();
    this.generation.clear();
    this.container.innerHTML = '';
    if (!root) return;
    const list = el('div', 'tree-children');
    this.container.append(list);
    // Thả vào vùng trống của cây = thả vào gốc project
    this.installDrop(list, () => root);
    await this.renderChildren(root, list, 0);
  }

  private async renderChildren(dir: string, list: HTMLElement, depth: number) {
    const key = pathKey(dir);
    const gen = (this.generation.get(key) ?? 0) + 1;
    this.generation.set(key, gen);
    this.loaded.set(key, list);

    let entries: DirEntry[];
    try {
      entries = await readDir(dir, this.showIgnored);
    } catch (e) {
      if (this.generation.get(key) === gen) {
        list.innerHTML = '';
        list.append(el('div', 'tree-error', String(e)));
      }
      return;
    }
    // Có lần tải mới hơn cho thư mục này -> bỏ kết quả cũ
    if (this.generation.get(key) !== gen || this.loaded.get(key) !== list) return;

    // Xoá các hàng cũ (và đăng ký của thư mục con) trước khi dựng lại
    this.forgetDescendants(key);
    list.innerHTML = '';
    const pending: Promise<void>[] = [];
    for (const entry of entries) {
      const { row, children } = this.createRow(entry, depth);
      list.append(row);
      if (children) {
        list.append(children);
        pending.push(this.renderChildren(entry.path, children, depth + 1));
      }
    }
    await Promise.all(pending);
  }

  private forgetDescendants(key: string) {
    const prefix = key + '\\';
    for (const k of [...this.rows.keys()]) if (k.startsWith(prefix)) this.rows.delete(k);
    for (const k of [...this.loaded.keys()]) if (k.startsWith(prefix)) this.loaded.delete(k);
  }

  private createRow(entry: DirEntry, depth: number) {
    const key = pathKey(entry.path);
    const row = el('div', 'tree-row');
    row.style.paddingLeft = `${depth * 12 + 18}px`;
    row.title = entry.path;
    row.draggable = true;
    if (entry.ignored) row.classList.add('ignored');
    if (key === this.activeKey) row.classList.add('active');
    if (key === this.selectedKey) row.classList.add('selected');
    const g = this.git.get(key);
    if (g) row.dataset.git = g;

    const isOpen = entry.isDir && this.expanded.has(key);
    const twist = el('span', 'twist');
    if (entry.isDir) {
      twist.innerHTML = `<i class="codicon codicon-chevron-${isOpen ? 'down' : 'right'}"></i>`;
    }
    row.append(twist);
    if (!entry.isDir) {
      const [label, color] = badgeFor(entry.name);
      const badge = el('span', 'file-badge', label);
      badge.style.color = color;
      row.append(badge);
    }
    row.append(el('span', 'tree-name', entry.name));
    this.rows.set(key, { entry, row, depth });

    // Click: chọn (thư mục thì mở/đóng). Nhấn đúp file: mở trong editor.
    row.addEventListener('click', () => {
      this.select(key);
      if (entry.isDir) void this.toggle(key);
    });
    if (!entry.isDir) {
      row.addEventListener('dblclick', () => this.events.onOpenFile(entry.path));
    }
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      this.select(key);
      this.events.onContextMenu({ path: entry.path, isDir: entry.isDir }, e.clientX, e.clientY);
    });

    // Kéo thả: kéo file/thư mục; thả vào thư mục (hoặc vào file = thư mục chứa nó)
    row.addEventListener('dragstart', (e) => {
      e.dataTransfer!.setData(DRAG_TYPE, entry.path);
      e.dataTransfer!.setData('text/plain', entry.path);
      e.dataTransfer!.effectAllowed = 'copyMove';
    });
    this.installDrop(row, () => (entry.isDir ? entry.path : dirname(entry.path)));

    let children: HTMLElement | null = null;
    if (isOpen) children = el('div', 'tree-children');
    return { row, children };
  }

  private installDrop(target: HTMLElement, destDir: () => string) {
    target.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      target.classList.add('drop-target');
    });
    target.addEventListener('dragleave', () => target.classList.remove('drop-target'));
    target.addEventListener('drop', (e) => {
      target.classList.remove('drop-target');
      const from = e.dataTransfer?.getData(DRAG_TYPE);
      if (!from) return;
      e.preventDefault();
      e.stopPropagation();
      const to = destDir();
      const fk = pathKey(from);
      const tk = pathKey(to);
      // Không thả vào chính nó, vào thư mục con của nó, hay vào thư mục đang chứa nó
      if (tk === fk || tk.startsWith(fk + '\\') || tk === pathKey(dirname(from))) return;
      this.events.onMove(from, to);
    });
  }

  // ---------- Chọn / điều hướng ----------

  private select(key: string | null, scroll = false) {
    document.querySelector('.tree-row.selected')?.classList.remove('selected');
    this.selectedKey = key;
    const r = key ? this.rows.get(key)?.row : null;
    r?.classList.add('selected');
    if (scroll) r?.scrollIntoView({ block: 'nearest' });
  }

  /** Mục đang được chọn (null nếu không có). */
  get selected(): TreeEntry | null {
    const info = this.selectedKey ? this.rows.get(this.selectedKey) : null;
    return info ? { path: info.entry.path, isDir: info.entry.isDir } : null;
  }

  /** Các hàng đang hiển thị theo thứ tự trên màn hình. */
  private visibleKeys(): string[] {
    const order: string[] = [];
    for (const row of this.container.querySelectorAll<HTMLElement>('.tree-row')) {
      const k = pathKey(row.title);
      if (this.rows.has(k)) order.push(k);
    }
    return order;
  }

  /** Phím điều hướng kiểu IntelliJ. Trả về true nếu đã xử lý. */
  handleKey(e: KeyboardEvent): boolean {
    const keys = this.visibleKeys();
    if (!keys.length) return false;
    const cur = this.selectedKey && keys.includes(this.selectedKey) ? this.selectedKey : null;
    const idx = cur ? keys.indexOf(cur) : -1;
    const info = cur ? this.rows.get(cur)! : null;

    switch (e.key) {
      case 'ArrowDown':
        this.select(keys[Math.min(idx + 1, keys.length - 1)], true);
        return true;
      case 'ArrowUp':
        this.select(keys[Math.max(idx - 1, 0)], true);
        return true;
      case 'Home':
        this.select(keys[0], true);
        return true;
      case 'End':
        this.select(keys[keys.length - 1], true);
        return true;
      case 'ArrowRight':
        if (info?.entry.isDir) {
          if (!this.expanded.has(cur!)) void this.toggle(cur!);
          else if (keys[idx + 1]?.startsWith(cur! + '\\')) this.select(keys[idx + 1], true);
        }
        return true;
      case 'ArrowLeft':
        if (info?.entry.isDir && this.expanded.has(cur!)) void this.toggle(cur!);
        else if (info) {
          const parent = pathKey(dirname(info.entry.path));
          if (this.rows.has(parent)) this.select(parent, true);
        }
        return true;
      case 'Enter':
      case 'F4':
        if (!info) return false;
        if (info.entry.isDir) void this.toggle(cur!);
        else this.events.onOpenFile(info.entry.path);
        return true;
    }
    return false;
  }

  private async toggle(key: string) {
    const info = this.rows.get(key);
    if (!info || !info.entry.isDir) return;
    const icon = info.row.querySelector('.twist i')!;
    if (this.expanded.has(key)) {
      this.expanded.delete(key);
      icon.className = 'codicon codicon-chevron-right';
      const list = this.loaded.get(key);
      this.forgetDescendants(key);
      this.loaded.delete(key);
      list?.remove();
    } else {
      this.expanded.add(key);
      icon.className = 'codicon codicon-chevron-down';
      const list = el('div', 'tree-children');
      info.row.after(list);
      await this.renderChildren(info.entry.path, list, info.depth + 1);
    }
  }

  /** Mở các thư mục cha, chọn và cuộn tới `path` (nếu nằm trong project). Trả về false nếu cây không có mục đó. */
  async reveal(path: string): Promise<boolean> {
    if (!this.root) return false;
    const rootKey = pathKey(this.root);
    const target = pathKey(path);
    if (!target.startsWith(rootKey + '\\')) return false;
    // Các thư mục từ gốc xuống tới thư mục chứa path
    const chain: string[] = [];
    for (let d = dirname(path); pathKey(d) !== rootKey && d.length > 3; d = dirname(d)) chain.unshift(pathKey(d));
    for (const k of chain) {
      if (!this.expanded.has(k)) {
        if (!this.rows.has(k)) return false; // chưa tải (ví dụ bị gitignore ẩn)
        await this.toggle(k);
      }
    }
    const info = this.rows.get(target);
    if (!info) return false;
    this.select(target);
    // Ngoài vùng nhìn (hoặc bị tiêu đề project dính ở trên che) thì cuộn ra giữa
    const view = this.container.closest('.side-view')?.getBoundingClientRect();
    const r = info.row.getBoundingClientRect();
    if (view && (r.top < view.top + 40 || r.bottom > view.bottom)) info.row.scrollIntoView({ block: 'center' });
    return true;
  }

  /** Đánh dấu file đang mở trong editor. */
  setActive(path: string | null) {
    this.rows.get(this.activeKey ?? '')?.row.classList.remove('active');
    this.activeKey = path ? pathKey(path) : null;
    if (this.activeKey) this.rows.get(this.activeKey)?.row.classList.add('active');
  }

  /** Cập nhật trạng thái Git (đường dẫn tuyệt đối -> trạng thái); thư mục cha được tô theo. */
  setGitStatus(files: { path: string; status: GitStatus }[]) {
    const map = new Map<string, GitStatus>();
    const rootKey = this.root ? pathKey(this.root) : '';
    for (const f of files) {
      const k = pathKey(f.path);
      map.set(k, f.status);
      if (f.status === 'D') continue;
      // Tô thư mục cha (dừng ở gốc project)
      for (let d = dirname(f.path); ; d = dirname(d)) {
        const dk = pathKey(d);
        if (dk.length <= rootKey.length || map.has(dk)) break;
        map.set(dk, f.status === 'C' ? 'C' : 'M');
      }
    }
    this.git = map;
    for (const [k, info] of this.rows) {
      const g = map.get(k);
      if (g) info.row.dataset.git = g;
      else delete info.row.dataset.git;
    }
  }

  collapseAll() {
    void this.setRoot(this.root);
  }

  async refresh() {
    if (!this.root) return;
    const list = this.loaded.get(pathKey(this.root));
    if (list) await this.renderChildren(this.root, list, 0);
  }

  /** Làm mới các thư mục đang hiển thị bị ảnh hưởng bởi lô thay đổi. */
  onFsBatch(batch: FsBatch) {
    if (!this.root) return;
    if (batch.overflow) {
      void this.refresh();
      return;
    }
    const dirs = new Set<string>();
    for (const p of batch.paths) dirs.add(dirname(p));
    // Bỏ thư mục con nếu thư mục cha của nó cũng đang được tải lại
    const keys = [...dirs].map((d) => [pathKey(d), d] as const).filter(([k]) => this.loaded.has(k));
    const keySet = new Set(keys.map(([k]) => k));
    for (const [, d] of keys) {
      let covered = false;
      for (let parent = dirname(d); parent.length > 3; ) {
        if (keySet.has(pathKey(parent))) {
          covered = true;
          break;
        }
        const next = dirname(parent);
        if (next === parent) break;
        parent = next;
      }
      if (!covered) void this.reload(d).catch((e) => toast(String(e), 'error'));
    }
  }

  private async reload(dir: string) {
    const list = this.loaded.get(pathKey(dir));
    if (!list) return;
    await this.renderChildren(dir, list, this.depthOf(dir));
  }

  private depthOf(dir: string) {
    if (!this.root) return 0;
    const rel = pathKey(dir).slice(pathKey(this.root).length);
    return rel ? rel.split('\\').filter(Boolean).length : 0;
  }
}
