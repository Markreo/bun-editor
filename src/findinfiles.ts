// Find in Files (Ctrl+Shift+F) / Replace in Files (Ctrl+Shift+R) kiểu WebStorm:
// tìm ở backend (ripgrep), kết quả hiện dần, xem trước bằng Monaco, loại trừ từng dòng / file trước khi thay thế.
import { FileMatches, LineMatch, readFile, searchCancel, searchStart, writeFile } from './api';
import { languageFor, monaco } from './monaco';
import { basename, dirname, relative } from './path';
import { badgeFor } from './tree';
import { choose, el, toast } from './ui';

export interface FindHooks {
  /** Project đang chọn */
  project(): { root: string; name: string } | null;
  /** Mở file và chọn vùng khớp */
  openAt(path: string, range: monaco.IRange): void;
  /** Model của tab đang mở file (để thay thế trong bộ nhớ, giữ undo) */
  modelFor(path: string): monaco.editor.ITextModel | null;
  /** Lưu tab đang mở file */
  savePath(path: string): Promise<boolean>;
}

interface Options {
  pattern: string;
  replacement: string;
  regex: boolean;
  caseSensitive: boolean;
  wholeWord: boolean;
  fileMask: string;
}

/** Nhớ lần tìm trước (như WebStorm) */
const last: Options = { pattern: '', replacement: '', regex: false, caseSensitive: false, wholeWord: false, fileMask: '' };

/** Số dòng kết quả tối đa được vẽ (vẫn đếm đủ) */
const MAX_ROWS = 3000;

interface Row {
  el: HTMLElement;
  file: FileMatches;
  match: LineMatch | null; // null = dòng tiêu đề file
}

let nextSearchId = 1;
let current: FindInFiles | null = null;

export function openFindInFiles(hooks: FindHooks, replace: boolean, initial?: string) {
  if (current) {
    current.setReplace(replace);
    if (initial) current.setPattern(initial);
    current.focusFind();
    return;
  }
  current = new FindInFiles(hooks, replace, initial);
}

/** Biểu thức JS tương ứng (cho xem trước / thay thế). */
function buildRegExp(o: Options, global: boolean): RegExp | null {
  let src = o.regex ? o.pattern : o.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (o.wholeWord) src = `\\b(?:${src})\\b`;
  try {
    return new RegExp(src, (global ? 'g' : '') + 'm' + (o.caseSensitive ? '' : 'i'));
  } catch {
    return null;
  }
}

/** Văn bản thay thế cho một chỗ khớp (regex: hỗ trợ $1, $<name>). */
function replacementFor(o: Options, matched: string): string {
  if (!o.regex) return o.replacement;
  const re = buildRegExp(o, false);
  return re ? matched.replace(re, o.replacement) : o.replacement;
}

class FindInFiles {
  private backdrop: HTMLElement;
  private findInput: HTMLInputElement;
  private replaceInput: HTMLInputElement;
  private maskInput: HTMLInputElement;
  private replaceRow: HTMLElement;
  private statusEl: HTMLElement;
  private list: HTMLElement;
  private previewHost: HTMLElement;
  private preview: monaco.editor.IStandaloneCodeEditor;
  private previewModels = new Map<string, monaco.editor.ITextModel>();
  private decorations: monaco.editor.IEditorDecorationsCollection;
  private toggles = new Map<keyof Options, HTMLElement>();
  private o: Options = { ...last };
  private replace = false;
  private files: FileMatches[] = [];
  private rows: Row[] = [];
  private sel = -1;
  /** Đã loại trừ: "path" (cả file) hoặc "path\nline" */
  private excluded = new Set<string>();
  private searchId = 0;
  private timer = 0;
  private total = 0;
  private prevFocus: HTMLElement | null;

