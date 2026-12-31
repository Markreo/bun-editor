// Giải quyết xung đột kiểu WebStorm: trái = của mình, phải = của họ (chỉ đọc), giữa = kết quả (sửa được).
// Đoạn chỉ một bên sửa được gộp sẵn; mỗi xung đột có thanh nút ở cột giữa. F7 / Shift+F7: xung đột kế tiếp / trước.
import { ConflictVersions, gitConflictVersions, gitResolve, readFile, writeFile } from './api';
import { lineEdit } from './diffview';
import { initialLines, merge3, MergeChunk } from './merge3';
import { languageFor, monaco } from './monaco';
import { basename } from './path';
import { choose, coveredByPopup, el, toast } from './ui';

const toLines = (s: string | null) => (s ?? '').replace(/\r\n/g, '\n').split('\n');
const MARKER = /^(<{7}|>{7})( |$)/m;

/** Một đoạn và vị trí hiện tại của nó trong cột kết quả */
interface Piece extends MergeChunk {
  start: number;
  len: number;
  done: boolean;
  zone?: string;
}

/** Mở màn hình gộp. `onDone` chạy sau khi file được đánh dấu đã giải quyết. */
export async function openConflict(root: string, path: string, title: string, onDone: () => void) {
  const resolve = async (how: 'ours' | 'theirs' | 'mark', message: string) => {
    await gitResolve(root, path, how);
    toast(message);
    onDone();
  };
  try {
    let v: ConflictVersions;
    try {
      v = await gitConflictVersions(root, path);
    } catch (e) {
      await chooseSide(`${basename(path)}: ${e}`, 'Bản của bạn (trái)', 'Bản của họ (phải)', resolve);
      return;
    }
    if (v.ours === null || v.theirs === null) {
      const gone = v.ours === null ? v.oursLabel : v.theirsLabel;
      const name = (label: string, content: string | null) => `${content === null ? 'Xoá file' : 'Giữ file'} (${label})`;
      await chooseSide(`"${title}" đã bị xoá ở một bên (${gone}), bên kia có sửa.`, name(v.oursLabel, v.ours), name(v.theirsLabel, v.theirs), resolve);
      return;
    }
    const disk = await readFile(path);
    if (!MARKER.test(disk.content)) {
      const pick = await choose<'mark' | 'again' | null>(
        'Xung đột đã được sửa?',
        `"${title}" không còn dấu xung đột trên đĩa (có thể đã được sửa tay hoặc bởi AI).`,
        [
          { label: 'Đánh dấu đã giải quyết', value: 'mark', primary: true },
          { label: 'Gộp lại từ đầu', value: 'again' },
          { label: 'Huỷ', value: null },
        ],
        null,
      );
      if (!pick) return;
      if (pick === 'mark') return await resolve('mark', 'Đã đánh dấu giải quyết xong');
    }
    show(path, title, v, async (content) => {
      await writeFile(path, content, disk.bom);
      await resolve('mark', `Đã giải quyết xung đột: ${basename(path)}`);
    }, disk.content.includes('\r\n'));
  } catch (e) {
    toast(String(e), 'error');
  }
}

async function chooseSide(message: string, ours: string, theirs: string, resolve: (h: 'ours' | 'theirs', m: string) => Promise<void>) {
  const pick = await choose<'ours' | 'theirs' | null>('Giải quyết xung đột', message, [
    { label: ours, value: 'ours' },
    { label: theirs, value: 'theirs' },
    { label: 'Huỷ', value: null },
  ], null);
  if (pick) await resolve(pick, 'Đã giải quyết xung đột');
}

