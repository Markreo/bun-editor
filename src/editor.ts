// Quản lý editor Monaco và các tab file. Mỗi project có một nhóm tab riêng;
// chỉ nhóm của project đang chọn được hiển thị.
import { readFile, writeFile } from './api';
import { languageFor, monaco } from './monaco';
import { basename, pathKey } from './path';
import { isImage } from './preview';
import { choose, el, toast } from './ui';

interface Tab {
  path: string;
  key: string;
  model: monaco.editor.ITextModel;
  viewState: monaco.editor.ICodeEditorViewState | null;
  /** alternativeVersionId lúc lưu gần nhất (để biết còn thay đổi chưa lưu) */
  savedVersion: number;
  bom: boolean;
  tabEl: HTMLElement;
  /** Tab ảnh: không có nội dung chữ, khung xem trước lo hiển thị */
  image: boolean;
  /** Nội dung trên đĩa lần cuối ta biết (để nhận ra thay đổi thật từ bên ngoài) */
  diskContent: string;
  /** Đang hỏi người dùng về xung đột với bản trên đĩa */
  conflictOpen?: boolean;
}

interface Group {
  tabs: Tab[];
  active: Tab | null;
}

export interface GroupState {
  paths: string[];
  active: string | null;
  /** Vị trí con trỏ / cuộn của từng tab */
  views?: Record<string, monaco.editor.ICodeEditorViewState>;
}

export interface EditorEvents {
  onActiveChange(path: string | null): void;
  onStatus(text: string): void;
  /** Danh sách tab / trạng thái chưa lưu của một nhóm thay đổi */
  onTabsChange(groupKey: string): void;
  /** Tab đang hiển thị đổi (null = không còn tab) */
  onShow(path: string | null, model: monaco.editor.ITextModel | null): void;
  /** Chuột phải vào tab */
  onTabMenu(path: string, x: number, y: number): void;
}

/** Nhóm tab cần đóng, tính theo tab được chọn */
export type CloseScope = 'this' | 'others' | 'left' | 'right' | 'all';

type CloseChoice = 'save' | 'discard' | 'cancel';

export class EditorManager {
  readonly editor: monaco.editor.IStandaloneCodeEditor;
  private groups = new Map<string, Group>();
  private groupKey = '';

  constructor(
    private host: HTMLElement,
    private tabBar: HTMLElement,
    private events: EditorEvents,
  ) {
    this.editor = monaco.editor.create(host, {
      model: null,
      theme: 'ws-dark',
      automaticLayout: true,
      fontFamily: "'Cascadia Code', 'Cascadia Mono', Consolas, 'Courier New', monospace",
      fontSize: 14,
      fontLigatures: true,
      minimap: { enabled: true },
      smoothScrolling: true,
      mouseWheelZoom: true,
      renderWhitespace: 'selection',
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: false, bracketPairsHorizontal: false, indentation: true },
      stickyScroll: { enabled: true },
      scrollBeyondLastLine: false,
      fixedOverflowWidgets: true,
      // Menu chuột phải trong shadow DOM gắn vào body không nhận biến màu theme (--vscode-menu-*) → nền trong suốt
      useShadowDOM: false,
    });

    this.editor.onDidChangeCursorPosition(() => this.updateStatus());
    // Rời editor (sang terminal, cây file, tab khác…): lưu ngay, không chờ hết hạn
    this.editor.onDidBlurEditorWidget(() => this.flushAutoSave());
    this.host.style.display = 'none';

    // Cuộn ngang thanh tab bằng con lăn chuột
    this.tabBar.addEventListener('wheel', (e) => {
      if (e.deltaY) {
        this.tabBar.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    });
  }

  private get g(): Group {
    let g = this.groups.get(this.groupKey);
    if (!g) {
      g = { tabs: [], active: null };
      this.groups.set(this.groupKey, g);
    }
    return g;
  }

  get activePath(): string | null {
    return this.g.active?.path ?? null;
  }

