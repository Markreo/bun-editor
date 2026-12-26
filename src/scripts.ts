// Chạy script trong package.json: hộp chọn (Alt+Shift+F10), nút ▶ / ■ trên thanh tiêu đề. Mỗi script một tab terminal.
import { filesExist, readFile } from './api';
import { basename, dirname, pathKey, relative } from './path';
import { fuzzy, quickPick } from './quickopen';
import { TerminalPanel } from './terminal';
import { el, toast } from './ui';

export interface ScriptProject {
  key: string;
  root: string;
  name: string;
}
interface Script {
  dir: string;
  name: string;
  command: string;
  pm: string;
}

const LOCKS: [string, string][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
];
const MAX_PACKAGES = 60;
const LAST_KEY = 'ge.scripts.last';
/** Tên script được đưa vào dòng lệnh của cmd.exe: chỉ nhận ký tự không có nghĩa đặc biệt */
const SAFE_NAME = /^[\w:.@/+-]+$/;

const join = (dir: string, name: string) => dir.replace(/[\\/]+$/, '') + '\\' + name;

export class ScriptRunner {
  private project: ScriptProject | null = null;
  private last: Record<string, { dir: string; name: string }> = JSON.parse(localStorage.getItem(LAST_KEY) ?? '{}');

  constructor(
    private box: HTMLElement,
    private shells: TerminalPanel,
    private files: () => Promise<string[]>,
    private showTerminal: () => void,
  ) {
    this.render();
  }

  show(p: ScriptProject | null) {
    this.project = p;
    this.render();
  }

  /** Script đang chạy của project đang chọn (mới nhất). */
  private running() {
    return this.project ? this.shells.runs(this.project.key).filter((s) => !s.exited).pop() : undefined;
  }

  render() {
    const p = this.project;
    this.box.style.display = p ? '' : 'none';
    if (!p) return;
    const last = this.last[p.key];
    const run = this.running();
    const btn = (cls: string, icon: string, title: string, fn: () => void, text?: string) => {
      const b = el('button', `tb-widget ${cls}`);
      b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
      if (text) b.prepend(el('span', '', text));
      b.title = title;
      b.onclick = fn;
      return b;
    };
    this.box.replaceChildren(
      btn('tb-run-name', 'chevron-down', 'Chọn script để chạy (Alt+Shift+F10)', () => void this.pick(), run?.run ?? last?.name ?? 'Script'),
    );
    if (run) {
      this.box.append(
        btn('tb-run-go', 'debug-restart', `Chạy lại "${run.run}"`, () => void this.runLast()),
        btn('tb-run-stop', 'debug-stop', `Dừng "${run.run}" (Ctrl+F2)`, () => void this.stop()),
      );
    } else {
      this.box.append(btn('tb-run-go', 'play', last ? `Chạy "${last.name}" (Shift+F10)` : 'Chọn script để chạy', () => void this.runLast()));
    }
  }

  async stop() {
    const s = this.running();
    if (s) await this.shells.stopRun(s);
    else toast('Không có script nào đang chạy');
  }

  /** Chạy lại script chạy gần nhất; chưa có thì mở hộp chọn. */
  async runLast() {
    const p = this.project;
    const last = p && this.last[p.key];
    if (!p || !last) return this.pick();
    const found = (await this.read(p, last.dir)).find((s) => s.name === last.name);
    if (found) await this.run(p, found);
    else await this.pick();
  }

  private async run(p: ScriptProject, s: Script) {
    if (!SAFE_NAME.test(s.name)) {
      toast(`Tên script có ký tự đặc biệt, hãy chạy trong terminal: ${s.name}`, 'error');
      return;
    }
    this.last[p.key] = { dir: s.dir, name: s.name };
    localStorage.setItem(LAST_KEY, JSON.stringify(this.last));
    // Cùng script đang chạy: dừng rồi dùng lại chỗ đó
    for (const old of this.shells.runs(p.key).filter((x) => x.run === s.name && pathKey(x.cwd) === pathKey(s.dir))) {
      await this.shells.stopRun(old);
      this.shells.close(old);
    }
    this.showTerminal();
    await this.shells.create(p.key, s.dir, { run: s.name, title: s.name, exec: ['cmd.exe', '/d', '/c', s.pm, 'run', s.name] });
    this.render();
  }

  /** Script trong package.json của một thư mục. */
  private async read(p: ScriptProject, dir: string): Promise<Script[]> {
    let pkg: { scripts?: Record<string, unknown>; packageManager?: string };
    try {
      pkg = JSON.parse((await readFile(join(dir, 'package.json'))).content);
    } catch {
      return [];
    }
    const names = Object.entries(pkg.scripts ?? {}).filter((x): x is [string, string] => typeof x[1] === 'string');
    if (!names.length) return [];
    const pm = await this.manager(p, dir, pkg.packageManager);
    return names.map(([name, command]) => ({ dir, name, command, pm }));
  }

  /** Trình quản lý package: theo trường packageManager, rồi lockfile gần nhất đi lên tới gốc project. */
  private async manager(p: ScriptProject, dir: string, declared?: string) {
    const named = /^(npm|pnpm|yarn|bun)@/.exec(declared ?? '')?.[1];
    if (named) return named;
    for (let d = dir; ; d = dirname(d)) {
      const ok = await filesExist(LOCKS.map(([f]) => join(d, f)));
      const i = ok.indexOf(true);
      if (i >= 0) return LOCKS[i][1];
      if (pathKey(d) === p.key || dirname(d) === d) return 'npm';
    }
  }

  async pick() {
    const p = this.project;
    if (!p) return;
    let list: Script[] | null = null;
    const picker = quickPick<Script>({
      title: `Chạy script — ${p.name}`,
      placeholder: 'Tên script',
      items: (query) =>
        (list ?? [])
          .map((s) => ({ s, m: fuzzy(query.trim(), s.name) }))
          .filter((x) => x.m)
          .sort((a, b) => (query.trim() ? b.m!.score - a.m!.score : 0))
          .map(({ s, m }) => ({
            name: s.name,
            namePos: m!.positions,
            detail: `${relative(p.root, s.dir) ? relative(p.root, s.dir) + ' · ' : ''}${s.command}`,
            icon: ['▶', '#5a9e6a'] as [string, string],
            data: s,
          })),
      onPick: (it) => void this.run(p, it.data),
      initialIndex: (items) => {
        const last = this.last[p.key];
        return Math.max(0, items.findIndex((i) => i.data.name === last?.name && i.data.dir === last?.dir));
      },
    });
    try {
      const pkgs = (await this.files()).filter((f) => basename(f) === 'package.json').sort((a, b) => a.length - b.length);
      const dirs = pkgs.slice(0, MAX_PACKAGES).map((f) => dirname(join(p.root, f)));
      list = (await Promise.all(dirs.map((d) => this.read(p, d)))).flat();
      if (!list.length) toast('Project không có script nào trong package.json');
    } catch (e) {
      toast(String(e), 'error');
    }
    picker.refresh();
  }
}
