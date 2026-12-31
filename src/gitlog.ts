// Tab Git (kiểu Git Log của WebStorm): graph + danh sách commit (message, tác giả, ngày, hash),
// lọc theo nhánh; chọn commit để xem message đầy đủ và file thay đổi; chọn file rồi
// nhấn đúp / Enter / Ctrl+D để xem diff, F4 mở bản hiện tại.
import {
  BranchList,
  CommitDetail,
  gitBranches,
  gitCommitDetail,
  gitCommitFiles,
  gitFileAt,
  GitInfo,
  gitLog,
  LogCommit,
} from './api';
import { openDiff } from './diffview';
import { basename, dirname } from './path';
import { el, explorerItem, MenuItem, showMenu, toast } from './ui';

export interface GitLogProject {
  key: string;
  root: string;
  name: string;
}

export interface GitLogHooks {
  /** Mở file (bản hiện tại trên đĩa) trong editor */
  openFile(path: string): void;
  /** Thao tác trên một commit */
  applyCommit(hash: string, subject: string, action: 'cherry-pick' | 'revert'): void;
  resetTo(hash: string, subject: string): void;
  newBranch(from: string): void;
  toggleMax(): void;
  close(): void;
}

/** Một hàng đã tính graph */
interface Row {
  c: LogCommit;
  /** Cột của chấm commit */
  col: number;
  /** Các làn trước / sau commit (mỗi làn chờ một hash) */
  before: (string | null)[];
  after: (string | null)[];
  /** Làn bên dưới xuất phát từ chấm commit (tới các parent) */
  fromNode: Set<number>;
  el?: HTMLElement;
}

const PAGE = 300;
const LANE_W = 12;
const ROW_H = 24;
const MAX_LANES = 24;
const COLORS = ['#4a9eda', '#62b543', '#e5a03a', '#c678dd', '#e06c75', '#56b6c2', '#d19a66', '#98c379'];
const color = (i: number) => COLORS[i % COLORS.length];

function fmtDate(unix: number, full = false) {
  const d = new Date(unix * 1000);
  const time = d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  const today = new Date();
  if (!full && d.toDateString() === today.toDateString()) return `Hôm nay ${time}`;
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (!full && d.toDateString() === y.toDateString()) return `Hôm qua ${time}`;
  return `${d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' })} ${time}`;
}

const STATUS_TEXT: Record<string, string> = { M: 'Đã sửa', A: 'Đã thêm', D: 'Đã xoá', R: 'Đổi tên', C: 'Sao chép', T: 'Đổi loại' };

export class GitLogPanel {
  private project: GitLogProject | null = null;
  private info: GitInfo | null | undefined;
  /** Chữ ký trạng thái lúc tải gần nhất (project + HEAD + nhánh + ahead/behind) */
  private loadedSig = '';
  private visible = false;
  private filters = new Map<string, string>(); // project key -> rev ('' = mọi nhánh)
  private branches: BranchList | null = null;

  private rows: Row[] = [];
  private lanes: (string | null)[] = [];
  private maxLanes = 1;
  private exhausted = false;
  private loading = false;
  private gen = 0; // tăng mỗi lần tải lại, bỏ kết quả cũ
  private sel = -1;
  private detailGen = 0;
  /** File thay đổi của commit đang xem (danh sách bên phải) */
  private fileRows: { el: HTMLElement; path: string; diff(): void; open?(): void }[] = [];
  private fileSel = -1;
  /** Đường dẫn file chọn gần nhất: giữ lựa chọn khi chuyển sang commit khác có cùng file */
  private lastFile = '';

  private titleProject: HTMLElement;
  private branchSel: HTMLSelectElement;
  private maxBtn: HTMLButtonElement;
  private list: HTMLElement;
  private listBody: HTMLElement;
  private stateEl: HTMLElement;
  private detail: HTMLElement;