function show(path: string, title: string, v: ConflictVersions, apply: (content: string) => Promise<void>, crlf: boolean) {
  const prevFocus = document.activeElement as HTMLElement | null;
  const pieces: Piece[] = [];
  let at = 1;
  for (const c of merge3(toLines(v.base), toLines(v.ours), toLines(v.theirs))) {
    const len = initialLines(c).length;
    pieces.push({ ...c, start: at, len, done: c.kind !== 'conflict' });
    at += len;
  }
  const conflicts = pieces.filter((p) => p.kind === 'conflict');

  const overlay = el('div', 'diff-overlay');
  const head = el('div', 'diff-head');
  const tools = el('div', 'diff-tools');
  const info = el('div', 'diff-file');
  info.append(el('span', 'diff-name', basename(path)), el('span', 'diff-path', title));
  const counter = el('span', 'diff-counter');
  const btn = (icon: string, title: string, run: () => void, text?: string) => {
    const b = el('button', 'diff-btn');
    b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
    if (text) b.append(text);
    b.title = title;
    b.onclick = run;
    return b;
  };
  const applyBtn = btn('check', 'Lưu kết quả và đánh dấu đã giải quyết', () => void finish(), 'Áp dụng');
  applyBtn.classList.add('mg-apply');
  tools.append(
    btn('arrow-up', 'Xung đột trước (Shift+F7)', () => nav(-1)),
    btn('arrow-down', 'Xung đột kế tiếp (F7)', () => nav(1)),
    el('span', 'diff-sep'),
    btn('arrow-right', 'Mọi xung đột chưa giải quyết: lấy bên trái', () => takeAll('ours'), 'Còn lại lấy trái'),
    btn('arrow-left', 'Mọi xung đột chưa giải quyết: lấy bên phải', () => takeAll('theirs'), 'Còn lại lấy phải'),
  );
  const closeBtn = btn('close', 'Đóng, chưa giải quyết (Esc)', () => void tryClose());
  closeBtn.classList.add('diff-close');
  head.append(tools, info, counter, applyBtn, closeBtn);

  const body = el('div', 'diff-body');
  const pane = (label: string, icon: string) => {
    const p = el('div', 'wd-pane');
    const l = el('div', 'wd-label');
    l.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
    l.append(label);
    l.title = label;
    const host = el('div', 'wd-ed');
    p.append(l, host);
    body.append(p);
    return host;
  };
  const hosts = [pane(v.oursLabel, 'lock'), pane('Kết quả (sửa được)', 'edit'), pane(v.theirsLabel, 'lock')];
  overlay.append(head, body);
  document.body.append(overlay);

  const lang = languageFor(path);
  const base = monaco.editor.getEditors()[0];
  const O = monaco.editor.EditorOption;
  const make = (host: HTMLElement, text: string, readOnly: boolean) => {
    const model = monaco.editor.createModel(text, lang);
    return monaco.editor.create(host, {
      ...(base ? { fontFamily: base.getOption(O.fontFamily), fontSize: base.getOption(O.fontSize), lineHeight: base.getOption(O.lineHeight) } : {}),
      model,
      readOnly,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      folding: false,
      stickyScroll: { enabled: false },
      occurrencesHighlight: 'off',
      roundedSelection: false, // góc bo của Monaco vẽ bằng nền editor, lộ ra trên dòng có màu
      lineNumbersMinChars: 3,
      fixedOverflowWidgets: true,
      useShadowDOM: false,
    });
  };
  const left = make(hosts[0], toLines(v.ours).join('\n'), true);
  const mid = make(hosts[1], pieces.flatMap(initialLines).join('\n'), false);
  const right = make(hosts[2], toLines(v.theirs).join('\n'), true);
  const result = mid.getModel()!;
  result.setEOL(crlf ? monaco.editor.EndOfLineSequence.CRLF : monaco.editor.EndOfLineSequence.LF);
  const decos = [left, mid, right].map((e) => e.createDecorationsCollection());

  let touched = false;
  /** Vị trí các đoạn đang được đặt trực tiếp (không suy ra từ sự kiện sửa) */
  let placing = false;

  // ---------- Vẽ ----------
  const range = (start: number, len: number, count: number) =>
    len ? new monaco.Range(start, 1, start + len - 1, 1) : new monaco.Range(Math.min(start, count), 1, Math.min(start, count), 1);
  const draw = () => {
    const out: monaco.editor.IModelDeltaDecoration[][] = [[], [], []];
    for (const p of pieces) {
      if (p.kind === 'same') continue;
      const cls = p.kind === 'conflict' ? (p.done ? 'mg-done' : 'mg-conflict') : 'mg-auto';
      const put = (i: number, ed: monaco.editor.ICodeEditor, start: number, len: number) => {
        const count = ed.getModel()!.getLineCount();
        const c = len ? `mg-line ${cls}` : `${start > count ? 'mg-gap-bottom' : 'mg-gap'} ${cls}`;
        out[i].push({
          range: range(start, len, count),
          options: {
            isWholeLine: true,
            className: c,
            marginClassName: c,
            overviewRuler: { color: p.kind !== 'conflict' ? '#5582c9' : p.done ? '#5a9e6a' : '#c75450', position: monaco.editor.OverviewRulerLane.Full },
          },
        });
      };
      if (p.kind !== 'theirs') put(0, left, p.oursStart, p.ours.length);
      put(1, mid, p.start, p.len);
      if (p.kind !== 'ours') put(2, right, p.theirsStart, p.theirs.length);
    }
    decos.forEach((d, i) => d.set(out[i]));
    mid.changeViewZones((acc) => {
      conflicts.forEach((p, i) => {
        if (p.zone) acc.removeZone(p.zone);
        p.zone = acc.addZone({ afterLineNumber: Math.max(0, p.start - 1), heightInPx: 28, domNode: bar(p, i), suppressMouseDown: true });
      });
    });
    const open = conflicts.filter((p) => !p.done).length;
    counter.textContent = open ? `Còn ${open} / ${conflicts.length} xung đột` : conflicts.length ? 'Đã giải quyết hết' : 'Không còn xung đột (đã tự gộp)';
    applyBtn.classList.toggle('primary', !open);
  };
  const bar = (p: Piece, i: number) => {
    const b = el('div', `mg-bar${p.done ? ' done' : ''}`);
    b.append(el('span', 'mg-bar-title', `${p.done ? '✓ ' : ''}Xung đột ${i + 1}/${conflicts.length}`));
    const add = (label: string, title: string, lines: string[]) => {
      const x = el('button', '', label);
      x.title = title;
      x.onmousedown = (e) => {
        e.preventDefault();
        e.stopPropagation();
      };
      x.onclick = () => take(p, lines);
      b.append(x);
    };
    add('» Trái', 'Lấy bên trái', p.ours);
    add('Phải «', 'Lấy bên phải', p.theirs);
    add('Trái + Phải', 'Lấy cả hai, bên trái trước', [...p.ours, ...p.theirs]);
    add('Phải + Trái', 'Lấy cả hai, bên phải trước', [...p.theirs, ...p.ours]);
    add('Bản gốc', 'Giữ như trước khi hai bên sửa', p.base);
    return b;
  };

  // ---------- Sửa ----------
  const take = (p: Piece, lines: string[]) => {
    touched = true;
    const e = lineEdit(result, p.start, p.len, lines);
    placing = true;
    mid.pushUndoStop();
    mid.executeEdits('ge-merge', [{ ...e, forceMoveMarkers: true }]);
    mid.pushUndoStop();
    placing = false;
    const delta = lines.length - p.len;
    p.len = lines.length;
    p.done = true;
    for (const q of pieces.slice(pieces.indexOf(p) + 1)) q.start += delta;
    draw();
  };
  const takeAll = (side: 'ours' | 'theirs') => {
    for (const p of conflicts) if (!p.done) take(p, p[side]);
  };
  const sub = result.onDidChangeContent((e) => {
    if (placing) return;
    touched = true;
    // Gõ tay / undo: dời vị trí các đoạn theo số dòng thêm bớt. Monaco báo các thay đổi từ dưới lên.
    for (const c of e.changes) {
      const s = c.range.startLineNumber;
      const end = c.range.endLineNumber;
      const delta = c.text.split('\n').length - 1 - (end - s);
      const hit = pieces.find((p) => p.len && s >= p.start && s < p.start + p.len);
      for (const p of pieces) {
        if (p === hit) {
          p.len = Math.max(0, p.len + delta);
          if (p.kind === 'conflict') p.done = true; // đã sửa tay đoạn này
        } else if (p.start > s) p.start = Math.max(s, p.start + delta);
      }
    }
    draw();
  });

  // ---------- Cuộn đồng bộ ----------
  type Side = 0 | 1 | 2;
  const eds = [left, mid, right];
  const span = (p: Piece, i: Side): [number, number] =>
    i === 0 ? [p.oursStart, p.ours.length] : i === 1 ? [p.start, p.len] : [p.theirsStart, p.theirs.length];
  const map = (line: number, from: Side, to: Side) => {
    for (const p of pieces) {
      const [a, n] = span(p, from);
      if (line < a + n) {
        const [b, m] = span(p, to);
        return b + ((line - a) / Math.max(1, n)) * m;
      }
    }
    return Infinity;
  };
  let syncing = false;
  const sync = (from: Side) => {
    if (syncing) return;
    syncing = true;
    const src = eds[from];
    const lh = src.getOption(O.lineHeight);
    const mark = src.getLayoutInfo().height / 3;
    const line = src.getVisibleRanges()[0]?.startLineNumber ?? 1;
    // Dòng nằm ở 1/3 khung nhìn (tính cả view zone ở cột giữa)
    let l = line;
    const count = src.getModel()!.getLineCount();
    while (l < count && src.getTopForLineNumber(l + 1) - src.getScrollTop() <= mark) l++;
    const frac = Math.min(1, Math.max(0, (mark - (src.getTopForLineNumber(l) - src.getScrollTop())) / lh));
    for (const to of [0, 1, 2] as Side[]) {
      if (to === from) continue;
      const max = eds[to].getModel()!.getLineCount();
      const t = Math.min(max, map(l, from, to));
      const whole = Math.max(1, Math.floor(t));
      eds[to].setScrollTop(eds[to].getTopForLineNumber(whole) + (t - whole + frac) * lh - mark);
      eds[to].setScrollLeft(src.getScrollLeft());
    }
    syncing = false;
  };
  eds.forEach((e, i) => e.onDidScrollChange(() => sync(i as Side)));

  const nav = (dir: 1 | -1) => {
    if (!conflicts.length) return;
    const line = mid.getPosition()?.lineNumber ?? 0;
    const list = dir > 0 ? conflicts : [...conflicts].reverse();
    const p = list.find((c) => (dir > 0 ? c.start > line : c.start < line)) ?? list[0];
    const target = Math.min(Math.max(1, p.start), result.getLineCount());
    mid.setPosition({ lineNumber: target, column: 1 });
    mid.revealLineInCenter(target);
    mid.focus();
  };

  // ---------- Đóng ----------
  let busy = false;
  const finish = async () => {
    if (busy) return;
    const open = conflicts.filter((p) => !p.done).length;
    if (open) {
      const ok = await choose('Còn xung đột chưa chọn', `Còn ${open} xung đột chưa giải quyết, đang giữ bản gốc ở các chỗ đó. Vẫn áp dụng?`, [
        { label: 'Xem tiếp', value: false, primary: true },
        { label: 'Vẫn áp dụng', value: true },
      ], false);
      if (!ok) return nav(1);
    }
    busy = true;
    try {
      await apply(result.getValue());
      close();
    } catch (e) {
      toast(String(e), 'error');
    }
    busy = false;
  };
  const tryClose = async () => {
    if (touched) {
      const ok = await choose('Đóng màn hình gộp', 'Bỏ các lựa chọn vừa làm? File trên đĩa giữ nguyên.', [
        { label: 'Bỏ và đóng', value: true },
        { label: 'Gộp tiếp', value: false, primary: true },
      ], false);
      if (!ok) return;
    }
    close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (coveredByPopup()) return;
    let handled = true;
    if (e.key === 'Escape' && !(e.target as HTMLElement).closest('.find-widget')) void tryClose();
    else if (e.key === 'F7') nav(e.shiftKey ? -1 : 1);
    else if (e.key === 'Enter' && e.ctrlKey) void finish();
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const close = () => {
    window.removeEventListener('keydown', onKey, true);
    sub.dispose();
    for (const e of eds) {
      const m = e.getModel();
      e.dispose();
      m?.dispose();
    }
    overlay.remove();
    prevFocus?.focus();
  };
  window.addEventListener('keydown', onKey, true);
  draw();
  nav(1);
}
