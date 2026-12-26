// Nhánh Git (kiểu WebStorm): tạo nhánh mới, Update Project (Ctrl+T), update từng nhánh.
import {
  BranchInfo,
  BranchList,
  gitBranches,
  gitCheckout,
  gitCreateBranch,
  gitDeleteBranch,
  gitFetch,
  gitMergeIntoCurrent,
  gitRenameBranch,
  gitUpdateBranch,
  gitUpdateProject,
} from './api';
import { choose, coveredByPopup, el, withStatus } from './ui';

export interface BranchProject {
  root: string;
  name: string;
}

/**
 * Chạy một thao tác git (CommitPanel lo trạng thái bận, lưu file, làm mới, báo lỗi).
 * `done`: câu báo khi xong. Trả về true nếu thành công.
 */
export type RunGit = (label: string, op: () => Promise<string>, done: (output: string) => string) => Promise<boolean>;

const MODE_KEY = 'ge.git.updateRebase';

function rebaseMode() {
  return localStorage.getItem(MODE_KEY) === '1';
}

/** Bộ khung hộp thoại: Esc / click ra ngoài để đóng, Enter để xác nhận. */
export function dialog(title: string, cls: string) {
  const prevFocus = document.activeElement as HTMLElement | null;
  const backdrop = el('div', 'modal-backdrop');
  const box = el('div', `modal git-dialog ${cls}`);
  box.append(el('div', 'modal-title', title));
  backdrop.append(box);
  let onEnter: (() => void) | null = null;
  let extraKey: ((e: KeyboardEvent) => boolean) | null = null;
  const close = () => {
    backdrop.remove();
    window.removeEventListener('keydown', onKey, true);
    prevFocus?.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (coveredByPopup(backdrop)) return;
    let handled = true;
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement) && !(e.target instanceof HTMLSelectElement))
      onEnter?.();
    else if (!extraKey?.(e)) handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  window.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
  return {
    box,
    close,
    set onEnter(f: () => void) {
      onEnter = f;
    },
    set onKey(f: (e: KeyboardEvent) => boolean) {
      extraKey = f;
    },
  };
}

export function buttonsRow(...buttons: HTMLButtonElement[]) {
  const row = el('div', 'modal-buttons');
  row.append(...buttons);
  return row;
}

/** Chọn Merge / Rebase (nhớ lựa chọn cho các lần sau). */
function modeChooser(onChange?: () => void) {
  const wrap = el('div', 'git-mode');
  const make = (label: string, title: string, rebase: boolean) => {
    const l = el('label', 'cm-option');
    const r = el('input');
    r.type = 'radio';
    r.name = 'git-mode';
    r.checked = rebaseMode() === rebase;
    r.onchange = () => {
      localStorage.setItem(MODE_KEY, rebase ? '1' : '0');
      onChange?.();
    };
    l.append(r, document.createTextNode(label));
    l.title = title;
    return l;
  };
  wrap.append(
    make('Merge', 'git merge: giữ nguyên lịch sử, tạo merge commit nếu hai bên đều có commit mới', false),
    make('Rebase', 'git rebase: đặt các commit local lên trên commit mới của remote (lịch sử thẳng)', true),
  );
  return wrap;
}

// ---------- Tạo nhánh ----------

export async function newBranchDialog(p: BranchProject, run: RunGit, from?: string) {
  let list: BranchList;
  try {
    list = await gitBranches(p.root);
  } catch (e) {
    await run('', () => Promise.reject(e), () => '');
    return;
  }
  const d = dialog(from && from !== list.current ? `Tạo nhánh mới từ ${from}` : 'Tạo nhánh mới', 'branch-new');
  const name = el('input', 'modal-input');
  name.spellcheck = false;
  name.placeholder = 'Tên nhánh, ví dụ feature/abc';

  const baseRow = el('label', 'git-field');
  const base = el('select', 'git-select');
  const cur = list.current;
  base.append(new Option(cur ? `${cur} (nhánh hiện tại)` : 'HEAD (detached)', ''));
  const localGroup = el('optgroup');
  localGroup.label = 'Nhánh local';
  for (const b of list.local) if (b.name !== cur) localGroup.append(new Option(b.name, b.name));
  const remoteGroup = el('optgroup');
  remoteGroup.label = 'Nhánh remote';
  for (const r of list.remote) remoteGroup.append(new Option(r, r));
  if (localGroup.children.length) base.append(localGroup);
  if (remoteGroup.children.length) base.append(remoteGroup);
  if (from && from !== cur) {
    const known = [...base.options].some((o) => o.value === from);
    if (!known) base.append(new Option(from, from));
    base.value = from;
  }
  baseRow.append(el('span', '', 'Tạo từ'), base);

  const checkoutLabel = el('label', 'cm-option');
  const checkout = el('input');
  checkout.type = 'checkbox';
  checkout.checked = true;
  checkoutLabel.append(checkout, document.createTextNode('Checkout nhánh mới'));
  checkoutLabel.title = 'Chuyển sang nhánh mới ngay (thay đổi chưa commit được mang theo)';

  const error = el('div', 'git-error');
  const ok = el('button', 'primary', 'Tạo');
  const cancel = el('button', '', 'Huỷ');
  d.box.append(name, baseRow, checkoutLabel, error, buttonsRow(ok, cancel));

  const validate = branchNameField(name, error, ok, new Set(list.local.map((b) => b.name)));
  const submit = async () => {
    validate();
    if (ok.disabled) return;
    const branch = sanitizeBranch(name.value, true);
    const from = base.value || null;
    const doCheckout = checkout.checked;
    d.close();
    await run(
      doCheckout ? `Đang tạo và checkout ${branch}…` : `Đang tạo nhánh ${branch}…`,
      () => gitCreateBranch({ root: p.root, name: branch, base: from, checkout: doCheckout }),
      () => (doCheckout ? `Đã tạo và chuyển sang nhánh ${branch}` : `Đã tạo nhánh ${branch}`),
    );
  };
  ok.onclick = () => void submit();
  cancel.onclick = d.close;
  d.onEnter = () => void submit();
  name.focus();
}