  constructor(
    private host: HTMLElement,
    private hooks: GitLogHooks,
  ) {
    host.classList.add('git-panel');
    const header = el('div', 'pane-header gl-header');
    const title = el('span', 'gl-title');
    title.innerHTML = '<i class="codicon codicon-source-control"></i><span>Git Log</span>';
    this.titleProject = el('span', 'gl-project');
    title.append(this.titleProject);
    this.branchSel = el('select', 'git-select gl-branch');
    this.branchSel.title = 'Lọc theo nhánh';
    this.branchSel.onchange = () => {
      if (this.project) this.filters.set(this.project.key, this.branchSel.value);
      void this.reload();
    };
    const actions = el('div', 'actions');
    const btn = (icon: string, tip: string, fn: () => void) => {
      const b = el('button');
      b.title = tip;
      b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
      b.onclick = fn;
      actions.append(b);
      return b;
    };
    btn('refresh', 'Tải lại', () => void this.reload());
    this.maxBtn = btn('chevron-up', 'Phóng to / thu nhỏ panel', () => this.hooks.toggleMax());
    btn('close', 'Ẩn panel (Alt+9)', () => this.hooks.close());
    const left = el('div', 'gl-header-left');
    left.append(title, this.branchSel);
    header.append(left, actions);

    const body = el('div', 'gl-body');
    this.list = el('div', 'gl-list');
    this.list.tabIndex = 0;
    const cols = el('div', 'gl-cols');
    cols.append(el('span', 'gl-c-subject', 'Commit'), el('span', 'gl-c-author', 'Tác giả'), el('span', 'gl-c-date', 'Ngày'), el('span', 'gl-c-hash', 'Hash'));
    this.listBody = el('div', 'gl-rows');
    this.stateEl = el('div', 'cm-empty gl-state');
    this.list.append(cols, this.listBody, this.stateEl);
    this.detail = el('div', 'gl-detail');
    body.append(this.list, this.detail);
    host.append(header, body);

    this.list.addEventListener('scroll', () => {
      if (this.list.scrollTop + this.list.clientHeight > this.list.scrollHeight - 300) void this.loadMore();
    });
    this.list.addEventListener('keydown', (e) => this.onKey(e));
    this.renderDetail(null);
  }

  // ---------- Trạng thái ----------

  private sig() {
    const i = this.info;
    return `${this.project?.key}|${i?.head}|${i?.branch}|${i?.ahead}|${i?.behind}`;
  }

  /** Project đang chọn / trạng thái Git của nó đổi. */
  show(project: GitLogProject | null, info: GitInfo | null | undefined) {
    const changed = project?.key !== this.project?.key;
    this.project = project;
    this.info = info;
    this.titleProject.textContent = project ? project.name : '';
    if (changed) {
      this.branches = null;
      this.sel = -1;
    }
    if (this.visible && (changed || (info !== undefined && this.sig() !== this.loadedSig))) void this.reload();
  }

  setVisible(on: boolean) {
    this.visible = on;
    if (on && this.sig() !== this.loadedSig) void this.reload();
  }

  setMaxIcon(max: boolean) {
    this.maxBtn.innerHTML = `<i class="codicon codicon-chevron-${max ? 'down' : 'up'}"></i>`;
  }

  focus() {
    this.list.focus();
  }

  hasFocus() {
    return this.host.contains(document.activeElement);
  }

  // ---------- Tải dữ liệu ----------

  private async loadBranches() {
    const p = this.project;
    if (!p) return;
    try {
      this.branches = await gitBranches(p.root);
    } catch {
      this.branches = { current: null, local: [], remote: [], recent: [] };
    }
    if (p !== this.project) return;
    const cur = this.filters.get(p.key) ?? '';
    const b = this.branches;
    this.branchSel.replaceChildren(new Option('Tất cả nhánh', ''), new Option(`HEAD${b.current ? ` (${b.current})` : ''}`, 'HEAD'));
    const local = el('optgroup');
    local.label = 'Nhánh local';
    for (const x of b.local) local.append(new Option(x.name, x.name));
    const remote = el('optgroup');
    remote.label = 'Nhánh remote';
    for (const r of b.remote) remote.append(new Option(r, r));
    if (local.children.length) this.branchSel.append(local);
    if (remote.children.length) this.branchSel.append(remote);
    const exists = [...this.branchSel.options].some((o) => o.value === cur);
    this.branchSel.value = exists ? cur : '';
    if (!exists) this.filters.set(p.key, '');
  }

