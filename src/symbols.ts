// Go to Symbol trong cả project (Ctrl+Alt+Shift+N) qua TypeScript language server.
import { lsp, LspSymbol } from './lsp';
import { relative } from './path';
import { fuzzy, quickPick } from './quickopen';
import { toast } from './ui';

/** SymbolKind của LSP -> [chữ, màu] */
const ICON: Record<number, [string, string]> = {
  5: ['C', '#e5c07b'],
  6: ['m', '#c678dd'],
  7: ['p', '#e06c75'],
  8: ['f', '#e06c75'],
  10: ['E', '#e5c07b'],
  11: ['I', '#62b543'],
  12: ['ƒ', '#c678dd'],
  13: ['v', '#4a9eda'],
  14: ['c', '#4a9eda'],
  26: ['T', '#62b543'],
};

export function goToSymbol(p: { key: string; root: string; name: string }, files: () => Promise<string[]>, open: (s: LspSymbol) => void) {
  const cache = new Map<string, LspSymbol[]>();
  let timer = 0;
  const anyFile = async () => {
    const f = (await files()).find((x) => /\.[cm]?[jt]sx?$/i.test(x) && !/\.d\.ts$/i.test(x));
    return f ? p.root.replace(/[\\/]+$/, '') + '\\' + f : null;
  };
  const picker = quickPick<LspSymbol>({
    title: `Go to Symbol — ${p.name}`,
    placeholder: 'Tên hàm, class, biến, type…',
    items(query) {
      const q = query.trim();
      window.clearTimeout(timer);
      if (!q) return [];
      const found = cache.get(q);
      if (!found) {
        timer = window.setTimeout(() => {
          lsp.symbols(p.key, q, anyFile).then(
            (r) => {
              cache.set(q, r);
              picker.refresh();
            },
            (e) => toast(String(e), 'error'),
          );
        }, 200);
        return [{ name: 'Đang tìm…', namePos: [], detail: '', icon: ['', ''], data: null! }];
      }
      return found
        .map((s) => ({ s, m: fuzzy(q, s.name), outside: /[\\/]node_modules[\\/]/.test(s.path) || relative(p.root, s.path) === s.path }))
        .sort((a, b) => Number(a.outside) - Number(b.outside) || (b.m?.score ?? -99) - (a.m?.score ?? -99))
        .slice(0, 80)
        .map(({ s, m }) => ({
          name: s.name,
          namePos: m?.positions ?? [],
          detail: `${s.container ? s.container + ' · ' : ''}${relative(p.root, s.path)}:${s.line}`,
          icon: ICON[s.kind] ?? (['•', '#8a8d93'] as [string, string]),
          data: s,
        }));
    },
    onPick: (it) => it.data && open(it.data),
  });
}