  get currentGroup() {
    return this.groupKey;
  }

  hasGroup(key: string) {
    return this.groups.has(key);
  }

  hasTabs() {
    return this.g.tabs.length > 0;
  }

  /** Chuyển sang nhóm tab của project khác. */
  setGroup(key: string, focus = true) {
    if (key === this.groupKey && this.groups.has(key)) return;
    const prev = this.g.active;
    if (prev) prev.viewState = this.editor.saveViewState();
    this.groupKey = key;
    const g = this.g;
    this.tabBar.replaceChildren(...g.tabs.map((t) => t.tabEl));
    if (g.active) {
      this.show(g.active, focus);
    } else {
      this.editor.setModel(null);
      this.host.style.display = 'none';
      this.updateStatus();
      this.events.onShow(null, null);
      this.events.onActiveChange(null);
    }
  }

  groupState(key: string): GroupState {
    const g = this.groups.get(key);
    const views: Record<string, monaco.editor.ICodeEditorViewState> = {};
    for (const t of g?.tabs ?? []) {
      const shown = key === this.groupKey && t === g!.active && this.editor.getModel() === t.model;
      const vs = shown ? this.editor.saveViewState() : t.viewState;
      if (vs) views[t.path] = vs;
    }
    return { paths: g?.tabs.map((t) => t.path) ?? [], active: g?.active?.path ?? null, views };
  }

  /** Lưu tab đang mở file `path` (mọi nhóm). */
  async savePath(path: string): Promise<boolean> {
    const key = pathKey(path);
    for (const g of this.groups.values()) {
      const t = g.tabs.find((x) => x.key === key);
      if (t) return this.save(t);
    }
    return false;
  }

  private findIn(g: Group, path: string) {
    const key = pathKey(path);
    return g.tabs.find((t) => t.key === key);
  }

  isDirty(tab: Tab) {
    return !tab.image && tab.model.getAlternativeVersionId() !== tab.savedVersion;
  }

  /** Số file chưa lưu: của một nhóm, hoặc của tất cả nếu không truyền key. */
  dirtyCount(key?: string) {
    const groups = key === undefined ? [...this.groups.values()] : [this.groups.get(key)];
    return groups.reduce((n, g) => n + (g ? g.tabs.filter((t) => this.isDirty(t)).length : 0), 0);
  }

  /** Mở file trong nhóm hiện tại. `quiet`: không báo lỗi (khi khôi phục tab cũ). */
  /** Lấy lại model có sẵn cho URI (model ẩn do LSP tạo); gán từ ngoài */
  adoptModel: ((uri: monaco.Uri) => monaco.editor.ITextModel | null) | null = null;

  /**
   * Mở file trong nhóm hiện tại.
   * `at`: dòng (số) hoặc vị trí / vùng chọn; `background`: chỉ thêm tab, không chuyển sang.
   */
  async open(
    path: string,
    opts: {
      line?: number;
      at?: monaco.IRange | monaco.IPosition;
      focus?: boolean;
      quiet?: boolean;
      background?: boolean;
      /** Vị trí con trỏ / cuộn đã lưu (khôi phục khi khởi động) */
      viewState?: monaco.editor.ICodeEditorViewState;
    } = {},
  ) {
    const g = this.g;
    const groupKey = this.groupKey;
    let tab = this.findIn(g, path);
    if (!tab) {
      let file;
      try {
        file = isImage(path) ? { content: '', bom: false } : await readFile(path);
      } catch (e) {
        if (!opts.quiet) toast(String(e), 'error');
        return;
      }
      // Có thể đã được mở bởi lần gọi khác trong lúc chờ đọc file
      tab = this.findIn(g, path);
      if (!tab) {
        tab = this.createTab(path, file.content, file.bom);
        if (opts.viewState) tab.viewState = opts.viewState;
        const t = tab;
        // Mở cạnh tab đang active
        const idx = g.active ? g.tabs.indexOf(g.active) + 1 : g.tabs.length;
        g.tabs.splice(idx, 0, t);
        if (this.groupKey === groupKey) {
          this.tabBar.insertBefore(t.tabEl, this.tabBar.children[idx] ?? null);
        }
        this.events.onTabsChange(groupKey);
      }
    }
    if (opts.background && g.active) return;
    // Người dùng đã chuyển project trong lúc chờ: chỉ ghi nhận tab, không hiển thị
    if (this.groupKey !== groupKey) {
      g.active = tab;
      return;
    }
    this.activate(tab, opts.focus ?? true);
    const at = opts.at ?? (opts.line ? { lineNumber: opts.line, column: 1 } : null);
    if (at) {
      if ('startLineNumber' in at) {
        this.editor.setSelection({ ...at, endLineNumber: at.startLineNumber, endColumn: at.startColumn });
        this.editor.revealRangeInCenterIfOutsideViewport(at, monaco.editor.ScrollType.Immediate);
      } else {
        this.editor.setPosition(at);
        this.editor.revealPositionInCenterIfOutsideViewport(at, monaco.editor.ScrollType.Immediate);
      }
    }
  }