  async reload() {
    const p = this.project;
    const gen = ++this.gen;
    const keepHash = this.rows[this.sel]?.c.hash;
    this.rows = [];
    this.lanes = [];
    this.maxLanes = 1;
    this.exhausted = false;
    this.loading = false;
    this.sel = -1;
    this.listBody.replaceChildren();
    this.loadedSig = this.sig();
    if (!p) {
      this.setState('Chưa chọn project');
      this.renderDetail(null);
      return;
    }
    if (this.info === null) {
      this.setState('Project không nằm trong repo Git');
      this.renderDetail(null);
      return;
    }
    this.setState('Đang tải…');
    await this.loadBranches();
    if (gen !== this.gen) return;
    await this.loadMore(gen);
    if (gen !== this.gen) return;
    const i = keepHash ? this.rows.findIndex((r) => r.c.hash === keepHash) : -1;
    if (i >= 0) this.select(i);
    else this.renderDetail(null);
  }

  private async loadMore(gen = this.gen) {
    const p = this.project;
    if (!p || this.loading || this.exhausted) return;
    this.loading = true;
    try {
      const rev = this.branchSel.value || null;
      const batch = await gitLog(p.root, rev, this.rows.length, PAGE);
      if (gen !== this.gen) return;
      if (batch.length < PAGE) this.exhausted = true;
      this.append(batch);
      this.setState(this.rows.length ? (this.exhausted ? '' : 'Cuộn xuống để tải thêm…') : 'Chưa có commit nào');
    } catch (e) {
      if (gen === this.gen) this.setState(`Không đọc được lịch sử: ${e}`);
    } finally {
      if (gen === this.gen) this.loading = false;
    }
  }

  private setState(text: string) {
    this.stateEl.textContent = text;
    this.stateEl.style.display = text ? '' : 'none';
  }

  // ---------- Graph ----------

