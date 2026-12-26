// Chạy trong Node (node -e): dùng ESLint / Prettier đã cài trong project, không kèm bản nào của app.
const path = require('path');
const fs = require('fs');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
// Cấu hình / plugin của project có thể in ra stdout: chuyển sang stderr cho khỏi lẫn với JSON
console.log = console.info = console.debug = console.warn = console.error;

/** Thư mục gần nhất (đi từ file lên tới gốc project) thoả điều kiện */
function up(file, root, test) {
  const stop = path.resolve(root).toLowerCase();
  let dir = path.dirname(file);
  for (;;) {
    if (test(dir)) return dir;
    if (dir.toLowerCase() === stop) return null;
    const next = path.dirname(dir);
    if (next === dir) return null;
    dir = next;
  }
}
const pkgKey = (dir, key) => {
  try {
    return key in JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    return false;
  }
};
const hasConfig = (prefixes, key) => (dir) => {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  return names.some((n) => prefixes.some((p) => n === p || n.startsWith(p + '.'))) || pkgKey(dir, key);
};
const eslintConfig = hasConfig(['eslint.config', '.eslintrc'], 'eslintConfig');
const prettierConfig = hasConfig(['.prettierrc', 'prettier.config'], 'prettier');

async function load(name, file) {
  let entry;
  try {
    entry = createRequire(file).resolve(name);
  } catch {
    return null;
  }
  const m = await import(pathToFileURL(entry).href);
  return m.default && Object.keys(m.default).length ? { ...m.default, ...m } : m;
}

const linters = new Map();
async function linter(file, root, fix) {
  const cwd = up(file, root, eslintConfig);
  if (!cwd) return null;
  const key = cwd + '|' + fix;
  if (!linters.has(key)) {
    linters.set(key, (async () => {
      const m = await load('eslint', path.join(cwd, 'x.js'));
      if (!m) return null;
      const ESLint = m.loadESLint ? await m.loadESLint({ cwd }) : m.ESLint;
      return new ESLint({ cwd, fix });
    })());
  }
  return linters.get(key);
}

const ops = {
  async lint({ file, root, text }) {
    const es = await linter(file, root, false);
    if (!es || (await es.isPathIgnored(file))) return { messages: null };
    const [r] = await es.lintText(text, { filePath: file });
    return {
      messages: (r?.messages ?? []).map((m) => ({
        rule: m.ruleId, severity: m.severity, message: m.message,
        line: m.line ?? 1, column: m.column ?? 1, endLine: m.endLine ?? null, endColumn: m.endColumn ?? null,
        fix: m.fix ?? null,
      })),
    };
  },
  async fix({ file, root, text }) {
    const es = await linter(file, root, true);
    if (!es || (await es.isPathIgnored(file))) return { text: null };
    const [r] = await es.lintText(text, { filePath: file });
    return { text: r?.output ?? null };
  },
  async format({ file, root, text }) {
    if (!up(file, root, prettierConfig)) return { text: null };
    const p = await load('prettier', file);
    if (!p) return { text: null };
    const dir = up(file, root, (d) => fs.existsSync(path.join(d, '.prettierignore')));
    const info = await p.getFileInfo(file, { ignorePath: dir ? path.join(dir, '.prettierignore') : undefined });
    if (info.ignored || !info.inferredParser) return { text: null };
    const config = await p.resolveConfig(file, { editorconfig: true, useCache: false });
    // Giữ kiểu xuống dòng của file (editor tự lo CRLF / LF)
    return { text: await p.format(text, { ...config, filepath: file, endOfLine: 'auto' }) };
  },
};

let queue = Promise.resolve();
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  queue = queue.then(async () => {
    try {
      send({ id: m.id, result: await ops[m.op](m) });
    } catch (e) {
      send({ id: m.id, error: String(e?.message ?? e) });
    }
  });
}).on('close', () => process.exit(0));