  constructor(
    private hooks: FindHooks,
    replace: boolean,
    initial?: string,
  ) {
    this.prevFocus = document.activeElement as HTMLElement | null;
    if (initial) this.o.pattern = initial;
    const p = hooks.project();

    this.backdrop = el('div', 'fif-backdrop');
    const box = el('div', 'fif');
    const head = el('div', 'fif-head');
    head.append(el('span', 'fif-title', `Tìm trong project — ${p?.name ?? ''}`));
    this.statusEl = el('span', 'fif-status');
    head.append(this.statusEl);

    // Hàng tìm
    const findRow = el('div', 'fif-row');
    this.findInput = this.input('Nội dung cần tìm', this.o.pattern);
    findRow.append(this.findInput);
    findRow.append(
      this.toggle('caseSensitive', 'case-sensitive', 'Phân biệt hoa thường (Alt+C)'),
      this.toggle('wholeWord', 'whole-word', 'Nguyên từ (Alt+W)'),
      this.toggle('regex', 'regex', 'Biểu thức chính quy (Alt+X)'),
    );

    // Hàng thay thế
    this.replaceRow = el('div', 'fif-row');
    this.replaceInput = this.input('Thay bằng (regex: $1, $2…)', this.o.replacement);
    const replaceAll = el('button', 'fif-btn', 'Thay thế tất cả');
    replaceAll.onclick = () => void this.replaceAll();
    this.replaceRow.append(this.replaceInput, replaceAll);

    // Hàng mẫu file
    const maskRow = el('div', 'fif-row');
    this.maskInput = this.input('Mẫu file, ví dụ: *.ts, *.tsx, !*.spec.ts (để trống = mọi file)', this.o.fileMask);
    maskRow.append(this.maskInput);

    this.list = el('div', 'fif-list');
    this.list.tabIndex = 0;
    this.previewHost = el('div', 'fif-preview');
    const body = el('div', 'fif-body');
    body.append(this.list, this.previewHost);
    const hint = el(
      'div',
      'fif-hint',
      'Enter: mở · ↑↓: chọn · Delete (trong danh sách): loại trừ khỏi thay thế · Esc: đóng',
    );
    box.append(head, findRow, this.replaceRow, maskRow, body, hint);
    this.backdrop.append(box);
    document.body.append(this.backdrop);

    this.preview = monaco.editor.create(this.previewHost, {
      readOnly: true,
      domReadOnly: true,
      minimap: { enabled: false },
      lineNumbersMinChars: 4,
      scrollBeyondLastLine: false,
      automaticLayout: true,
      fontSize: 13,
      renderLineHighlight: 'line',
      folding: false,
      contextmenu: false,
    });
    this.decorations = this.preview.createDecorationsCollection();

    // Sự kiện
    for (const inp of [this.findInput, this.replaceInput, this.maskInput]) {
      inp.addEventListener('input', () => this.onInput());
      inp.addEventListener('keydown', (e) => this.onKey(e));
    }
    this.list.addEventListener('keydown', (e) => this.onKey(e));
    this.backdrop.addEventListener('mousedown', (e) => {
      if (e.target === this.backdrop) this.close();
    });

    this.setReplace(replace);
    this.focusFind();
    if (this.o.pattern) this.run();
    else this.renderStatus('');
  }

  // ---------- Dựng giao diện ----------

  private input(placeholder: string, value: string) {
    const i = el('input', 'fif-input');
    i.placeholder = placeholder;
    i.value = value;
    i.spellcheck = false;
    return i;
  }

  private toggle(key: 'regex' | 'caseSensitive' | 'wholeWord', icon: string, title: string) {
    const b = el('button', 'fif-toggle');
    b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
    b.title = title;
    b.classList.toggle('on', this.o[key]);
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => this.flip(key);
    this.toggles.set(key, b);
    return b;
  }

  private flip(key: 'regex' | 'caseSensitive' | 'wholeWord') {
    this.o[key] = !this.o[key];
    this.toggles.get(key)!.classList.toggle('on', this.o[key]);
    this.run();
  }

  setReplace(on: boolean) {
    this.replace = on;
    this.replaceRow.style.display = on ? '' : 'none';
    this.backdrop.classList.toggle('replace-mode', on);
    this.renderRows();
  }

  setPattern(p: string) {
    this.findInput.value = p;
    this.onInput();
  }

  focusFind() {
    this.findInput.focus();
    this.findInput.select();
  }

  // ---------- Tìm ----------

