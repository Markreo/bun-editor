// Vạch màu ở lề editor cho dòng thêm / sửa / xoá so với HEAD (kiểu WebStorm).
// Bấm vào vạch: khung xem nhanh nội dung cũ ngay dưới đoạn thay đổi, có
// đoạn trước / sau, Rollback (hoàn tác đoạn này) và Show Diff (màn hình so sánh).
import { diffArrays } from 'diff';
import { monaco } from './monaco';
import { el } from './ui';

export interface GutterHooks {
  /**
   * Nội dung file ở HEAD để so sánh.
   * - string: so với nội dung này
   * - null: file mới thêm vào Git (mọi dòng là dòng thêm)
   * - undefined: không tô (không thuộc repo, chưa theo dõi, bị ignore)
   */
  baseFor(path: string): Promise<string | null | undefined>;
  /** Mở màn hình so sánh của file, cuộn tới dòng */
  showDiff(path: string, line: number): void;
}

export type ChangeKind = 'added' | 'modified' | 'deleted';

export interface LineChange {
  kind: ChangeKind;
  /** Dòng đầu ở bản hiện tại (với 'deleted': dòng ngay sau chỗ bị xoá) */
  start: number;
  /** Dòng cuối ở bản hiện tại (với 'deleted': start - 1) */
  end: number;
  /** Các dòng tương ứng ở HEAD (rỗng với 'added') */
  oldStart: number;
  oldEnd: number;
}

/** Không tính diff cho file quá dài */
const MAX_LINES = 30_000;
/** Khung xem nhanh hiện tối đa bấy nhiêu dòng cũ (dài hơn thì cuộn) */
const PEEK_MAX_LINES = 14;

const COLORS: Record<ChangeKind, string> = {
  added: 'rgba(92, 160, 86, 0.75)',
  modified: 'rgba(84, 135, 196, 0.75)',
  deleted: 'rgba(140, 146, 154, 0.8)',
};

/** So sánh dòng: trả về các đoạn thay đổi (số dòng đếm từ 1). */
export function lineChanges(base: string[], current: string[]): LineChange[] {
  const parts = diffArrays(base, current);
  const out: LineChange[] = [];
  let line = 1;
  let oldLine = 1;
  for (let i = 0; i < parts.length; i++) {
    const c = parts[i];
    const n = c.count ?? c.value.length;
    if (!c.added && !c.removed) {
      line += n;
      oldLine += n;
      continue;
    }
    const next = parts[i + 1];
    if (next && (next.added || next.removed) && next.added !== c.added) {
      // Xoá + thêm liền nhau = sửa
      const nNext = next.count ?? next.value.length;
      const added = c.added ? n : nNext;
      const removed = c.added ? nNext : n;
      out.push({ kind: 'modified', start: line, end: line + added - 1, oldStart: oldLine, oldEnd: oldLine + removed - 1 });
      line += added;
      oldLine += removed;
      i++;
    } else if (c.added) {
      out.push({ kind: 'added', start: line, end: line + n - 1, oldStart: oldLine, oldEnd: oldLine - 1 });
      line += n;
    } else {
      out.push({ kind: 'deleted', start: line, end: line - 1, oldStart: oldLine, oldEnd: oldLine + n - 1 });
      oldLine += n;
    }
  }
  return out;
}

interface Peek {
  change: LineChange;
  zoneId: string;
  node: HTMLElement;
}

export class GitGutter {
  private decorations: monaco.editor.IEditorDecorationsCollection;
  private timer = 0;
  private run = 0;
  /** Kết quả gần nhất */
  changes: LineChange[] = [];
  /** Nội dung HEAD (theo dòng) của lần tính gần nhất */
  private base: string[] = [];
  private peek: Peek | null = null;
  /** Đang tự sửa model (Rollback): không đóng khung xem nhanh vì sự kiện sửa */
  private applying = false;