  /** Model của tab đang mở file `path` (trong mọi nhóm). */
  modelFor(path: string): monaco.editor.ITextModel | null {
    const key = pathKey(path);
    for (const g of this.groups.values()) {
      const t = g.tabs.find((x) => x.key === key);
      if (t) return t.image ? null : t.model;
    }
    return null;
  }

  private createTab(path: string, content: string, bom: boolean): Tab {
    const image = isImage(path);
    const model = image ? monaco.editor.createModel('', 'plaintext') : this.createModel(path, content);
    const tabEl = el('div', 'tab');
    tabEl.title = path;
    tabEl.append(el('span', 'tab-name', basename(path)));
    const close = el('span', 'tab-close');
    close.innerHTML = '<i class="codicon codicon-close"></i>';
    tabEl.append(close);

    const tab: Tab = {
      path,
      key: pathKey(path),
      model,
      viewState: null,
      savedVersion: model.getAlternativeVersionId(),
      bom,
      tabEl,
      image,
      diskContent: content,
    };
    this.watchModel(tab);
    tabEl.onclick = () => this.activate(tab);
    tabEl.onauxclick = (e) => {
      if (e.button === 1) void this.close(tab);
    };
    tabEl.oncontextmenu = (e) => {
      e.preventDefault();
      this.events.onTabMenu(tab.path, e.clientX, e.clientY);
    };
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      void this.close(tab);
    });
    return tab;
  }

  /** Cập nhật dấu "chưa lưu" khi nội dung đổi (kể cả tab nền, ví dụ rename sửa nhiều file). */
  private watchModel(tab: Tab) {
    const model = tab.model;
    model.onDidChangeContent(() => {
      if (tab.model !== model) return;
      const wasDirty = tab.tabEl.classList.contains('dirty');
      this.renderTab(tab);
      this.scheduleAutoSave(tab);
      if (wasDirty !== this.isDirty(tab)) this.events.onTabsChange(this.groupOf(tab));
    });
  }

  private createModel(path: string, content: string) {
    const uri = monaco.Uri.file(path);
    // Model ẩn của LSP (đã xem qua go to definition): dùng lại, cập nhật theo nội dung trên đĩa
    const adopted = this.adoptModel?.(uri);
    if (adopted && !adopted.isDisposed()) {
      if (adopted.getValue() !== content) adopted.setValue(content);
      return adopted;
    }
    // Cùng file có thể đang mở ở project khác (project lồng nhau): dùng URI riêng
    let modelUri = uri;
    for (let i = 2; monaco.editor.getModel(modelUri); i++) {
      modelUri = uri.with({ query: `g${i}` });
    }
    return monaco.editor.createModel(content, languageFor(path), modelUri);
  }

  private renderTab(tab: Tab) {
    tab.tabEl.classList.toggle('dirty', this.isDirty(tab));
    tab.tabEl.classList.toggle('active', tab === this.g.active);
  }

  activate(tab: Tab, focus = true) {
    const g = this.g;
    if (g.active && g.active !== tab) g.active.viewState = this.editor.saveViewState();
    const prev = g.active;
    g.active = tab;
    if (prev && prev !== tab) this.renderTab(prev);
    this.show(tab, focus);
    this.events.onTabsChange(this.groupKey);
  }

  private show(tab: Tab, focus: boolean) {
    this.host.style.display = '';
    if (this.editor.getModel() !== tab.model) {
      this.editor.setModel(tab.model);
      if (tab.viewState) this.editor.restoreViewState(tab.viewState);
    }
    this.editor.updateOptions({ readOnly: tab.image });
    this.events.onShow(tab.path, tab.image ? null : tab.model);
    for (const t of this.g.tabs) this.renderTab(t);
    tab.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (focus) this.editor.focus();
    this.updateStatus();
    this.events.onActiveChange(tab.path);
  }

  /** Chuyển tab theo thứ tự (Ctrl+Tab / Ctrl+Shift+Tab). */
  cycle(dir: 1 | -1) {
    const g = this.g;
    if (g.tabs.length < 2 || !g.active) return;
    const i = g.tabs.indexOf(g.active);
    this.activate(g.tabs[(i + dir + g.tabs.length) % g.tabs.length]);
  }

  /** Chạy trước khi lưu (format on save); gán từ ngoài */
  beforeSave: ((model: monaco.editor.ITextModel, shown: boolean) => Promise<void>) | null = null;
  /** Chạy sau khi lưu thành công; gán từ ngoài */
  afterSave: ((path: string) => void) | null = null;

  // ---------- Tự động lưu ----------

  /** Tự động lưu sau khi ngừng sửa bao nhiêu ms; 0 = tắt. Gán từ ngoài theo settings */
  autoSaveDelay = 1000;
  /** File không tự động lưu (ví dụ settings.json: lưu là áp dụng ngay); gán từ ngoài */
  autoSaveExclude: ((path: string) => boolean) | null = null;
  private autoTimers = new Map<Tab, number>();

  private autoSaveOn(tab: Tab) {
    return this.autoSaveDelay > 0 && !this.autoSaveExclude?.(tab.path);
  }

  private scheduleAutoSave(tab: Tab) {
    window.clearTimeout(this.autoTimers.get(tab));
    this.autoTimers.delete(tab);
    if (!this.autoSaveOn(tab) || !this.isDirty(tab)) return;
    this.autoTimers.set(
      tab,
      window.setTimeout(() => {
        this.autoTimers.delete(tab);
        void this.autoSave(tab);
      }, this.autoSaveDelay),
    );
  }

  private isOpen(tab: Tab) {
    for (const g of this.groups.values()) if (g.tabs.includes(tab)) return true;
    return false;
  }

  private async autoSave(tab: Tab) {
    if (!this.autoSaveOn(tab) || tab.conflictOpen || tab.model.isDisposed() || !this.isOpen(tab) || !this.isDirty(tab)) return;
    // Bản trên đĩa vừa bị sửa bên ngoài (AI, công cụ khác) mà ta chưa biết: không ghi đè, để reloadTab hỏi.
    // File đã bị xoá: không tự tạo lại.
    let disk;
    try {
      disk = await readFile(tab.path);
    } catch {
      return;
    }
    if (disk.content !== tab.diskContent) {
      void this.reloadTab(tab);
      return;
    }
    if (tab.conflictOpen || !this.isOpen(tab) || !this.isDirty(tab)) return;
    await this.save(tab, true);
  }

  /** Lưu (không format) mọi file chưa lưu được phép tự động lưu, ở mọi nhóm — trước khi thoát. */
  async saveAllAuto() {
    for (const g of this.groups.values())
      for (const t of g.tabs) if (this.isDirty(t) && this.autoSaveOn(t) && !t.conflictOpen) await this.save(t, true);
  }

  /** Lưu ngay mọi file đang chờ tự động lưu (rời editor, rời cửa sổ). */
  flushAutoSave() {
    for (const [tab, timer] of [...this.autoTimers]) {
      window.clearTimeout(timer);
      this.autoTimers.delete(tab);
      void this.autoSave(tab);
    }
  }

  /** `auto`: tự động lưu — không format (tránh làm xê dịch chữ khi đang gõ). */
  async save(tab: Tab | null = this.g.active, auto = false): Promise<boolean> {
    if (!tab) return false;
    if (tab.image) return true;
    window.clearTimeout(this.autoTimers.get(tab));
    this.autoTimers.delete(tab);
    try {
      if (this.beforeSave && !auto) {
        try {
          await this.beforeSave(tab.model, this.editor.getModel() === tab.model);
        } catch {
          // format lỗi vẫn lưu
        }
      }
      const version = tab.model.getAlternativeVersionId();
      const content = tab.model.getValue();
      await writeFile(tab.path, content, tab.bom);
      tab.savedVersion = version;
      tab.diskContent = content;
      this.renderTab(tab);
      this.events.onTabsChange(this.groupOf(tab));
      this.afterSave?.(tab.path);
      return true;
    } catch (e) {
      toast(String(e), 'error');
      return false;
    }
  }

  /** Lưu tất cả file chưa lưu: của nhóm hiện tại, hoặc của mọi nhóm. */
  async saveAll(everyGroup = false) {
    const groups = everyGroup ? [...this.groups.values()] : [this.g];
    for (const g of groups) for (const t of g.tabs) if (this.isDirty(t)) await this.save(t);
  }

  private groupOf(tab: Tab) {
    for (const [k, g] of this.groups) if (g.tabs.includes(tab)) return k;
    return this.groupKey;
  }

  async closeActive() {
    if (this.g.active) await this.close(this.g.active);
  }

  /** Các tab của nhóm hiện tại thuộc `scope` so với tab đang mở `path`. */
  private tabsIn(path: string, scope: CloseScope): Tab[] {
    const tab = this.findIn(this.g, path);
    if (!tab) return [];
    const i = this.g.tabs.indexOf(tab);
    return this.g.tabs.filter(
      (_, j) =>
        scope === 'all' ||
        (scope === 'this' && j === i) ||
        (scope === 'others' && j !== i) ||
        (scope === 'left' && j < i) ||
        (scope === 'right' && j > i),
    );
  }

  countIn(path: string, scope: CloseScope) {
    return this.tabsIn(path, scope).length;
  }

  /** Đóng nhiều tab; dừng lại nếu người dùng huỷ ở một file chưa lưu. */
  async closeScope(path: string, scope: CloseScope) {
    const victims = this.tabsIn(path, scope);
    const active = this.g.active;
    if (active && victims.length > 1 && victims.includes(active)) {
      // Tránh lần lượt hiển thị từng tab sắp đóng: chuyển sang tab được giữ, hoặc đóng tab đang xem sau cùng
      const keep = this.findIn(this.g, path);
      if (keep && !victims.includes(keep)) this.activate(keep);
      else victims.push(...victims.splice(victims.indexOf(active), 1));
    }
    for (const t of victims) if (!(await this.close(t))) return;
  }

  /** Đóng tab trong nhóm hiện tại. Trả về false nếu người dùng huỷ. */
  async close(tab: Tab): Promise<boolean> {
    if (this.isDirty(tab) && this.autoSaveOn(tab) && !tab.conflictOpen) {
      if (!(await this.save(tab, true))) return false;
    }
    if (this.isDirty(tab)) {
      this.activate(tab);
      const choice = await choose<CloseChoice>(
        'File chưa lưu',
        `Lưu thay đổi của "${basename(tab.path)}" trước khi đóng?`,
        [
          { label: 'Lưu', value: 'save', primary: true },
          { label: 'Không lưu', value: 'discard' },
          { label: 'Huỷ', value: 'cancel' },
        ],
        'cancel',
      );
      if (choice === 'cancel') return false;
      if (choice === 'save' && !(await this.save(tab))) return false;
    }

    const g = this.g;
    const idx = g.tabs.indexOf(tab);
    if (idx < 0) return true;
    g.tabs.splice(idx, 1);
    tab.tabEl.remove();
    if (g.active === tab) {
      g.active = null;
      const next = g.tabs[idx] ?? g.tabs[idx - 1];
      if (next) {
        this.activate(next);
      } else {
        this.editor.setModel(null);
        this.host.style.display = 'none';
        this.updateStatus();
        this.events.onShow(null, null);
        this.events.onActiveChange(null);
      }
    }
    tab.model.dispose();
    this.events.onTabsChange(this.groupKey);
    return true;
  }

  /** Đóng mọi tab của một nhóm (khi đóng project). Trả về false nếu người dùng huỷ. */
  async closeGroup(key: string): Promise<boolean> {
    const g = this.groups.get(key);
    if (!g) return true;
    const prevKey = this.groupKey;
    this.setGroup(key, false);
    for (const t of [...g.tabs]) {
      if (!(await this.close(t))) return false;
    }
    this.groups.delete(key);
    if (prevKey !== key) this.setGroup(prevKey, false);
    else this.groupKey = '';
    return true;
  }

  /** File trên đĩa thay đổi (do AI hoặc công cụ khác sửa): cập nhật mọi tab mở file đó. */
  async onDiskChanged(path: string) {
    const key = pathKey(path);
    for (const g of this.groups.values()) {
      const tab = g.tabs.find((t) => t.key === key);
      if (tab) await this.reloadTab(tab);
    }
  }

  private async reloadTab(tab: Tab) {
    if (tab.conflictOpen || tab.image) return;
    let file;
    try {
      file = await readFile(tab.path);
    } catch {
      return; // file bị xoá hoặc đang bị khoá
    }
    if (tab.model.isDisposed()) return;
    // Không có thay đổi thật trên đĩa (ví dụ sự kiện do chính ta lưu)
    if (file.content === tab.diskContent) return;

    if (this.isDirty(tab)) {
      // Đang sửa dở mà file trên đĩa bị đổi (AI / công cụ khác sửa): hỏi người dùng
      tab.conflictOpen = true;
      const choice = await choose<"disk" | "mine">(
        "File đã bị thay đổi trên đĩa",
        `"${basename(tab.path)}" vừa bị sửa bên ngoài trong khi bạn có thay đổi chưa lưu.`,
        [
          { label: "Tải bản trên đĩa", value: "disk", primary: true },
          { label: "Giữ bản của tôi", value: "mine" },
        ],
        "mine",
      );
      tab.conflictOpen = false;
      if (tab.model.isDisposed()) return;
      if (choice === "mine") {
        // Không hỏi lại cho cùng thay đổi này; lần lưu sau sẽ ghi đè bản trên đĩa
        tab.diskContent = file.content;
        return;
      }
    }
    this.applyDiskContent(tab, file.content, file.bom);
  }

  private applyDiskContent(tab: Tab, content: string, bom: boolean) {
    tab.diskContent = content;
    tab.bom = bom;
    if (content === tab.model.getValue()) {
      tab.savedVersion = tab.model.getAlternativeVersionId();
      this.renderTab(tab);
      return;
    }
    const isShown = this.editor.getModel() === tab.model;
    const view = isShown ? this.editor.saveViewState() : null;
    // pushEditOperations giữ lịch sử undo (Ctrl+Z để quay lại bản trước khi AI sửa)
    tab.model.pushStackElement();
    tab.model.pushEditOperations([], [{ range: tab.model.getFullModelRange(), text: content }], () => null);
    tab.model.pushStackElement();
    tab.savedVersion = tab.model.getAlternativeVersionId();
    if (view) this.editor.restoreViewState(view);
    this.renderTab(tab);
    this.events.onTabsChange(this.groupOf(tab));
  }

  /** File / thư mục được đổi tên hoặc di chuyển: cập nhật các tab liên quan. */
  renamePath(from: string, to: string) {
    const fk = pathKey(from);
    for (const [gk, g] of this.groups) {
      let changed = false;
      for (const tab of g.tabs) {
        if (tab.key !== fk && !tab.key.startsWith(fk + "\\")) continue;
        const newPath = to + tab.path.slice(from.length);
        const dirty = this.isDirty(tab);
        const shown = this.editor.getModel() === tab.model;
        const view = shown ? this.editor.saveViewState() : tab.viewState;
        const old = tab.model;
        tab.image = isImage(newPath);
        tab.model = tab.image ? monaco.editor.createModel('', 'plaintext') : this.createModel(newPath, old.getValue());
        this.watchModel(tab);
        // Giữ trạng thái "chưa lưu" (lịch sử undo không chuyển sang model mới)
        tab.savedVersion = dirty ? -1 : tab.model.getAlternativeVersionId();
        tab.path = newPath;
        tab.key = pathKey(newPath);
        tab.tabEl.title = newPath;
        tab.tabEl.querySelector(".tab-name")!.textContent = basename(newPath);
        if (shown) {
          this.editor.setModel(tab.model);
          if (view) this.editor.restoreViewState(view);
          this.events.onShow(newPath, tab.image ? null : tab.model);
        } else tab.viewState = view;
        old.dispose();
        this.renderTab(tab);
        changed = true;
      }
      if (changed) this.events.onTabsChange(gk);
    }
    if (this.g.active) this.events.onActiveChange(this.g.active.path);
  }

  /** File / thư mục bị xoá: đóng các tab chưa sửa của nó (tab đang sửa dở được giữ lại). */
  async pathDeleted(path: string) {
    const k = pathKey(path);
    const hit = (t: Tab) => (t.key === k || t.key.startsWith(k + '\\')) && !this.isDirty(t);
    for (const [gk, g] of this.groups) {
      const victims = g.tabs.filter(hit);
      if (!victims.length) continue;
      if (gk === this.groupKey) {
        for (const t of victims) await this.close(t);
        continue;
      }
      // Nhóm của project đang ẩn: gỡ tab trực tiếp, không cần hiển thị
      for (const t of victims) {
        g.tabs.splice(g.tabs.indexOf(t), 1);
        if (g.active === t) g.active = g.tabs[0] ?? null;
        t.tabEl.remove();
        t.model.dispose();
      }
      this.events.onTabsChange(gk);
    }
  }


  /** Đường dẫn đang mở của mọi nhóm (để kiểm tra lại khi watcher báo tràn). */
  allOpenPaths(): string[] {
    return [...this.groups.values()].flatMap((g) => g.tabs.map((t) => t.path));
  }

  private updateStatus() {
    const tab = this.g.active;
    const pos = this.editor.getPosition();
    if (!tab || !pos || tab.image) {
      this.events.onStatus('');
      return;
    }
    const sel = this.editor.getSelection();
    const selLen = sel && !sel.isEmpty() ? tab.model.getValueInRange(sel).length : 0;
    const eol = tab.model.getEOL() === '\r\n' ? 'CRLF' : 'LF';
    const lang = tab.model.getLanguageId();
    this.events.onStatus(
      `Dòng ${pos.lineNumber}, Cột ${pos.column}${selLen ? ` (${selLen} đã chọn)` : ''}` +
        `   ${tab.bom ? 'UTF-8 BOM' : 'UTF-8'}   ${eol}   ${lang}`,
    );
  }
}