  /** Tính làn cho từng commit (thuật toán làn: mỗi làn chờ một hash). */
  private layout(c: LogCommit): Row {
    const lanes = this.lanes;
    const before = lanes.slice();
    let col = lanes.indexOf(c.hash);
    if (col < 0) {
      // Commit đầu nhánh: chiếm làn trống đầu tiên
      col = lanes.indexOf(null);
      if (col < 0) col = lanes.length;
      before[col] = null;
    }
    // Các làn khác cũng chờ commit này: nhập vào chấm
    for (let i = 0; i < lanes.length; i++) if (i !== col && lanes[i] === c.hash) lanes[i] = null;
    const fromNode = new Set<number>();
    lanes[col] = c.parents[0] ?? null;
    if (c.parents.length) fromNode.add(col);
    for (const parent of c.parents.slice(1)) {
      let j = lanes.indexOf(parent);
      if (j < 0) {
        j = lanes.indexOf(null);
        if (j < 0) j = lanes.length;
        lanes[j] = parent;
      }
      fromNode.add(j);
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    const after = lanes.slice();
    this.maxLanes = Math.max(this.maxLanes, before.length, after.length, col + 1);
    return { c, col, before, after, fromNode };
  }

  private graphSvg(r: Row) {
    const n = Math.min(MAX_LANES, Math.max(r.before.length, r.after.length, r.col + 1));
    const w = n * LANE_W + 4;
    const x = (i: number) => i * LANE_W + LANE_W / 2 + 2;
    const mid = ROW_H / 2;
    const xc = x(r.col);
    let paths = '';
    const seg = (d: string, i: number) => (paths += `<path d="${d}" stroke="${color(i)}" />`);
    // Nửa trên: làn đi xuống tới chấm, hoặc đi thẳng
    r.before.forEach((h, i) => {
      if (h === null || i >= MAX_LANES) return;
      if (h === r.c.hash) seg(`M${x(i)} 0 C${x(i)} ${mid / 2} ${xc} ${mid / 2} ${xc} ${mid}`, i === r.col ? r.col : i);
      else seg(`M${x(i)} 0 L${x(i)} ${mid}`, i);
    });
    // Nửa dưới: từ chấm tới các parent, hoặc làn đi thẳng
    r.after.forEach((h, j) => {
      if (h === null || j >= MAX_LANES) return;
      if (r.fromNode.has(j)) seg(`M${xc} ${mid} C${xc} ${mid * 1.5} ${x(j)} ${mid * 1.5} ${x(j)} ${ROW_H}`, j);
      // Làn đi qua: không xuất phát từ chấm, hoặc đã chờ parent đó từ trước
      const passThrough = j !== r.col && r.before[j] != null && r.before[j] !== r.c.hash;
      if (!r.fromNode.has(j) || passThrough) seg(`M${x(j)} ${mid} L${x(j)} ${ROW_H}`, j);
    });
    const head = r.c.refs.some((ref) => ref === 'HEAD' || ref.startsWith('HEAD -> '));
    const dot = r.col < MAX_LANES
      ? `<circle cx="${xc}" cy="${mid}" r="${head ? 4.5 : 3.5}" style="fill:${head ? 'var(--bg-side)' : color(r.col)}" stroke="${color(r.col)}" stroke-width="${head ? 2 : 0}" />`
      : '';
    const svg = `<svg class="gl-graph" width="${w}" height="${ROW_H}" viewBox="0 0 ${w} ${ROW_H}" fill="none" stroke-width="1.6">${paths}${dot}</svg>`;
    return svg;
  }

  // ---------- Vẽ danh sách ----------

  private refBadges(refs: string[]) {
    const out: HTMLElement[] = [];
    const remotes = new Set(this.branches?.remote ?? []);
    for (const ref of refs) {
      if (ref.startsWith('HEAD -> ')) {
        out.push(el('span', 'gl-ref head', 'HEAD'));
        out.push(el('span', 'gl-ref local', ref.slice(8)));
      } else if (ref === 'HEAD') out.push(el('span', 'gl-ref head', 'HEAD'));
      else if (ref.startsWith('tag: ')) out.push(el('span', 'gl-ref tag', ref.slice(5)));
      else if (remotes.has(ref)) out.push(el('span', 'gl-ref remote', ref));
      else if (!ref.endsWith('/HEAD')) out.push(el('span', 'gl-ref local', ref));
    }
    return out;
  }

  private append(batch: LogCommit[]) {
    const frag = document.createDocumentFragment();
    for (const c of batch) {
      const r = this.layout(c);
      const i = this.rows.length;
      this.rows.push(r);
      const row = el('div', 'gl-row');
      const subject = el('span', 'gl-c-subject');
      const g = el('span', 'gl-graph-cell');
      g.innerHTML = this.graphSvg(r);
      const text = el('span', 'gl-subject-text', c.subject);
      subject.append(g, ...this.refBadges(c.refs), text);
      row.append(
        subject,
        el('span', 'gl-c-author', c.author),
        el('span', 'gl-c-date', fmtDate(c.time)),
        el('span', 'gl-c-hash', c.hash.slice(0, 8)),
      );
      row.title = `${c.subject}\n${c.author} <${c.email}>\n${fmtDate(c.time, true)}\n${c.hash}`;
      row.onmousedown = () => this.select(i);
      row.oncontextmenu = (e) => {
        e.preventDefault();
        this.select(i);
        showMenu(e.clientX, e.clientY, [
          { label: 'Cherry-pick…', action: () => this.hooks.applyCommit(c.hash, c.subject, 'cherry-pick') },
          { label: 'Revert commit…', action: () => this.hooks.applyCommit(c.hash, c.subject, 'revert') },
          { label: 'Reset nhánh hiện tại về đây…', action: () => this.hooks.resetTo(c.hash, c.subject) },
          { label: 'Nhánh mới từ commit này…', action: () => this.hooks.newBranch(c.hash) },
          { label: 'Sao chép hash', separator: true, action: () => copy(c.hash, 'Đã sao chép hash') },
          { label: 'Sao chép message', action: () => copy(c.subject, 'Đã sao chép message') },
        ]);
      };
      r.el = row;
      frag.append(row);
    }
    this.listBody.append(frag);
    this.list.style.setProperty('--gl-graph-w', `${Math.min(MAX_LANES, this.maxLanes) * LANE_W + 4}px`);
  }

  /** Chọn một commit theo hash (từ blame); chuyển sang mọi nhánh và tải thêm nếu cần. */
  async reveal(hash: string) {
    const find = () => this.rows.findIndex((r) => r.c.hash === hash);
    for (let i = 0; i < 100 && (this.loading || !this.rows.length); i++) await new Promise((r) => setTimeout(r, 100));
    if (find() < 0 && this.project && this.branchSel.value) {
      this.branchSel.value = '';
      this.filters.set(this.project.key, '');
      await this.reload();
    }
    for (let i = 0; i < 20 && find() < 0 && !this.exhausted; i++) await this.loadMore();
    const at = find();
    if (at < 0) toast(`Không thấy commit ${hash.slice(0, 8)} trong Git Log`);
    else this.select(at);
  }

  private select(i: number) {
    if (i < 0 || i >= this.rows.length) return;
    this.rows[this.sel]?.el?.classList.remove('selected');
    this.sel = i;
    const r = this.rows[i];
    r.el?.classList.add('selected');
    r.el?.scrollIntoView({ block: 'nearest' });
    void this.loadDetail(r.c);
  }

  private onKey(e: KeyboardEvent) {
    let handled = true;
    const page = Math.max(1, Math.floor(this.list.clientHeight / ROW_H) - 1);
    if (e.key === 'ArrowDown') this.select(Math.min(this.sel + 1, this.rows.length - 1));
    else if (e.key === 'ArrowUp') this.select(Math.max(this.sel - 1, 0));
    else if (e.key === 'PageDown') this.select(Math.min(this.sel + page, this.rows.length - 1));
    else if (e.key === 'PageUp') this.select(Math.max(this.sel - page, 0));
    else if (e.key === 'Home') this.select(0);
    else if (e.key === 'End') this.select(this.rows.length - 1);
    else if (e.ctrlKey && e.key.toLowerCase() === 'c' && this.rows[this.sel]) copy(this.rows[this.sel].c.hash, 'Đã sao chép hash');
    else if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'd') {
      // Ctrl+D trên commit: xem diff của file đang chọn bên phải
      const f = this.fileRows[this.fileSel];
      if (f) f.diff();
      else toast('Chọn một file trong danh sách bên phải để xem diff');
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  // ---------- Chi tiết commit ----------

  private async loadDetail(c: LogCommit) {
    const p = this.project;
    if (!p) return;
    const gen = ++this.detailGen;
    this.detail.replaceChildren(el('div', 'cm-empty', 'Đang tải…'));
    try {
      const [d, files] = await Promise.all([gitCommitDetail(p.root, c.hash), gitCommitFiles(p.root, c.hash)]);
      if (gen !== this.detailGen) return;
      this.renderDetail(d, c, files);
    } catch (e) {
      if (gen === this.detailGen) this.detail.replaceChildren(el('div', 'cm-empty', String(e)));
    }
  }

  private renderDetail(d: CommitDetail | null, c?: LogCommit, files: [string, string][] = []) {
    this.detail.replaceChildren();
    this.fileRows = [];
    this.fileSel = -1;
    if (!d || !c) {
      this.detail.append(el('div', 'cm-empty', 'Chọn một commit để xem chi tiết'));
      return;
    }
    // File thay đổi
    const filesBox = el('div', 'gl-files');
    filesBox.tabIndex = 0;
    filesBox.addEventListener('keydown', (e) => this.onFileKey(e));
    filesBox.append(el('div', 'gl-section', `${files.length} file thay đổi`));
    for (const [status, path] of files) {
      const [oldPath, newPath] = path.includes(' → ') ? path.split(' → ') : [path, path];
      const row = el('div', 'gl-file');
      row.dataset.git = status;
      const dir = dirname(newPath) === newPath ? '' : dirname(newPath);
      row.append(el('span', 'gl-file-status', status), el('span', 'gl-file-name', basename(newPath)), el('span', 'cm-dir', dir));
      row.title = `${path}\n${STATUS_TEXT[status] ?? status}\nNhấn đúp / Enter / Ctrl+D: xem diff${status !== 'D' ? ' · F4: mở bản hiện tại' : ''}`;
      const k = this.fileRows.length;
      this.fileRows.push({
        el: row,
        path: newPath,
        diff: () => void this.showFileDiff(d, c, status, oldPath, newPath),
        open: status !== 'D' ? () => this.hooks.openFile(this.abs(newPath)) : undefined,
      });
      row.onmousedown = () => this.selectFile(k, false);
      row.ondblclick = () => this.fileRows[k].diff();
      row.oncontextmenu = (e) => {
        e.preventDefault();
        this.selectFile(k, false);
        filesBox.focus();
        this.fileMenu(k, e.clientX, e.clientY);
      };
      filesBox.append(row);
    }
    // Chọn sẵn file đã chọn ở commit trước (nếu có), không thì file đầu tiên
    if (this.fileRows.length) {
      const keep = this.fileRows.findIndex((f) => f.path === this.lastFile);
      this.selectFile(keep >= 0 ? keep : 0, false, keep >= 0);
    }
    if (!files.length) filesBox.append(el('div', 'cm-empty', 'Không có file'));

    // Message + thông tin
    const info = el('div', 'gl-info');
    const lines = d.message.split('\n');
    info.append(el('div', 'gl-msg-subject', lines[0] ?? ''));
    const body = lines.slice(1).join('\n').trim();
    if (body) info.append(el('div', 'gl-msg-body', body));
    const refs = this.refBadges(c.refs);
    if (refs.length) {
      const rb = el('div', 'gl-refs');
      rb.append(...refs);
      info.append(rb);
    }
    const meta = el('div', 'gl-meta');
    const hash = el('span', 'gl-hash-link', d.hash);
    hash.title = 'Bấm để sao chép';
    hash.onclick = () => copy(d.hash, 'Đã sao chép hash');
    meta.append(hash);
    meta.append(el('div', '', `${d.author} <${d.email}>`), el('div', '', fmtDate(d.time, true)));
    if (d.committer !== d.author || Math.abs(d.commitTime - d.time) > 60)
      meta.append(el('div', 'gl-dim', `Commit bởi ${d.committer} · ${fmtDate(d.commitTime, true)}`));
    if (d.parents.length) {
      const pl = el('div', 'gl-dim', d.parents.length > 1 ? 'Merge từ: ' : 'Parent: ');
      d.parents.forEach((ph, k) => {
        if (k) pl.append(', ');
        const a = el('span', 'gl-hash-link', ph.slice(0, 8));
        a.title = 'Chọn commit này';
        a.onclick = () => {
          const i = this.rows.findIndex((r) => r.c.hash === ph);
          if (i >= 0) this.select(i);
          else toast('Commit chưa được tải trong danh sách (đổi bộ lọc hoặc cuộn thêm)');
        };
        pl.append(a);
      });
      meta.append(pl);
    }
    info.append(meta);
    this.detail.append(info, filesBox);
  }

  private selectFile(i: number, scroll = true, remember = true) {
    if (i < 0 || i >= this.fileRows.length) return;
    this.fileRows[this.fileSel]?.el.classList.remove('selected');
    this.fileSel = i;
    const f = this.fileRows[i];
    f.el.classList.add('selected');
    if (remember) this.lastFile = f.path;
    if (scroll) f.el.scrollIntoView({ block: 'nearest' });
  }

  private fileMenu(i: number, x: number, y: number) {
    const f = this.fileRows[i];
    if (!f) return;
    const items: MenuItem[] = [{ label: 'Show Diff', hint: 'Ctrl+D', action: f.diff }];
    if (f.open && this.info?.top) items.push({ label: 'Mở bản hiện tại', hint: 'F4', action: f.open }, explorerItem(this.abs(f.path)));
    items.push({ label: 'Sao chép đường dẫn', hint: 'Ctrl+Shift+C', action: () => copy(f.path, 'Đã sao chép đường dẫn') });
    showMenu(x, y, items);
  }

  private onFileKey(e: KeyboardEvent) {
    const n = this.fileRows.length;
    if (!n) return;
    const f = this.fileRows[this.fileSel];
    const key = e.key.toLowerCase();
    let handled = true;
    if (e.key === 'ArrowDown') this.selectFile(Math.min(this.fileSel + 1, n - 1));
    else if (e.key === 'ArrowUp') this.selectFile(Math.max(this.fileSel - 1, 0));
    else if (e.key === 'Home') this.selectFile(0);
    else if (e.key === 'End') this.selectFile(n - 1);
    else if (f && (e.key === 'Enter' || (e.ctrlKey && !e.shiftKey && !e.altKey && key === 'd'))) f.diff();
    else if (f && e.key === 'F4' && !e.ctrlKey) {
      if (f.open) f.open();
      else toast('File đã bị xoá trong commit này');
    } else if (f && e.ctrlKey && e.shiftKey && key === 'c') copy(f.path, 'Đã sao chép đường dẫn');
    else if (f && (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) {
      const r = f.el.getBoundingClientRect();
      this.fileMenu(this.fileSel, r.left + 40, r.bottom);
    } else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  private abs(rel: string) {
    const top = this.info?.top ?? this.project?.root ?? '';
    return `${top.replace(/[\\/]+$/, '')}\\${rel.replace(/\//g, '\\')}`;
  }

  private async showFileDiff(d: CommitDetail, c: LogCommit, status: string, oldPath: string, newPath: string) {
    const p = this.project;
    if (!p) return;
    const parent = d.parents[0];
    try {
      const [original, modified] = await Promise.all([
        status === 'A' || !parent ? Promise.resolve('') : gitFileAt(p.root, parent, oldPath),
        status === 'D' ? Promise.resolve('') : gitFileAt(p.root, d.hash, newPath),
      ]);
      if (original === null || modified === null) {
        toast('File nhị phân hoặc quá lớn — không so sánh được');
        return;
      }
      const short = d.hash.slice(0, 8);
      openDiff({
        path: this.abs(newPath),
        title: oldPath !== newPath ? `${oldPath} → ${newPath}` : newPath,
        original,
        modified,
        status: STATUS_TEXT[status] ?? status,
        leftLabel: parent ? `${parent.slice(0, 8)} (trước commit)` : '(chưa có)',
        rightLabel: `${short} — ${c.subject}`,
        onOpenFile: status === 'D' ? undefined : () => this.hooks.openFile(this.abs(newPath)),
      });
    } catch (e) {
      toast(`Không mở được so sánh: ${e}`, 'error');
    }
  }
}

function copy(text: string, msg: string) {
  void navigator.clipboard.writeText(text);
  toast(msg);
}
