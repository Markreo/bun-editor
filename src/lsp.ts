// LSP cho TypeScript / JavaScript: TypeScript 7 native (`tsc --lsp --stdio`), mỗi project một server.
//
// Monaco có sẵn MonacoLspClient nhưng nó chỉ nói chuyện với MỘT server và đồng bộ MỌI model.
// Lớp LspRouter ở giữa đóng vai "một server" với client, rồi:
//  - chuyển message tới đúng server của project theo đường dẫn file (khởi động server khi cần),
//  - bỏ các model không phải TS/JS hoặc không thuộc project nào,
//  - giới hạn provider vào ngôn ngữ TS/JS (để không đè lên JSON/CSS/HTML có sẵn của Monaco),
//  - tạo model "ẩn" cho file chưa mở để go to definition / find usages hiển thị được,
//  - mở file thành tab khi rename sửa nhiều file (để Ctrl+S lưu lại),
//  - chuyển sự kiện file của watcher sang workspace/didChangeWatchedFiles,
//  - tự khởi động lại server khi bị crash.
import { Channel, invoke } from '@tauri-apps/api/core';
import { FsBatch, readFile } from './api';
import { languageFor, monaco } from './monaco';
import { basename, pathKey } from './path';
import { toast } from './ui';

type Id = number | string;
interface Msg {
  jsonrpc?: string;
  id?: Id;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
}
type LspEvent = { type: 'message'; data: string } | { type: 'exit'; code: number | null };

export type LspStatus = 'off' | 'starting' | 'ready' | 'error';
export type Target = monaco.IRange | monaco.IPosition;

const LANGS = ['typescript', 'javascript'];
const SELECTOR = LANGS.map((language) => ({ language }));
/** Kết quả chứa vị trí ở file khác: cần có model để Monaco hiển thị */
const NAV_METHODS = new Set([
  'textDocument/definition',
  'textDocument/typeDefinition',
  'textDocument/implementation',
  'textDocument/declaration',
  'textDocument/references',
]);
const MAX_SHADOWS = 30;

/** Cấu hình trả cho server (workspace/configuration) */
const TS_PREFS = {
  preferences: {
    // Đổi tên như WebStorm: sửa luôn khai báo, không thêm bí danh `a as b`
    useAliasesForRenames: false,
    importModuleSpecifier: 'shortest',
    quoteStyle: 'auto',
  },
};
const CONFIG: Record<string, unknown> = { 'js/ts': TS_PREFS, typescript: TS_PREFS, javascript: TS_PREFS };

/** Đường dẫn từ URI (Monaco viết thường ký tự ổ đĩa: c:\ -> C:\) */
const fsPathOf = (u: monaco.Uri) => u.fsPath.replace(/^([a-z]):/, (_, d: string) => d.toUpperCase() + ':');
const RESTART_LIMIT = 3;

export interface LspSymbol {
  name: string;
  /** SymbolKind của LSP */
  kind: number;
  container: string;
  path: string;
  line: number;
  column: number;
}

export interface LspHooks {
  /** Mở file trong editor (go to definition sang file khác) */
  openFile(path: string, at?: Target): void;
  /** Mở file thành tab nền để nhận chỉnh sửa (rename nhiều file); trả về model của tab */
  openForEdit(path: string): Promise<monaco.editor.ITextModel | null>;
  /** Trạng thái server thay đổi */
  onStatusChange(): void;
}

/** Khoá so sánh URI phía client (Monaco hạ chữ thường khi đồng bộ) */
const ck = (u: string) => monaco.Uri.parse(u).toString(true).toLowerCase();
const isTsLike = (m: monaco.editor.ITextModel) =>
  LANGS.includes(m.getLanguageId()) && m.uri.scheme === 'file' && !m.uri.query;

/** languageId theo chuẩn LSP (Monaco dùng chung 'typescript' cho .ts / .tsx) */
function lspLanguageId(path: string, monacoLang: string) {
  const p = path.toLowerCase();
  if (p.endsWith('.tsx')) return 'typescriptreact';
  if (p.endsWith('.jsx')) return 'javascriptreact';
  return monacoLang;
}

