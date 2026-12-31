// Cấu hình Monaco: worker, ngôn ngữ, theme.
import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import { basename } from './path';

(self as unknown as { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    switch (label) {
      case 'json':
        return new JsonWorker();
      case 'css':
      case 'scss':
      case 'less':
        return new CssWorker();
      case 'html':
      case 'handlebars':
      case 'razor':
        return new HtmlWorker();
      case 'typescript':
      case 'javascript':
        return new TsWorker();
      default:
        return new EditorWorker();
    }
  },
};

// --- TypeScript / JavaScript ---
// Bình thường TS/JS do LSP (lsp.ts) lo và language service có sẵn bị tắt. Cấu hình dưới đây
// chỉ dùng khi không chạy được LSP: tắt kiểm tra ngữ nghĩa để tránh báo lỗi giả.
const ts = monaco.typescript;
for (const defaults of [ts.typescriptDefaults, ts.javascriptDefaults]) {
  defaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: false,
    noSuggestionDiagnostics: true,
  });
  defaults.setCompilerOptions({
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    jsx: ts.JsxEmit.ReactJSX,
    allowJs: true,
    allowNonTsExtensions: true,
    experimentalDecorators: true,
    emitDecoratorMetadata: true,
  });
}

// --- JSON: cho phép comment (tsconfig, .vscode/*.json) + schema đóng gói sẵn (không cần mạng) ---
const jsonOptions = {
  validate: true,
  allowComments: true,
  trailingCommas: 'ignore' as const,
  enableSchemaRequest: false,
};
monaco.json.jsonDefaults.setDiagnosticsOptions({ ...jsonOptions, schemas: [] });
void Promise.all([
  import('./schemas/package.json'),
  import('./schemas/tsconfig.json'),
  import('./schemas/nest-cli.json'),
  import('./schemas/prettierrc.json'),
]).then(([pkg, tsconfig, nest, prettier]) => {
  const others = (monaco.json.jsonDefaults.diagnosticsOptions.schemas ?? []).filter(
    (s) => !s.uri.startsWith('https://www.schemastore.org/'),
  );
  monaco.json.jsonDefaults.setDiagnosticsOptions({
    ...jsonOptions,
    schemas: [
      ...others,
      { uri: 'https://www.schemastore.org/package.json', fileMatch: ['**/package.json'], schema: pkg.default },
      {
        uri: 'https://www.schemastore.org/tsconfig.json',
        fileMatch: ['**/tsconfig.json', '**/tsconfig.*.json', '**/jsconfig.json'],
        schema: tsconfig.default,
      },
      { uri: 'https://www.schemastore.org/nest-cli.json', fileMatch: ['**/nest-cli.json'], schema: nest.default },
      // package.json tham chiếu tới schema này
      {
        uri: 'https://www.schemastore.org/prettierrc.json',
        fileMatch: ['**/.prettierrc', '**/.prettierrc.json'],
        schema: prettier.default,
      },
    ],
  });
});

