// Màn hình so sánh kiểu WebStorm: HEAD bên trái (chỉ đọc), bản hiện tại bên phải.
// - Hai editor riêng, KHÔNG chèn dòng trống; cột giữa vẽ dải cong nối đoạn trái ↔ phải.
// - Màu theo loại: sửa (xanh dương, cả hai bên), thêm (xanh lá), xoá (xám); chữ khác nhau tô đậm hơn.
// - Nút » trên cột giữa: hoàn tác đoạn đó (lấy lại bản bên trái). Cuộn hai bên đồng bộ theo đoạn.
// - Kiểu xem Side-by-side / Unified, tuỳ chọn bỏ qua khoảng trắng đầu/cuối dòng.
// - Bên phải là chính model của tab nếu file đang mở (sửa được, Ctrl+S lưu như thường).
// F7 / Shift+F7: khác biệt kế tiếp / trước; F4: mở file; Esc: đóng.
import { languageFor, monaco } from './monaco';
import { basename } from './path';
import { el } from './ui';

export interface DiffRequest {
  path: string;
  /** Đường dẫn hiển thị (tương đối với repo) */
  title: string;
  /** Nội dung ở HEAD ('' nếu file mới) */
  original: string;
  /** Bản hiện tại: model của tab (sửa được) hoặc nội dung trên đĩa (chỉ đọc) */
  modified: monaco.editor.ITextModel | string;
  /** Cuộn tới dòng này của bản hiện tại */
  line?: number;
  /** Mô tả trạng thái, ví dụ "Đã sửa", "Đã xoá" */
  status?: string;
  /** Nhãn cột trái (mặc định "HEAD") */
  leftLabel?: string;
  /** Nhãn cột phải (mặc định theo chỉ đọc / sửa được) */
  rightLabel?: string;
  /** Mở file trong editor (F4) */
  onOpenFile?: () => void;
  /** Gửi các dòng này của bản hiện tại cho Claude (Alt+K) */
  onSend?: (from: number, to: number) => void;
}

type Kind = 'inserted' | 'deleted' | 'modified';
/** Một đoạn khác biệt. Khi oLen = 0 (hoặc mLen = 0) đoạn là một vị trí chèn nằm ngay TRƯỚC dòng oStart (mStart). */
interface Chunk {
  kind: Kind;
  oStart: number;
  oLen: number;
  mStart: number;
  mLen: number;
  chars?: monaco.editor.ICharChange[];
}

const RULER: Record<Kind, string> = { inserted: '#5a9e6a', modified: '#5582c9', deleted: '#8a8d93' };
const KIND_LABEL: Record<Kind, string> = { inserted: 'thêm', modified: 'sửa', deleted: 'xoá' };

const VIEW_KEY = 'ge.diff.view';
const WS_KEY = 'ge.diff.ignoreWhitespace';

let current: { close(): void } | null = null;

export function isDiffOpen() {
  return !!current;
}

/** Font / cỡ chữ theo editor chính để hai bên giống hệt khi sửa code */
function baseFont(): monaco.editor.IEditorOptions {
  const base = monaco.editor.getEditors()[0];
  const O = monaco.editor.EditorOption;
  return base
    ? {
        fontFamily: base.getOption(O.fontFamily),
        fontSize: base.getOption(O.fontSize),
        lineHeight: base.getOption(O.lineHeight),
      }
    : { fontSize: 13 };
}

function toChunks(changes: monaco.editor.ILineChange[]): Chunk[] {
  return changes.map((c) => {
    const oLen = c.originalEndLineNumber === 0 ? 0 : c.originalEndLineNumber - c.originalStartLineNumber + 1;
    const mLen = c.modifiedEndLineNumber === 0 ? 0 : c.modifiedEndLineNumber - c.modifiedStartLineNumber + 1;
    return {
      kind: !oLen ? 'inserted' : !mLen ? 'deleted' : 'modified',
      oStart: oLen ? c.originalStartLineNumber : c.originalStartLineNumber + 1,
      oLen,
      mStart: mLen ? c.modifiedStartLineNumber : c.modifiedStartLineNumber + 1,
      mLen,
      chars: c.charChanges,
    };
  });
}

