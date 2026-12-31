// Thành phần UI nhỏ: hộp thoại chọn, menu chuột phải, thông báo.
import { showInExplorer } from './api';

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

export interface ChoiceButton<T> {
  label: string;
  value: T;
  primary?: boolean;
}

/** Hộp thoại có nhiều nút. Esc / click ra ngoài trả về `cancelValue`. */
export function choose<T>(
  title: string,
  message: string,
  buttons: ChoiceButton<T>[],
  cancelValue: T,
): Promise<T> {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const backdrop = el('div', 'modal-backdrop');
    const box = el('div', 'modal');
    box.append(el('div', 'modal-title', title), el('div', 'modal-message', message));
    const row = el('div', 'modal-buttons');
    let primaryBtn: HTMLButtonElement | null = null;

    const done = (v: T) => {
      window.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      prevFocus?.focus();
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        done(cancelValue);
      }
    };

    for (const b of buttons) {
      const btn = el('button', b.primary ? 'primary' : '', b.label);
      btn.onclick = () => done(b.value);
      row.append(btn);
      if (b.primary) primaryBtn = btn;
    }
    box.append(row);
    backdrop.append(box);
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) done(cancelValue);
    });
    window.addEventListener('keydown', onKey, true);
    document.body.append(backdrop);
    (primaryBtn ?? row.querySelector('button'))?.focus();
  });
}

/**
 * Hộp thoại nhập một dòng. Enter xác nhận, Esc huỷ (trả về null).
 * `selectEnd`: chỉ chọn sẵn tới vị trí này (ví dụ phần tên trước đuôi file).
 */
export function promptText(title: string, initial = '', selectEnd?: number): Promise<string | null> {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const backdrop = el('div', 'modal-backdrop');
    const box = el('div', 'modal');
    const input = el('input', 'modal-input');
    input.value = initial;
    input.spellcheck = false;
    box.append(el('div', 'modal-title', title), input);
    backdrop.append(box);

    const done = (v: string | null) => {
      backdrop.remove();
      prevFocus?.focus();
      resolve(v);
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        done(input.value.trim() || null);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        done(null);
      }
    });
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) done(null);
    });
    document.body.append(backdrop);
    input.focus();
    input.setSelectionRange(0, selectEnd ?? initial.length);
  });
}

export interface MenuItem {
  label: string;
  action: () => void;
  /** Phím tắt hiển thị bên phải (chỉ để nhắc) */
  hint?: string;
  separator?: boolean;
}

export function openInExplorer(path: string) {
  showInExplorer(path).catch((e) => toast(String(e), 'error'));
}

/** Mục menu "Mở trong File Explorer" (dùng chung cho mọi menu có đường dẫn) */
export const explorerItem = (path: string): MenuItem => ({
  label: 'Mở trong File Explorer',
  action: () => openInExplorer(path),
});

let openMenu: HTMLElement | null = null;

export function closeMenu() {
  openMenu?.remove();
  openMenu = null;
}

export function showMenu(x: number, y: number, items: MenuItem[]) {
  closeMenu();
  const menu = el('div', 'context-menu');
  for (const it of items) {
    if (it.separator) menu.append(el('div', 'context-separator'));
    const row = el('div', 'context-item');
    row.append(el('span', '', it.label));
    if (it.hint) row.append(el('span', 'context-hint', it.hint));
    row.onclick = () => {
      closeMenu();
      it.action();
    };
    menu.append(row);
  }
  document.body.append(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
  openMenu = menu;
}

window.addEventListener('mousedown', (e) => {
  if (openMenu && !openMenu.contains(e.target as Node)) closeMenu();
});
window.addEventListener('blur', closeMenu);

/** Có hộp thoại / menu nào nằm trên `own` không (để phím Esc chỉ đóng lớp trên cùng). */
export function coveredByPopup(own?: HTMLElement) {
  const layers = [...document.querySelectorAll<HTMLElement>('.modal-backdrop, .qp-backdrop, .context-menu')];
  const top = layers[layers.length - 1];
  return !!top && top !== own;
}

/** "Hôm nay 10:05", "Hôm qua 9:00", "03/12/2026 14:20" (ms) */
export function fmtTime(ms: number) {
  const d = new Date(ms);
  const time = d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  const day = new Date();
  if (d.toDateString() === day.toDateString()) return `Hôm nay ${time}`;
  day.setDate(day.getDate() - 1);
  if (d.toDateString() === day.toDateString()) return `Hôm qua ${time}`;
  return `${d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' })} ${time}`;
}

let toastTimer: number | undefined;

/** Thông báo ngắn ở góc dưới. */
export function toast(message: string, kind: 'info' | 'error' = 'info') {
  let t = document.getElementById('toast');
  if (!t) {
    t = el('div');
    t.id = 'toast';
    document.body.append(t);
  }
  t.className = `toast ${kind}`;
  t.textContent = message;
  t.style.display = 'block';
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t!.style.display = 'none'), kind === 'error' ? 6000 : 3000);
}

// ---------- Việc đang chạy ở thanh trạng thái (git fetch, update, push...) ----------

interface StatusTask {
  label: string;
  start: number;
}
const statusTasks: StatusTask[] = [];
let statusTimer: number | undefined;

function renderStatusTasks() {
  let s = document.getElementById('status-task');
  if (!s) {
    s = el('span');
    s.id = 'status-task';
    const anchor = document.getElementById('status-left');
    anchor ? anchor.before(s) : document.getElementById('statusbar')?.append(s);
  }
  const t = statusTasks[statusTasks.length - 1];
  if (!t) {
    s.style.display = 'none';
    window.clearInterval(statusTimer);
    statusTimer = undefined;
    return;
  }
  const secs = Math.floor((Date.now() - t.start) / 1000);
  s.style.display = '';
  s.innerHTML = '<i class="codicon codicon-loading status-spin"></i>';
  s.append(t.label + (secs >= 1 ? ` · ${secs}s` : '') + (statusTasks.length > 1 ? ` (+${statusTasks.length - 1})` : ''));
  s.title = statusTasks.map((x) => x.label).join('\n');
}

/** Hiện một việc đang chạy ở thanh trạng thái (biểu tượng xoay + số giây). Gọi hàm trả về khi xong. */
export function statusTask(label: string): () => void {
  const t: StatusTask = { label, start: Date.now() };
  statusTasks.push(t);
  if (statusTimer === undefined) statusTimer = window.setInterval(renderStatusTasks, 1000);
  renderStatusTasks();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const i = statusTasks.indexOf(t);
    if (i >= 0) statusTasks.splice(i, 1);
    renderStatusTasks();
  };
}

/** Chạy promise và hiện ở thanh trạng thái trong lúc chờ. */
export async function withStatus<T>(label: string, p: Promise<T>): Promise<T> {
  const end = statusTask(label);
  try {
    return await p;
  } finally {
    end();
  }
}