/** Sao chép sâu, đổi mọi URI (khoá uri / targetUri, khoá của map `changes`). Bỏ qua `data` (server tự dùng). */
function mapUris(v: any, fn: (u: string) => string, key = ''): any {
  if (Array.isArray(v)) return v.map((x) => mapUris(x, fn));
  if (!v || typeof v !== 'object') return (key === 'uri' || key === 'targetUri') && typeof v === 'string' ? fn(v) : v;
  const out: any = {};
  for (const [k, x] of Object.entries(v)) {
    if (k === 'data') out[k] = x;
    else if (k === 'changes' && x && typeof x === 'object' && !Array.isArray(x)) {
      out[k] = Object.fromEntries(Object.entries(x).map(([u, edits]) => [fn(u), mapUris(edits, fn)]));
    } else out[k] = mapUris(x, fn, k);
  }
  return out;
}

function collectUris(v: any, out = new Set<string>(), key = ''): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => collectUris(x, out));
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (k === 'changes' && x && typeof x === 'object') Object.keys(x).forEach((u) => out.add(u));
      else if (k !== 'data') collectUris(x, out, k);
    }
  } else if ((key === 'uri' || key === 'targetUri') && typeof v === 'string') out.add(v);
  return out;
}

/** Chỉ cho provider chạy trên TS/JS (các capability tĩnh của server không có documentSelector). */
function scopeCapabilities(caps: Record<string, any>) {
  const out: Record<string, any> = { ...caps };
  // Lỗi (pull diagnostics) do router tự hỏi — xem LspRouter.pullDiagnostics
  delete out.diagnosticProvider;
  for (const [k, v] of Object.entries(caps)) {
    if (k === 'diagnosticProvider') continue;
    if (!k.endsWith('Provider') || k === 'workspaceSymbolProvider' || k === 'executeCommandProvider' || !v) continue;
    out[k] = { ...(typeof v === 'object' ? v : {}), documentSelector: SELECTOR };
  }
  return out;
}

class Server {
  procId: number | null = null;
  status: LspStatus = 'starting';
  error = '';
  exe = '';
  ready = false;
  initId: string | null = null;
  initResult: any = null;
  /** Message chờ gửi tới khi server khởi tạo xong */
  queue: Msg[] = [];
  waiters: (() => void)[] = [];
  /** Tài liệu đang mở (khoá ck) */
  openDocs = new Set<string>();
  /** Request của client đang chờ server trả lời: id -> method */
  pending = new Map<Id, string>();
  watching = false;
  /** Request do router tự gửi (pull diagnostics): id -> xử lý kết quả */
  own = new Map<string, (m: Msg) => void>();
  diagTimer = 0;
  restarts: number[] = [];
  stopped = false;

  constructor(
    readonly key: string,
    readonly root: string,
  ) {}
}

class LspRouter {
  private servers = new Map<string, Server>();
  private projects: { key: string; root: string }[] = [];
  private client: unknown = null;
  private primary: { key: string; root: string } | null = null;
  private clientInit: Msg | null = null;
  private listener: ((m: Msg) => void) | null = null;
  private inbox: Msg[] = [];
  private nextId = 1;
  /** Server cuối cùng nhận request có tài liệu (cho completionItem/resolve, codeAction/resolve...) */
  private lastServer: Server | null = null;
  private shadows = new Map<monaco.editor.ITextModel, number>();
  /** Chẩn đoán gốc của server theo tài liệu (ck) — cần cho code action (mã lỗi, data) */
  private rawDiags = new Map<string, any[]>();
  private models = new Map<string, monaco.editor.ITextModel>();
  private hooks!: LspHooks;
  private failed = false;
  activeKey: string | null = null;

  init(hooks: LspHooks) {
    this.hooks = hooks;
    setBuiltinTs(false);
    const track = (m: monaco.editor.ITextModel) => {
      const k = ck(m.uri.toString());
      if (!m.uri.query) this.models.set(k, m);
      m.onWillDispose(() => {
        if (this.models.get(k) === m) this.models.delete(k);
        this.shadows.delete(m);
      });
      if (isTsLike(m)) this.ensureClient(m);
    };
    monaco.editor.getModels().forEach(track);
    monaco.editor.onDidCreateModel(track);
    monaco.editor.registerEditorOpener({
      openCodeEditor: (_src, resource, at) => {
        if (resource.scheme !== 'file') return false;
        this.hooks.openFile(fsPathOf(resource), at);
        return true;
      },
    });
  }

  // ---------- Project ----------

  setProjects(list: { key: string; root: string }[]) {
    this.projects = [...list].sort((a, b) => b.key.length - a.key.length);
    for (const [key] of this.servers) if (!list.some((p) => p.key === key)) this.stop(key);
  }

