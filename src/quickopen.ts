// Hộp chọn nhanh kiểu IntelliJ (Go to File, Recent Files) + so khớp mờ.
import { basename } from './path';
import { badgeFor } from './tree';
import { el } from './ui';

export interface Match {
  score: number;
  /** Vị trí ký tự khớp trong chuỗi được so */
  positions: number[];
}

const isBoundary = (s: string, i: number) => {
  if (i === 0) return true;
  const prev = s[i - 1];
  if ('/\\._- '.includes(prev)) return true;
  // camelHumps: chữ hoa đứng sau chữ thường
  return s[i] >= 'A' && s[i] <= 'Z' && prev >= 'a' && prev <= 'z';
};

/** So khớp mờ: các ký tự của query xuất hiện theo thứ tự trong target. */
export function fuzzy(query: string, target: string): Match | null {
  if (!query) return { score: 0, positions: [] };
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  const positions: number[] = [];
  let score = 0;
  let ti = 0;
  for (let qi = 0; qi < q.length; qi++) {
    const c = q[qi];
    // Ưu tiên vị trí đầu từ (word start / camelHump) nếu có ngay phía trước
    let found = -1;
    for (let j = ti; j < t.length; j++) {
      if (t[j] !== c) continue;
      if (found < 0) found = j;
      if (isBoundary(target, j) || (positions.length && j === positions[positions.length - 1] + 1)) {
        found = j;
        break;
      }
    }
    if (found < 0) return null;
    const prev = positions[positions.length - 1];
    score += 1;
    if (prev !== undefined && found === prev + 1) score += 6;
    if (isBoundary(target, found)) score += 8;
    if (found === 0) score += 10;
    positions.push(found);
    ti = found + 1;
  }
  if (t.startsWith(q)) score += 20;
  if (t === q) score += 30;
  score -= target.length * 0.05;
  return { score, positions };
}

export interface FileHit {
  rel: string;
  score: number;
  /** Vị trí khớp trong tên file (hoặc trong cả đường dẫn nếu query có dấu "/") */
  namePos: number[];
  pathPos: number[];
}

/** Tìm file: mặc định khớp theo tên; query có "/" hoặc "\" thì khớp theo cả đường dẫn. */
export function searchFiles(files: string[], query: string, limit = 60): FileHit[] {
  const q = query.trim();
  const byPath = /[\\/]/.test(q);
  const qNorm = q.replace(/\\/g, '/');
  const hits: FileHit[] = [];
  for (const rel of files) {
    const name = basename(rel);
    if (byPath) {
      const m = fuzzy(qNorm, rel.replace(/\\/g, '/'));
      if (m) hits.push({ rel, score: m.score, namePos: [], pathPos: m.positions });
    } else {
      const m = fuzzy(q, name);
      if (m) hits.push({ rel, score: m.score - rel.length * 0.01, namePos: m.positions, pathPos: [] });
    }
  }
  hits.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length);
  return hits.slice(0, limit);
}

/** Tách hậu tố ":dòng" khỏi query ("main.ts:20"). */
export function splitLine(query: string): [string, number | undefined] {
  const m = /^(.*?):(\d+)$/.exec(query.trim());
  return m ? [m[1], Number(m[2])] : [query, undefined];
}

export interface PickItem<T> {
  name: string;
  namePos: number[];
  detail: string;
  detailPos?: number[];
  /** Biểu tượng [chữ, màu]; mặc định theo loại file của `name` */
  icon?: [string, string];
  data: T;
}

interface QuickPickOptions<T> {
  title: string;
  placeholder: string;
  /** Tính danh sách kết quả theo query */
  items(query: string): PickItem<T>[];
  onPick(item: PickItem<T>, query: string): void;
  /** Phím riêng trên mục đang chọn; trả về true nếu đã xử lý (hộp chọn đóng lại) */
  onKey?(e: KeyboardEvent, item: PickItem<T> | undefined, items: PickItem<T>[]): boolean;
  /** Mục được chọn sẵn khi mới mở (mặc định 0) */
  initialIndex?(items: PickItem<T>[]): number;
}

let openPicker: (() => void) | null = null;

/** Hiện hộp chọn nhanh ở phía trên cửa sổ. */
export function quickPick<T>(opts: QuickPickOptions<T>) {
  openPicker?.();
  const prevFocus = document.activeElement as HTMLElement | null;
  const backdrop = el('div', 'qp-backdrop');
  const box = el('div', 'qp');
  const head = el('div', 'qp-title', opts.title);
  const input = el('input', 'qp-input');
  input.placeholder = opts.placeholder;
  input.spellcheck = false;
  const list = el('div', 'qp-list');
  box.append(head, input, list);
  backdrop.append(box);

  let items: PickItem<T>[] = [];
  let sel = 0;

  const close = (restoreFocus = true) => {
    backdrop.remove();
    openPicker = null;
    if (restoreFocus) prevFocus?.focus();
  };
  openPicker = () => close(false);

  const render = () => {
    list.replaceChildren();
    if (!items.length) {
      list.append(el('div', 'qp-empty', 'Không có kết quả'));
      return;
    }
    items.forEach((it, i) => {
      const row = el('div', 'qp-row' + (i === sel ? ' selected' : ''));
      const [label, color] = it.icon ?? badgeFor(it.name);
      const badge = el('span', 'file-badge', label);
      badge.style.color = color;
      row.append(badge, highlight(it.name, it.namePos, 'qp-name'), highlight(it.detail, it.detailPos ?? [], 'qp-detail'));
      row.onmousedown = (e) => {
        e.preventDefault();
        pick(i);
      };
      row.onmousemove = () => {
        if (sel !== i) {
          sel = i;
          for (const [j, r] of [...list.children].entries()) r.classList.toggle('selected', j === sel);
        }
      };
      list.append(row);
    });
    list.children[sel]?.scrollIntoView({ block: 'nearest' });
  };

  let first = true;
  const update = () => {
    if (!backdrop.isConnected) return; // kết quả về sau khi đã đóng
    items = opts.items(input.value);
    sel = first && opts.initialIndex ? Math.min(opts.initialIndex(items), Math.max(items.length - 1, 0)) : 0;
    first = false;
    render();
  };

  const pick = (i: number) => {
    const it = items[i];
    if (!it) return;
    close(false);
    opts.onPick(it, input.value);
  };

  input.addEventListener('input', update);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (opts.onKey?.(e, items[sel], items)) {
      e.preventDefault();
      close(false);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!items.length) return;
      sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render();
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      e.preventDefault();
      sel = Math.max(0, Math.min(items.length - 1, sel + (e.key === 'PageDown' ? 10 : -10)));
      render();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      pick(sel);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  });
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close();
  });

  document.body.append(backdrop);
  input.focus();
  update();
  return { refresh: update };
}

function highlight(text: string, positions: number[], className: string) {
  const span = el('span', className);
  if (!positions.length) {
    span.textContent = text;
    return span;
  }
  const set = new Set(positions);
  let buf = '';
  let inMatch = false;
  const flush = () => {
    if (!buf) return;
    span.append(inMatch ? el('b', '', buf) : document.createTextNode(buf));
    buf = '';
  };
  for (let i = 0; i < text.length; i++) {
    const m = set.has(i);
    if (m !== inMatch) {
      flush();
      inMatch = m;
    }
    buf += text[i];
  }
  flush();
  return span;
}
