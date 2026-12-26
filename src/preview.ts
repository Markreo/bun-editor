// Xem trước Markdown / SVG cạnh editor, và xem ảnh (tab ảnh không có nội dung chữ).
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { openUrl, readBinary } from './api';
import { monaco } from './monaco';
import { basename, dirname } from './path';
import { el, toast } from './ui';

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
};
const ext = (p: string) => /\.([^.\\/]+)$/.exec(p)?.[1].toLowerCase() ?? '';
/** Ảnh mở thành tab ảnh (SVG là chữ nên mở trong editor, có xem trước) */
export const isImage = (p: string) => ext(p) !== 'svg' && ext(p) in MIME;
const canPreview = (p: string) => ['md', 'markdown', 'svg'].includes(ext(p));

// Cất src của ảnh ngay khi lọc: gắn thẻ <img src> vào trang là trình duyệt tải ngay, kể cả ảnh trên mạng
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.nodeName !== 'IMG') return;
  const src = node.getAttribute('src');
  node.removeAttribute('src');
  if (src) node.setAttribute('data-src', src);
});

type Mode = 'editor' | 'split' | 'preview';
const MODE_KEY = 'ge.preview.mode';

function resolve(base: string, rel: string) {
  let p = rel.split(/[?#]/)[0];
  try {
    p = decodeURIComponent(p);
  } catch {
    // giữ nguyên
  }
  const out = /^[a-z]:[\\/]/i.test(p) ? [] : dirname(base).split(/[\\/]+/);
  for (const part of p.split(/[\\/]+/)) {
    if (part === '..') out.length > 1 && out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('\\');
}

export class PreviewPane {
  private pane = el('div', 'pv-pane');
  private bar = el('div', 'pv-bar');
  private path: string | null = null;
  private sub: monaco.IDisposable | null = null;
  private timer = 0;
  private gen = 0;
  private urls: string[] = [];
  private mode: Mode;

  constructor(
    private host: HTMLElement,
    private openFile: (path: string) => void,
  ) {
    const saved = localStorage.getItem(MODE_KEY);
    this.mode = saved === 'split' || saved === 'preview' ? saved : 'editor';
    for (const [mode, icon, title] of [
      ['editor', 'code', 'Chỉ mã nguồn'],
      ['split', 'split-horizontal', 'Mã nguồn + xem trước (Ctrl+Shift+V)'],
      ['preview', 'open-preview', 'Chỉ xem trước'],
    ] as const) {
      const b = el('button');
      b.dataset.mode = mode;
      b.title = title;
      b.innerHTML = `<i class="codicon codicon-${icon}"></i>`;
      b.onclick = () => this.setMode(mode);
      this.bar.append(b);
    }
    this.pane.tabIndex = 0;
    this.pane.addEventListener('click', (e) => this.onClick(e));
    host.append(this.pane, this.bar);
    this.layout();
  }

  /** Hiện theo file đang mở. */
  show(path: string | null, model: monaco.editor.ITextModel | null) {
    this.sub?.dispose();
    this.sub = null;
    if (path !== this.path) {
      this.gen++;
      this.pane.replaceChildren();
      this.pane.scrollTop = 0;
      this.free();
    }
    this.path = path;
    if (model && path && canPreview(path)) {
      this.sub = model.onDidChangeContent(() => {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => void this.render(model), 200);
      });
    }
    this.layout();
    void this.render(model);
  }

  /** Ctrl+Shift+V: bật / tắt xem trước. */
  toggle() {
    if (!this.path || !canPreview(this.path)) return false;
    this.setMode(this.mode === 'editor' ? 'split' : 'editor');
    return true;
  }

  /** Ảnh vừa đổi trên đĩa. */
  onFiles(paths: string[]) {
    if (this.path && isImage(this.path) && paths.some((p) => p.toLowerCase() === this.path!.toLowerCase())) void this.render(null);
  }

  private setMode(m: Mode) {
    this.mode = m;
    localStorage.setItem(MODE_KEY, m);
    this.layout();
    const model = monaco.editor.getEditors()[0]?.getModel();
    void this.render(model ?? null);
  }

  private get current(): Mode {
    if (!this.path) return 'editor';
    return isImage(this.path) ? 'preview' : canPreview(this.path) ? this.mode : 'editor';
  }

  private layout() {
    const m = this.current;
    this.host.classList.toggle('pv-split', m === 'split');
    this.host.classList.toggle('pv-only', m === 'preview');
    this.bar.style.display = this.path && canPreview(this.path) ? '' : 'none';
    for (const b of this.bar.children) b.classList.toggle('on', (b as HTMLElement).dataset.mode === m);
  }

  private free() {
    for (const u of this.urls.splice(0)) URL.revokeObjectURL(u);
  }

  private async blobUrl(path: string) {
    const type = MIME[ext(path)];
    if (!type) throw new Error('Không phải ảnh');
    const url = URL.createObjectURL(new Blob([await readBinary(path)], { type }));
    return url;
  }

  private async render(model: monaco.editor.ITextModel | null) {
    const path = this.path;
    if (!path || this.current === 'editor') return;
    const gen = ++this.gen;
    if (isImage(path)) {
      try {
        const url = await this.blobUrl(path);
        if (gen !== this.gen) return URL.revokeObjectURL(url);
        this.free();
        this.urls.push(url);
        this.pane.replaceChildren(this.picture(url, basename(path)));
      } catch (e) {
        if (gen === this.gen) this.pane.replaceChildren(el('div', 'cm-empty', String(e)));
      }
      return;
    }
    if (!model || model.isDisposed()) return;
    const text = model.getValue();
    if (ext(path) === 'svg') {
      // Hiện qua <img>: script trong SVG không chạy
      this.free();
      const url = URL.createObjectURL(new Blob([text], { type: MIME.svg }));
      this.urls.push(url);
      this.pane.replaceChildren(this.picture(url, basename(path)));
      return;
    }
    const front = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text)?.[0] ?? '';
    const html = await marked.parse(text.slice(front.length), { gfm: true });
    if (gen !== this.gen) return;
    const body = el('div', 'pv-md');
    // Nội dung repo có thể không đáng tin: lọc HTML, không cho tải ảnh / khung từ mạng tự động
    body.append(DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true, ADD_ATTR: ['data-src'], FORBID_TAGS: ['style', 'iframe', 'form', 'video', 'audio', 'source'], FORBID_ATTR: ['style', 'srcset'] }) ?? '');
    const images = [...body.querySelectorAll('img')].map((img) => {
      const src = img.dataset.src ?? '';
      return [img, src] as const;
    });
    for (const h of body.querySelectorAll('h1,h2,h3,h4,h5,h6'))
      h.id ||= h.textContent!.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
    const top = this.pane.scrollTop;
    this.free();
    this.pane.replaceChildren(body);
    this.pane.scrollTop = top;
    for (const code of body.querySelectorAll<HTMLElement>('pre > code[class*="language-"]')) {
      const name = /language-([\w#+-]+)/.exec(code.className)![1].toLowerCase();
      const lang = monaco.languages.getLanguages().find((l) => l.id === name || l.aliases?.some((a) => a.toLowerCase() === name) || l.extensions?.includes('.' + name));
      if (lang) void monaco.editor.colorize(code.textContent ?? '', lang.id, { tabSize: 2 }).then((h) => (code.innerHTML = h));
    }
    for (const [img, src] of images) {
      if (/^data:image\//i.test(src)) img.src = src;
      else if (/^[a-z][a-z0-9+.-]+:|^\/\//i.test(src)) {
        // Ảnh trên mạng: không tự tải (lộ việc mở file), bấm để xem trong trình duyệt
        const a = el('a', 'pv-remote', `🖼 ${img.alt || src}`);
        a.href = src.startsWith('//') ? 'https:' + src : src;
        a.title = `Ảnh trên mạng — bấm để mở: ${src}`;
        img.replaceWith(a);
      } else {
        this.blobUrl(resolve(path, src)).then(
          (u) => {
            if (gen !== this.gen) return URL.revokeObjectURL(u);
            this.urls.push(u);
            img.src = u;
          },
          () => (img.title = `Không đọc được ảnh: ${src}`),
        );
      }
    }
  }

  private picture(url: string, name: string) {
    const box = el('div', 'pv-image');
    const img = el('img');
    const info = el('div', 'pv-image-info', name);
    img.onload = () => (info.textContent = `${name} — ${img.naturalWidth} × ${img.naturalHeight} · bấm để đổi vừa khung / cỡ thật`);
    img.onerror = () => (info.textContent = `${name} — không hiển thị được ảnh`);
    img.onclick = () => box.classList.toggle('full');
    img.src = url;
    box.append(img, info);
    return box;
  }

  private onClick(e: MouseEvent) {
    const a = (e.target as HTMLElement).closest('a');
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    if (href.startsWith('#')) {
      this.pane.querySelector(`#${CSS.escape(decodeURIComponent(href.slice(1)))}`)?.scrollIntoView();
    } else if (/^https?:/i.test(href)) {
      openUrl(href).catch((err) => toast(String(err), 'error'));
    } else if (href && !/^[a-z][a-z0-9+.-]+:/i.test(href) && this.path) this.openFile(resolve(this.path, href));
  }
}