  private projectFor(path: string) {
    const k = pathKey(path);
    return this.projects.find((p) => k === p.key || k.startsWith(p.key + '\\')) ?? null;
  }

  status(key: string): { status: LspStatus; detail: string } {
    const s = this.servers.get(key);
    if (this.failed) return { status: 'error', detail: 'Không chạy được TypeScript language server' };
    if (!s) return { status: 'off', detail: 'Chưa mở file TS/JS nào' };
    return { status: s.status, detail: s.error || s.exe };
  }

  /** Tìm symbol trong cả project. `anyFile`: một file TS/JS bất kỳ, để server nạp project khi chưa mở file nào. */
  async symbols(key: string, query: string, anyFile: () => Promise<string | null>): Promise<LspSymbol[]> {
    let s = this.servers.get(key);
    if (!s?.openDocs.size) {
      const path = await anyFile();
      if (!path) return [];
      await this.ensureShadows([monaco.Uri.file(path).toString()]);
      // Client mở tài liệu (didOpen) sau khi khởi tạo xong
      for (let i = 0; i < 100 && !this.failed && !this.servers.get(key)?.openDocs.size; i++) await new Promise((r) => setTimeout(r, 100));
      s = this.servers.get(key);
    }
    if (!s || !s.openDocs.size || s.status === 'error') throw new Error('TypeScript language server chưa sẵn sàng');
    const server = s;
    const m = await new Promise<Msg>((resolve) => {
      const id = `ge-sym-${this.nextId++}`;
      const timer = window.setTimeout(() => {
        server.own.delete(id);
        resolve({ error: { message: 'Tìm symbol quá lâu' } });
      }, 15_000);
      server.own.set(id, (r) => {
        window.clearTimeout(timer);
        resolve(r);
      });
      this.post(server, { jsonrpc: '2.0', id, method: 'workspace/symbol', params: { query } });
    });
    if (m.error) throw new Error(m.error.message);
    return (m.result ?? []).map((x: any) => ({
      name: x.name,
      kind: x.kind,
      container: x.containerName ?? '',
      path: fsPathOf(monaco.Uri.parse(x.location.uri)),
      line: x.location.range.start.line + 1,
      column: x.location.range.start.character + 1,
    }));
  }

  /** Khởi động lại server của project (khi người dùng yêu cầu). */
  restart(key: string) {
    const s = this.servers.get(key);
    if (!s) return;
    s.restarts = [];
    if (s.procId !== null) void invoke('lsp_stop', { id: s.procId });
    else void this.respawn(s);
  }

  // ---------- Model ẩn (cho go to definition) ----------

  /** EditorManager mở file: dùng lại model ẩn nếu có (để không có 2 model cùng URI). */
  adopt(uri: monaco.Uri): monaco.editor.ITextModel | null {
    const m = this.models.get(ck(uri.toString()));
    if (m && this.shadows.has(m)) {
      this.shadows.delete(m);
      return m;
    }
    return null;
  }

  isShadow(m: monaco.editor.ITextModel) {
    return this.shadows.has(m);
  }

  private async ensureShadows(uris: Iterable<string>) {
    for (const u of uris) {
      if (this.models.has(ck(u))) continue;
      const uri = monaco.Uri.parse(u);
      if (uri.scheme !== 'file') continue;
      let file;
      try {
        file = await readFile(fsPathOf(uri));
      } catch {
        continue;
      }
      if (this.models.has(ck(u))) continue;
      const m = monaco.editor.createModel(file.content, languageFor(uri.fsPath), monaco.Uri.file(fsPathOf(uri)));
      this.shadows.set(m, Date.now());
    }
    // Giữ số model ẩn trong giới hạn (bỏ cái cũ nhất)
    if (this.shadows.size > MAX_SHADOWS) {
      const old = [...this.shadows].sort((a, b) => a[1] - b[1]).slice(0, this.shadows.size - MAX_SHADOWS);
      for (const [m] of old) m.dispose();
    }
  }