  private onInput() {
    const prevReplacement = this.o.replacement;
    this.o.pattern = this.findInput.value;
    this.o.replacement = this.replaceInput.value;
    this.o.fileMask = this.maskInput.value;
    Object.assign(last, this.o);
    // Chỉ đổi chuỗi thay thế: không cần tìm lại, chỉ vẽ lại phần xem trước
    if (this.o.replacement !== prevReplacement && this.files.length && this.o.pattern === this.lastRunPattern()) {
      this.renderRows();
      return;
    }
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.run(), 250);
  }

  private ranWith = '';
  private lastRunPattern() {
    return this.ranWith;
  }

  private run() {
    window.clearTimeout(this.timer);
    Object.assign(last, this.o);
    if (this.searchId) void searchCancel(this.searchId);
    this.files = [];
    this.total = 0;
    this.excluded.clear();
    this.sel = -1;
    this.renderRows();
    const p = this.hooks.project();
    if (!p || !this.o.pattern) {
      this.searchId = 0;
      this.renderStatus('');
      return;
    }
    if (this.o.regex && !buildRegExp(this.o, false)) {
      this.renderStatus('Biểu thức chính quy không hợp lệ', true);
    }
    const id = (this.searchId = nextSearchId++);
    this.ranWith = this.o.pattern;
    this.renderStatus('Đang tìm…');
    let pending: FileMatches[] = [];
    let frame = 0;
    const flush = () => {
      frame = 0;
      if (id !== this.searchId) return;
      this.appendFiles(pending);
      pending = [];
    };
    searchStart(
      id,
      {
        root: p.root,
        pattern: this.o.pattern,
        regex: this.o.regex,
        caseSensitive: this.o.caseSensitive,
        wholeWord: this.o.wholeWord,
        fileMask: this.o.fileMask,
      },
      (ev) => {
        if (id !== this.searchId) return;
        if (ev.type === 'files') {
          pending.push(...ev.files);
          if (!frame) frame = requestAnimationFrame(flush);
        } else {
          if (frame) {
            cancelAnimationFrame(frame);
            flush();
          }
          const sum = `${ev.matches} kết quả trong ${ev.files} file`;
          this.renderStatus(
            ev.truncated ? `${sum} (dừng ở giới hạn — hãy thu hẹp tìm kiếm)` : ev.matches ? `${sum} · ${ev.millis} ms` : 'Không có kết quả',
          );
        }
      },
    ).catch((e) => {
      if (id === this.searchId) this.renderStatus(String(e), true);
    });
  }

  private renderStatus(text: string, error = false) {
    this.statusEl.textContent = text;
    this.statusEl.classList.toggle('error', error);
  }

  private appendFiles(files: FileMatches[]) {
    // Sắp theo đường dẫn để danh sách ổn định khi kết quả về theo thứ tự ngẫu nhiên
    this.files.push(...files);
    this.files.sort((a, b) => a.path.localeCompare(b.path));
    for (const f of files) this.total += f.matches.length;
    const keepPath = this.rows[this.sel]?.file.path;
    const keepLine = this.rows[this.sel]?.match?.line;
    this.renderRows();
    // Giữ lựa chọn hiện tại; chọn kết quả đầu tiên nếu chưa chọn
    let idx = this.rows.findIndex((r) => r.file.path === keepPath && r.match?.line === keepLine);
    if (idx < 0) idx = this.rows.findIndex((r) => r.match);
    this.select(idx, false);
  }

  // ---------- Danh sách kết quả ----------

  private renderRows() {
    if (!this.list) return;
    this.list.replaceChildren();
    this.rows = [];
    const p = this.hooks.project();
    let count = 0;
    for (const f of this.files) {
      if (count >= MAX_ROWS) break;
      const fileOff = this.excluded.has(f.path);
      const head = el('div', 'fif-file' + (fileOff ? ' excluded' : ''));
      const [label, color] = badgeFor(basename(f.path));
      const badge = el('span', 'file-badge', label);
      badge.style.color = color;
      const rel = p ? relative(p.root, f.path) : f.path;
      head.append(
        badge,
        el('span', 'fif-file-name', basename(f.path)),
        el('span', 'fif-file-dir', dirname(rel) === rel ? '' : dirname(rel)),
        el('span', 'fif-count', String(f.matches.length)),
      );
      this.addRow(head, f, null);
      for (const m of f.matches) {
        if (count++ >= MAX_ROWS) break;
        const off = fileOff || this.excluded.has(`${f.path}\n${m.line}`);
        const row = el('div', 'fif-match' + (off ? ' excluded' : ''));
        row.append(el('span', 'fif-line', String(m.line)), this.renderText(m));
        this.addRow(row, f, m);
      }
    }
    if (count >= MAX_ROWS) {
      this.list.append(el('div', 'fif-more', `Chỉ hiển thị ${MAX_ROWS} / ${this.total} kết quả — hãy thu hẹp tìm kiếm`));
    }
    if (this.sel >= 0) this.rows[this.sel]?.el.classList.add('selected');
  }

  private addRow(rowEl: HTMLElement, file: FileMatches, match: LineMatch | null) {
    const i = this.rows.length;
    this.rows.push({ el: rowEl, file, match });
    rowEl.onmousedown = (e) => {
      e.preventDefault();
      this.select(i);
    };
    rowEl.ondblclick = () => this.openSelected();
    this.list.append(rowEl);
  }

  /** Dòng kết quả: tô chỗ khớp; ở chế độ thay thế hiện cả văn bản mới. */
  private renderText(m: LineMatch) {
    const span = el('span', 'fif-text');
    let pos = 0;
    const text = m.text.replace(/\t/g, ' ');
    const lead = text.length - text.trimStart().length;
    pos = Math.min(lead, m.ranges[0]?.[0] ?? lead);
    for (const [s, e] of m.ranges) {
      if (s < pos) continue;
      span.append(document.createTextNode(text.slice(pos, s)));
      const matched = text.slice(s, e);
      if (this.replace) {
        span.append(el('del', '', matched), el('ins', '', replacementFor(this.o, matched)));
      } else span.append(el('b', '', matched));
      pos = e;
    }
    span.append(document.createTextNode(text.slice(pos)));
    return span;
  }

  private select(i: number, scroll = true) {
    if (i < 0 || i >= this.rows.length) return;
    this.rows[this.sel]?.el.classList.remove('selected');
    this.sel = i;
    const r = this.rows[i];
    r.el.classList.add('selected');
    if (scroll) r.el.scrollIntoView({ block: 'nearest' });
    void this.showPreview(r);
  }

  private move(dir: 1 | -1) {
    let i = this.sel;
    do i += dir;
    while (i >= 0 && i < this.rows.length && !this.rows[i].match);
    if (i >= 0 && i < this.rows.length) this.select(i);
  }

  private async showPreview(r: Row) {
    const path = r.file.path;
    let model = this.hooks.modelFor(path) ?? this.previewModels.get(path);
    if (!model) {
      try {
        const f = await readFile(path);
        if (this.rows[this.sel] !== r) return;
        model = monaco.editor.createModel(f.content, languageFor(path), monaco.Uri.from({ scheme: 'ge-preview', path: '/' + path }));
        this.previewModels.set(path, model);
      } catch (e) {
        this.preview.setModel(null);
        return;
      }
    }
    if (this.preview.getModel() !== model) this.preview.setModel(model);
    const line = r.match?.line ?? r.file.matches[0]?.line ?? 1;
    this.preview.revealLineInCenter(line, monaco.editor.ScrollType.Immediate);
    const re = buildRegExp(this.o, true);
    const decos: monaco.editor.IModelDeltaDecoration[] = [];
    if (re) {
      for (const m of r.file.matches) {
        if (m.line > model.getLineCount()) continue;
        const text = model.getLineContent(m.line);
        for (const x of text.matchAll(re)) {
          if (!x[0]) break;
          decos.push({
            range: new monaco.Range(m.line, x.index + 1, m.line, x.index + 1 + x[0].length),
            options: { inlineClassName: m.line === line ? 'fif-hl-current' : 'fif-hl' },
          });
        }
      }
    }
    this.decorations.set(decos);
  }

  private openSelected() {
    const r = this.rows[this.sel];
    if (!r) return;
    const m = r.match ?? r.file.matches[0];
    if (!m) return;
    const len = m.ranges[0] ? m.ranges[0][1] - m.ranges[0][0] : 0;
    this.close();
    this.hooks.openAt(r.file.path, {
      startLineNumber: m.line,
      startColumn: m.column,
      endLineNumber: m.line,
      endColumn: m.column + len,
    });
  }

  private toggleExclude() {
    const r = this.rows[this.sel];
    if (!r) return;
    const key = r.match ? `${r.file.path}\n${r.match.line}` : r.file.path;
    if (this.excluded.has(key)) this.excluded.delete(key);
    else this.excluded.add(key);
    const sel = this.sel;
    this.renderRows();
    this.sel = -1;
    this.select(Math.min(sel + 1, this.rows.length - 1));
  }

  // ---------- Phím ----------

  private onKey(e: KeyboardEvent) {
    e.stopPropagation();
    const k = e.key;
    if (k === 'Escape') {
      e.preventDefault();
      this.close();
    } else if (k === 'ArrowDown' || k === 'ArrowUp') {
      e.preventDefault();
      this.move(k === 'ArrowDown' ? 1 : -1);
    } else if (k === 'Enter') {
      e.preventDefault();
      if (e.target === this.replaceInput && (e.ctrlKey || e.altKey)) void this.replaceAll();
      else this.openSelected();
    } else if (k === 'Delete' && e.target === this.list) {
      e.preventDefault();
      this.toggleExclude();
    } else if (e.altKey && !e.ctrlKey && ['c', 'w', 'x'].includes(k.toLowerCase())) {
      e.preventDefault();
      this.flip(({ c: 'caseSensitive', w: 'wholeWord', x: 'regex' } as const)[k.toLowerCase() as 'c' | 'w' | 'x']);
    } else if (e.ctrlKey && e.shiftKey && (k.toLowerCase() === 'r' || k.toLowerCase() === 'f')) {
      e.preventDefault();
      this.setReplace(k.toLowerCase() === 'r');
      (k.toLowerCase() === 'r' ? this.replaceInput : this.findInput).focus();
    }
  }

  // ---------- Thay thế ----------

  private async replaceAll() {
    const re = buildRegExp(this.o, true);
    if (!re || !this.o.pattern) return;
    // Dòng được thay thế của từng file (bỏ phần đã loại trừ)
    const targets = new Map<string, Set<number>>();
    let count = 0;
    for (const f of this.files) {
      if (this.excluded.has(f.path)) continue;
      const lines = new Set(f.matches.filter((m) => !this.excluded.has(`${f.path}\n${m.line}`)).map((m) => m.line));
      if (!lines.size) continue;
      targets.set(f.path, lines);
      count += f.matches.filter((m) => lines.has(m.line)).reduce((n, m) => n + m.ranges.length, 0);
    }
    if (!targets.size) return;
    const ok = await choose(
      'Thay thế trong nhiều file',
      `Thay ${count} chỗ trong ${targets.size} file bằng "${this.o.replacement}"? File sẽ được ghi xuống đĩa ngay (file đang mở thì vẫn Ctrl+Z được).`,
      [
        { label: 'Thay thế', value: true, primary: true },
        { label: 'Huỷ', value: false },
      ],
      false,
    );
    if (!ok) return;

    let done = 0;
    let filesDone = 0;
    const failed: string[] = [];
    for (const [path, lines] of targets) {
      try {
        const n = await this.replaceInFile(path, lines, re);
        if (n) {
          done += n;
          filesDone++;
        }
      } catch (e) {
        failed.push(`${basename(path)}: ${e}`);
      }
    }
    if (failed.length) toast(`Không thay thế được ${failed.length} file: ${failed.slice(0, 3).join('; ')}`, 'error');
    toast(`Đã thay thế ${done} chỗ trong ${filesDone} file`);
    this.run();
  }

  /** Thay trong một file, chỉ trên các dòng `lines`. Trả về số chỗ đã thay. */
  private async replaceInFile(path: string, lines: Set<number>, re: RegExp): Promise<number> {
    const model = this.hooks.modelFor(path);
    if (model) {
      const edits: monaco.editor.IIdentifiedSingleEditOperation[] = [];
      for (const line of lines) {
        if (line > model.getLineCount()) continue;
        const text = model.getLineContent(line);
        for (const x of text.matchAll(re)) {
          if (!x[0]) break;
          edits.push({
            range: new monaco.Range(line, x.index + 1, line, x.index + 1 + x[0].length),
            text: replacementFor(this.o, x[0]),
          });
        }
      }
      if (!edits.length) return 0;
      model.pushStackElement();
      model.pushEditOperations([], edits, () => null);
      model.pushStackElement();
      if (!(await this.hooks.savePath(path))) throw new Error('không lưu được');
      return edits.length;
    }

    const file = await readFile(path);
    let n = 0;
    // Tách dòng nhưng giữ nguyên ký tự xuống dòng (CRLF / LF)
    const parts = file.content.split(/(\r?\n)/);
    for (let i = 0; i < parts.length; i += 2) {
      const line = i / 2 + 1;
      if (!lines.has(line)) continue;
      parts[i] = parts[i].replace(re, (m) => {
        if (!m) return m;
        n++;
        return replacementFor(this.o, m);
      });
    }
    if (n) await writeFile(path, parts.join(''), file.bom);
    return n;
  }

  close() {
    if (this.searchId) void searchCancel(this.searchId);
    this.searchId = 0;
    this.preview.dispose();
    for (const m of this.previewModels.values()) m.dispose();
    this.backdrop.remove();
    current = null;
    this.prevFocus?.focus();
  }
}