  constructor(
    private editor: monaco.editor.IStandaloneCodeEditor,
    private hooks: GutterHooks,
  ) {
    this.decorations = editor.createDecorationsCollection();
    editor.onDidChangeModel(() => {
      this.closePeek();
      this.decorations.clear();
      this.changes = [];
      this.schedule(0);
    });
    editor.onDidChangeModelContent(() => {
      if (!this.applying) this.closePeek();
      this.schedule(250);
    });
    editor.onMouseDown((e) => {
      if (e.target.type !== monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS) return;
      const line = e.target.position?.lineNumber;
      if (!line) return;
      const c = this.changeAt(line);
      if (!c) return;
      e.event.preventDefault();
      if (this.peek && this.peek.change.start === c.start && this.peek.change.kind === c.kind) this.closePeek();
      else this.openPeek(c);
    });
    editor.onKeyDown((e) => {
      if (this.peek && e.keyCode === monaco.KeyCode.Escape) {
        e.preventDefault();
        e.stopPropagation();
        this.closePeek();
      }
    });
    // WebStorm: Ctrl+Alt+Shift+↓/↑ = thay đổi kế tiếp / trước
    editor.addAction({
      id: 'ge.nextChange',
      label: 'Thay đổi kế tiếp (Git)',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyMod.Shift | monaco.KeyCode.DownArrow],
      run: () => this.goto(1, false),
    });
    editor.addAction({
      id: 'ge.prevChange',
      label: 'Thay đổi trước (Git)',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyMod.Shift | monaco.KeyCode.UpArrow],
      run: () => this.goto(-1, false),
    });
    // WebStorm: Ctrl+Alt+Z = Rollback đoạn thay đổi tại con trỏ
    editor.addAction({
      id: 'ge.rollbackChange',
      label: 'Rollback thay đổi tại con trỏ (Git)',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyZ],
      run: () => {
        const line = editor.getPosition()?.lineNumber;
        const c = line ? this.changeAt(line) : null;
        if (c) this.rollback(c);
      },
    });
  }

  /** Tính lại (ví dụ sau khi HEAD đổi). */
  refresh() {
    this.schedule(0);
  }

  private schedule(ms: number) {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.compute(), ms);
  }

  private async compute() {
    const model = this.editor.getModel();
    const run = ++this.run;
    if (!model || model.uri.scheme !== 'file' || model.getLineCount() > MAX_LINES) {
      this.set([]);
      return;
    }
    let base: string | null | undefined;
    try {
      base = await this.hooks.baseFor(model.uri.fsPath);
    } catch {
      base = undefined;
    }
    if (run !== this.run || this.editor.getModel() !== model) return;
    if (base === undefined) {
      this.base = [];
      this.set([]);
      return;
    }
    this.base = base === null ? [] : base.split(/\r\n|\n/);
    this.set(lineChanges(this.base, model.getLinesContent()), model.getLineCount());
    // Khung xem nhanh đang mở: gắn lại vào đoạn tương ứng sau khi tính lại
    if (this.peek) {
      const p = this.peek.change;
      const again = this.changes.find((c) => c.start === p.start && c.kind === p.kind);
      if (again) this.peek.change = again;
      else this.closePeek();
    }
  }

  private set(changes: LineChange[], lineCount = 0) {
    this.changes = changes;
    this.decorations.set(
      changes.map((c) => {
        // Xoá ở cuối file: gắn vào dòng cuối, vẽ tam giác ở mép dưới
        const atEnd = c.kind === 'deleted' && c.start > lineCount;
        const line = atEnd ? lineCount : c.start;
        return {
          range: new monaco.Range(line, 1, c.kind === 'deleted' ? line : c.end, 1),
          options: {
            isWholeLine: true,
            linesDecorationsClassName: `gg gg-${c.kind}${atEnd ? ' gg-end' : ''}`,
            overviewRuler: { color: COLORS[c.kind], position: monaco.editor.OverviewRulerLane.Left },
            minimap: { color: COLORS[c.kind], position: monaco.editor.MinimapPosition.Gutter },
          },
        };
      }),
    );
  }

  /** Đoạn thay đổi chứa dòng `line` (đoạn xoá: dòng ngay sau chỗ xoá, hoặc dòng cuối nếu xoá ở cuối file). */
  private changeAt(line: number): LineChange | null {
    const last = this.editor.getModel()?.getLineCount() ?? 0;
    return (
      this.changes.find((c) => c.kind !== 'deleted' && line >= c.start && line <= c.end) ??
      this.changes.find((c) => c.kind === 'deleted' && (c.start === line || (c.start > last && line === last))) ??
      null
    );
  }

  /** Nhảy tới thay đổi kế tiếp / trước con trỏ (hoặc khung đang mở); `peek` = mở khung xem nhanh ở đó. */
  private goto(dir: 1 | -1, peek: boolean) {
    if (!this.changes.length) return;
    const from = this.peek?.change.start ?? this.editor.getPosition()?.lineNumber ?? 1;
    const list = dir === 1 ? this.changes : [...this.changes].reverse();
    const target =
      list.find((c) => (dir === 1 ? c.start > from : c.start < from)) ?? list[0]; // vòng lại như WebStorm
    const line = Math.min(target.start, this.editor.getModel()!.getLineCount());
    this.editor.setPosition({ lineNumber: line, column: 1 });
    this.editor.revealLineInCenterIfOutsideViewport(line);
    if (peek) this.openPeek(target);
  }

  // ---------- Khung xem nhanh ----------

  private closePeek() {
    if (!this.peek) return;
    const id = this.peek.zoneId;
    this.peek = null;
    this.editor.changeViewZones((acc) => acc.removeZone(id));
  }

  private openPeek(c: LineChange) {
    this.closePeek();
    const model = this.editor.getModel();
    if (!model) return;
    const old = this.base.slice(c.oldStart - 1, c.oldEnd);
    const index = this.changes.indexOf(c) + 1;

    const node = el('div', 'gg-peek');
    node.classList.add(`gg-peek-${c.kind}`);
    const bar = el('div', 'gg-peek-bar');
    const label = { added: 'Dòng thêm mới', modified: 'Đã sửa', deleted: 'Đã xoá' }[c.kind];
    bar.append(el('span', 'gg-peek-title', `${label} · thay đổi ${index}/${this.changes.length}`));
    const btn = (icon: string, title: string, run: () => void, text?: string) => {
      const b = el('button', 'gg-peek-btn');
      b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
      if (text) b.append(text);
      b.title = title;
      b.onmousedown = (e) => e.preventDefault();
      b.onclick = run;
      bar.append(b);
      return b;
    };
    btn('arrow-up', 'Thay đổi trước (Ctrl+Alt+Shift+↑)', () => this.goto(-1, true));
    btn('arrow-down', 'Thay đổi kế tiếp (Ctrl+Alt+Shift+↓)', () => this.goto(1, true));
    btn('discard', 'Rollback — trả đoạn này về như ở HEAD (Ctrl+Alt+Z)', () => this.rollback(c), 'Rollback');
    btn('diff', 'Mở màn hình so sánh', () => {
      const path = model.uri.fsPath;
      this.closePeek();
      this.hooks.showDiff(path, Math.max(1, c.start));
    }, 'Show Diff');
    btn('copy', 'Chép nội dung cũ', () => void navigator.clipboard.writeText(old.join('\n')));
    const close = btn('close', 'Đóng (Esc)', () => this.closePeek());
    close.classList.add('gg-peek-close');

    const body = el('div', 'gg-peek-body');
    if (!old.length) body.append(el('div', 'gg-peek-empty', 'Không có ở HEAD — đây là dòng mới thêm.'));
    else {
      const code = el('div', 'gg-peek-code');
      const opts = this.editor.getOptions();
      code.style.fontFamily = opts.get(monaco.editor.EditorOption.fontFamily);
      code.style.fontSize = `${opts.get(monaco.editor.EditorOption.fontSize)}px`;
      code.style.lineHeight = `${opts.get(monaco.editor.EditorOption.lineHeight)}px`;
      code.textContent = old.join('\n');
      body.append(code);
      // Tô màu cú pháp theo ngôn ngữ của file
      const tabSize = model.getOptions().tabSize;
      void monaco.editor.colorize(old.join('\n'), model.getLanguageId(), { tabSize }).then((html) => {
        if (this.peek?.node === node) code.innerHTML = html;
      });
    }
    node.append(bar, body);

    const lineHeight = this.editor.getOption(monaco.editor.EditorOption.lineHeight);
    const bodyLines = Math.max(1, Math.min(old.length, PEEK_MAX_LINES));
    const afterLine = c.kind === 'deleted' ? Math.min(c.start - 1, model.getLineCount()) : c.end;
    let zoneId = '';
    this.editor.changeViewZones((acc) => {
      zoneId = acc.addZone({
        afterLineNumber: afterLine,
        heightInPx: 30 + bodyLines * lineHeight + 10,
        domNode: node,
      });
    });
    this.peek = { change: c, zoneId, node };
    this.editor.revealLinesInCenterIfOutsideViewport(Math.max(1, c.start), afterLine + bodyLines + 2);
  }

  /** Trả đoạn thay đổi về nội dung ở HEAD (Ctrl+Z để làm lại). */
  private rollback(c: LineChange) {
    const model = this.editor.getModel();
    if (!model) return;
    const old = this.base.slice(c.oldStart - 1, c.oldEnd);
    const eol = model.getEOL();
    const lineCount = model.getLineCount();
    let range: monaco.Range;
    let text: string;
    if (c.kind === 'deleted') {
      if (c.start <= lineCount) {
        range = new monaco.Range(c.start, 1, c.start, 1);
        text = old.join(eol) + eol;
      } else {
        range = new monaco.Range(lineCount, model.getLineMaxColumn(lineCount), lineCount, model.getLineMaxColumn(lineCount));
        text = eol + old.join(eol);
      }
    } else if (c.kind === 'added') {
      // Xoá hẳn các dòng (kể cả ký tự xuống dòng)
      if (c.end < lineCount) range = new monaco.Range(c.start, 1, c.end + 1, 1);
      else if (c.start > 1) range = new monaco.Range(c.start - 1, model.getLineMaxColumn(c.start - 1), c.end, model.getLineMaxColumn(c.end));
      else range = new monaco.Range(1, 1, c.end, model.getLineMaxColumn(c.end));
      text = '';
    } else {
      range = new monaco.Range(c.start, 1, c.end, model.getLineMaxColumn(c.end));
      text = old.join(eol);
    }
    this.closePeek();
    this.applying = true;
    try {
      this.editor.pushUndoStop();
      this.editor.executeEdits('ge.rollback', [{ range, text, forceMoveMarkers: true }]);
      this.editor.pushUndoStop();
    } finally {
      this.applying = false;
    }
    this.editor.setPosition({ lineNumber: Math.min(Math.max(1, c.start), model.getLineCount()), column: 1 });
    this.editor.focus();
  }
}
