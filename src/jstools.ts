// ESLint + Prettier của chính project, chạy trong một tiến trình Node cho mỗi project (src-tauri/src/nodetool.cjs).
// Tiến trình chỉ chạy khi cần và tự tắt sau vài phút không dùng.
import { diffArrays } from 'diff';
import { nodeSend, nodeStart, nodeStop } from './api';
import { lineEdit } from './diffview';
import { monaco } from './monaco';
import { basename } from './path';
import { settings } from './settings';

interface LintMessage {
  rule: string | null;
  severity: 1 | 2;
  message: string;
  line: number;
  column: number;
  endLine: number | null;
  endColumn: number | null;
  fix: { range: [number, number]; text: string } | null;
}
interface Worker {
  id: Promise<number>;
  pending: Map<number, { resolve(v: any): void; reject(e: Error): void }>;
  idle: number;
  /** Lần gọi gần nhất lỗi (không báo lặp lại) */
  failed: string;
}

const LINT_EXT = /\.([cm]?[jt]sx?|vue|svelte|astro)$/i;
const CONFIG = /^(eslint\.config\..+|\.eslintrc.*|\.eslintignore|\.prettierrc.*|prettier\.config\..+|\.prettierignore|\.editorconfig|package\.json)$/i;
const IDLE_MS = 5 * 60_000;
const TIMEOUT_MS = 60_000;
const LANGS = ['typescript', 'javascript', 'html', 'vue', 'svelte', 'astro'];

export class JsTools {
  private workers = new Map<string, Worker>();
  private nextId = 1;
  private timers = new Map<monaco.editor.ITextModel, number>();
  private results = new Map<monaco.editor.ITextModel, { version: number; messages: LintMessage[] }>();

  constructor(
    /** Gốc project chứa file (null: ngoài project) */
    private rootOf: (path: string) => string | null,
    /** Model của tab đang mở file (null nếu là model ẩn) */
    private openModel: (path: string) => monaco.editor.ITextModel | null,
    private onError: (message: string) => void,
  ) {
    monaco.languages.registerCodeActionProvider(LANGS, { provideCodeActions: (m, range, ctx) => this.actions(m, range, ctx) });
    monaco.editor.onWillDisposeModel((m) => {
      window.clearTimeout(this.timers.get(m));
      this.timers.delete(m);
      this.results.delete(m);
    });
  }

  // ---------- Tiến trình ----------

  private worker(root: string): Worker {
    let w = this.workers.get(root);
    if (!w) {
      const pending: Worker['pending'] = new Map();
      const id = nodeStart(root, (ev) => {
        if (ev.type === 'exit') {
          for (const p of pending.values()) p.reject(new Error('Tiến trình Node đã dừng'));
          pending.clear();
          if (this.workers.get(root)?.pending === pending) this.workers.delete(root);
          return;
        }
        const m = JSON.parse(ev.data) as { id: number; result?: unknown; error?: string };
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p?.reject(new Error(m.error));
        else p?.resolve(m.result);
      });
      id.catch(() => this.workers.delete(root));
      w = { id, pending, idle: 0, failed: '' };
      this.workers.set(root, w);
    }
    window.clearTimeout(w.idle);
    w.idle = window.setTimeout(() => this.stop(root), IDLE_MS);
    return w;
  }

  private stop(root: string) {
    const w = this.workers.get(root);
    if (!w) return;
    this.workers.delete(root);
    window.clearTimeout(w.idle);
    w.id.then(nodeStop, () => {});
    for (const p of w.pending.values()) p.reject(new Error('Đã dừng'));
  }

