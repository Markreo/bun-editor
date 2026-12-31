// Tab Commit (kiểu WebStorm): danh sách file thay đổi có checkbox, commit message, Skip Husky,
// nút Commit / Commit & Push…; hộp thoại Push liệt kê commit sắp push và file của từng commit.
import {
  CommitInfo,
  gitApplyCommit,
  gitCommit,
  gitCommitFiles,
  GitFile,
  GitInfo,
  gitLastMessage,
  gitOpAction,
  gitReset,
  gitResolve,
  gitRollback,
  ResetMode,
  gitPush,
  gitPushInfo,
  PushInfo,
} from './api';
import { branchPopup, buttonsRow, checkoutDialog, dialog, newBranchDialog, RunGit, updateCurrentBranch, updateProjectDialog } from './branch';
import { openConflict } from './conflicts';
import { stashDialog } from './filehistory';
import { basename, dirname, pathKey, relative } from './path';
import { badgeFor } from './tree';
import { choose, el, explorerItem, MenuItem, showMenu, statusTask, toast, withStatus } from './ui';

export interface CommitProject {
  key: string;
  root: string;
  name: string;
}

export interface CommitHooks {
  openFile(path: string): void;
  /** Màn hình so sánh HEAD ↔ bản hiện tại của file */
  showDiff(file: GitFile): void;
  /** Cập nhật trạng thái Git của project ngay */
  refreshGit(project: CommitProject): Promise<void>;
  /** Lưu các file đang sửa trước khi commit */
  saveAll(): Promise<void>;
  /** Đổi tên file (hỏi tên mới); trả về đường dẫn mới, null nếu huỷ */
  renameFile(path: string): Promise<string | null>;
  /** Xoá các file vào Thùng rác (hỏi lại một lần); trả về true nếu có file đã xoá */
  deleteFiles(paths: string[]): Promise<boolean>;
  /** Chụp Local History trước khi bỏ thay đổi */
  snapshot(project: CommitProject): Promise<void>;
  /** Gửi các file cho phiên Claude (Alt+K) */
  sendToClaude(paths: string[]): void;
}

/** Trạng thái riêng của mỗi project (giữ khi chuyển project) */
interface ProjectState {
  message: string;
  /** File đã theo dõi bị bỏ tick */
  unchecked: Set<string>;
  /** File chưa theo dõi được tick */
  checkedNew: Set<string>;
  collapsed: Set<GroupId>;
}

type GroupId = 'changes' | 'unversioned';

interface Row {
  el: HTMLElement;
  group: GroupId;
  file: GitFile | null; // null = dòng tiêu đề nhóm
}

/** Khoá của một dòng, không đổi khi danh sách được vẽ lại */
const rowKey = (r: Row) => (r.file ? pathKey(r.file.path) : `:${r.group}`);

const SKIP_KEY = 'ge.commit.skipHooks';

const STATUS_TEXT: Record<string, string> = {
  M: 'Đã sửa',
  A: 'Đã thêm',
  D: 'Đã xoá',
  R: 'Đổi tên',
  C: 'Xung đột',
  U: 'Chưa theo dõi',
};

export const STATUS_LABEL = STATUS_TEXT;