  /** File thay đổi trên đĩa: cập nhật model ẩn + báo cho server. */
  onFsBatch(projectKey: string, batch: FsBatch) {
    for (const path of batch.paths) {
      const m = this.models.get(ck(monaco.Uri.file(path).toString()));
      if (m && this.shadows.has(m)) {
        void readFile(path).then(
          (f) => !m.isDisposed() && f.content !== m.getValue() && m.setValue(f.content),
          () => m.dispose(),
        );
      }
    }
    const s = this.servers.get(projectKey);
    if (!s?.ready || !s.watching || batch.overflow || !batch.paths.length) return;
    this.post(s, {
      jsonrpc: '2.0',
      method: 'workspace/didChangeWatchedFiles',
      params: {
        changes: batch.paths.map((p, i) => ({ uri: monaco.Uri.file(p).toString(), type: batch.kinds?.[i] ?? 2 })),
      },
    });
    this.scheduleDiagnostics(s);
  }

  // ---------- Client (MonacoLspClient) ----------

  private ensureClient(m: monaco.editor.ITextModel) {
    if (this.client || this.failed) return;
    const p = this.projectFor(m.uri.fsPath);
    if (!p) return;
    this.primary = p;
    const transport = {
      state: { value: { state: 'open' }, onChange: () => ({ dispose() {} }) },
      send: async (msg: Msg) => this.fromClient(msg),
      setListener: (l: ((m: Msg) => void) | undefined) => {
        this.listener = l ?? null;
        if (l) for (const x of this.inbox.splice(0)) l(x);
      },
      toString: () => 'ge-lsp-router',
    };
    this.client = new monaco.lsp.MonacoLspClient(transport as never);
  }

  private toClient(m: Msg) {
    if (this.listener) this.listener(m);
    else this.inbox.push(m);
  }

  private fromClient(m: Msg) {
    if (m.method !== undefined && m.id !== undefined) this.clientRequest(m);
    else if (m.method !== undefined) this.clientNotification(m);
    // Client trả lời request của server: không xảy ra (router tự trả lời mọi request của server)
  }

  private clientRequest(m: Msg) {
    const reply = (result: unknown) => this.toClient({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') {
      this.clientInit = m;
      const s = this.ensureServer(this.primary!);
      this.whenReady(s, () => {
        if (s.status === 'error') {
          this.toClient({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: s.error } });
          return;
        }
        reply({ ...s.initResult, capabilities: scopeCapabilities(s.initResult.capabilities ?? {}) });
      });
      return;
    }
    if (m.method === 'shutdown') return reply(null);

    const uri: string | undefined = m.params?.textDocument?.uri;
    const s = uri ? this.serverForDoc(ck(uri)) : this.lastServer ?? this.servers.get(this.activeKey ?? '');
    if (!s || s.status === 'error' || s.stopped) return reply(null);
    if (uri) this.lastServer = s;
    if (m.method === 'textDocument/codeAction' && uri) m = this.withRawDiagnostics(m, ck(uri));
    s.pending.set(m.id!, m.method!);
    this.post(s, mapUris(m, (u) => this.toServerUri(u)));
  }

  private clientNotification(m: Msg) {
    switch (m.method) {
      case 'initialized':
      case 'exit':
        return;
      case 'textDocument/didOpen': {
        const td = m.params.textDocument;
        if (!LANGS.includes(td.languageId)) return;
        const uri = monaco.Uri.parse(td.uri);
        if (uri.scheme !== 'file' || uri.query) return;
        const p = this.projectFor(uri.fsPath);
        if (!p) return;
        const s = this.ensureServer(p);
        s.openDocs.add(ck(td.uri));
        const msg = mapUris(m, (u) => this.toServerUri(u));
        msg.params.textDocument.languageId = lspLanguageId(uri.fsPath, td.languageId);
        this.post(s, msg);
        this.scheduleDiagnostics(s);
        return;
      }
      case 'textDocument/didChange':
      case 'textDocument/didClose':
      case 'textDocument/didSave': {
        const k = ck(m.params.textDocument.uri);
        const s = this.serverForDoc(k);
        if (!s) return;
        if (m.method === 'textDocument/didClose') s.openDocs.delete(k);
        this.post(s, mapUris(m, (u) => this.toServerUri(u)));
        if (m.method === 'textDocument/didChange') this.scheduleDiagnostics(s);
        return;
      }
      case '$/cancelRequest':
        for (const s of this.servers.values()) if (s.pending.has(m.params?.id)) this.post(s, m);
        return;
      default:
        for (const s of this.servers.values()) this.post(s, m);
    }
  }

  private serverForDoc(k: string) {
    for (const s of this.servers.values()) if (s.openDocs.has(k)) return s;
    return null;
  }

