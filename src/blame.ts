// Blame (Annotate) ở lề editor: tác giả + ngày của từng dòng, thay cho cột số dòng khi bật.
import { Blame, gitBlame } from './api';
import { monaco } from './monaco';
import { el, toast } from './ui';

const WIDTH = 22;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class BlameView {
  on = false;
  private blame: Blame | null = null;
  /** Chỉ số commit của từng dòng hiện tại (dời theo khi sửa) */
  private lines: number[] = [];
  private model: monaco.editor.ITextModel | null = null;
  private sub: monaco.IDisposable | null = null;
  private gen = 0;
  private tip = el('div', 'bl-tip');

  constructor(
    private editor: monaco.editor.IStandaloneCodeEditor,
    /** Đường dẫn file đang hiển thị (null: không có) */
    private path: () => string | null,
    private openCommit: (hash: string) => void,
  ) {
    this.tip.style.display = 'none';
    document.body.append(this.tip);
    editor.onDidChangeModel(() => {
      if (this.on) void this.load();
    });
    const T = monaco.editor.MouseTargetType;
    const commitAt = (e: monaco.editor.IEditorMouseEvent) =>
      this.on && e.target.type === T.GUTTER_LINE_NUMBERS && e.target.position
        ? this.blame?.commits[this.lines[e.target.position.lineNumber - 1]]
        : undefined;
    editor.onMouseMove((e) => {
      const c = commitAt(e);
      this.tip.style.display = c ? '' : 'none';
      if (!c) return;
      this.tip.textContent = `${c.subject}\n${c.author} · ${new Date(c.time * 1000).toLocaleString('vi-VN')}\n${c.hash.slice(0, 8)} — bấm để xem trong Git Log`;
      this.tip.style.left = `${e.event.posx + 14}px`;
      this.tip.style.top = `${e.event.posy + 14}px`;
    });
    editor.onMouseLeave(() => (this.tip.style.display = 'none'));
    editor.onMouseDown((e) => {
      const c = commitAt(e);
      if (!c) return;
      this.tip.style.display = 'none';
      this.openCommit(c.hash);
    });
  }

  async toggle() {
    this.on = !this.on;
    if (this.on) await this.load(true);
    else this.clear();
  }

  /** Đọc lại (sau khi lưu file, commit…). */
  refresh() {
    if (this.on) void this.load();
  }

  private clear() {
    this.gen++;
    this.sub?.dispose();
    this.sub = null;
    this.blame = null;
    this.model = null;
    this.tip.style.display = 'none';
    this.editor.updateOptions({ lineNumbers: 'on', lineNumbersMinChars: 5 });
  }

  private async load(report = false) {
    const path = this.path();
    const model = this.editor.getModel();
    if (this.model !== model) {
      // File khác: không để blame cũ hiện nhầm
      const on = this.on;
      this.clear();
      this.on = on;
    }
    if (!path || !model) return;
    const gen = ++this.gen;
    const version = model.getVersionId();
    let b: Blame;
    try {
      b = await gitBlame(path);
    } catch (e) {
      if (gen === this.gen && report) {
        this.on = false;
        this.clear();
        toast(`Không xem được blame: ${e}`, 'error');
      }
      return;
    }
    // Đang gõ trong lúc chờ: giữ bản cũ, lần lưu sau sẽ đọc lại
    if (gen !== this.gen || model.isDisposed() || (this.blame && model.getVersionId() !== version)) return;
    this.blame = b;
    this.lines = b.lines;
    this.model = model;
    this.sub?.dispose();
    this.sub = model.onDidChangeContent((e) => {
      for (const c of e.changes) {
        const added = c.text.split('\n').length - 1;
        const removed = c.range.endLineNumber - c.range.startLineNumber;
        // Chèn ở đầu dòng: dòng mới nằm trên; còn lại dòng mới nằm dưới
        const at = c.range.startColumn === 1 && !removed ? c.range.startLineNumber - 1 : c.range.startLineNumber;
        if (added || removed) this.lines.splice(at, removed, ...Array<number>(added).fill(-1));
      }
    });
    this.render();
  }

  private render() {
    const b = this.blame!;
    const labels = b.commits.map((c) => {
      const d = new Date(c.time * 1000);
      const date = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getFullYear()).slice(2)}`;
      const name = c.author.length > 11 ? c.author.slice(0, 10) + '…' : c.author;
      return esc(`${date} ${name}`).replace(/ /g, '&nbsp;');
    });
    this.editor.updateOptions({
      lineNumbersMinChars: WIDTH + 4,
      // Hàm mới mỗi lần để Monaco vẽ lại lề
      lineNumbers: (n) => {
        const label = labels[this.lines[n - 1]] ?? '';
        return `<span class="bl-info">${label}</span>${n}`;
      },
    });
  }
}
