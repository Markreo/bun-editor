// Tìm trong nội dung các phiên Claude Code cũ (Ctrl+F ở danh sách phiên): Enter để tiếp tục phiên.
import { searchClaudeSessions, SessionInfo, SessionMatches } from './api';
import { basename } from './path';
import { quickPick } from './quickopen';
import { fmtTime, toast } from './ui';

export function searchSessions(roots: string[], open: (root: string, s: SessionInfo) => void) {
  const cache = new Map<string, SessionMatches[]>();
  let timer = 0;
  const picker = quickPick<SessionMatches>({
    title: 'Tìm trong các phiên Claude (mọi project đang mở)',
    placeholder: 'Nội dung tin nhắn, từ 2 ký tự',
    items(query) {
      const q = query.trim();
      window.clearTimeout(timer);
      if (q.length < 2) return [];
      const found = cache.get(q);
      if (!found) {
        timer = window.setTimeout(() => {
          searchClaudeSessions(roots, q).then(
            (r) => {
              cache.set(q, r);
              picker.refresh();
            },
            (e) => toast(String(e), 'error'),
          );
        }, 250);
        return [{ name: 'Đang tìm…', namePos: [], detail: '', icon: ['', ''], data: null! }];
      }
      return found.flatMap((m) =>
        m.hits.map((h, i) => ({
          name: h.text,
          namePos: Array.from({ length: h.end - h.start }, (_, k) => h.start + k),
          detail: `${m.session.title} · ${basename(m.root)} · ${fmtTime(m.session.updated)}${i === 0 && m.count > 1 ? ` · ${m.count} chỗ` : ''}`,
          icon: (h.role === 'user' ? ['›', '#6897bb'] : ['✳', '#d97757']) as [string, string],
          data: m,
        })),
      );
    },
    onPick: (it) => it.data && open(it.data.root, it.data.session),
  });
}