  /** URI gửi cho server: dùng đúng chữ hoa/thường của model (client gửi bản chữ thường). */
  private toServerUri(u: string) {
    const m = this.models.get(ck(u));
    return m ? m.uri.toString() : monaco.Uri.parse(u).toString();
  }

  // ---------- Server ----------

  private ensureServer(p: { key: string; root: string }) {
    let s = this.servers.get(p.key);
    if (!s) {
      s = new Server(p.key, p.root);
      this.servers.set(p.key, s);
      void this.start(s);
    }
    return s;
  }

  private whenReady(s: Server, f: () => void) {
    if (s.ready || s.status === 'error') f();
    else s.waiters.push(f);
  }

  private async start(s: Server) {
    s.status = 'starting';
    s.ready = false;
    s.error = '';
    this.hooks.onStatusChange();
    const ch = new Channel<LspEvent>();
    ch.onmessage = (ev) => {
      if (ev.type === 'message') {
        try {
          this.fromServer(s, JSON.parse(ev.data));
        } catch (e) {
          console.warn('LSP: message lỗi', e);
        }
      } else this.onExit(s, ev.code);
    };
    try {
      const r = await invoke<{ id: number; exe: string }>('lsp_start', { root: s.root, onEvent: ch });
      s.procId = r.id;
      s.exe = r.exe;
    } catch (e) {
      this.fail(s, String(e));
      // Không có file thực thi -> dùng language service có sẵn của Monaco
      if (!this.servers.size || [...this.servers.values()].every((x) => x.status === 'error')) {
        this.failed = true;
        setBuiltinTs(true);
      }
      return;
    }
    if (s.stopped) {
      void invoke('lsp_stop', { id: s.procId });
      return;
    }
    s.initId = `ge-init-${this.nextId++}`;
    const base = this.clientInit?.params ?? {};
    const rootUri = monaco.Uri.file(s.root).toString();
    const caps = structuredClone(base.capabilities ?? {});
    caps.textDocument = { ...caps.textDocument, diagnostic: { dynamicRegistration: false, relatedDocumentSupport: false } };
    caps.workspace = {
      ...caps.workspace,
      configuration: true,
      workspaceFolders: true,
      didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true },
      diagnostics: { refreshSupport: true },
    };
    this.send(s, {
      jsonrpc: '2.0',
      id: s.initId,
      method: 'initialize',
      params: {
        ...base,
        processId: null,
        rootUri,
        rootPath: s.root,
        workspaceFolders: [{ uri: rootUri, name: basename(s.root) }],
        capabilities: caps,
      },
    });
  }

  private fail(s: Server, error: string) {
    s.status = 'error';
    s.error = error;
    s.ready = false;
    this.failPending(s);
    for (const f of s.waiters.splice(0)) f();
    this.hooks.onStatusChange();
  }

  /** Gửi ngay (không chờ khởi tạo) */
  private send(s: Server, m: Msg) {
    if (s.procId === null) return;
    void invoke('lsp_send', { id: s.procId, data: JSON.stringify(m) }).catch(() => {});
  }

  /** Gửi sau khi server đã khởi tạo xong */
  private post(s: Server, m: Msg) {
    if (s.ready) this.send(s, m);
    else if (s.status !== 'error') s.queue.push(m);
  }

  private fromServer(s: Server, m: Msg) {
    // Trả lời
    if (m.id !== undefined && m.method === undefined) {
      if (m.id === s.initId) {
        if (m.error) {
          this.fail(s, m.error.message ?? 'initialize lỗi');
          return;
        }
        s.initResult = m.result;
        this.send(s, { jsonrpc: '2.0', method: 'initialized', params: {} });
        s.ready = true;
        s.status = 'ready';
        for (const q of s.queue.splice(0)) this.send(s, q);
        for (const f of s.waiters.splice(0)) f();
        this.hooks.onStatusChange();
        this.scheduleDiagnostics(s);
        return;
      }
      const own = s.own.get(String(m.id));
      if (own) {
        s.own.delete(String(m.id));
        own(m);
        return;
      }
      const method = s.pending.get(m.id);
      if (method === undefined) return;
      s.pending.delete(m.id);
      void this.deliverResponse(method, mapUris(m, (u) => monaco.Uri.parse(u).toString(true)));
      return;
    }
    // Request từ server: router tự trả lời
    if (m.id !== undefined) {
      void this.serverRequest(s, m).then(
        (result) => this.send(s, { jsonrpc: '2.0', id: m.id, result: result ?? null }),
        (e) => this.send(s, { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e) } }),
      );
      return;
    }
    // Thông báo
    if (m.method === 'textDocument/publishDiagnostics') {
      this.toClient(mapUris(m, (u) => monaco.Uri.parse(u).toString(true)));
    } else if (m.method === 'window/showMessage' && m.params?.type === 1) {
      toast(`TypeScript: ${m.params.message}`, 'error');
    }
  }

  private async deliverResponse(method: string, m: Msg) {
    try {
      if (m.result && NAV_METHODS.has(method)) await this.ensureShadows(collectUris(m.result));
      if (m.result && method === 'textDocument/rename') await this.openEditTargets(m.result);
    } catch (e) {
      console.warn('LSP:', e);
    }
    this.toClient(m);
  }

  /** Mở các file bị sửa (rename) thành tab để thay đổi không bị mất và lưu được bằng Ctrl+S. */
  private async openEditTargets(edit: any) {
    const uris = new Set<string>(Object.keys(edit.changes ?? {}));
    for (const dc of edit.documentChanges ?? []) if (dc.textDocument?.uri) uris.add(dc.textDocument.uri);
    for (const u of uris) {
      const m = this.models.get(ck(u));
      if (m && !this.shadows.has(m)) continue;
      await this.hooks.openForEdit(fsPathOf(monaco.Uri.parse(u)));
    }
  }

  private async serverRequest(s: Server, m: Msg): Promise<unknown> {
    switch (m.method) {
      case 'workspace/configuration':
        return (m.params?.items ?? []).map((it: { section?: string }) => CONFIG[it.section ?? ''] ?? null);
      case 'client/registerCapability':
        for (const r of m.params?.registrations ?? []) {
          if (r.method === 'workspace/didChangeWatchedFiles') s.watching = true;
        }
        return null;
      case 'workspace/diagnostic/refresh':
        this.scheduleDiagnostics(s);
        return null;
      case 'workspace/workspaceFolders':
        return [{ uri: monaco.Uri.file(s.root).toString(), name: basename(s.root) }];
      case 'workspace/applyEdit':
        return { applied: await this.applyEdit(m.params?.edit ?? {}) };
      default:
        return null;
    }
  }

  /** Áp dụng WorkspaceEdit do server yêu cầu (refactor...). */
  private async applyEdit(edit: any): Promise<boolean> {
    const byUri = new Map<string, any[]>();
    for (const [u, edits] of Object.entries(edit.changes ?? {})) byUri.set(u, edits as any[]);
    for (const dc of edit.documentChanges ?? []) {
      if (dc.textDocument?.uri) byUri.set(dc.textDocument.uri, [...(byUri.get(dc.textDocument.uri) ?? []), ...dc.edits]);
    }
    let ok = true;
    for (const [u, edits] of byUri) {
      const path = fsPathOf(monaco.Uri.parse(u));
      let model = this.models.get(ck(u));
      if (!model || this.shadows.has(model)) model = (await this.hooks.openForEdit(path)) ?? undefined;
      if (!model) {
        ok = false;
        continue;
      }
      model.pushEditOperations(
        [],
        edits.map((e: any) => ({
          range: new monaco.Range(
            e.range.start.line + 1,
            e.range.start.character + 1,
            e.range.end.line + 1,
            e.range.end.character + 1,
          ),
          text: e.newText,
        })),
        () => null,
      );
    }
    return ok;
  }

  // ---------- Lỗi / cảnh báo ----------

  /** Hỏi lại lỗi cho mọi tài liệu đang mở của server (gom các thay đổi gần nhau). */
  private scheduleDiagnostics(s: Server, delay = 350) {
    window.clearTimeout(s.diagTimer);
    s.diagTimer = window.setTimeout(() => this.pullDiagnostics(s), delay);
  }

  private pullDiagnostics(s: Server) {
    if (!s.ready) return;
    for (const k of s.openDocs) {
      const model = this.models.get(k);
      if (!model || model.isDisposed() || this.shadows.has(model)) continue;
      const id = `ge-diag-${this.nextId++}`;
      const version = model.getVersionId();
      s.own.set(id, (r) => {
        if (model.isDisposed() || r.error || !r.result) return;
        // Nội dung đã đổi trong lúc chờ: lần hỏi kế tiếp sẽ cập nhật
        if (model.getVersionId() !== version) return;
        if (r.result.kind === 'unchanged') return;
        this.rawDiags.set(k, r.result.items ?? []);
        monaco.editor.setModelMarkers(model, 'typescript', (r.result.items ?? []).map(toMarker));
      });
      this.send(s, {
        jsonrpc: '2.0',
        id,
        method: 'textDocument/diagnostic',
        params: { textDocument: { uri: model.uri.toString() } },
      });
    }
  }

  /** Client chỉ gửi message + vị trí của lỗi; thay bằng chẩn đoán gốc (có mã lỗi) để server đề xuất sửa nhanh. */
  private withRawDiagnostics(m: Msg, k: string): Msg {
    const raw = this.rawDiags.get(k);
    const diags = m.params?.context?.diagnostics;
    if (!raw?.length || !Array.isArray(diags)) return m;
    const same = (a: any, b: any) =>
      a.message === b.message &&
      a.range.start.line === b.range.start.line &&
      a.range.start.character === b.range.start.character;
    return {
      ...m,
      params: {
        ...m.params,
        context: { ...m.params.context, diagnostics: diags.map((d: any) => raw.find((r) => same(r, d)) ?? d) },
      },
    };
  }

  private failPending(s: Server) {
    s.own.clear();
    for (const id of s.pending.keys()) {
      this.toClient({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Language server đã dừng' } });
    }
    s.pending.clear();
    s.queue = [];
  }

  private onExit(s: Server, code: number | null) {
    s.procId = null;
    s.ready = false;
    this.failPending(s);
    if (s.stopped) return;
    const now = Date.now();
    s.restarts = s.restarts.filter((t) => now - t < 60_000);
    if (s.restarts.length >= RESTART_LIMIT) {
      this.fail(s, `Language server dừng liên tục (mã thoát ${code ?? '?'})`);
      toast(`TypeScript language server của "${basename(s.root)}" dừng liên tục — đã tắt`, 'error');
      return;
    }
    s.restarts.push(now);
    s.status = 'starting';
    this.hooks.onStatusChange();
    window.setTimeout(() => void this.respawn(s), 1000);
  }

  /** Khởi động lại và mở lại các tài liệu đang mở. */
  private async respawn(s: Server) {
    const docs = [...s.openDocs];
    s.openDocs.clear();
    await this.start(s);
    for (const k of docs) {
      const m = this.models.get(k);
      if (!m || m.isDisposed()) continue;
      s.openDocs.add(k);
      this.post(s, {
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: m.uri.toString(),
            languageId: lspLanguageId(m.uri.fsPath, m.getLanguageId()),
            version: m.getVersionId(),
            text: m.getValue(),
          },
        },
      });
    }
  }

  private stop(key: string) {
    const s = this.servers.get(key);
    if (!s) return;
    s.stopped = true;
    this.failPending(s);
    if (s.procId !== null) void invoke('lsp_stop', { id: s.procId });
    this.servers.delete(key);
    if (this.lastServer === s) this.lastServer = null;
    this.hooks.onStatusChange();
  }
}