// --- .env ---
monaco.languages.register({ id: 'dotenv', aliases: ['Env', 'dotenv'] });
monaco.languages.setLanguageConfiguration('dotenv', { comments: { lineComment: '#' } });
monaco.languages.setMonarchTokensProvider('dotenv', {
  tokenizer: {
    root: [
      [/^\s*#.*$/, 'comment'],
      [/^(\s*)(export\s+)([A-Za-z_][\w.-]*)(\s*)(=)/, ['', 'keyword', 'variable', '', 'delimiter']],
      [/^(\s*)([A-Za-z_][\w.-]*)(\s*)(=)/, ['', 'variable', '', 'delimiter']],
      [/"(?:[^"\\]|\\.)*"?/, 'string'],
      [/'[^']*'?/, 'string'],
      [/\$\{[^}]*\}|\$[A-Za-z_]\w*/, 'variable.predefined'],
      [/\s+#.*$/, 'comment'],
      [/[^\s#"'$]+/, 'string'],
      [/./, 'string'],
    ],
  },
});

// --- Theme kiểu WebStorm: "Dark" (New UI) và "IntelliJ Light" ---
type Rule = monaco.editor.ITokenThemeRule;
const r = (token: string, foreground: string, fontStyle?: string): Rule => ({ token, foreground, fontStyle });

monaco.editor.defineTheme('ws-dark', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    r('', 'BCBEC4'),
    r('comment', '7A7E85'),
    r('comment.doc', '5F826B', 'italic'),
    r('keyword', 'CF8E6D'),
    r('keyword.flow', 'CF8E6D'),
    r('storage', 'CF8E6D'),
    r('string', '6AAB73'),
    r('string.escape', 'CF8E6D'),
    r('string.key.json', 'C77DBB'),
    r('string.value.json', '6AAB73'),
    r('number', '2AACB8'),
    r('regexp', '42C3D4'),
    r('identifier', 'BCBEC4'),
    r('type', 'BCBEC4'),
    r('type.identifier', 'BCBEC4'),
    r('delimiter', 'BCBEC4'),
    r('operator', 'BCBEC4'),
    r('constant', 'C77DBB'),
    r('variable', 'BCBEC4'),
    r('variable.predefined', 'C77DBB'),
    r('annotation', 'B3AE60'),
    r('metatag', 'B3AE60'),
    r('tag', 'D5B778'),
    r('attribute.name', 'BABABA'),
    r('attribute.value', '6AAB73'),
    r('attribute.name.css', 'BCBEC4'),
    r('attribute.value.css', '6AAB73'),
    r('attribute.value.number.css', '2AACB8'),
    r('attribute.value.unit.css', '2AACB8'),
    r('tag.css', 'D5B778'),
    r('keyword.md', 'CF8E6D'),
    r('markup.heading', 'CF8E6D', 'bold'),
    r('emphasis', 'BCBEC4', 'italic'),
    r('strong', 'BCBEC4', 'bold'),
    r('type.yaml', 'CF8E6D'),
  ],
  colors: {
    'editor.background': '#1E1F22',
    'editor.foreground': '#BCBEC4',
    'editorGutter.background': '#1E1F22',
    'editor.lineHighlightBackground': '#26282E',
    'editor.lineHighlightBorder': '#00000000',
    'editorLineNumber.foreground': '#4B5059',
    'editorLineNumber.activeForeground': '#A1A3AB',
    'editorCursor.foreground': '#CED0D6',
    'editor.selectionBackground': '#28509A',
    'editor.inactiveSelectionBackground': '#28509AB3',
    'editor.selectionHighlightBackground': '#37373F',
    'editor.wordHighlightBackground': '#373B39',
    'editor.wordHighlightStrongBackground': '#40332B',
    'editor.findMatchBackground': '#32593D',
    'editor.findMatchHighlightBackground': '#2D4B3880',
    'editorBracketMatch.background': '#43454A',
    'editorBracketMatch.border': '#00000000',
    'editorIndentGuide.background1': '#313438',
    'editorIndentGuide.activeBackground1': '#4E5157',
    'editorWhitespace.foreground': '#6F737A66',
    'editorWidget.background': '#2B2D30',
    'editorWidget.border': '#43454A',
    'editorSuggestWidget.background': '#2B2D30',
    'editorSuggestWidget.border': '#43454A',
    'editorSuggestWidget.selectedBackground': '#2E436E',
    'editorHoverWidget.background': '#2B2D30',
    'editorHoverWidget.border': '#43454A',
    'editorStickyScroll.background': '#1E1F22',
    'minimap.background': '#1E1F22',
    'scrollbarSlider.background': '#4E515766',
    'scrollbarSlider.hoverBackground': '#5A5D6399',
    'scrollbarSlider.activeBackground': '#6F737A99',
    'editorError.foreground': '#F75464',
    'editorWarning.foreground': '#E0A33A',
    'focusBorder': '#3574F0',
    'input.background': '#2B2D30',
    'input.border': '#4E5157',
    'list.activeSelectionBackground': '#2E436E',
    'list.hoverBackground': '#35373B',
    // Unified diff kiểu WebStorm: thêm = xanh lá, xoá = xám
    'diffEditor.insertedLineBackground': '#2A3B2E',
    'diffEditor.insertedTextBackground': '#3E6B4A99',
    'diffEditor.removedLineBackground': '#393B40',
    'diffEditor.removedTextBackground': '#5A5E6599',
    'diffEditor.diagonalFill': '#2B2D30',
  },
});