const OP_TEXT = { merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', revert: 'Revert' };

export class CommitPanel {
  private project: CommitProject | null = null;
  private info: GitInfo | null | undefined;
  private states = new Map<string, ProjectState>();
  private rows: Row[] = [];
  /** Dòng hiện tại (đích của ↑↓, Enter, F4…) */
  private sel = -1;
  /** Các dòng đang chọn (rowKey): nhiều file, hoặc đúng một dòng tiêu đề nhóm */
  private picked = new Set<string>();
  /** Đầu cố định của vùng chọn Shift (rowKey) */
  private anchor = '';
  private busy = false;

  private list: HTMLElement;
  private message: HTMLTextAreaElement;
  private skipHooks: HTMLInputElement;
  private commitBtn: HTMLButtonElement;
  private pushBtn: HTMLButtonElement;
  private statusEl: HTMLElement;
  private amend: HTMLInputElement;
  /** Message của commit cuối đã nạp khi bật Amend (để biết người dùng có sửa không) */
  private amendMessage = '';
  private banner: HTMLElement;

  constructor(
    host: HTMLElement,
    private hooks: CommitHooks,
  ) {
    host.classList.add('commit-view');
    this.list = el('div', 'cm-list');
    this.list.tabIndex = 0;

    const bottom = el('div', 'cm-bottom');
    this.message = el('textarea', 'cm-message');
    this.message.placeholder = 'Commit message';
    this.message.spellcheck = false;
    const opts = el('label', 'cm-option');
    this.skipHooks = el('input');
    this.skipHooks.type = 'checkbox';
    this.skipHooks.checked = localStorage.getItem(SKIP_KEY) === '1';
    opts.append(this.skipHooks, document.createTextNode('Skip Husky (--no-verify)'));
    opts.title = 'Bỏ qua git hook (pre-commit, commit-msg, pre-push): chạy git với --no-verify và HUSKY=0';
    const amendLabel = el('label', 'cm-option');
    this.amend = el('input');
    this.amend.type = 'checkbox';
    amendLabel.append(this.amend, document.createTextNode('Amend'));
    amendLabel.title = 'Gộp vào commit cuối và / hoặc sửa message của nó (git commit --amend)';
    this.amend.onchange = () => void this.toggleAmend();
    const optRow = el('div', 'cm-options');
    optRow.append(amendLabel, opts);
    const buttons = el('div', 'cm-buttons');
    this.commitBtn = el('button', 'primary', 'Commit');
    this.commitBtn.title = 'Commit (Ctrl+Enter)';
    this.pushBtn = el('button', '', 'Commit & Push…');
    this.pushBtn.title = 'Commit rồi mở hộp thoại Push (Ctrl+Alt+K)';
    buttons.append(this.commitBtn, this.pushBtn);
    this.statusEl = el('div', 'cm-status');
    bottom.append(this.message, optRow, buttons, this.statusEl);
    this.banner = el('div', 'cm-banner');
    host.append(this.banner, this.list, bottom);

    this.commitBtn.onclick = () => void this.commit(false);
    this.pushBtn.onclick = () => void this.commit(true);
    this.skipHooks.onchange = () => localStorage.setItem(SKIP_KEY, this.skipHooks.checked ? '1' : '0');
    this.message.addEventListener('input', () => {
      const st = this.state();
      if (st) st.message = this.message.value;
    });
    this.message.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        void this.commit(e.altKey);
      }
    });
    this.list.addEventListener('keydown', (e) => this.onListKey(e));
    this.render();
  }

  // ---------- Dữ liệu ----------

  private state(): ProjectState | null {
    if (!this.project) return null;
    let st = this.states.get(this.project.key);
    if (!st) {
      st = { message: '', unchecked: new Set(), checkedNew: new Set(), collapsed: new Set() };
      this.states.set(this.project.key, st);
    }
    return st;
  }

  /** Hiển thị project (info: undefined = đang tải, null = không phải repo Git). */
  show(project: CommitProject | null, info: GitInfo | null | undefined) {
    const changed = project?.key !== this.project?.key;
    this.project = project;
    this.info = info;
    if (changed) {
      this.setAmend(false);
      this.message.value = this.state()?.message ?? '';
      this.sel = -1;
      this.picked.clear();
      this.anchor = '';
    }
    this.render();
  }

  private tracked() {
    return (this.info?.files ?? []).filter((f) => f.status !== 'U').sort(byPath);
  }

  private unversioned() {
    return (this.info?.files ?? []).filter((f) => f.status === 'U').sort(byPath);
  }

  private isChecked(f: GitFile) {
    const st = this.state()!;
    const k = pathKey(f.path);
    return f.status === 'U' ? st.checkedNew.has(k) : !st.unchecked.has(k);
  }

  private setChecked(f: GitFile, on: boolean) {
    const st = this.state()!;
    const k = pathKey(f.path);
    if (f.status === 'U') on ? st.checkedNew.add(k) : st.checkedNew.delete(k);
    else on ? st.unchecked.delete(k) : st.unchecked.add(k);
  }

  private selectedFiles() {
    return (this.info?.files ?? []).filter((f) => this.isChecked(f));
  }

  // ---------- Vẽ ----------

  private render() {
    const p = this.project;
    const oldRows = this.rows;
    this.list.replaceChildren();
    this.rows = [];
    this.renderBanner();
    const disable = (on: boolean) => {
      this.message.disabled = on;
      this.commitBtn.disabled = on || this.busy;
      this.pushBtn.disabled = on || this.busy;
    };
    if (!p) {
      this.list.append(el('div', 'cm-empty', 'Chưa chọn project'));
      disable(true);
      return;
    }
    if (this.info === null) {
      this.list.append(el('div', 'cm-empty', 'Project không nằm trong repo Git'));
      disable(true);
      return;
    }
    disable(false);
    if (this.info === undefined) {
      this.list.append(el('div', 'cm-empty', 'Đang đọc trạng thái Git…'));
      return;
    }
    const st = this.state()!;
    // Bỏ các lựa chọn của file không còn thay đổi
    const keys = new Set(this.info.files.map((f) => pathKey(f.path)));
    for (const set of [st.unchecked, st.checkedNew]) for (const k of set) if (!keys.has(k)) set.delete(k);

    const groups: [GroupId, string, GitFile[]][] = [
      ['changes', 'Changes', this.tracked()],
      ['unversioned', 'Unversioned Files', this.unversioned()],
    ];
    if (!this.info.files.length) this.list.append(el('div', 'cm-empty', 'Không có thay đổi'));
    for (const [id, label, files] of groups) {
      if (!files.length) continue;
      const open = !st.collapsed.has(id);
      const head = el('div', 'cm-group');
      const chev = el('i', `codicon codicon-chevron-${open ? 'down' : 'right'}`);
      chev.onclick = (e) => {
        e.stopPropagation();
        this.toggleGroup(id);
      };
      const box = this.checkbox(files.every((f) => this.isChecked(f)), files.some((f) => this.isChecked(f)));
      box.onclick = (e) => {
        e.stopPropagation();
        this.checkGroup(id, !files.every((f) => this.isChecked(f)));
      };
      head.append(chev, box, el('span', 'cm-group-name', label), el('span', 'cm-count', `${files.length} file`));
      this.addRow(head, id, null);
      if (!open) continue;
      for (const f of files) {
        const row = el('div', 'cm-file');
        row.dataset.git = f.status;
        const fbox = this.checkbox(this.isChecked(f), false);
        fbox.onclick = (e) => {
          e.stopPropagation();
          this.setChecked(f, !this.isChecked(f));
          this.render();
        };
        const [badge, color] = badgeFor(basename(f.path));
        const b = el('span', 'file-badge', badge);
        b.style.color = color;
        const rel = relative(this.info.top, f.path);
        const dir = dirname(rel) === rel ? '' : dirname(rel);
        row.append(fbox, b, el('span', 'cm-name', basename(f.path)), el('span', 'cm-dir', dir));
        row.title = `${rel}\n${STATUS_TEXT[f.status] ?? f.status}${f.oldPath ? ` (từ ${relative(this.info.top, f.oldPath)})` : ''}\nNhấn đúp / Ctrl+D: xem diff · F4: mở file · F2: đổi tên · Shift / Ctrl+bấm: chọn nhiều file · Chuột phải: thêm`;
        this.addRow(row, id, f);
      }
    }
    this.restoreSelection(oldRows);
    this.updateStatus();
  }

  /** Giữ các dòng đang chọn theo file (không theo vị trí) sau khi vẽ lại danh sách. */
  private restoreSelection(oldRows: Row[]) {
    const keys = this.rows.map(rowKey);
    const current = oldRows[this.sel];
    const firstOld = oldRows.findIndex((r) => this.picked.has(rowKey(r)));
    const left = keys.filter((k) => this.picked.has(k));
    if (left.length) {
      const k = current && rowKey(current);
      this.sel = keys.indexOf(k && left.includes(k) ? k : left[0]);
    } else if (this.sel >= 0) {
      // Mọi dòng đang chọn đã biến mất (vừa xoá, commit…): chọn dòng thế chỗ dòng đầu tiên
      this.sel = Math.min(firstOld >= 0 ? firstOld : this.sel, keys.length - 1);
      if (this.sel >= 0) left.push(keys[this.sel]);
    }
    this.picked = new Set(left);
    if (!keys.includes(this.anchor)) this.anchor = keys[this.sel] ?? '';
    this.paintSelection();
  }

  private paintSelection() {
    for (const r of this.rows) r.el.classList.toggle('selected', this.picked.has(rowKey(r)));
  }

  private checkbox(checked: boolean, partial: boolean) {
    const b = el('span', 'cm-check' + (checked ? ' on' : partial ? ' partial' : ''));
    b.innerHTML = checked
      ? '<i class="codicon codicon-check"></i>'
      : partial
        ? '<i class="codicon codicon-remove"></i>'
        : '';
    return b;
  }

  private addRow(rowEl: HTMLElement, group: GroupId, file: GitFile | null) {
    const i = this.rows.length;
    this.rows.push({ el: rowEl, group, file });
    rowEl.onmousedown = (e) => {
      const onBox = !!(e.target as HTMLElement).closest('.cm-check');
      if (e.button === 2 || onBox) {
        // Chuột phải / ô tick trên dòng đang chọn: giữ nguyên các dòng đã chọn
        if (this.picked.has(rowKey(this.rows[i]))) this.sel = i;
        else this.select(i);
      } else if (e.shiftKey) this.selectRange(i);
      else if (e.ctrlKey) this.togglePick(i);
      else this.select(i);
    };
    rowEl.ondblclick = (e) => {
      if (e.shiftKey || e.ctrlKey) return;
      file ? this.view(file) : this.toggleGroup(group);
    };
    if (file)
      rowEl.oncontextmenu = (e) => {
        e.preventDefault();
        this.openFileMenu(file, e.clientX, e.clientY);
      };
    else if (group === 'changes')
      rowEl.oncontextmenu = (e) => {
        e.preventDefault();
        this.select(i);
        const files = this.tracked().filter((f) => this.isChecked(f));
        showMenu(e.clientX, e.clientY, [
          { label: `Rollback ${files.length} file đã tick…`, hint: 'Ctrl+Alt+Z', action: () => void this.rollback(files) },
          { label: 'Gửi các file đã tick cho Claude', hint: 'Alt+K', action: () => this.hooks.sendToClaude(files.map((f) => f.path)) },
        ]);
      };
    this.list.append(rowEl);
  }

  private updateStatus(text?: string, error = false) {
    if (text !== undefined) {
      this.statusEl.textContent = text;
      this.statusEl.classList.toggle('error', error);
      return;
    }
    const n = this.selectedFiles().length;
    this.statusEl.classList.remove('error');
    this.statusEl.textContent = this.info?.files.length ? `Đã chọn ${n} / ${this.info.files.length} file` : '';
  }

  // ---------- Thao tác ----------

  /** Chọn đúng một dòng. */
  private select(i: number) {
    if (i < 0 || i >= this.rows.length) return;
    this.anchor = rowKey(this.rows[i]);
    this.picked = new Set([this.anchor]);
    this.moveTo(i);
  }

  /** Shift: chọn mọi file từ dòng neo tới dòng i (bỏ qua dòng tiêu đề nhóm). */
  private selectRange(i: number) {
    if (i < 0 || i >= this.rows.length) return;
    const from = this.rows.findIndex((r) => rowKey(r) === this.anchor);
    const range = from < 0 ? [] : this.rows.slice(Math.min(from, i), Math.max(from, i) + 1).filter((r) => r.file);
    if (!range.length) {
      this.select(i);
      return;
    }
    this.picked = new Set(range.map(rowKey));
    this.moveTo(i);
  }

  /** Ctrl+bấm: thêm / bớt một file (luôn còn ít nhất một dòng được chọn). */
  private togglePick(i: number) {
    const k = rowKey(this.rows[i]);
    const files = this.pickedFiles();
    if (!this.rows[i].file || !files.length) {
      this.select(i);
      return;
    }
    if (!this.picked.has(k)) this.picked.add(k);
    else if (files.length > 1) {
      this.picked.delete(k);
      i = this.rows.findIndex((r) => this.picked.has(rowKey(r)));
    }
    this.anchor = rowKey(this.rows[i]);
    this.moveTo(i, false);
  }

  private moveTo(i: number, scroll = true) {
    this.sel = i;
    this.paintSelection();
    if (scroll) this.rows[i].el.scrollIntoView({ block: 'nearest' });
  }

  /** Các file đang chọn (bôi đậm trên danh sách, khác với file được tick). */
  private pickedFiles(): GitFile[] {
    return this.rows.flatMap((r) => (r.file && this.picked.has(rowKey(r)) ? [r.file] : []));
  }

  private toggleGroup(id: GroupId) {
    const st = this.state()!;
    st.collapsed.has(id) ? st.collapsed.delete(id) : st.collapsed.add(id);
    this.render();
  }

  private checkGroup(id: GroupId, on: boolean) {
    this.checkFiles(id === 'changes' ? this.tracked() : this.unversioned(), on);
  }

  private checkFiles(files: GitFile[], on: boolean) {
    for (const f of files) this.setChecked(f, on);
    this.render();
  }

  /** Nhấn đúp / Enter: file xung đột mở màn hình gộp, còn lại xem diff. */
  private view(f: GitFile) {
    if (f.status === 'C') this.merge(f);
    else this.hooks.showDiff(f);
  }

  private merge(f: GitFile) {
    const p = this.project;
    if (!p || !this.info) return;
    void this.hooks.saveAll().then(() => openConflict(p.root, f.path, relative(this.info?.top ?? p.root, f.path), () => void this.hooks.refreshGit(p)));
  }

  /** Thao tác Git đang dở: số xung đột còn lại, Tiếp tục / Bỏ qua / Huỷ. */
  private renderBanner() {
    const op = this.info?.op;
    const conflicts = (this.info?.files ?? []).filter((f) => f.status === 'C');
    this.banner.style.display = op || conflicts.length ? '' : 'none';
    if (!op && !conflicts.length) return;
    const text = conflicts.length ? `${conflicts.length} file xung đột — nhấn đúp để giải quyết` : 'Đã hết xung đột';
    const row = el('div', 'cm-banner-buttons');
    const btn = (label: string, title: string, run: () => void, disabled = false) => {
      const b = el('button', '', label);
      b.title = title;
      b.disabled = disabled || this.busy;
      b.onclick = run;
      row.append(b);
    };
    if (conflicts.length) btn('Giải quyết…', 'Mở file xung đột đầu tiên', () => this.merge(conflicts[0]));
    if (op) {
      btn('Tiếp tục', `git ${op} --continue`, () => this.opAction('continue'), conflicts.length > 0);
      if (op !== 'merge') btn('Bỏ qua commit', `git ${op} --skip`, () => this.opAction('skip'));
      btn('Huỷ', `git ${op} --abort: quay về trước khi ${op}`, () => this.opAction('abort'));
    }
    this.banner.replaceChildren(el('div', 'cm-banner-text', `${op ? `${OP_TEXT[op]} đang dở. ` : ''}${text}`), row);
  }

  private async opAction(action: 'continue' | 'abort' | 'skip') {
    const p = this.gitProject();
    const op = this.info?.op;
    if (!p || !op) return;
    if (action !== 'continue') {
      const what = action === 'abort' ? `Huỷ ${op} và quay về trạng thái trước đó? Phần đã giải quyết sẽ mất.` : `Bỏ hẳn commit đang ${op} này?`;
      if (!(await confirm(OP_TEXT[op], what, action === 'abort' ? `Huỷ ${op}` : 'Bỏ qua commit'))) return;
      await this.hooks.snapshot(p);
    }
    await this.runGit(`git ${op} --${action}…`, () => gitOpAction(p.root, action), () => (action === 'continue' ? `Đã tiếp tục ${op}` : action === 'abort' ? `Đã huỷ ${op}` : 'Đã bỏ qua commit'));
  }

  /** Trả file về như ở HEAD (file chưa theo dõi: dùng Xoá). */
  private async rollback(files: GitFile[]) {
    const p = this.gitProject();
    if (!p) return;
    files = files.filter((f) => f.status !== 'U');
    if (!files.length) {
      toast('Không có file nào để rollback (file chưa theo dõi: dùng Xoá)');
      return;
    }
    const added = files.filter((f) => f.status === 'A').length;
    const what = files.length === 1 ? `"${basename(files[0].path)}"` : `${files.length} file`;
    const note = added ? `\n${added} file mới chỉ được bỏ khỏi Git, vẫn giữ trên đĩa.` : '';
    if (!(await confirm('Rollback', `Bỏ mọi thay đổi chưa commit của ${what}, trả về như ở HEAD?${note}`, 'Rollback'))) return;
    await this.runGit(
      `Đang rollback ${files.length} file…`,
      async () => {
        await this.hooks.snapshot(p);
        return gitRollback(p.root, files);
      },
      () => `Đã rollback ${files.length} file`,
    );
    this.list.focus();
  }

  private setAmend(on: boolean) {
    this.amend.checked = on;
    this.commitBtn.textContent = on ? 'Amend Commit' : 'Commit';
    this.pushBtn.textContent = on ? 'Amend & Push…' : 'Commit & Push…';
  }

  private async toggleAmend() {
    const p = this.project;
    const on = this.amend.checked;
    this.setAmend(on);
    const st = this.state();
    if (!p || !st) return;
    if (!on) {
      // Bỏ Amend: xoá message đã nạp nếu chưa sửa
      if (this.message.value === this.amendMessage) this.message.value = st.message = '';
      return;
    }
    try {
      const last = await gitLastMessage(p.root);
      if (this.project !== p || !this.amend.checked) return;
      this.amendMessage = last;
      if (!this.message.value.trim()) this.message.value = st.message = last;
      const g = this.info;
      if (g?.branch && !g.ahead) this.updateStatus('Commit cuối có thể đã được push: amend xong sẽ phải Force push', true);
    } catch (e) {
      this.setAmend(false);
      toast(String(e), 'error');
    }
  }

  stash() {
    const p = this.gitProject();
    if (p) stashDialog(p.root, p.name, this.runGit);
  }

  /** Cherry-pick / Revert một commit (menu Git Log). */
  async applyCommit(hash: string, subject: string, action: 'cherry-pick' | 'revert') {
    const p = this.gitProject();
    if (!p) return;
    const what = action === 'revert' ? 'Tạo commit mới đảo ngược' : `Chép vào nhánh ${this.info?.branch ?? 'hiện tại'} commit`;
    if (!(await confirm(OP_TEXT[action], `${what} ${hash.slice(0, 8)} "${subject}"?`, OP_TEXT[action]))) return;
    await this.runGit(`git ${action} ${hash.slice(0, 8)}…`, () => gitApplyCommit(p.root, hash, action), () => `Đã ${action} ${hash.slice(0, 8)}`);
  }

  /** Reset nhánh hiện tại về một commit (menu Git Log). */
  resetTo(hash: string, subject: string) {
    const p = this.gitProject();
    if (!p) return;
    const d = dialog(`Reset ${this.info?.branch ?? 'HEAD'} về ${hash.slice(0, 8)}`, 'branch-new');
    let mode: ResetMode = 'mixed';
    const modes = el('div', 'git-reset-modes');
    for (const [m, label, hint] of [
      ['soft', 'Soft', 'Giữ file, thay đổi của các commit bị bỏ nằm sẵn trong index'],
      ['mixed', 'Mixed', 'Giữ file, thay đổi trở thành chưa commit'],
      ['hard', 'Hard', 'Bỏ hết: file trên đĩa về đúng commit này, MẤT mọi thay đổi chưa commit'],
    ] as const) {
      const l = el('label', 'cm-option');
      const r = el('input');
      r.type = 'radio';
      r.name = 'git-reset';
      r.checked = m === mode;
      r.onchange = () => (mode = m);
      const t = el('span');
      t.append(el('b', '', label), ` — ${hint}`);
      l.append(r, t);
      modes.append(l);
    }
    const ok = el('button', 'primary', 'Reset');
    const cancel = el('button', '', 'Huỷ');
    d.box.append(el('div', 'modal-message', subject), modes, buttonsRow(ok, cancel));
    const submit = () => {
      d.close();
      void this.runGit(
        `git reset --${mode}…`,
        async () => {
          if (mode === 'hard') await this.hooks.snapshot(p);
          return gitReset(p.root, hash, mode);
        },
        () => `Đã reset về ${hash.slice(0, 8)}`,
      );
    };
    ok.onclick = submit;
    cancel.onclick = d.close;
    d.onEnter = submit;
    ok.focus();
  }

  private open(f: GitFile) {
    if (f.status === 'D') {
      toast('File đã bị xoá');
      return;
    }
    this.hooks.openFile(f.path);
  }

  private openFileMenu(f: GitFile, x: number, y: number) {
    const files = this.pickedFiles();
    if (files.length > 1) this.multiMenu(files, x, y);
    else this.fileMenu(f, x, y);
  }

  /** Menu khi đang chọn nhiều file. */
  private multiMenu(files: GitFile[], x: number, y: number) {
    const onDisk = files.filter((f) => f.status !== 'D');
    const tracked = files.filter((f) => f.status !== 'U');
    const allChecked = files.every((f) => this.isChecked(f));
    const items: MenuItem[] = [
      { label: `${allChecked ? 'Bỏ tick' : 'Tick'} ${files.length} file`, hint: 'Space', action: () => this.checkFiles(files, !allChecked) },
    ];
    if (tracked.length) items.push({ label: `Rollback ${tracked.length} file…`, hint: 'Ctrl+Alt+Z', action: () => void this.rollback(tracked) });
    if (onDisk.length)
      items.push(
        { label: `Gửi ${onDisk.length} file cho Claude`, hint: 'Alt+K', action: () => this.hooks.sendToClaude(onDisk.map((f) => f.path)) },
        { label: `Xoá ${onDisk.length} file…`, hint: 'Delete', action: () => void this.remove(onDisk), separator: true },
      );
    const root = this.project?.root ?? this.info?.top ?? '';
    items.push(
      { label: 'Sao chép đường dẫn', hint: 'Ctrl+Shift+C', action: () => this.copyPath(files.map((f) => f.path).join('\n')), separator: true },
      {
        label: 'Sao chép đường dẫn tương đối',
        action: () => this.copyPath(files.map((f) => relative(root, f.path) || f.path).join('\n')),
      },
    );
    showMenu(x, y, items);
  }

  private fileMenu(f: GitFile, x: number, y: number) {
    const deleted = f.status === 'D';
    const items: MenuItem[] = [];
    if (!deleted) items.push({ label: 'Mở trong editor', hint: 'F4', action: () => this.open(f) });
    if (f.status === 'C') {
      const p = this.project;
      const side = (how: 'ours' | 'theirs', label: string) =>
        items.push({
          label,
          action: () => {
            if (!p) return;
            void gitResolve(p.root, f.path, how).then(
              () => this.hooks.refreshGit(p),
              (e) => toast(String(e), 'error'),
            );
          },
        });
      items.push({ label: 'Giải quyết xung đột…', hint: 'Enter', action: () => this.merge(f) });
      const rebase = this.info?.op === 'rebase';
      side(rebase ? 'theirs' : 'ours', 'Lấy hẳn bản của bạn');
      side(rebase ? 'ours' : 'theirs', rebase ? 'Lấy hẳn bản của nhánh đích' : 'Lấy hẳn bản của họ');
    }
    items.push({ label: 'Show Diff', hint: 'Ctrl+D', action: () => this.hooks.showDiff(f), separator: f.status === 'C' });
    if (f.status !== 'U') items.push({ label: 'Rollback…', hint: 'Ctrl+Alt+Z', action: () => void this.rollback([f]) });
    if (!deleted) items.push({ label: 'Gửi cho Claude', hint: 'Alt+K', action: () => this.hooks.sendToClaude([f.path]) });
    if (!deleted) {
      items.push(
        { label: 'Đổi tên…', hint: 'F2', action: () => void this.rename(f), separator: true },
        { label: 'Xoá', hint: 'Delete', action: () => void this.remove([f]) },
      );
    }
    if (!deleted) items.push({ ...explorerItem(f.path), separator: true });
    items.push(
      { label: 'Sao chép đường dẫn', hint: 'Ctrl+Shift+C', action: () => this.copyPath(f.path), separator: deleted },
      {
        label: 'Sao chép đường dẫn tương đối',
        action: () => this.copyPath(relative(this.project?.root ?? this.info?.top ?? '', f.path) || f.path),
      },
    );
    showMenu(x, y, items);
  }

  private copyPath(text: string) {
    void navigator.clipboard.writeText(text);
    toast('Đã sao chép đường dẫn');
  }

  private async rename(f: GitFile) {
    if (f.status === 'D') {
      toast('File đã bị xoá');
      return;
    }
    const p = this.project;
    const wasChecked = this.isChecked(f);
    const to = await this.hooks.renameFile(f.path);
    if (!to || !p) return;
    // File đổi tên hiện là file chưa theo dõi: giữ lựa chọn để commit cả hai đầu (git nhận ra đổi tên)
    if (wasChecked) this.states.get(p.key)?.checkedNew.add(pathKey(to));
    await this.hooks.refreshGit(p);
  }

  private async remove(files: GitFile[]) {
    files = files.filter((f) => f.status !== 'D');
    if (!files.length) {
      toast('File đã bị xoá');
      return;
    }
    const p = this.project;
    if ((await this.hooks.deleteFiles(files.map((f) => f.path))) && p) await this.hooks.refreshGit(p);
    this.list.focus();
  }

  private onListKey(e: KeyboardEvent) {
    const r = this.rows[this.sel];
    const picked = this.pickedFiles();
    const go = (i: number) => (e.shiftKey ? this.selectRange(i) : this.select(i));
    let handled = true;
    if (e.key === 'ArrowDown') go(Math.min(this.sel + 1, this.rows.length - 1));
    else if (e.key === 'ArrowUp') go(Math.max(this.sel - 1, 0));
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(this.rows.length - 1);
    else if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a') this.selectAll();
    else if (e.key === ' ' && r) {
      if (picked.length) this.checkFiles(picked, !picked.every((f) => this.isChecked(f)));
      else {
        const files = r.group === 'changes' ? this.tracked() : this.unversioned();
        this.checkGroup(r.group, !files.every((f) => this.isChecked(f)));
      }
    } else if (e.ctrlKey && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z' && r) {
      void this.rollback(picked.length ? picked : this.tracked().filter((f) => this.isChecked(f)));
    } else if (e.key === 'Enter' && r?.file) {
      this.view(r.file);
    } else if ((e.key === 'Enter' || (e.key.toLowerCase() === 'd' && e.ctrlKey)) && r) {
      // WebStorm: nhấn đúp / Enter / Ctrl+D = xem diff, F4 = mở file
      if (r.file) this.hooks.showDiff(r.file);
      else this.toggleGroup(r.group);
    } else if (e.key === 'F4' && r?.file) {
      this.open(r.file);
    } else if (e.key === 'F2' && !e.ctrlKey && !e.altKey && r?.file) {
      if (picked.length > 1) toast('Chỉ đổi tên được từng file một');
      else void this.rename(r.file);
    } else if (e.key === 'Delete' && picked.length) {
      void this.remove(picked);
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'c' && picked.length) {
      this.copyPath(picked.map((f) => f.path).join('\n'));
    } else if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && r?.file) {
      const rect = r.el.getBoundingClientRect();
      this.openFileMenu(r.file, rect.left + 40, rect.bottom);
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && r) {
      const collapsed = this.state()!.collapsed.has(r.group);
      if (!r.file && collapsed === (e.key === 'ArrowRight')) this.toggleGroup(r.group);
      else if (r.file && e.key === 'ArrowLeft') this.select(this.rows.findIndex((x) => !x.file && x.group === r.group));
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  /** Ctrl+A: chọn mọi file đang hiện (không tính nhóm đang thu gọn). */
  private selectAll() {
    const files = this.rows.filter((r) => r.file);
    if (!files.length) return;
    this.picked = new Set(files.map(rowKey));
    this.anchor = rowKey(files[0]);
    this.moveTo(this.rows.indexOf(files[files.length - 1]), false);
  }

  hasListFocus() {
    return this.list.contains(document.activeElement);
  }

  /** Các file đang chọn (dòng nhóm: các file đã tick) — cho Alt+K. */
  selectedPaths() {
    const picked = this.pickedFiles();
    if (picked.length) return picked.map((f) => f.path);
    const r = this.rows[this.sel];
    if (!r) return [];
    return (r.group === 'changes' ? this.tracked() : this.unversioned()).filter((f) => this.isChecked(f)).map((f) => f.path);
  }

  focusMessage() {
    this.message.focus();
  }

  focusList() {
    if (this.sel < 0) this.select(0);
    this.list.focus();
  }

  private async commit(push: boolean) {
    const p = this.project;
    if (!p || !this.info || this.busy) return;
    const msg = this.message.value.trim();
    const files = this.selectedFiles();
    const amend = this.amend.checked;
    if (files.some((f) => f.status === 'C')) {
      this.updateStatus('Còn file xung đột chưa giải quyết', true);
      return;
    }
    if (amend && this.info.op) {
      this.updateStatus(`Không amend được khi đang ${this.info.op}`, true);
      return;
    }
    if (!files.length && !amend) {
      this.updateStatus('Chưa chọn file nào để commit', true);
      return;
    }
    if (!msg) {
      this.updateStatus('Hãy nhập commit message', true);
      this.message.focus();
      return;
    }
    this.busy = true;
    this.render();
    this.updateStatus(this.skipHooks.checked ? 'Đang commit…' : 'Đang commit (chạy git hook)…');
    try {
      await this.hooks.saveAll();
      const paths: string[] = [];
      for (const f of files) {
        paths.push(f.path);
        if (f.oldPath) paths.push(f.oldPath);
      }
      await withStatus(
        this.skipHooks.checked ? `Đang commit ${files.length} file…` : `Đang commit ${files.length} file (chạy git hook)…`,
        gitCommit({
          root: p.root,
          message: msg,
          paths,
          untracked: files.filter((f) => f.status === 'U').map((f) => f.path),
          skipHooks: this.skipHooks.checked,
          amend,
        }),
      );
      this.message.value = '';
      this.setAmend(false);
      const st = this.states.get(p.key);
      if (st) {
        st.message = '';
        st.checkedNew.clear();
      }
      toast(`${amend ? 'Đã amend' : `Đã commit ${files.length} file`}: ${msg.split('\n')[0]}`);
      this.busy = false;
      await this.hooks.refreshGit(p);
      if (push) this.openPush();
    } catch (e) {
      this.busy = false;
      this.render();
      this.updateStatus('Commit thất bại', true);
      showOutput('Commit thất bại', String(e));
    }
  }

  // ---------- Nhánh ----------

  /** Project hiện tại nếu là repo Git (báo lỗi nếu không). */
  private gitProject() {
    const p = this.project;
    if (!p) return null;
    if (this.info === null) {
      toast('Project không nằm trong repo Git');
      return null;
    }
    if (this.busy) {
      toast('Đang chạy git, chờ chút…');
      return null;
    }
    return p;
  }

  /** Chạy thao tác git làm đổi file/nhánh: lưu file trước, báo kết quả, làm mới trạng thái Git. */
  private runGit: RunGit = async (label, op, done) => {
    const p = this.project;
    if (!p) return false;
    this.busy = true;
    this.render();
    this.updateStatus(label);
    const endTask = statusTask(label);
    let ok = false;
    try {
      await this.hooks.saveAll();
      const out = await op();
      endTask();
      toast(done(out));
      ok = true;
    } catch (e) {
      endTask();
      const text = String(e);
      showOutput(/CONFLICT|conflict/.test(text) ? 'Có xung đột — mở tab Commit, nhấn đúp file xung đột để giải quyết rồi bấm Tiếp tục' : 'Git thất bại', text);
    }
    this.busy = false;
    await this.hooks.refreshGit(p);
    this.render();
    if (!ok) this.updateStatus('Thao tác git thất bại', true);
    return ok;
  };

  newBranch(from?: string) {
    const p = this.gitProject();
    if (p) void newBranchDialog(p, this.runGit, from);
  }

  /** Update Project (Ctrl+T): fetch rồi merge/rebase nhánh hiện tại với upstream. */
  updateProject() {
    const p = this.gitProject();
    if (p) void updateProjectDialog(p, this.runGit);
  }

  /** Update nhánh hiện tại: fetch rồi merge/rebase với upstream. */
  updateBranch() {
    const p = this.gitProject();
    const branch = this.info?.branch;
    if (!p) return;
    if (!branch) {
      toast('Đang ở detached HEAD — hãy checkout một nhánh');
      return;
    }
    void updateCurrentBranch(p, branch, this.runGit);
  }

  checkout() {
    const p = this.gitProject();
    if (p) void checkoutDialog(p, this.runGit);
  }

  /** Menu nhánh (ô nhánh trên thanh tiêu đề, thanh trạng thái, nhãn nhánh của project). */
  branchMenu(x: number, y: number) {
    const p = this.gitProject();
    if (!p) return;
    void branchPopup(p, x, y, {
      run: this.runGit,
      push: (branch) => this.openPush(branch),
      updateProject: () => this.updateProject(),
      newBranch: () => this.newBranch(),
      checkoutDialog: () => this.checkout(),
    });
  }

  /** Commit rồi mở hộp thoại Push (Ctrl+Alt+K). */
  commitAndPush() {
    void this.commit(true);
  }

  /** Hộp thoại Push của project đang hiển thị (Ctrl+Shift+K). */
  openPush(branch: string | null = null) {
    const p = this.project;
    if (!p) return;
    if (this.info === null) {
      toast('Project không nằm trong repo Git');
      return;
    }
    void openPushDialog(p, this.skipHooks.checked, () => this.hooks.refreshGit(p), branch);
  }
}

