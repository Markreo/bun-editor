// Khung xem lại dùng chung: danh sách mục (bản lưu / commit / lượt AI / stash) → file → so sánh hai cột.
// ↑↓ chọn, Tab đổi danh sách, F7 / Shift+F7 khác biệt kế tiếp / trước, Esc đóng.
import { isDiffOpen } from './diffview';
import { languageFor, monaco } from './monaco';
import { basename, dirname } from './path';
import { coveredByPopup, el, toast } from './ui';

export interface Pair {
  original: string | null;
  modified: string | null;
  leftLabel: string;
  rightLabel: string;
}
export interface ReviewAction {
  label: string;
  icon: string;
  title?: string;
  /** Trả về true để tải lại danh sách */
  run(): Promise<boolean | void> | boolean | void;
}
export interface ReviewFile {
  status: string;
  path: string;
  load(): Promise<Pair>;
  actions?: ReviewAction[];
}
export interface ReviewItem {
  /** Giữ lựa chọn khi tải lại */
  key: string;
  title: string;
  sub: string;
  tooltip?: string;
  /** Có danh sách file, hoặc so sánh thẳng một file (`path` + `load`) */
  files?: ReviewFile[];
  path?: string;
  load?(): Promise<Pair>;
  actions?: ReviewAction[];
}
export interface ReviewOptions {
  title: string;
  subtitle?: string;
  empty: string;
  items(): Promise<ReviewItem[]>;
}

let current: { close(): void } | null = null;