/**
 * Ô nhập tên nhánh: tự sửa tên (bỏ dấu tiếng Việt, khoảng trắng / ký tự cấm thành "-", giữ vị trí con trỏ),
 * báo lỗi trùng tên / tên không hợp lệ, bật tắt nút `ok`. Trả về hàm kiểm tra.
 */
function branchNameField(name: HTMLInputElement, error: HTMLElement, ok: HTMLButtonElement, exists: Set<string>) {
  // Chỉ sửa khi xong một từ (gõ dấu cách, ký tự phân cách), khi dán hoặc rời ô: sửa giữa chừng
  // sẽ làm rối bộ gõ tiếng Việt (Unikey/Telex đang ghép dấu cho từ đó).
  const fixName = () => {
    const v = name.value;
    const at = name.selectionStart ?? v.length;
    const fixed = sanitizeBranch(v);
    if (fixed === v) return;
    const caret = sanitizeBranch(v.slice(0, at)).length;
    name.value = fixed;
    name.setSelectionRange(caret, caret);
  };
  name.addEventListener('input', (e) => {
    const ev = e as InputEvent;
    if (ev.isComposing) return;
    const paste = ev.inputType === 'insertFromPaste' || ev.inputType === 'insertFromDrop';
    if (paste || (ev.data && /[^\p{L}\p{M}\p{N}]/u.test(ev.data))) fixName();
  });
  name.addEventListener('compositionend', fixName);
  name.addEventListener('blur', fixName);
  const validate = () => {
    const v = sanitizeBranch(name.value, true);
    let msg = '';
    if (exists.has(v)) msg = `Nhánh ${v} đã tồn tại`;
    else if (v && (/\s/.test(v) || /\.\.|[~^:?*[\\]|@\{|^[-/.]|[/.]$|\.lock$|\/\//.test(v)))
      msg = 'Tên nhánh không hợp lệ';
    error.textContent = msg;
    ok.disabled = !v || !!msg;
  };
  name.addEventListener('input', validate);
  validate();
  return validate;
}

// ---------- Đổi tên / xoá nhánh ----------

export function renameBranchDialog(p: BranchProject, list: BranchList, from: string, run: RunGit) {
  const d = dialog(`Đổi tên nhánh ${from}`, 'branch-new');
  const name = el('input', 'modal-input');
  name.spellcheck = false;
  name.value = from;
  const error = el('div', 'git-error');
  const ok = el('button', 'primary', 'Đổi tên');
  const cancel = el('button', '', 'Huỷ');
  d.box.append(name, error, buttonsRow(ok, cancel));
  const exists = new Set(list.local.map((b) => b.name).filter((n) => n !== from));
  const validate = branchNameField(name, error, ok, exists);
  const submit = async () => {
    validate();
    const to = sanitizeBranch(name.value, true);
    if (ok.disabled) return;
    d.close();
    if (to === from) return;
    await run(`Đang đổi tên ${from} → ${to}…`, () => gitRenameBranch(p.root, from, to), () => `Đã đổi tên nhánh ${from} thành ${to}`);
  };
  ok.onclick = () => void submit();
  cancel.onclick = d.close;
  d.onEnter = () => void submit();
  name.focus();
  name.select();
}

const CANCELLED = '\0cancelled';

export async function deleteBranch(p: BranchProject, branch: string, run: RunGit) {
  const yes = await choose('Xoá nhánh', `Xoá nhánh local ${branch}? (nhánh trên remote giữ nguyên)`, [
    { label: 'Xoá', value: true, primary: true },
    { label: 'Huỷ', value: false },
  ], false);
  if (!yes) return;
  await run(
    `Đang xoá nhánh ${branch}…`,
    async () => {
      try {
        return await gitDeleteBranch(p.root, branch, false);
      } catch (e) {
        if (!/not fully merged/i.test(String(e))) throw e;
        const force = await choose(
          'Nhánh chưa được merge',
          `Nhánh ${branch} có commit chưa được merge vào nhánh hiện tại hay upstream của nó. Vẫn xoá? (các commit đó sẽ mất khỏi danh sách nhánh)`,
          [
            { label: 'Vẫn xoá', value: true, primary: true },
            { label: 'Huỷ', value: false },
          ],
          false,
        );
        return force ? gitDeleteBranch(p.root, branch, true) : CANCELLED;
      }
    },
    (out) => (out === CANCELLED ? `Giữ nguyên nhánh ${branch}` : `Đã xoá nhánh ${branch}`),
  );
}

/**
 * Biến chuỗi bất kỳ thành tên nhánh Git hợp lệ: "IES-123 Hiển thị cấu trúc API" → "IES-123-Hien-thi-cau-truc-API".
 * Khi đang gõ (final = false) giữ "-" / "/" / "." ở cuối để gõ tiếp; final = true thì cắt gọn hai đầu.
 */
export function sanitizeBranch(v: string, final = false): string {
  let s = v
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // dấu thanh, dấu mũ...
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/@\{/g, '-')
    .replace(/[\s~^:?*[\]\\\x00-\x1f\x7f]+/g, '-') // khoảng trắng và ký tự Git cấm
    .replace(/[^\x20-\x7e]/g, '') // ký tự ngoài ASCII còn sót
    .replace(/\.{2,}/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/-{2,}/g, '-')
    .replace(/\/\./g, '/')
    .replace(/\.\//g, '/')
    .replace(/^[-./]+/, '');
  if (final) {
    s = s.replace(/[-./]+$/, '').replace(/\.lock$/i, '');
    if (s === '@') s = '';
  }
  return s;
}

// ---------- Update Project ----------

export async function updateProjectDialog(p: BranchProject, run: RunGit) {
  let list: BranchList;
  try {
    list = await gitBranches(p.root);
  } catch (e) {
    await run('', () => Promise.reject(e), () => '');
    return;
  }
  const cur = list.local.find((b) => b.name === list.current);
  const d = dialog('Update Project', 'update-project');
  const msg = el('div', 'modal-message');
  if (!list.current) msg.textContent = 'Đang ở detached HEAD — Update Project chỉ fetch remote.';
  else if (!cur?.upstream) msg.textContent = `Nhánh ${list.current} chưa có upstream — Update Project chỉ fetch remote.`;
  else msg.textContent = `Fetch mọi remote rồi cập nhật ${list.current} từ ${cur.upstream}. Thay đổi chưa commit được cất tạm rồi trả lại.`;
  const ok = el('button', 'primary', 'Update');
  ok.title = 'Update (Enter)';
  const cancel = el('button', '', 'Huỷ');
  d.box.append(msg);
  if (cur?.upstream) d.box.append(modeChooser());
  d.box.append(buttonsRow(ok, cancel));
  const submit = async () => {
    d.close();
    const rebase = rebaseMode();
    if (!cur?.upstream) {
      await run('Update Project: đang fetch…', () => gitFetch(p.root), () => 'Đã fetch mọi remote');
      return;
    }
    await run(
      `Update Project: fetch + ${rebase ? 'rebase' : 'merge'} ${list.current}…`,
      () => gitUpdateProject(p.root, rebase),
      (out) => summary(out, `Đã update ${list.current}`),
    );
  };
  ok.onclick = () => void submit();
  cancel.onclick = d.close;
  d.onEnter = () => void submit();
  ok.focus();
}

/** Câu báo ngắn từ output của merge/rebase. */
function summary(out: string, fallback: string) {
  if (/up to date|up-to-date/i.test(out)) return 'Đã là bản mới nhất';
  if (/Fast-forward/i.test(out)) return `${fallback} (fast-forward)`;
  if (/Successfully rebased/i.test(out)) return `${fallback} (rebase)`;
  return fallback;
}

// ---------- Update nhánh hiện tại ----------

/** Fetch remote của nhánh hiện tại rồi merge/rebase với upstream (theo chế độ đã chọn ở Update Project). */
export async function updateCurrentBranch(p: BranchProject, branch: string, run: RunGit) {
  const rebase = rebaseMode();
  await run(
    `Update ${branch}: fetch + ${rebase ? 'rebase' : 'merge'}…`,
    () => gitUpdateBranch(p.root, branch, rebase),
    (out) => summary(out, `Đã update ${branch}`),
  );
}

// ---------- Checkout nhánh ----------

export async function checkoutDialog(p: BranchProject, run: RunGit) {
  let list: BranchList;
  try {
    list = await gitBranches(p.root);
  } catch (e) {
    await run('', () => Promise.reject(e), () => '');
    return;
  }
  const d = dialog(`Checkout — ${p.name}`, 'update-branch');
  const head = el('div', 'git-branch-head');
  const fetchState = el('span', 'git-fetch-state', 'Đang fetch remote…');
  head.append(el('span', '', 'Chọn nhánh để checkout, hoặc đưa vào nhánh hiện tại'), fetchState);
  const listEl = el('div', 'git-branch-list');
  listEl.tabIndex = 0;
  const mergeBtn = el('button', '', 'Merge vào nhánh hiện tại');
  const checkoutBtn = el('button', 'primary', 'Checkout');
  const cancel = el('button', '', 'Đóng');
  const mode = modeChooser(() => refreshButtons());
  const footer = el('div', 'git-branch-footer');
  footer.append(mode, buttonsRow(checkoutBtn, mergeBtn, cancel));
  d.box.append(head, listEl, footer);

  let sel = Math.max(0, list.local.findIndex((b) => b.name === list.current));
  let rows: HTMLElement[] = [];

  const selected = (): BranchInfo | undefined => list.local[sel];
  /** Ref để merge vào nhánh hiện tại: upstream (mới fetch) nếu có, không thì nhánh local */
  const mergeRef = (b: BranchInfo) => (b.upstream && !b.gone ? b.upstream : b.name);

  const refreshButtons = () => {
    const b = selected();
    const isCur = !!b && b.name === list.current;
    const rebase = rebaseMode();
    mergeBtn.textContent = rebase ? 'Rebase nhánh hiện tại lên' : 'Merge vào nhánh hiện tại';
    mergeBtn.disabled = !b || isCur || !list.current;
    mergeBtn.title = b && list.current && !isCur
      ? rebase
        ? `git rebase ${mergeRef(b)} (đặt commit của ${list.current} lên trên ${mergeRef(b)})`
        : `git merge ${mergeRef(b)} vào ${list.current}`
      : '';
    checkoutBtn.disabled = !b || isCur;
  };

  const render = () => {
    listEl.replaceChildren();
    rows = [];
    list.local.forEach((b, i) => {
      const row = el('div', 'git-branch-row');
      const isCur = b.name === list.current;
      const icon = el('i', `codicon codicon-${isCur ? 'check' : 'git-branch'}`);
      const name = el('span', 'git-branch-name', b.name);
      const up = el('span', 'git-branch-upstream', b.upstream ? (b.gone ? `${b.upstream} (đã xoá)` : b.upstream) : 'chưa có upstream');
      const track = el('span', 'git-branch-track');
      if (b.behind) track.append(el('span', 'behind', `↓${b.behind}`));
      if (b.ahead) track.append(el('span', 'ahead', `↑${b.ahead}`));
      row.append(icon, name, up, track);
      row.classList.toggle('current', isCur);
      row.title = `${b.name}${isCur ? ' (nhánh hiện tại)' : ''}${b.behind ? `\nChậm ${b.behind} commit so với remote` : ''}${b.ahead ? `\nCó ${b.ahead} commit chưa push` : ''}`;
      row.onmousedown = () => select(i);
      row.ondblclick = () => void doCheckout();
      rows.push(row);
      listEl.append(row);
    });
    if (!list.local.length) listEl.append(el('div', 'cm-empty', 'Repo chưa có nhánh nào'));
    rows[sel]?.classList.add('selected');
    refreshButtons();
  };
  const select = (i: number) => {
    if (i < 0 || i >= rows.length) return;
    rows[sel]?.classList.remove('selected');
    sel = i;
    rows[i].classList.add('selected');
    rows[i].scrollIntoView({ block: 'nearest' });
    refreshButtons();
  };

  const doMerge = async () => {
    const b = selected();
    if (!b || mergeBtn.disabled) return;
    d.close();
    const ref = mergeRef(b);
    const rebase = rebaseMode();
    await run(
      rebase ? `Đang rebase ${list.current} lên ${ref}…` : `Đang merge ${ref} vào ${list.current}…`,
      () => gitMergeIntoCurrent(p.root, ref, rebase),
      (out) => summary(out, rebase ? `Đã rebase ${list.current} lên ${ref}` : `Đã merge ${ref} vào ${list.current}`),
    );
  };
  const doCheckout = async () => {
    const b = selected();
    if (!b || checkoutBtn.disabled) return;
    d.close();
    await run(`Đang checkout ${b.name}…`, () => gitCheckout(p.root, b.name), () => `Đã chuyển sang nhánh ${b.name}`);
  };

  mergeBtn.onclick = () => void doMerge();
  checkoutBtn.onclick = () => void doCheckout();
  cancel.onclick = d.close;
  d.onEnter = () => void doCheckout();
  d.onKey = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      select(Math.max(0, Math.min(rows.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1))));
      return true;
    }
    return false;
  };
  render();
  listEl.focus();

  // Fetch để biết nhánh nào đang chậm so với remote, rồi vẽ lại (giữ nhánh đang chọn)
  try {
    await withStatus(`Đang fetch remote (${p.name})…`, gitFetch(p.root));
    const keep = selected()?.name;
    list = await gitBranches(p.root);
    sel = Math.max(0, list.local.findIndex((b) => b.name === keep));
    fetchState.textContent = '';
    if (document.body.contains(listEl)) render();
  } catch (e) {
    fetchState.textContent = 'Fetch thất bại';
    fetchState.title = String(e);
    fetchState.classList.add('error');
  }
}

// ---------- Popup nhánh (bấm vào tên nhánh) ----------

export interface BranchPopupActions {
  run: RunGit;
  /** Hộp thoại Push cho một nhánh local */
  push(branch: string): void;
  updateProject(): void;
  newBranch(): void;
  checkoutDialog(): void;
}

interface SubItem {
  label: string;
  hint?: string;
  disabled?: boolean;
  title?: string;
  separator?: boolean;
  action: () => void;
}

type GroupKey = 'recent' | 'local' | 'remote';
type PopupRow =
  | { kind: 'action'; label: string; icon: string; hint?: string; action: () => void }
  | { kind: 'group'; key: GroupKey; label: string; count: number }
  | { kind: 'branch'; name: string; group: GroupKey; info?: BranchInfo };

const COLLAPSE_KEY = 'ge.branchPopup.collapsed';

function collapsedGroups(): Record<GroupKey, boolean> {
  try {
    return { recent: false, local: false, remote: true, ...JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? '{}') };
  } catch {
    return { recent: false, local: false, remote: true };
  }
}

/** Tô phần khớp với chuỗi lọc. */
function highlight(text: string, q: string) {
  const span = el('span', 'bp-name');
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) {
    span.textContent = text;
    return span;
  }
  span.append(text.slice(0, i), el('mark', 'bp-match', text.slice(i, i + q.length)), text.slice(i + q.length));
  return span;
}