const confirm = (title: string, message: string, ok: string) =>
  choose(title, message, [
    { label: ok, value: true, primary: true },
    { label: 'Huỷ', value: false },
  ], false);

function byPath(a: GitFile, b: GitFile) {
  return a.path.localeCompare(b.path);
}

/** Hộp thoại hiện output dài của git (lỗi hook, lỗi push). */
function showOutput(title: string, text: string) {
  const prevFocus = document.activeElement as HTMLElement | null;
  const backdrop = el('div', 'modal-backdrop');
  const box = el('div', 'modal git-output');
  const pre = el('pre', 'git-output-text', text);
  const row = el('div', 'modal-buttons');
  const ok = el('button', 'primary', 'Đóng');
  row.append(ok);
  box.append(el('div', 'modal-title', title), pre, row);
  backdrop.append(box);
  const close = () => {
    backdrop.remove();
    window.removeEventListener('keydown', onKey, true);
    prevFocus?.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  ok.onclick = close;
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  window.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
  ok.focus();
}

// ---------- Push ----------

function when(unix: number) {
  const d = new Date(unix * 1000);
  const today = new Date();
  const time = d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === today.toDateString()) return time;
  return `${d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' })} ${time}`;
}

async function openPushDialog(p: CommitProject, skipHooks: boolean, onPushed: () => Promise<void>, branch: string | null) {
  let info: PushInfo;
  try {
    info = await gitPushInfo(p.root, branch);
  } catch (e) {
    showOutput('Không đọc được thông tin push', String(e));
    return;
  }
  const prevFocus = document.activeElement as HTMLElement | null;
  const backdrop = el('div', 'modal-backdrop');
  const box = el('div', 'modal push-dialog');
  box.append(el('div', 'modal-title', `Push Commits to ${p.name}`));

  const body = el('div', 'push-body');
  const left = el('div', 'push-left');
  const right = el('div', 'push-right');
  body.append(left, right);

  // Dòng "nhánh → remote : nhánh đích"
  const target = el('div', 'push-target');
  const remoteSel = el('select', 'push-remote');
  for (const r of info.remotes) remoteSel.append(new Option(r, r, false, r === info.remote));
  const targetInput = el('input', 'push-branch');
  targetInput.spellcheck = false;
  const upstreamBranch =
    info.upstream && info.remote && info.upstream.startsWith(info.remote + '/')
      ? info.upstream.slice(info.remote.length + 1)
      : null;
  targetInput.value = upstreamBranch ?? info.branch ?? '';
  const newTag = el('span', 'push-new', 'New');
  const branchIcon = el('span', 'push-local');
  branchIcon.innerHTML = '<i class="codicon codicon-git-branch"></i>';
  branchIcon.append(info.branch ?? '(detached HEAD)');
  branchIcon.title = info.branch ?? '';
  const targetBox = el('span', 'push-branch-box');
  targetBox.append(targetInput, newTag);
  target.append(branchIcon, el('span', 'push-arrow', '→'), remoteSel, el('span', 'push-colon', ':'), targetBox);

  const commitsEl = el('div', 'push-commits');
  left.append(commitsEl);
  const filesEl = el('div', 'push-files');
  right.append(el('div', 'push-files-title', 'File thay đổi'), filesEl);

  // Chân hộp thoại
  const footer = el('div', 'push-footer');
  const opt = (label: string, title: string, checked = false) => {
    const l = el('label', 'cm-option');
    const c = el('input');
    c.type = 'checkbox';
    c.checked = checked;
    l.append(c, document.createTextNode(label));
    l.title = title;
    return [l, c] as const;
  };
  const [forceLabel, force] = opt('Force push', 'git push --force-with-lease (chỉ ghi đè nếu remote chưa có commit mới của người khác)');
  const [skipLabel, skip] = opt('Skip Husky (--no-verify)', 'Bỏ qua hook pre-push', skipHooks);
  const errorEl = el('pre', 'push-error');
  errorEl.style.display = 'none';
  const buttons = el('div', 'modal-buttons');
  const pushBtn = el('button', 'primary', 'Push');
  pushBtn.title = 'Push (Ctrl+Enter)';
  const cancelBtn = el('button', '', 'Huỷ');
  buttons.append(pushBtn, cancelBtn);
  const opts = el('div', 'push-options');
  opts.append(forceLabel, skipLabel);
  footer.append(opts, buttons);
  box.append(target, body, errorEl, footer);
  backdrop.append(box);

  const isNew = () => {
    const remote = remoteSel.value;
    const t = targetInput.value.trim();
    return !info.upstream || info.upstream !== `${remote}/${t}`;
  };
  const refreshState = () => {
    newTag.style.display = isNew() ? '' : 'none';
    const blocked =
      !info.remotes.length || !info.branch || !targetInput.value.trim() || (!info.commits.length && !isNew() && !force.checked);
    pushBtn.disabled = blocked;
  };

  // Danh sách commit
  let sel = -1;
  const commitRows: HTMLElement[] = [];
  const selectCommit = async (i: number) => {
    if (i < 0 || i >= info.commits.length) return;
    commitRows[sel]?.classList.remove('selected');
    sel = i;
    commitRows[i].classList.add('selected');
    commitRows[i].scrollIntoView({ block: 'nearest' });
    const c = info.commits[i];
    filesEl.replaceChildren(el('div', 'cm-empty', 'Đang tải…'));
    try {
      const files = await gitCommitFiles(p.root, c.hash);
      if (sel !== i) return;
      filesEl.replaceChildren();
      for (const [status, path] of files) {
        const row = el('div', 'push-file');
        row.dataset.git = status === '?' ? 'U' : status;
        row.append(el('span', 'push-file-status', status), el('span', 'push-file-name', basename(path)), el('span', 'cm-dir', dirname(path) === path ? '' : dirname(path)));
        row.title = path;
        filesEl.append(row);
      }
      if (!files.length) filesEl.append(el('div', 'cm-empty', 'Không có file'));
    } catch (e) {
      filesEl.replaceChildren(el('div', 'cm-empty', String(e)));
    }
  };
  if (!info.remotes.length) commitsEl.append(el('div', 'cm-empty', 'Repo chưa có remote nào'));
  else if (!info.branch) commitsEl.append(el('div', 'cm-empty', 'Đang ở detached HEAD — hãy checkout một nhánh'));
  else if (!info.commits.length) {
    commitsEl.append(el('div', 'cm-empty', info.upstream ? `Không có commit nào cần push lên ${info.upstream}` : 'Không có commit mới — push sẽ tạo nhánh trên remote'));
  }
  info.commits.forEach((c: CommitInfo, i) => {
    const row = el('div', 'push-commit');
    row.append(el('span', 'push-subject', c.subject), el('span', 'push-meta', `${c.author} · ${when(c.time)}`));
    row.title = `${c.short} ${c.subject}`;
    row.onmousedown = () => void selectCommit(i);
    commitRows.push(row);
    commitsEl.append(row);
  });

  const close = () => {
    backdrop.remove();
    window.removeEventListener('keydown', onKey, true);
    prevFocus?.focus();
  };
  let busy = false;
  const doPush = async () => {
    if (busy || pushBtn.disabled) return;
    busy = true;
    pushBtn.disabled = true;
    pushBtn.textContent = 'Đang push…';
    errorEl.style.display = 'none';
    const remote = remoteSel.value;
    const t = targetInput.value.trim();
    try {
      await withStatus(
        `Đang push lên ${remote}/${t}…`,
        gitPush({
          root: p.root,
          remote,
          branch: info.branch,
          target: t,
          setUpstream: !info.upstream,
          force: force.checked,
          skipHooks: skip.checked,
        }),
      );
      close();
      const n = info.commits.length;
      toast(n ? `Đã push ${n} commit lên ${remote}/${t}` : `Đã push lên ${remote}/${t}`);
      await onPushed();
    } catch (e) {
      errorEl.textContent = String(e);
      errorEl.style.display = '';
      pushBtn.textContent = 'Push';
      busy = false;
      refreshState();
    }
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !busy) {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Enter' && e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      void doPush();
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && e.target !== targetInput && e.target !== remoteSel) {
      e.preventDefault();
      e.stopPropagation();
      void selectCommit(Math.max(0, Math.min(info.commits.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1))));
    }
  };
  pushBtn.onclick = () => void doPush();
  cancelBtn.onclick = () => !busy && close();
  remoteSel.onchange = refreshState;
  targetInput.oninput = refreshState;
  force.onchange = refreshState;
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && !busy && close());
  window.addEventListener('keydown', onKey, true);
  document.body.append(backdrop);
  refreshState();
  void selectCommit(0);
  (pushBtn.disabled ? cancelBtn : pushBtn).focus();
}