/** Phép sửa thay `len` dòng từ dòng `start` bằng `lines` (len = 0: chèn trước dòng start; lines rỗng: xoá hẳn dòng). */
export function lineEdit(model: monaco.editor.ITextModel, start: number, len: number, lines: string[]) {
  const eol = model.getEOL();
  const n = model.getLineCount();
  if (len > 0) {
    const end = start + len - 1;
    if (lines.length) return { range: new monaco.Range(start, 1, end, model.getLineMaxColumn(end)), text: lines.join(eol) };
    if (end < n) return { range: new monaco.Range(start, 1, end + 1, 1), text: '' };
    if (start > 1)
      return { range: new monaco.Range(start - 1, model.getLineMaxColumn(start - 1), end, model.getLineMaxColumn(end)), text: '' };
    return { range: model.getFullModelRange(), text: '' };
  }
  const k = Math.min(start - 1, n);
  if (!lines.length) return { range: new monaco.Range(Math.max(k, 1), 1, Math.max(k, 1), 1), text: '' };
  if (k <= 0) return { range: new monaco.Range(1, 1, 1, 1), text: lines.join(eol) + eol };
  const col = model.getLineMaxColumn(k);
  return { range: new monaco.Range(k, col, k, col), text: eol + lines.join(eol) };
}