let closePopup: (() => void) | null = null;

/**
 * Popup nhánh kiểu WebStorm: ô lọc, thao tác chung, nhóm Recent / Local / Remote.
 * Chọn một nhánh để mở menu con: Checkout, New Branch from…, Update, Push…, Rename…, Delete.
 */
export function branchPopup(p: BranchProject, x: number, y: number, actions: BranchPopupActions) {
  closePopup?.();
  // Mở popup ngay, danh sách nhánh nạp nền (hiện "Đang tải…" trong lúc chờ)
  let list: BranchList = { current: null, local: [], remote: [], recent: [] };
  let loading = true;
  let loadError = '';
  let alive = true;
  const prevFocus = document.activeElement as HTMLElement | null;
  const collapsed = collapsedGroups();
  let localByName = new Map<string, BranchInfo>();

  const popup = el('div', 'branch-popup');
  const searchRow = el('div', 'bp-search');
  searchRow.append(el('i', 'codicon codicon-search'));
  const input = el('input', 'bp-input');
  input.spellcheck = false;
  input.placeholder = 'Lọc nhánh';
  const clear = el('i', 'codicon codicon-close bp-clear');
  clear.title = 'Xoá bộ lọc';
  clear.style.visibility = 'hidden';
  const fetchBtn = el('i', 'codicon codicon-repo-fetch bp-fetch');
  const FETCH_TITLE = 'Fetch mọi remote (lấy nhánh mới về)';
  fetchBtn.title = FETCH_TITLE;
  searchRow.append(input, clear, fetchBtn);
  const listEl = el('div', 'bp-list');
  popup.append(searchRow, listEl);
  let sub: HTMLElement | null = null;
  let subItems: { item: SubItem; row: HTMLElement }[] = [];
  let subSel = -1;
  let subFor: string | null = null;

  let rows: { row: PopupRow; el: HTMLElement }[] = [];
  let sel = -1;

  const close = () => {
    alive = false;
    popup.remove();
    closeSub();
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('mousedown', onDown, true);
    window.removeEventListener('blur', close);
    closePopup = null;
    if (document.activeElement === input || !document.activeElement || document.activeElement === document.body)
      prevFocus?.focus();
  };
  closePopup = close;
  const run = (f: () => void) => {
    close();
    f();
  };

  const branchRow = (b: { name: string; group: GroupKey; info?: BranchInfo }, q: string) => {
    const r = el('div', 'bp-row bp-branch');
    const isCur = b.group !== 'remote' && b.name === list.current;
    r.classList.toggle('current', isCur);
    const icon = el('i', `codicon codicon-${isCur ? 'check' : b.group === 'remote' ? 'cloud' : 'git-branch'}`);
    r.append(icon, highlight(b.name, q));
    const track = el('span', 'git-branch-track');
    if (b.info?.behind) track.append(el('span', 'behind', `↓${b.info.behind}`));
    if (b.info?.ahead) track.append(el('span', 'ahead', `↑${b.info.ahead}`));
    r.append(track);
    const up = b.info?.upstream ? (b.info.gone ? `${b.info.upstream} (đã xoá)` : b.info.upstream) : '';
    r.append(el('span', 'bp-upstream', up), el('i', 'codicon codicon-chevron-right bp-more'));
    r.title =
      `${b.name}${isCur ? ' (nhánh hiện tại)' : ''}` +
      (b.info?.behind ? `\nChậm ${b.info.behind} commit so với remote` : '') +
      (b.info?.ahead ? `\nCó ${b.info.ahead} commit chưa push` : '');
    return r;
  };

  const render = () => {
    const q = input.value.trim();
    const ql = q.toLowerCase();
    clear.style.visibility = q ? '' : 'hidden';
    const keep = rows[sel]?.row;
    const keepKey = keep?.kind === 'branch' ? `${keep.group}:${keep.name}` : keep?.kind === 'group' ? keep.key : keep?.kind === 'action' ? keep.label : null;
    listEl.replaceChildren();
    rows = [];
    const add = (row: PopupRow, e: HTMLElement) => {
      const i = rows.length;
      rows.push({ row, el: e });
      e.onmousemove = () => {
        if (sel !== i) select(i, false);
        if (row.kind === 'branch' && sub && subFor !== `${row.group}:${row.name}`) scheduleSub(i);
      };
      e.onclick = () => activate(i, true);
      listEl.append(e);
    };
    if (!q) {
      const acts: PopupRow[] = [
        { kind: 'action', label: 'Update Project…', icon: 'arrow-down', hint: 'Ctrl+T', action: actions.updateProject },
        { kind: 'action', label: 'Nhánh mới…', icon: 'add', action: actions.newBranch },
        { kind: 'action', label: 'Checkout / Merge…', icon: 'git-merge', action: actions.checkoutDialog },
      ];
      if (list.current)
        acts.push({ kind: 'action', label: 'Push…', icon: 'arrow-up', hint: 'Ctrl+Shift+K', action: () => actions.push(list.current!) });
      for (const a of acts) {
        if (a.kind !== 'action') continue;
        const r = el('div', 'bp-row bp-action');
        r.append(el('i', `codicon codicon-${a.icon}`), el('span', 'bp-name', a.label));
        if (a.hint) r.append(el('span', 'bp-hint', a.hint));
        add(a, r);
      }
      listEl.append(el('div', 'bp-separator'));
    }
    const groups: { key: GroupKey; label: string; names: string[] }[] = [
      { key: 'recent', label: 'Recent', names: list.recent },
      { key: 'local', label: 'Local', names: list.local.map((b) => b.name) },
      { key: 'remote', label: 'Remote', names: list.remote },
    ];
    let any = false;
    for (const g of groups) {
      const names = q ? g.names.filter((n) => n.toLowerCase().includes(ql)) : g.names;
      if (!names.length) continue;
      any = true;
      // Khi đang lọc: mở hết các nhóm có kết quả
      const open = !!q || !collapsed[g.key];
      const h = el('div', 'bp-row bp-group');
      h.append(el('i', `codicon codicon-chevron-${open ? 'down' : 'right'}`), el('span', 'bp-name', g.label));
      if (!open) h.append(el('span', 'bp-count', String(names.length)));
      add({ kind: 'group', key: g.key, label: g.label, count: names.length }, h);
      if (!open) continue;
      for (const name of names) {
        const b = { name, group: g.key, info: g.key === 'remote' ? undefined : localByName.get(name) };
        add({ kind: 'branch', ...b }, branchRow(b, q));
      }
    }
    if (loading) {
      const l = el('div', 'bp-empty bp-loading');
      l.append(el('i', 'codicon codicon-loading status-spin'), document.createTextNode('Đang tải nhánh…'));
      listEl.append(l);
    } else if (loadError) {
      const l = el('div', 'bp-empty error', 'Không đọc được danh sách nhánh');
      l.title = loadError;
      listEl.append(l);
    } else if (!any) {
      const empty = el('div', 'bp-empty', q ? `Không có nhánh nào khớp “${q}”` : 'Repo chưa có nhánh nào');
      if (q) {
        const f = el('span', 'bp-link', 'Fetch remote');
        f.onclick = () => void doFetch();
        empty.append(' — ', f);
      }
      listEl.append(empty);
    }
    // Giữ dòng đang chọn; khi lọc thì chọn nhánh khớp đầu tiên
    let i = rows.findIndex(({ row }) =>
      row.kind === 'branch' ? `${row.group}:${row.name}` === keepKey : row.kind === 'group' ? row.key === keepKey : row.kind === 'action' && row.label === keepKey,
    );
    if (q && (i < 0 || rows[i].row.kind !== 'branch')) i = rows.findIndex(({ row }) => row.kind === 'branch');
    sel = -1;
    if (i >= 0) select(i, true);
    else if (rows.length) select(0, true);
  };

  const select = (i: number, scroll: boolean) => {
    if (i < 0 || i >= rows.length) return;
    rows[sel]?.el.classList.remove('selected');
    sel = i;
    rows[i].el.classList.add('selected');
    if (scroll) rows[i].el.scrollIntoView({ block: 'nearest' });
  };

  const toggleGroup = (key: GroupKey, open?: boolean) => {
    if (input.value.trim()) return;
    collapsed[key] = open === undefined ? !collapsed[key] : !open;
    localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsed));
    render();
  };

  /** Enter / click: chạy thao tác, mở/đóng nhóm, mở menu con của nhánh. */
  const activate = (i: number, mouse: boolean) => {
    const r = rows[i]?.row;
    if (!r) return;
    if (r.kind === 'action') run(r.action);
    else if (r.kind === 'group') toggleGroup(r.key);
    else {
      select(i, false);
      openSub(i, !mouse);
    }
  };

  // ----- Menu con của một nhánh -----

  function subMenuItems(r: Extract<PopupRow, { kind: 'branch' }>): SubItem[] {
    const name = r.name;
    const isRemote = r.group === 'remote';
    const isCur = !isRemote && name === list.current;
    const items: SubItem[] = [];
    if (!isCur) {
      // Nhánh remote "origin/x" → checkout thành nhánh local "x"
      const target = isRemote ? name.slice(name.indexOf('/') + 1) : name;
      items.push({
        label: 'Checkout',
        title: isRemote ? `Chuyển sang nhánh local ${target} (tạo mới, theo dõi ${name}, nếu chưa có)` : '',
        action: () => void actions.run(`Đang checkout ${name}…`, () => gitCheckout(p.root, name), () => `Đã chuyển sang nhánh ${target}`),
      });
    }
    items.push({ label: `New Branch from '${name}'…`, action: () => void newBranchDialog(p, actions.run, name) });
    if (isRemote) return items;
    const info = r.info;
    const noUp = !info?.upstream || info.gone;
    items.push(
      {
        label: 'Update',
        separator: true,
        hint: info?.behind ? `↓${info.behind}` : '',
        disabled: noUp,
        title: noUp
          ? `Nhánh ${name} chưa có upstream`
          : isCur
            ? `Fetch rồi ${rebaseMode() ? 'rebase' : 'merge'} ${name} với ${info!.upstream}`
            : `Fast-forward ${name} theo ${info!.upstream} (không cần checkout)`,
        action: () =>
          void (isCur
            ? updateCurrentBranch(p, name, actions.run)
            : actions.run(`Update ${name}…`, () => gitUpdateBranch(p.root, name, rebaseMode()), (out) => summary(out, `Đã update ${name}`))),
      },
      { label: 'Push…', hint: isCur ? 'Ctrl+Shift+K' : '', action: () => actions.push(name) },
      { label: 'Rename…', hint: 'F2', separator: true, action: () => renameBranchDialog(p, list, name, actions.run) },
      {
        label: 'Delete',
        hint: 'Delete',
        disabled: isCur,
        title: isCur ? 'Không xoá được nhánh đang checkout' : '',
        action: () => void deleteBranch(p, name, actions.run),
      },
    );
    return items;
  }

  let subTimer: number | undefined;
  function scheduleSub(i: number) {
    window.clearTimeout(subTimer);
    subTimer = window.setTimeout(() => openSub(i, false), 180);
  }
  function closeSub() {
    window.clearTimeout(subTimer);
    sub?.remove();
    sub = null;
    subFor = null;
    subItems = [];
    subSel = -1;
  }
  function selectSub(i: number) {
    if (i < 0 || i >= subItems.length) return;
    subItems[subSel]?.row.classList.remove('selected');
    subSel = i;
    subItems[i].row.classList.add('selected');
  }
  function runSub(i: number) {
    const it = subItems[i]?.item;
    if (!it || it.disabled) return;
    run(it.action);
  }
  function openSub(i: number, keyboard: boolean) {
    window.clearTimeout(subTimer);
    const r = rows[i]?.row;
    if (!r || r.kind !== 'branch') return;
    closeSub();
    subFor = `${r.group}:${r.name}`;
    sub = el('div', 'context-menu bp-sub');
    subItems = [];
    for (const it of subMenuItems(r)) {
      if (it.separator) sub.append(el('div', 'context-separator'));
      const row = el('div', 'context-item');
      row.classList.toggle('disabled', !!it.disabled);
      row.append(el('span', '', it.label));
      if (it.hint) row.append(el('span', 'context-hint', it.hint));
      if (it.title) row.title = it.title;
      const k = subItems.length;
      row.onmousemove = () => selectSub(k);
      row.onclick = () => runSub(k);
      subItems.push({ item: it, row });
      sub.append(row);
    }
    sub.onmouseenter = () => window.clearTimeout(subTimer);
    document.body.append(sub);
    const rr = rows[i].el.getBoundingClientRect();
    const pr = popup.getBoundingClientRect();
    const sr = sub.getBoundingClientRect();
    let left = pr.right + 2;
    if (left + sr.width > window.innerWidth - 4) left = Math.max(4, pr.left - sr.width - 2);
    sub.style.left = `${left}px`;
    sub.style.top = `${Math.max(4, Math.min(rr.top - 6, window.innerHeight - sr.height - 4))}px`;
    if (keyboard) selectSub(subItems.findIndex((s) => !s.item.disabled));
  }

  const selectedBranch = () => {
    const r = rows[sel]?.row;
    return r?.kind === 'branch' ? r : null;
  };

  const onKey = (e: KeyboardEvent) => {
    const caretEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
    let handled = true;
    if (sub && subSel >= 0) {
      // Đang ở menu con
      const step = (d: number) => {
        let k = subSel;
        do k += d;
        while (k >= 0 && k < subItems.length && subItems[k].item.disabled);
        if (k >= 0 && k < subItems.length) selectSub(k);
      };
      if (e.key === 'ArrowDown') step(1);
      else if (e.key === 'ArrowUp') step(-1);
      else if (e.key === 'Enter' || e.key === 'ArrowRight') runSub(subSel);
      else if (e.key === 'ArrowLeft' || e.key === 'Escape') closeSub();
      else if (e.key === 'F2' || e.key === 'Delete') {
        const k = subItems.findIndex((s) => s.item.label === (e.key === 'F2' ? 'Rename…' : 'Delete'));
        if (k >= 0) runSub(k);
      } else handled = false;
    } else if (e.key === 'Escape') {
      if (sub) closeSub();
      else close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      closeSub();
      select(Math.max(0, Math.min(rows.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1))), true);
    } else if (e.key === 'PageDown' || e.key === 'PageUp') {
      closeSub();
      select(Math.max(0, Math.min(rows.length - 1, sel + (e.key === 'PageDown' ? 10 : -10))), true);
    } else if (e.key === 'Enter') activate(sel, false);
    else if (e.key === 'ArrowRight' && caretEnd) {
      const r = rows[sel]?.row;
      if (r?.kind === 'branch') openSub(sel, true);
      else if (r?.kind === 'group') toggleGroup(r.key, true);
      else handled = false;
    } else if (e.key === 'ArrowLeft' && !input.value) {
      const r = rows[sel]?.row;
      if (r?.kind === 'group') toggleGroup(r.key, false);
      else if (r?.kind === 'branch') select(rows.findIndex((x) => x.row.kind === 'group' && x.row.key === r.group), true);
      else handled = false;
    } else if (e.key === 'F2' && selectedBranch() && selectedBranch()!.group !== 'remote') {
      const b = selectedBranch()!;
      run(() => renameBranchDialog(p, list, b.name, actions.run));
    } else if (e.key === 'Delete' && !input.value && selectedBranch()) {
      const b = selectedBranch()!;
      if (b.group !== 'remote' && b.name !== list.current) run(() => void deleteBranch(p, b.name, actions.run));
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    } else if (e.target !== input && !e.ctrlKey && !e.altKey && e.key.length === 1) {
      input.focus(); // gõ ký tự ở đâu cũng vào ô lọc
    }
  };
  const onDown = (e: MouseEvent) => {
    const t = e.target as Node;
    if (!popup.contains(t) && !sub?.contains(t)) close();
  };

  input.addEventListener('input', () => {
    closeSub();
    render();
  });
  clear.onmousedown = (e) => e.preventDefault();
  clear.onclick = () => {
    input.value = '';
    render();
    input.focus();
  };
  popup.addEventListener('mousedown', (e) => {
    // Giữ focus ở ô lọc khi bấm vào danh sách
    if (e.target !== input) e.preventDefault();
  });
  listEl.addEventListener('scroll', closeSub);

  /** Đọc lại danh sách nhánh rồi vẽ lại (giữ chữ đang lọc và dòng đang chọn). */
  const load = async (first: boolean) => {
    try {
      const l = await gitBranches(p.root);
      if (!alive) return;
      list = l;
      localByName = new Map(list.local.map((b) => [b.name, b]));
      loadError = '';
    } catch (e) {
      if (!alive) return;
      loadError = String(e);
    }
    loading = false;
    render();
    if (first && !input.value.trim()) {
      // Luôn ở đầu danh sách; chọn sẵn nhánh hiện tại nếu nó đang nằm trong vùng nhìn thấy
      listEl.scrollTop = 0;
      const i = rows.findIndex(({ row }) => row.kind === 'branch' && row.group === 'local' && row.name === list.current);
      if (i >= 0 && rows[i].el.getBoundingClientRect().bottom <= listEl.getBoundingClientRect().bottom) select(i, false);
    }
  };

  let fetching = false;
  const doFetch = async () => {
    if (fetching) return;
    fetching = true;
    fetchBtn.className = 'codicon codicon-loading status-spin bp-fetch busy';
    fetchBtn.title = 'Đang fetch remote…';
    try {
      const ok = await actions.run(`Đang fetch remote (${p.name})…`, () => gitFetch(p.root), () => 'Đã fetch mọi remote');
      if (!alive) return;
      if (ok) await load(false);
      else close(); // nhường chỗ cho hộp thoại báo lỗi git
    } finally {
      fetching = false;
      fetchBtn.className = 'codicon codicon-repo-fetch bp-fetch';
      fetchBtn.title = FETCH_TITLE;
    }
    input.focus();
  };
  fetchBtn.onclick = () => void doFetch();

  document.body.append(popup);
  // Đặt vị trí theo điểm neo, không theo chiều cao (chiều cao đổi khi danh sách nạp xong)
  popup.style.left = `${Math.max(4, Math.min(x, window.innerWidth - popup.offsetWidth - 4))}px`;
  if (y > window.innerHeight / 2) {
    // Gọi từ thanh trạng thái (gần đáy cửa sổ): mở lên trên, neo cạnh dưới
    popup.style.bottom = `${window.innerHeight - y}px`;
    popup.style.maxHeight = `${Math.min(560, y - 8)}px`;
  } else {
    popup.style.top = `${y}px`;
    popup.style.maxHeight = `${Math.min(560, window.innerHeight - y - 8)}px`;
  }
  render();
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('mousedown', onDown, true);
  window.addEventListener('blur', close);
  input.focus();
  void load(true);
}