  private async request<T>(root: string, op: 'lint' | 'fix' | 'format', file: string, text: string): Promise<T> {
    const w = this.worker(root);
    const id = this.nextId++;
    const proc = await w.id;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        w.pending.delete(id);
        reject(new Error('ESLint / Prettier chạy quá lâu'));
      }, TIMEOUT_MS);
      const done = <A>(f: (a: A) => void) => (a: A) => {
        window.clearTimeout(timer);
        f(a);
      };
      w.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      nodeSend(proc, JSON.stringify({ id, op, file, root, text })).catch(done(reject));
    });
  }

  /** File đổi trên đĩa: cấu hình đổi thì khởi động lại tiến trình và kiểm tra lại. */
  onFiles(root: string, paths: string[]) {
    if (!this.workers.has(root) || !paths.some((p) => CONFIG.test(basename(p)))) return;
    this.stop(root);
    for (const m of [...this.results.keys()]) this.schedule(m, 500);
  }

  closeProject(root: string) {
    this.stop(root);
  }

  // ---------- ESLint ----------

  /** Hẹn kiểm tra lại (gom các lần sửa gần nhau). */
  schedule(model: monaco.editor.ITextModel | null, delay = 700) {
    if (!model || model.isDisposed() || model.uri.scheme !== 'file' || !LINT_EXT.test(model.uri.path)) return;
    window.clearTimeout(this.timers.get(model));
    if (!settings.current['tools.eslint']) {
      this.results.delete(model);
      monaco.editor.setModelMarkers(model, 'eslint', []);
      return;
    }
    this.timers.set(model, window.setTimeout(() => void this.lint(model), delay));
  }

  private async lint(model: monaco.editor.ITextModel) {
    this.timers.delete(model);
    if (model.isDisposed()) return;
    const path = model.uri.fsPath;
    const root = this.rootOf(path);
    if (!root || this.openModel(path) !== model) return;
    const version = model.getVersionId();
    let messages: LintMessage[];
    try {
      messages = (await this.request<{ messages: LintMessage[] | null }>(root, 'lint', path, model.getValue())).messages ?? [];
    } catch (e) {
      this.report(root, 'ESLint', e);
      return;
    }
    // Đã sửa trong lúc chờ: lần kiểm tra sau sẽ cập nhật
    if (model.isDisposed() || model.getVersionId() !== version) return;
    this.results.set(model, { version, messages });
    monaco.editor.setModelMarkers(
      model,
      'eslint',
      messages.map((m) => ({
        severity: m.severity === 2 ? monaco.MarkerSeverity.Error : monaco.MarkerSeverity.Warning,
        source: 'eslint',
        code: m.rule ?? undefined,
        message: m.message,
        startLineNumber: m.line,
        startColumn: m.column,
        endLineNumber: m.endLine ?? m.line,
        endColumn: m.endColumn ?? m.column + 1,
      })),
    );
  }

  /** Báo lỗi cấu hình một lần cho tới khi nội dung lỗi đổi. */
  private report(root: string, tool: string, e: unknown) {
    const text = (e instanceof Error ? e.message : String(e)).split('\n')[0];
    if (/^(Đã dừng|Tiến trình Node đã dừng)$/.test(text)) return;
    const w = this.workers.get(root);
    if (w?.failed === text) return;
    if (w) w.failed = text;
    this.onError(`${tool}: ${text}`);
  }

  private actions(
    model: monaco.editor.ITextModel,
    range: monaco.Range,
    ctx: monaco.languages.CodeActionContext,
  ): monaco.languages.CodeActionList {
    const r = this.results.get(model);
    const actions: monaco.languages.CodeAction[] = [];
    if (r && r.version === model.getVersionId()) {
      for (const m of r.messages) {
        const at = new monaco.Range(m.line, m.column, m.endLine ?? m.line, m.endColumn ?? m.column + 1);
        if (!m.fix || !monaco.Range.areIntersectingOrTouching(at, range)) continue;
        const [a, b] = m.fix.range.map((o) => model.getPositionAt(o));
        actions.push({
          title: `ESLint: sửa ${m.rule ?? m.message}`,
          kind: 'quickfix',
          diagnostics: ctx.markers.filter((x) => x.source === 'eslint' && x.message === m.message),
          isPreferred: true,
          edit: { edits: [{ resource: model.uri, versionId: r.version, textEdit: { range: monaco.Range.fromPositions(a, b), text: m.fix.text } }] },
        });
      }
      if (r.messages.some((m) => m.fix) && ctx.markers.some((x) => x.source === 'eslint'))
        actions.push({ title: 'ESLint: sửa mọi lỗi tự sửa được trong file', kind: 'quickfix', command: { id: 'ge.eslint.fixAll', title: '' } });
    }
    return { actions, dispose() {} };
  }

  /** Sửa mọi lỗi ESLint tự sửa được. */
  async fixAll(editor: monaco.editor.IStandaloneCodeEditor) {
    const model = editor.getModel();
    const root = model && this.rootOf(model.uri.fsPath);
    if (!model || !root || !settings.current['tools.eslint']) return;
    const version = model.getVersionId();
    try {
      const { text } = await this.request<{ text: string | null }>(root, 'fix', model.uri.fsPath, model.getValue());
      if (text !== null && !model.isDisposed() && model.getVersionId() === version) applyText(editor, model, text);
    } catch (e) {
      this.report(root, 'ESLint', e);
    }
  }

  // ---------- Prettier ----------

  /** Định dạng bằng Prettier của project. Trả về false nếu project không dùng Prettier cho file này. */
  async format(editor: monaco.editor.IStandaloneCodeEditor, model: monaco.editor.ITextModel): Promise<boolean> {
    if (!settings.current['tools.prettier'] || model.uri.scheme !== 'file') return false;
    const root = this.rootOf(model.uri.fsPath);
    if (!root) return false;
    const version = model.getVersionId();
    try {
      const { text } = await this.request<{ text: string | null }>(root, 'format', model.uri.fsPath, model.getValue());
      if (text === null) return false;
      if (!model.isDisposed() && model.getVersionId() === version) applyText(editor, model, text);
    } catch (e) {
      // Project có dùng Prettier nhưng file lỗi cú pháp…: không định dạng bằng công cụ khác
      this.onError(`Prettier: ${(e instanceof Error ? e.message : String(e)).split('\n')[0]}`);
    }
    return true;
  }
}

/** Thay nội dung bằng các phép sửa theo dòng (giữ con trỏ, dấu gập, và Ctrl+Z một lần). */
function applyText(editor: monaco.editor.IStandaloneCodeEditor, model: monaco.editor.ITextModel, text: string) {
  const edits: { range: monaco.Range; text: string }[] = [];
  let line = 1;
  let removed = 0;
  let added: string[] = [];
  const flush = () => {
    if (removed || added.length) edits.push(lineEdit(model, line, removed, added));
    line += removed;
    removed = 0;
    added = [];
  };
  for (const p of diffArrays(model.getLinesContent(), text.replace(/\r\n/g, '\n').split('\n'))) {
    if (p.removed) removed += p.value.length;
    else if (p.added) added.push(...p.value);
    else {
      flush();
      line += p.value.length;
    }
  }
  flush();
  if (!edits.length) return;
  if (editor.getModel() === model) {
    editor.pushUndoStop();
    editor.executeEdits('ge-format', edits);
    editor.pushUndoStop();
  } else {
    model.pushStackElement();
    model.pushEditOperations([], edits, () => null);
    model.pushStackElement();
  }
}