const SEVERITY: Record<number, monaco.MarkerSeverity> = {
  1: monaco.MarkerSeverity.Error,
  2: monaco.MarkerSeverity.Warning,
  3: monaco.MarkerSeverity.Info,
  4: monaco.MarkerSeverity.Hint,
};

function toMarker(d: any): monaco.editor.IMarkerData {
  return {
    severity: SEVERITY[d.severity] ?? monaco.MarkerSeverity.Error,
    message: d.message,
    source: d.source,
    code: d.code === undefined ? undefined : String(d.code),
    startLineNumber: d.range.start.line + 1,
    startColumn: d.range.start.character + 1,
    endLineNumber: d.range.end.line + 1,
    endColumn: d.range.end.character + 1,
    tags: d.tags,
  };
}

/** Bật / tắt language service TS có sẵn của Monaco (tắt khi dùng LSP để không bị trùng). */
function setBuiltinTs(on: boolean) {
  const conf = {
    completionItems: on,
    hovers: on,
    documentSymbols: on,
    definitions: on,
    references: on,
    documentHighlights: on,
    rename: on,
    diagnostics: on,
    documentRangeFormattingEdits: on,
    signatureHelp: on,
    onTypeFormattingEdits: on,
    codeActions: on,
    inlayHints: on,
  };
  for (const d of [monaco.typescript.typescriptDefaults, monaco.typescript.javascriptDefaults]) {
    d.setModeConfiguration(conf);
  }
}

export const lsp = new LspRouter();