export function openDiff(req: DiffRequest) {
  current?.close();
  const prevFocus = document.activeElement as HTMLElement | null;
  const readOnly = typeof req.modified === 'string';

  // ---------- Khung ----------
  const overlay = el('div', 'diff-overlay');
  const head = el('div', 'diff-head');
  const tools = el('div', 'diff-tools');
  const counter = el('span', 'diff-counter');
  const fileInfo = el('div', 'diff-file');
  fileInfo.append(el('span', 'diff-name', basename(req.path)), el('span', 'diff-path', req.title));
  if (req.status) fileInfo.append(el('span', 'diff-status', req.status));
  head.append(tools, fileInfo, counter);

  const btn = (icon: string, title: string, run: () => void, text?: string) => {
    const b = el('button', 'diff-btn');
    b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
    if (text) b.append(text);
    b.title = title;
    b.onclick = run;
    return b;
  };
  const select = (title: string, options: [string, string][], value: string, onChange: (v: string) => void) => {
    const s = el('select', 'git-select diff-select');
    s.title = title;
    for (const [v, label] of options) s.append(new Option(label, v));
    s.value = value;
    s.onchange = () => onChange(s.value);
    return s;
  };

  const body = el('div', 'diff-body');
  const leftPane = el('div', 'wd-pane');
  const rightPane = el('div', 'wd-pane wd-pane-right');
  const leftLabel = el('div', 'wd-label');
  leftLabel.innerHTML = '<i class="codicon codicon-lock"></i>';
  leftLabel.append(req.leftLabel ?? 'HEAD');
  const rightLabel = el('div', 'wd-label');
  rightLabel.innerHTML = readOnly ? '<i class="codicon codicon-lock"></i>' : '<i class="codicon codicon-edit"></i>';
  rightLabel.append(req.rightLabel ?? (readOnly ? 'Bản trên đĩa (chỉ đọc — mở file để sửa)' : 'Bản hiện tại (sửa được)'));
  const leftHost = el('div', 'wd-ed');
  const rightHost = el('div', 'wd-ed');
  leftPane.append(leftLabel, leftHost);
  rightPane.append(rightLabel, rightHost);
  const divider = el('div', 'wd-divider');
  const gutter = el('div', 'wd-gutter');
  divider.append(el('div', 'wd-label wd-label-spacer'), gutter);
  const side = el('div', 'wd-side');
  side.append(leftPane, divider, rightPane);
  // Diff editor của Monaco: dùng để TÍNH khác biệt (luôn chạy), và làm khung xem Unified
  const engineHost = el('div', 'wd-engine');
  body.append(side, engineHost);
  overlay.append(head, body);
  document.body.append(overlay);

  // ---------- Model ----------
  const lang = languageFor(req.path);
  const stamp = Date.now();
  const original = monaco.editor.createModel(req.original, lang, monaco.Uri.from({ scheme: 'ge-diff', path: `/${stamp}/HEAD/${req.path}` }));
  const modified =
    typeof req.modified === 'string'
      ? monaco.editor.createModel(req.modified, lang, monaco.Uri.from({ scheme: 'ge-diff', path: `/${stamp}/disk/${req.path}` }))
      : req.modified;

  const font = baseFont();
  const common: monaco.editor.IStandaloneEditorConstructionOptions = {
    ...font,
    automaticLayout: true,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    smoothScrolling: false,
    folding: false,
    glyphMargin: false,
    wordWrap: 'off',
    stickyScroll: { enabled: false },
    renderWhitespace: 'selection',
    roundedSelection: false, // góc bo của Monaco vẽ bằng nền editor, lộ ra trên dòng có màu
    // Không tô mọi chỗ trùng từ dưới con trỏ (ví dụ mọi "export") — rối mắt khi so sánh
    occurrencesHighlight: 'off',
    selectionHighlight: false,
    lineNumbersMinChars: 4,
    overviewRulerLanes: 1,
    hideCursorInOverviewRuler: true,
    fixedOverflowWidgets: true,
    useShadowDOM: false,
  };
  // Bên trái: số dòng vẽ ở cột giữa (sát dải nối) như WebStorm, nên tắt số dòng và thanh cuộn dọc của Monaco
  const left = monaco.editor.create(leftHost, {
    ...common,
    model: original,
    readOnly: true,
    domReadOnly: true,
    lineNumbers: 'off',
    lineDecorationsWidth: 6,
    overviewRulerLanes: 0,
    scrollbar: { vertical: 'hidden', verticalScrollbarSize: 0 },
  });
  const right = monaco.editor.create(rightHost, { ...common, model: modified, readOnly });

  let ignoreWs = localStorage.getItem(WS_KEY) === '1';
  const engine = monaco.editor.createDiffEditor(engineHost, {
    ...font,
    automaticLayout: true,
    renderSideBySide: false,
    originalEditable: false,
    readOnly,
    ignoreTrimWhitespace: ignoreWs,
    renderOverviewRuler: true,
    renderMarginRevertIcon: !readOnly,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    maxComputationTime: 10_000,
  });
  engine.setModel({ original, modified });

  // ---------- Trạng thái ----------
  let chunks: Chunk[] = [];
  let unified = localStorage.getItem(VIEW_KEY) === 'unified';
  const leftDeco = left.createDecorationsCollection();
  const rightDeco = right.createDecorationsCollection();
  const lineHeight = () => left.getOption(monaco.editor.EditorOption.lineHeight);

  // ---------- Tô màu ----------
  const decorate = () => {
    const L: monaco.editor.IModelDeltaDecoration[] = [];
    const R: monaco.editor.IModelDeltaDecoration[] = [];
    const sideDeco = (out: monaco.editor.IModelDeltaDecoration[], model: monaco.editor.ITextModel, kind: Kind, start: number, len: number) => {
      const ruler = { color: RULER[kind], position: monaco.editor.OverviewRulerLane.Full };
      if (len > 0) {
        out.push({
          range: new monaco.Range(start, 1, start + len - 1, 1),
          options: { isWholeLine: true, className: `wd-line wd-${kind}`, marginClassName: `wd-line wd-${kind}`, overviewRuler: ruler },
        });
      } else {
        // Vị trí chèn: vạch mảnh ở mép dòng
        const n = model.getLineCount();
        const atEnd = start > n;
        out.push({
          range: new monaco.Range(Math.min(start, n), 1, Math.min(start, n), 1),
          options: {
            isWholeLine: true,
            className: `wd-gap-${atEnd ? 'bottom' : 'top'} wd-${kind}`,
            marginClassName: `wd-gap-${atEnd ? 'bottom' : 'top'} wd-${kind}`,
            overviewRuler: ruler,
          },
        });
      }
    };
    for (const c of chunks) {
      sideDeco(L, original, c.kind, c.oStart, c.oLen);
      sideDeco(R, modified, c.kind, c.mStart, c.mLen);
      if (c.kind !== 'modified' || !c.chars) continue;
      for (const ch of c.chars) {
        if (ch.originalEndLineNumber > 0 && (ch.originalStartColumn !== ch.originalEndColumn || ch.originalStartLineNumber !== ch.originalEndLineNumber))
          L.push({
            range: new monaco.Range(ch.originalStartLineNumber, ch.originalStartColumn, ch.originalEndLineNumber, ch.originalEndColumn),
            options: { inlineClassName: 'wd-word' },
          });
        if (ch.modifiedEndLineNumber > 0 && (ch.modifiedStartColumn !== ch.modifiedEndColumn || ch.modifiedStartLineNumber !== ch.modifiedEndLineNumber))
          R.push({
            range: new monaco.Range(ch.modifiedStartLineNumber, ch.modifiedStartColumn, ch.modifiedEndLineNumber, ch.modifiedEndColumn),
            options: { inlineClassName: 'wd-word' },
          });
      }
    }
    leftDeco.set(L);
    rightDeco.set(R);
  };

  // ---------- Cột giữa: dải nối + nút hoàn tác ----------
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.classList.add('wd-bands');
  const nums = el('div', 'wd-nums');
  gutter.append(svg, nums);
  let revertBtns: HTMLButtonElement[] = [];
  const BAND_W = 36;
  /** Bề rộng cột số dòng bên trái (gồm chỗ cho nút ») */
  const numsWidth = () => {
    const ch = left.getOption(monaco.editor.EditorOption.fontInfo).typicalHalfwidthCharacterWidth;
    return Math.ceil(Math.max(3, String(original.getLineCount()).length) * ch) + 30;
  };
  const layoutDivider = () => {
    const nw = numsWidth();
    divider.style.width = `${nw + BAND_W}px`;
    nums.style.width = `${nw}px`;
    const fi = left.getOption(monaco.editor.EditorOption.fontInfo);
    nums.style.fontFamily = fi.fontFamily;
    nums.style.fontSize = `${fi.fontSize}px`;
    return nw;
  };

  /** Toạ độ y (trong khung nhìn) của mép trên dòng n; n có thể = số dòng + 1 (mép dưới file) */
  const yOf = (ed: monaco.editor.IStandaloneCodeEditor, n: number) => {
    const count = ed.getModel()!.getLineCount();
    const top = n > count ? ed.getTopForLineNumber(count) + lineHeight() : ed.getTopForLineNumber(Math.max(1, n));
    return top - ed.getScrollTop();
  };

  const buildRevertButtons = () => {
    for (const b of revertBtns) b.remove();
    revertBtns = [];
    if (readOnly) return;
    chunks.forEach((c) => {
      const b = el('button', `wd-revert wd-${c.kind}`);
      b.textContent = '»';
      b.title = c.kind === 'inserted' ? 'Bỏ đoạn thêm này (hoàn tác)' : 'Lấy lại bản bên trái cho đoạn này (hoàn tác)';
      b.onmousedown = (e) => e.preventDefault(); // giữ focus ở editor
      b.onclick = () => revertChunk(c);
      gutter.append(b);
      revertBtns.push(b);
    });
  };

  let frame = 0;
  const renderBands = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (unified) return;
      const nw = layoutDivider();
      const W = gutter.clientWidth;
      const H = gutter.clientHeight;
      const lh = lineHeight();
      const c1 = nw + BAND_W / 2;
      let paths = '';
      const kindOf = new Map<number, Kind>();
      chunks.forEach((c, i) => {
        for (let n = c.oStart; n < c.oStart + c.oLen; n++) kindOf.set(n, c.kind);
        const lt = yOf(left, c.oStart);
        const lb = yOf(left, c.oStart + c.oLen);
        const rt = yOf(right, c.mStart);
        const rb = yOf(right, c.mStart + c.mLen);
        const b = revertBtns[i];
        const visible = !(Math.max(lb, rb) < 0 || Math.min(lt, rt) > H);
        if (b) {
          // Ngang dòng đầu của đoạn bên trái (đoạn thêm: dòng ngay sau vạch chèn), trước số dòng
          const BH = 18;
          b.style.display = visible ? '' : 'none';
          b.style.top = `${Math.round(Math.min(Math.max(lt + (lh - BH) / 2, 0), H - BH))}px`;
        }
        if (!visible) return;
        const topEdge = `M0 ${lt} L${nw} ${lt} C${c1} ${lt} ${c1} ${rt} ${W} ${rt}`;
        const bottomEdge = `M0 ${lb} L${nw} ${lb} C${c1} ${lb} ${c1} ${rb} ${W} ${rb}`;
        // Nền không viền; chỉ kẻ mép trên / dưới (không có cạnh dọc ở hai đầu)
        paths +=
          `<path class="wd-band wd-${c.kind}" d="${topEdge} L${W} ${rb} C${c1} ${rb} ${c1} ${lb} ${nw} ${lb} L0 ${lb} Z"/>` +
          `<path class="wd-edge wd-${c.kind}" d="${topEdge} ${bottomEdge}"/>`;
      });
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
      svg.innerHTML = paths;
      // Số dòng bên trái (chỉ các dòng đang nhìn thấy)
      const top = left.getScrollTop();
      const count = original.getLineCount();
      const cur = left.getPosition()?.lineNumber;
      const first = Math.max(1, Math.floor(top / lh) + 1);
      const last = Math.min(count, Math.ceil((top + H) / lh) + 1);
      let html = '';
      for (let n = first; n <= last; n++) {
        const k = kindOf.get(n);
        html += `<div class="wd-num${n === cur ? ' cur' : ''}${k ? ' in-chunk' : ''}" style="top:${(n - 1) * lh - top}px;height:${lh}px;line-height:${lh}px">${n}</div>`;
      }
      nums.innerHTML = html;
    });
  };

  // ---------- Hoàn tác một đoạn ----------
  const revertChunk = (c: Chunk) => {
    const src = c.oLen ? original.getLinesContent().slice(c.oStart - 1, c.oStart - 1 + c.oLen) : [];
    const { range, text } = lineEdit(modified, c.mStart, c.mLen, src);
    right.pushUndoStop();
    right.executeEdits('ge-diff-revert', [{ range, text, forceMoveMarkers: true }]);
    right.pushUndoStop();
    right.focus();
  };

  // ---------- Cuộn đồng bộ ----------
  /** Đổi số dòng (thực, tính từ 1) ở một bên sang dòng tương ứng ở bên kia */
  const mapLine = (line: number, fromLeft: boolean) => {
    let last: [number, number] | null = null;
    for (const c of chunks) {
      const [s, len, s2, len2] = fromLeft ? [c.oStart, c.oLen, c.mStart, c.mLen] : [c.mStart, c.mLen, c.oStart, c.oLen];
      if (line < s) return s2 - (s - line);
      if (line < s + len) return s2 + ((line - s) / len) * len2;
      last = [s + len, s2 + len2];
    }
    return last ? line - last[0] + last[1] : line;
  };
  let syncing = false;
  const sync = (from: monaco.editor.IStandaloneCodeEditor, to: monaco.editor.IStandaloneCodeEditor, fromLeft: boolean) => {
    if (syncing || unified) return;
    syncing = true;
    const lh = lineHeight();
    const h = from.getLayoutInfo().height;
    const midLine = (from.getScrollTop() + h / 2) / lh + 1;
    to.setScrollTop((mapLine(midLine, fromLeft) - 1) * lh - h / 2);
    to.setScrollLeft(from.getScrollLeft());
    syncing = false;
  };
  const subs: monaco.IDisposable[] = [
    left.onDidScrollChange(() => {
      sync(left, right, true);
      renderBands();
    }),
    right.onDidScrollChange(() => {
      sync(right, left, false);
      renderBands();
    }),
    left.onDidLayoutChange(renderBands),
    left.onDidChangeCursorPosition(renderBands),
    right.onDidLayoutChange(renderBands),
    right.onDidChangeModelContent(renderBands),
  ];

  // ---------- Điều hướng ----------
  const curIndex = () => {
    const inLeft = left.hasTextFocus();
    const line = (inLeft ? left : right).getPosition()?.lineNumber ?? 1;
    let idx = -1;
    chunks.forEach((c, i) => {
      if ((inLeft ? c.oStart : c.mStart) <= line) idx = i;
    });
    return idx;
  };
  const updateCounter = () => {
    if (!chunks.length) {
      counter.textContent = 'Không có khác biệt';
      counter.title = '';
      return;
    }
    const idx = unified ? -1 : curIndex();
    const counts: Record<Kind, number> = { modified: 0, inserted: 0, deleted: 0 };
    for (const c of chunks) counts[c.kind]++;
    counter.textContent = `${idx >= 0 ? `${idx + 1} / ` : ''}${chunks.length} khác biệt`;
    counter.title = (Object.keys(counts) as Kind[])
      .filter((k) => counts[k])
      .map((k) => `${counts[k]} đoạn ${KIND_LABEL[k]}`)
      .join(', ');
  };
  const goTo = (i: number) => {
    const c = chunks[i];
    if (!c) return;
    const focusLeft = left.hasTextFocus();
    const mLine = Math.max(1, Math.min(c.mStart, modified.getLineCount()));
    const oLine = Math.max(1, Math.min(c.oStart, original.getLineCount()));
    left.setPosition({ lineNumber: oLine, column: 1 });
    right.setPosition({ lineNumber: mLine, column: 1 });
    right.revealLineInCenter(mLine);
    // revealLineInCenter kéo theo cuộn đồng bộ; căn thêm bên trái cho đúng đoạn
    syncing = true;
    left.revealLineInCenter(oLine);
    syncing = false;
    renderBands();
    (focusLeft ? left : right).focus();
    updateCounter();
  };
  const nav = (dir: 1 | -1) => {
    if (unified) {
      engine.goToDiff(dir > 0 ? 'next' : 'previous');
      return;
    }
    if (!chunks.length) return;
    const inLeft = left.hasTextFocus();
    const line = (inLeft ? left : right).getPosition()?.lineNumber ?? 0;
    const starts = chunks.map((c) => (inLeft ? c.oStart : c.mStart));
    let i = -1;
    if (dir > 0) i = starts.findIndex((s) => s > line);
    else starts.forEach((s, k) => s < line && (i = k));
    if (i < 0) i = dir > 0 ? 0 : chunks.length - 1; // quay vòng
    goTo(i);
  };
  subs.push(left.onDidChangeCursorPosition(updateCounter), right.onDidChangeCursorPosition(updateCounter));

  // ---------- Kiểu xem ----------
  const applyView = () => {
    side.style.display = unified ? 'none' : '';
    engineHost.classList.toggle('wd-engine-visible', unified);
    if (unified) {
      const line = right.getPosition()?.lineNumber;
      if (line) engine.getModifiedEditor().revealLineInCenter(line);
      engine.getModifiedEditor().focus();
    } else {
      renderBands();
      right.focus();
    }
    updateCounter();
  };

  tools.append(
    btn('arrow-up', 'Khác biệt trước (Shift+F7)', () => nav(-1)),
    btn('arrow-down', 'Khác biệt kế tiếp (F7)', () => nav(1)),
    el('span', 'diff-sep'),
    select('Kiểu xem', [['side', 'Side-by-side'], ['unified', 'Unified']], unified ? 'unified' : 'side', (v) => {
      unified = v === 'unified';
      localStorage.setItem(VIEW_KEY, unified ? 'unified' : 'side');
      applyView();
    }),
    select('Khoảng trắng', [['0', 'Không bỏ qua khoảng trắng'], ['1', 'Bỏ qua khoảng trắng đầu/cuối dòng']], ignoreWs ? '1' : '0', (v) => {
      ignoreWs = v === '1';
      localStorage.setItem(WS_KEY, ignoreWs ? '1' : '0');
      engine.updateOptions({ ignoreTrimWhitespace: ignoreWs });
    }),
  );
  if (req.onOpenFile)
    tools.append(
      el('span', 'diff-sep'),
      btn('go-to-file', 'Mở file trong editor (F4)', () => {
        close();
        req.onOpenFile!();
      }, 'Mở file'),
    );
  const send = () => {
    // Vùng đang chọn, không có thì cả đoạn khác biệt ở con trỏ
    const ed = unified ? engine.getModifiedEditor() : right;
    const sel = ed.getSelection();
    let from = sel?.startLineNumber ?? 1;
    let to = sel?.endLineNumber ?? 1;
    if (!sel || sel.isEmpty()) {
      const c = chunks.find((x) => from >= x.mStart && from < x.mStart + Math.max(1, x.mLen));
      if (c?.mLen) [from, to] = [c.mStart, c.mStart + c.mLen - 1];
    } else if (sel.endColumn === 1 && to > from) to--;
    close();
    req.onSend!(from, to);
  };
  if (req.onSend) tools.append(btn('send', 'Gửi đoạn này cho Claude (Alt+K)', send, 'Gửi Claude'));
  const closeBtn = btn('close', 'Đóng (Esc)', () => close());
  closeBtn.classList.add('diff-close');
  head.append(closeBtn);

  // ---------- Khi tính xong khác biệt ----------
  let first = true;
  subs.push(
    engine.onDidUpdateDiff(() => {
      chunks = toChunks(engine.getLineChanges() ?? []);
      decorate();
      buildRevertButtons();
      renderBands();
      if (first) {
        first = false;
        if (req.line) {
          right.setPosition({ lineNumber: req.line, column: 1 });
          right.revealLineInCenter(req.line);
          sync(right, left, false);
        } else if (chunks.length) goTo(0);
        if (!unified) right.focus();
      }
      updateCounter();
    }),
  );
  applyView();

  const onKey = (e: KeyboardEvent) => {
    // Không chặn Esc khi đang ở ô tìm kiếm của editor
    if (e.key === 'Escape' && !(e.target as HTMLElement).closest('.find-widget')) {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'F7') {
      e.preventDefault();
      e.stopPropagation();
      nav(e.shiftKey ? -1 : 1);
    } else if (e.altKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyK' && req.onSend) {
      e.preventDefault();
      e.stopPropagation();
      send();
    } else if (e.key === 'F4' && req.onOpenFile) {
      e.preventDefault();
      e.stopPropagation();
      close();
      req.onOpenFile();
    }
  };
  window.addEventListener('keydown', onKey, true);

  const close = () => {
    if (current !== handle) return;
    current = null;
    window.removeEventListener('keydown', onKey, true);
    if (frame) cancelAnimationFrame(frame);
    for (const s of subs) s.dispose();
    leftDeco.clear();
    rightDeco.clear();
    engine.setModel(null);
    engine.dispose();
    left.dispose();
    right.dispose();
    original.dispose();
    if (readOnly) modified.dispose();
    overlay.remove();
    prevFocus?.focus();
  };
  const handle = { close };
  current = handle;
}