monaco.editor.defineTheme('ws-light', {
  base: 'vs',
  inherit: true,
  rules: [
    r('', '080808'),
    r('comment', '8C8C8C', 'italic'),
    r('comment.doc', '8C8C8C', 'italic'),
    r('keyword', '0033B3'),
    r('keyword.flow', '0033B3'),
    r('storage', '0033B3'),
    r('string', '067D17'),
    r('string.escape', '0037A6'),
    r('string.key.json', '871094'),
    r('string.value.json', '067D17'),
    r('number', '1750EB'),
    r('regexp', '264EFF'),
    r('identifier', '080808'),
    r('type', '080808'),
    r('type.identifier', '080808'),
    r('delimiter', '080808'),
    r('constant', '871094'),
    r('variable', '080808'),
    r('variable.predefined', '871094'),
    r('annotation', '9E880D'),
    r('metatag', '9E880D'),
    r('tag', '0033B3'),
    r('attribute.name', '174AD4'),
    r('attribute.value', '067D17'),
    r('attribute.name.css', '174AD4'),
    r('attribute.value.css', '067D17'),
    r('tag.css', '0033B3'),
    r('keyword.md', '0033B3'),
    r('type.yaml', '0033B3'),
  ],
  colors: {
    'editor.background': '#FFFFFF',
    'editor.foreground': '#080808',
    'editor.lineHighlightBackground': '#F5F8FE',
    'editor.lineHighlightBorder': '#00000000',
    'editorLineNumber.foreground': '#AEB3C2',
    'editorLineNumber.activeForeground': '#767A8A',
    'editorCursor.foreground': '#000000',
    'editor.selectionBackground': '#A6D2FF',
    'editor.inactiveSelectionBackground': '#C5E1FF',
    'editor.wordHighlightBackground': '#EDEBFC',
    'editor.findMatchBackground': '#F2F28C',
    'editorBracketMatch.background': '#93D9D9',
    'editorBracketMatch.border': '#00000000',
    'editorIndentGuide.background1': '#EBECF0',
    'editorIndentGuide.activeBackground1': '#C9CCD6',
    'editorWidget.background': '#FFFFFF',
    'editorWidget.border': '#DFE1E5',
    'editorSuggestWidget.selectedBackground': '#D4E2FF',
    'focusBorder': '#3574F0',
    'list.activeSelectionBackground': '#D4E2FF',
    'list.activeSelectionForeground': '#000000',
    'diffEditor.insertedLineBackground': '#DEF2DE',
    'diffEditor.insertedTextBackground': '#B6E2B699',
    'diffEditor.removedLineBackground': '#E7E7E7',
    'diffEditor.removedTextBackground': '#CACACA99',
  },
});

/** Tên theme Monaco theo cài đặt "theme" */
export const editorTheme = (t: 'dark' | 'light') => (t === 'light' ? 'ws-light' : 'ws-dark');

const BY_EXT: Record<string, string> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  json: 'json', jsonc: 'json', json5: 'json',
  html: 'html', htm: 'html',
  css: 'css', scss: 'scss', less: 'less',
  md: 'markdown', markdown: 'markdown',
  yml: 'yaml', yaml: 'yaml',
  xml: 'xml', svg: 'xml',
  sh: 'shell', bash: 'shell',
  ps1: 'powershell', psm1: 'powershell',
  bat: 'bat', cmd: 'bat',
  py: 'python', rs: 'rust', go: 'go', java: 'java', cs: 'csharp',
  sql: 'sql', graphql: 'graphql', gql: 'graphql',
  toml: 'ini', ini: 'ini',
  hbs: 'handlebars',
};

const BY_NAME: Record<string, string> = {
  dockerfile: 'dockerfile',
  '.prettierrc': 'json',
  '.eslintrc': 'json',
  '.babelrc': 'json',
};

export function languageFor(path: string): string {
  const name = basename(path).toLowerCase();
  if (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) return 'dotenv';
  if (BY_NAME[name]) return BY_NAME[name];
  if (name.startsWith('dockerfile')) return 'dockerfile';
  const dot = name.lastIndexOf('.');
  if (dot > 0) return BY_EXT[name.slice(dot + 1)] ?? 'plaintext';
  return 'plaintext';
}

export function languageLabel(id: string): string {
  const lang = monaco.languages.getLanguages().find((l) => l.id === id);
  return lang?.aliases?.[0] ?? id;
}

export { monaco };
