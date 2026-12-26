// Cài đặt người dùng: <thư mục cấu hình app>/settings.json (JSON có chú thích).
// Mở bằng Ctrl+Alt+S; lưu (Ctrl+S) là áp dụng ngay.
import { readFile, settingsPath } from './api';
import { monaco } from './monaco';
import { basename, dirname, pathKey } from './path';
import { toast } from './ui';

export interface Settings {
  /** Giao diện sáng / tối */
  theme: 'dark' | 'light';
  'editor.fontFamily': string;
  'editor.fontSize': number;
  'editor.lineHeight': number;
  'editor.tabSize': number;
  'editor.insertSpaces': boolean;
  'editor.wordWrap': 'off' | 'on';
  'editor.minimap': boolean;
  'editor.formatOnSave': boolean;
  /** Tự động lưu sau khi ngừng sửa (ms); 0 = tắt */
  'editor.autoSaveDelay': number;
  'terminal.fontFamily': string;
  'terminal.fontSize': number;
  /** Shell cho terminal mới; để trống = tự chọn (pwsh → powershell → cmd) */
  'terminal.shell': string;
  /** Thông báo Windows khi phiên Claude xong / cần trả lời */
  'claude.notifications': boolean;
  /** Lưu các bản cũ của file (Local History, thay đổi theo lượt AI) */
  'history.enabled': boolean;
  'history.days': number;
  /** Chạy ESLint / Prettier cài trong project */
  'tools.eslint': boolean;
  'tools.prettier': boolean;
}

export const DEFAULTS: Settings = {
  theme: 'dark',
  'editor.fontFamily': "'Cascadia Code', 'Cascadia Mono', Consolas, 'Courier New', monospace",
  'editor.fontSize': 14,
  'editor.lineHeight': 0,
  'editor.tabSize': 2,
  'editor.insertSpaces': true,
  'editor.wordWrap': 'off',
  'editor.minimap': true,
  'editor.formatOnSave': false,
  'editor.autoSaveDelay': 1000,
  'terminal.fontFamily': "'Cascadia Mono', 'Cascadia Code', Consolas, 'Courier New', monospace",
  'terminal.fontSize': 13,
  'terminal.shell': '',
  'claude.notifications': true,
  'history.enabled': true,
  'history.days': 7,
  'tools.eslint': true,
  'tools.prettier': true,
};

const DESCRIPTIONS: Record<keyof Settings, string> = {
  theme: 'Giao diện: "dark" hoặc "light"',
  'editor.fontFamily': 'Font của editor',
  'editor.fontSize': 'Cỡ chữ editor (px)',
  'editor.lineHeight': 'Chiều cao dòng (px); 0 = tự động',
  'editor.tabSize': 'Số khoảng trắng của một tab',
  'editor.insertSpaces': 'Nhấn Tab chèn khoảng trắng thay vì ký tự tab',
  'editor.wordWrap': 'Tự xuống dòng: "off" hoặc "on"',
  'editor.minimap': 'Hiện minimap',
  'editor.formatOnSave': 'Định dạng file (như Ctrl+Alt+L) khi lưu bằng Ctrl+S (tự động lưu thì không)',
  'editor.autoSaveDelay': 'Tự động lưu sau khi ngừng sửa bao nhiêu ms (rời editor / cửa sổ thì lưu ngay); 0 = tắt',
  'terminal.fontFamily': 'Font của terminal',
  'terminal.fontSize': 'Cỡ chữ terminal (px)',
  'terminal.shell': 'Shell cho terminal mới (vd "pwsh.exe", "cmd.exe", "C:\\\\Program Files\\\\Git\\\\bin\\\\bash.exe"); trống = tự chọn',
  'claude.notifications': 'Thông báo của Windows khi phiên Claude chạy xong hoặc cần trả lời (chỉ khi cửa sổ không được focus)',
  'history.enabled': 'Tự lưu bản cũ của file trên máy này (Local History, xem / hoàn tác thay đổi theo từng lượt AI)',
  'history.days': 'Giữ bản cũ trong bao nhiêu ngày',
  'tools.eslint': 'Báo lỗi bằng ESLint cài trong project (chạy cấu hình ESLint của project khi mở file)',
  'tools.prettier': 'Định dạng bằng Prettier cài trong project (nếu project có cấu hình Prettier)',
};

function defaultFile() {
  const lines = Object.entries(DEFAULTS).map(
    ([k, v], i, all) => `  // ${DESCRIPTIONS[k as keyof Settings]}\n  ${JSON.stringify(k)}: ${JSON.stringify(v)}${i < all.length - 1 ? ',' : ''}`,
  );
  return `// Cài đặt của Bún Editor — lưu (Ctrl+S) là áp dụng ngay. Xoá file này để về mặc định.\n{\n${lines.join('\n\n')}\n}\n`;
}

/** Bỏ chú thích và dấu phẩy thừa của JSONC. */
function parseJsonc(text: string): unknown {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out += c;
      if (c === '\\') out += text[++i] ?? '';
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

type Listener = (s: Settings) => void;

class SettingsStore {
  current: Settings = { ...DEFAULTS };
  path = '';
  private listeners: Listener[] = [];

  onChange(f: Listener) {
    this.listeners.push(f);
    f(this.current);
  }

  async load() {
    try {
      this.path = await settingsPath(defaultFile());
      registerSchema(this.path);
      await this.reload(false);
    } catch (e) {
      toast(`Không đọc được settings.json: ${e}`, 'error');
    }
  }

  /** Đọc lại file và áp dụng. */
  async reload(announce = true) {
    if (!this.path) return;
    try {
      const raw = parseJsonc((await readFile(this.path)).content);
      if (!raw || typeof raw !== 'object') throw new Error('phải là một object');
      const next = { ...DEFAULTS };
      for (const [k, v] of Object.entries(raw)) {
        if (k in DEFAULTS && typeof v === typeof DEFAULTS[k as keyof Settings]) {
          (next as Record<string, unknown>)[k] = v;
        }
      }
      this.current = next;
      for (const f of this.listeners) f(next);
      if (announce) toast('Đã áp dụng cài đặt');
    } catch (e) {
      toast(`settings.json lỗi: ${e instanceof Error ? e.message : e}`, 'error');
    }
  }

  isSettingsFile(path: string) {
    return !!this.path && pathKey(path) === pathKey(this.path);
  }
}

/** Schema cho settings.json: gợi ý tên khoá, kiểu, giá trị. */
function registerSchema(path: string) {
  const properties: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(DEFAULTS)) {
    const key = k as keyof Settings;
    properties[k] = {
      description: DESCRIPTIONS[key],
      default: v,
      ...(key === 'theme'
        ? { enum: ['dark', 'light'] }
        : key === 'editor.wordWrap'
          ? { enum: ['off', 'on'] }
          : { type: typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'string' }),
    };
  }
  const opts = monaco.json.jsonDefaults.diagnosticsOptions;
  monaco.json.jsonDefaults.setDiagnosticsOptions({
    ...opts,
    schemas: [
      ...(opts.schemas ?? []).filter((s) => s.uri !== 'ge://settings-schema'),
      {
        uri: 'ge://settings-schema',
        // fileMatch là glob: dùng tên thư mục cấu hình của app
        fileMatch: [`**/${basename(dirname(path))}/settings.json`],
        schema: { type: 'object', properties, additionalProperties: false },
      },
    ],
  });
}

export const settings = new SettingsStore();