export function openReview(opts: ReviewOptions) {
  current?.close();
  const prevFocus = document.activeElement as HTMLElement | null;
  const overlay = el('div', 'diff-overlay rv');
  const head = el('div', 'diff-head');
  const info = el('div', 'diff-file');
  info.append(el('span', 'diff-name', opts.title), el('span', 'diff-path', opts.subtitle ?? ''));
  const closeBtn = el('button', 'diff-btn diff-close');
  closeBtn.innerHTML = '<i class="codicon codicon-close"></i>';
  closeBtn.title = 'Đóng (Esc)';
  head.append(info, closeBtn);

  const body = el('div', 'rv-body');
  const side = el('div', 'rv-side');
  const list = el('div', 'rv-list');
  list.tabIndex = 0;
  const filesEl = el('div', 'rv-files');
  filesEl.tabIndex = 0;
  side.append(list, filesEl);
  const main = el('div', 'rv-main');
  const labels = el('div', 'rv-labels');
  const left = el('span', 'rv-label');
  const right = el('span', 'rv-label');
  const actionsEl = el('span', 'rv-actions');
  labels.append(left, right, actionsEl);
  const host = el('div', 'rv-diff');
  const notice = el('div', 'rv-notice');
  main.append(labels, host, notice);
  body.append(side, main);
  overlay.append(head, body);
  document.body.append(overlay);

  const base = monaco.editor.getEditors()[0];
  const O = monaco.editor.EditorOption;
  const diff = monaco.editor.createDiffEditor(host, {
    ...(base ? { fontFamily: base.getOption(O.fontFamily), fontSize: base.getOption(O.fontSize), lineHeight: base.getOption(O.lineHeight) } : {}),
    automaticLayout: true,
    readOnly: true,
    originalEditable: false,
    renderSideBySide: true,
    useInlineViewWhenSpaceIsLimited: true,
    ignoreTrimWhitespace: false,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    hideUnchangedRegions: { enabled: true },
    roundedSelection: false, // góc bo của Monaco vẽ bằng nền editor, lộ ra trên dòng có màu
    fixedOverflowWidgets: true,
  });

  let items: ReviewItem[] = [];
  let sel = -1;
  let fileSel = -1;
  let gen = 0;
  let closed = false;

  const setModels = (path: string, p: Pair | null) => {
    const old = diff.getModel();
    const lang = languageFor(path);
    diff.setModel(
      p
        ? { original: monaco.editor.createModel(p.original ?? '', lang), modified: monaco.editor.createModel(p.modified ?? '', lang) }
        : null,
    );
    old?.original.dispose();
    old?.modified.dispose();
  };

  const showNotice = (text: string) => {
    notice.textContent = text;
    notice.style.display = text ? '' : 'none';
    host.style.visibility = text ? 'hidden' : '';
  };

  const showPair = async (path: string, load: () => Promise<Pair>, actions: ReviewAction[]) => {
    const g = ++gen;
    actionsEl.replaceChildren(...actions.map(actionButton));
    try {
      const p = await load();
      if (g !== gen || closed) return;
      left.textContent = p.leftLabel;
      right.textContent = p.rightLabel;
      if (p.original === null && p.modified === null) {
        setModels(path, null);
        showNotice('File nhị phân, quá lớn hoặc không còn dữ liệu — không so sánh được');
        return;
      }
      setModels(path, p);
      showNotice(p.original === p.modified ? 'Không có khác biệt' : '');
    } catch (e) {
      if (g === gen && !closed) showNotice(String(e));
    }
  };

  const actionButton = (a: ReviewAction) => {
    const b = el('button', 'diff-btn');
    b.innerHTML = `<i class="codicon codicon-${a.icon}"></i>`;
    b.append(a.label);
    b.title = a.title ?? a.label;
    b.onclick = async () => {
      b.disabled = true;
      try {
        if (await a.run()) await reload();
      } catch (e) {
        toast(String(e), 'error');
      }
      b.disabled = false;
    };
    return b;
  };

  const mark = (root: HTMLElement, i: number) => {
    [...root.querySelectorAll('.rv-row')].forEach((r, j) => {
      r.classList.toggle('selected', i === j);
      if (i === j) r.scrollIntoView({ block: 'nearest' });
    });
  };

  const selectFile = (i: number) => {
    const it = items[sel];
    const f = it?.files?.[i];
    if (!f) return;
    fileSel = i;
    mark(filesEl, i);
    void showPair(f.path, f.load, [...(f.actions ?? []), ...(it.actions ?? [])]);
  };

  const select = (i: number, keepFile?: string) => {
    const it = items[i];
    if (!it) return;
    sel = i;
    fileSel = -1;
    mark(list, i);
    filesEl.style.display = it.files ? '' : 'none';
    filesEl.replaceChildren();
    if (!it.files) {
      if (it.load) void showPair(it.path ?? '', it.load, it.actions ?? []);
      return;
    }
    filesEl.append(el('div', 'gl-section', `${it.files.length} file`));
    it.files.forEach((f, j) => {
      const row = el('div', 'rv-row gl-file');
      row.dataset.git = f.status;
      row.append(
        el('span', 'gl-file-status', f.status),
        el('span', 'gl-file-name', basename(f.path)),
        el('span', 'cm-dir', dirname(f.path) === f.path ? '' : dirname(f.path)),
      );
      row.title = f.path;
      row.onmousedown = () => selectFile(j);
      filesEl.append(row);
    });
    if (it.files.length) selectFile(Math.max(0, it.files.findIndex((f) => f.path === keepFile)));
    else {
      gen++;
      setModels('', null);
      left.textContent = right.textContent = '';
      actionsEl.replaceChildren(...(it.actions ?? []).map(actionButton));
      showNotice('Không có file nào thay đổi');
    }
  };

  const reload = async () => {
    const key = items[sel]?.key;
    const file = items[sel]?.files?.[fileSel]?.path;
    const prevSel = sel;
    if (!items.length) showNotice('Đang tải…');
    try {
      items = await opts.items();
    } catch (e) {
      if (!closed) showNotice(String(e));
      return;
    }
    if (closed) return;
    list.replaceChildren(
      ...items.map((it, i) => {
        const row = el('div', 'rv-row rv-item');
        row.append(el('div', 'rv-title', it.title), el('div', 'rv-sub', it.sub));
        row.title = it.tooltip ?? it.title;
        row.onmousedown = () => select(i);
        return row;
      }),
    );
    if (!items.length) {
      gen++;
      sel = -1;
      setModels('', null);
      filesEl.style.display = 'none';
      actionsEl.replaceChildren();
      left.textContent = right.textContent = '';
      showNotice(opts.empty);
      return;
    }
    const again = items.findIndex((it) => it.key === key);
    select(again >= 0 ? again : Math.min(Math.max(prevSel, 0), items.length - 1), file);
  };

  const onKey = (e: KeyboardEvent) => {
    if (coveredByPopup() || isDiffOpen()) return;
    let handled = true;
    const inFiles = filesEl.contains(document.activeElement);
    const inList = list.contains(document.activeElement);
    if (e.key === 'Escape' && !(e.target as HTMLElement).closest('.find-widget')) close();
    else if (e.key === 'F7') diff.goToDiff(e.shiftKey ? 'previous' : 'next');
    else if ((inFiles || inList) && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const d = e.key === 'ArrowDown' ? 1 : -1;
      if (inFiles) selectFile(Math.max(0, fileSel + d));
      else select(Math.max(0, sel + d));
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    current = null;
    window.removeEventListener('keydown', onKey, true);
    const m = diff.getModel();
    diff.setModel(null);
    m?.original.dispose();
    m?.modified.dispose();
    diff.dispose();
    overlay.remove();
    prevFocus?.focus();
  };
  closeBtn.onclick = close;
  window.addEventListener('keydown', onKey, true);
  current = { close };
  list.focus();
  void reload();
  return { close, reload };
}
