// Nhánh Git (kiểu WebStorm): tạo nhánh mới, Update Project (Ctrl+T), update từng nhánh.
import {
  BranchInfo,
  BranchList,
  gitBranches,
  gitCheckout,
  gitCreateBranch,
  gitFetch,
  gitMergeIntoCurrent,
  gitUpdateBranch,
  gitUpdateProject,
} from './api';
import { el, withStatus } from './ui';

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
function dialog(title: string, cls: string) {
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

function buttonsRow(...buttons: HTMLButtonElement[]) {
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

export async function newBranchDialog(p: BranchProject, run: RunGit) {
  let list: BranchList;
  try {
    list = await gitBranches(p.root);
  } catch (e) {
    await run('', () => Promise.reject(e), () => '');
    return;
  }
  const d = dialog('Tạo nhánh mới', 'branch-new');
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

  const exists = new Set([...list.local.map((b) => b.name)]);
  // Tự sửa tên: bỏ dấu tiếng Việt, khoảng trắng / ký tự cấm thành "-", giữ vị trí con trỏ.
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
  name.addEventListener('input', validate);
  ok.onclick = () => void submit();
  cancel.onclick = d.close;
  d.onEnter = () => void submit();
  validate();
  name.focus();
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
