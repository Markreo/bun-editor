// Các màn hình xem lại dựng trên review.ts: thay đổi theo lượt AI, Local History, file đã xoá,
// lịch sử Git của một file, stash.
import {
  gitFileAt,
  gitFileLog,
  gitStashAction,
  gitStashList,
  gitStashPush,
  historyContent,
  historyDeleted,
  historyFile,
  historyRestore,
  historyTurns,
  HistoryVersion,
  readFile,
  Turn,
} from './api';
import { buttonsRow, dialog, RunGit } from './branch';
import { openDiff } from './diffview';
import { monaco } from './monaco';
import { basename } from './path';
import { openReview, ReviewAction, ReviewFile } from './review';
import { settings } from './settings';
import { choose, el, fmtTime, toast } from './ui';

export interface HistoryHooks {
  /** Lưu file đang sửa dở trước khi chụp / khôi phục */
  saveAll(): Promise<void>;
  /** Mở file thành tab nền để sửa được trong màn hình so sánh; null nếu không mở được */
  editable(path: string): Promise<monaco.editor.ITextModel | null>;
  /** Tiêu đề phiên Claude để ghi cạnh lượt */
  sessionTitle(id: string): string;
}

const abs = (top: string, rel: string) => top.replace(/[\\/]+$/, '') + '\\' + rel.replace(/\//g, '\\');
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function enabled() {
  if (settings.current['history.enabled']) return true;
  toast('Local History đang tắt (history.enabled trong settings.json)');
  return false;
}

const confirmRestore = (message: string) =>
  choose('Hoàn tác', message, [
    { label: 'Hoàn tác', value: true, primary: true },
    { label: 'Huỷ', value: false },
  ], false);

// ---------- Thay đổi theo lượt AI ----------

export async function openTurns(root: string, name: string, hooks: HistoryHooks) {
  if (!enabled()) return;
  await hooks.saveAll();
  openReview({
    title: 'Thay đổi theo lượt AI',
    subtitle: `${name} — mọi file đổi trong khoảng thời gian của lượt, kể cả sửa tay hoặc phiên khác chạy song song`,
    empty: 'Chưa có lượt nào. Các phiên Claude mở từ bây giờ sẽ được ghi lại sau mỗi lần gửi prompt.',
    async items() {
      const { top, turns } = await historyTurns(root);
      return turns.map((t) => ({
        key: `${t.session}-${t.time}`,
        title: oneLine(t.prompt) || '(không có nội dung)',
        sub: `${fmtTime(t.time)} · ${t.end ? `${t.files.length} file` : `${t.files.length} file · đang chạy`} · ${hooks.sessionTitle(t.session)}`,
        tooltip: t.prompt,
        files: t.files.map((f) => turnFile(root, top, t, f, hooks)),
        actions: t.files.length ? [revertTurn(root, t, hooks)] : [],
      }));
    },
  });
}

function turnFile(root: string, top: string, t: Turn, f: Turn['files'][number], hooks: HistoryHooks): ReviewFile {
  const path = abs(top, f.path);
  const actions: ReviewAction[] = [
    {
      label: 'Hoàn tác từng đoạn',
      icon: 'diff',
      title: 'So sánh bản trước lượt với bản hiện tại, bấm » để lấy lại từng đoạn',
      async run() {
        const before = f.status === 'A' ? '' : await historyContent(root, `${t.from}:${f.path}`);
        if (before === null) throw 'Không đọc được bản trước lượt (file nhị phân hoặc quá lớn)';
        const model = await hooks.editable(path);
        if (!model) throw 'Không mở được file hiện tại (có thể đã bị xoá) — dùng "Hoàn tác file"';
        openDiff({ path, title: f.path, original: before, modified: model, leftLabel: 'Trước lượt', rightLabel: 'Bản hiện tại (sửa được)' });
      },
    },
    {
      label: 'Hoàn tác file',
      icon: 'discard',
      title: 'Đưa cả file về như trước lượt này',
      async run() {
        const what = f.status === 'A' ? 'File được tạo trong lượt này: sẽ chuyển vào Thùng rác.' : 'Mọi sửa đổi sau thời điểm đó cũng mất (bản hiện tại vẫn được giữ trong Local History).';
        if (!(await confirmRestore(`Đưa "${f.path}" về như trước lượt này?\n${what}`))) return;
        await hooks.saveAll();
        await historyRestore(root, t.from, [f.path]);
        toast(`Đã hoàn tác ${basename(f.path)}`);
        return true;
      },
    },
  ];
  return {
    status: f.status,
    path: f.path,
    actions,
    async load() {
      const [original, modified] = await Promise.all([
        f.status === 'A' ? '' : historyContent(root, `${t.from}:${f.path}`),
        f.status === 'D' ? '' : historyContent(root, `${t.to}:${f.path}`),
      ]);
      const ok = original !== null && modified !== null;
      return {
        original: ok ? original : null,
        modified: ok ? modified : null,
        leftLabel: 'Trước lượt',
        rightLabel: t.end ? 'Sau lượt' : 'Hiện tại',
      };
    },
  };
}

function revertTurn(root: string, t: Turn, hooks: HistoryHooks): ReviewAction {
  return {
    label: `Hoàn tác cả lượt (${t.files.length})`,
    icon: 'discard',
    title: 'Đưa mọi file trong danh sách về như trước lượt này',
    async run() {
      const ok = await confirmRestore(
        `Đưa ${t.files.length} file về như trước lượt này?\nSửa đổi sau đó trên các file này cũng mất; file được tạo trong lượt chuyển vào Thùng rác. Bản hiện tại vẫn được giữ trong Local History.`,
      );
      if (!ok) return;
      await hooks.saveAll();
      await historyRestore(root, t.from, t.files.map((f) => f.path));
      toast(`Đã hoàn tác ${t.files.length} file`);
      return true;
    },
  };
}

// ---------- Local History của một file ----------

const KIND: Record<HistoryVersion['kind'], string> = {
  open: 'Lúc mở project',
  edit: 'Thay đổi',
  prompt: 'Trước lượt AI',
  stop: 'Sau lượt AI',
  manual: '',
};

const current = async (path: string) => readFile(path).then((f) => f.content, () => null);

export async function openLocalHistory(root: string, path: string, hooks: HistoryHooks) {
  if (!enabled()) return;
  await hooks.saveAll();
  openReview({
    title: `Local History — ${basename(path)}`,
    subtitle: path,
    empty: 'Chưa có bản lưu nào (file bị .gitignore và file trên 5 MB không được lưu)',
    async items() {
      const versions = await historyFile(root, path);
      return versions.map((v) => ({
        key: String(v.time),
        title: v.blob ? oneLine([KIND[v.kind], v.label].filter(Boolean).join(': ')) : 'File không tồn tại',
        sub: fmtTime(v.time),
        path,
        async load() {
          const [old, now] = await Promise.all([v.blob ? historyContent(root, v.blob) : '', current(path)]);
          return { original: old, modified: old === null ? null : now ?? '', leftLabel: fmtTime(v.time), rightLabel: now === null ? 'File không còn trên đĩa' : 'Bản hiện tại' };
        },
        actions: v.blob ? [restoreText(path, () => historyContent(root, v.blob!), 'Trong Local History', hooks)] : [],
      }));
    },
  });
}

/** Lấy lại từng đoạn hoặc cả nội dung cũ vào tab đang mở (Ctrl+Z để quay lại). */
function restoreText(path: string, load: () => Promise<string | null>, label: string, hooks: HistoryHooks): ReviewAction {
  return {
    label: 'Lấy lại nội dung…',
    icon: 'discard',
    title: 'So sánh với bản đang mở: bấm » để lấy lại từng đoạn',
    async run() {
      const [old, model] = [await load(), await hooks.editable(path)];
      if (old === null) throw 'Không đọc được bản cũ';
      if (!model) throw 'Không mở được file hiện tại';
      openDiff({ path, title: path, original: old, modified: model, leftLabel: label, rightLabel: 'Bản hiện tại (sửa được)' });
    },
  };
}

/** Các file từng có nhưng đã bị xoá: xem và khôi phục. */
export async function openDeletedFiles(root: string, name: string) {
  if (!enabled()) return;
  openReview({
    title: 'File đã xoá',
    subtitle: `${name} — theo Local History`,
    empty: 'Không có file nào bị xoá trong thời gian Local History còn giữ',
    async items() {
      return (await historyDeleted(root)).map((d) => ({
        key: d.path,
        title: d.path,
        sub: `Xoá ${fmtTime(d.time)}`,
        path: d.path,
        load: async () => ({
          original: await historyContent(root, `${d.tree}:${d.path}`),
          modified: '',
          leftLabel: 'Trước khi xoá',
          rightLabel: 'Đã xoá',
        }),
        actions: [
          {
            label: 'Khôi phục file',
            icon: 'discard',
            async run() {
              await historyRestore(root, d.tree, [d.path]);
              toast(`Đã khôi phục ${d.path}`);
              return true;
            },
          },
        ],
      }));
    },
  });
}

// ---------- Lịch sử Git của một file ----------

export function openGitFileHistory(root: string, path: string, hooks: HistoryHooks) {
  openReview({
    title: `Lịch sử Git — ${basename(path)}`,
    subtitle: path,
    empty: 'File chưa có commit nào',
    async items() {
      return (await gitFileLog(path)).map((c) => ({
        key: c.hash,
        title: c.subject,
        sub: `${c.hash.slice(0, 8)} · ${c.author} · ${fmtTime(c.time * 1000)}`,
        tooltip: `${c.subject}\n${c.hash}${c.oldPath !== c.path ? `\n${c.oldPath} → ${c.path}` : ''}`,
        path: c.path,
        async load() {
          const [a, b] = await Promise.all([
            c.status === 'A' ? '' : gitFileAt(root, `${c.hash}^`, c.oldPath),
            c.status === 'D' ? '' : gitFileAt(root, c.hash, c.path),
          ]);
          return { original: a ?? '', modified: b ?? '', leftLabel: 'Trước commit', rightLabel: c.hash.slice(0, 8) };
        },
        actions: [
          ...(c.status === 'D' ? [] : [restoreText(path, () => gitFileAt(root, c.hash, c.path), c.hash.slice(0, 8), hooks)]),
          {
            label: 'Sao chép hash',
            icon: 'copy',
            run: () => {
              void navigator.clipboard.writeText(c.hash);
              toast('Đã sao chép hash');
            },
          },
        ],
      }));
    },
  });
}

// ---------- Stash ----------

export function stashDialog(root: string, name: string, run: RunGit) {
  const d = dialog('Stash thay đổi', 'branch-new');
  const input = el('input', 'modal-input');
  input.placeholder = 'Mô tả (không bắt buộc)';
  input.spellcheck = false;
  const label = el('label', 'cm-option');
  const untracked = el('input');
  untracked.type = 'checkbox';
  untracked.checked = true;
  label.append(untracked, 'Gồm cả file chưa theo dõi');
  const ok = el('button', 'primary', 'Stash');
  const list = el('button', '', 'Xem stash đã lưu…');
  const cancel = el('button', '', 'Huỷ');
  d.box.append(el('div', 'modal-message', 'Cất mọi thay đổi chưa commit và đưa project về như ở HEAD.'), input, label, buttonsRow(ok, list, cancel));
  const submit = () => {
    d.close();
    void run('Đang stash…', () => gitStashPush(root, input.value.trim(), untracked.checked), (out) =>
      /No local changes/i.test(out) ? 'Không có thay đổi để stash' : 'Đã stash thay đổi',
    );
  };
  ok.onclick = submit;
  d.onEnter = submit;
  cancel.onclick = d.close;
  list.onclick = () => {
    d.close();
    openStashes(root, name, run);
  };
  input.focus();
}

export function openStashes(root: string, name: string, run: RunGit) {
  const action = (hash: string, kind: 'apply' | 'pop' | 'drop', label: string, icon: string, title: string, done: string): ReviewAction => ({
    label,
    icon,
    title,
    async run() {
      if (kind === 'drop') {
        const ok = await choose('Xoá stash', 'Xoá hẳn stash này? Không lấy lại được từ trong app.', [
          { label: 'Xoá', value: true, primary: true },
          { label: 'Huỷ', value: false },
        ], false);
        if (!ok) return;
      }
      await run(`Stash: ${label}…`, () => gitStashAction(root, hash, kind), () => done);
      return true;
    },
  });
  openReview({
    title: 'Stash',
    subtitle: name,
    empty: 'Không có stash nào',
    async items() {
      return (await gitStashList(root)).map((s) => ({
        key: s.hash,
        title: s.message,
        sub: `${s.name} · ${fmtTime(s.time * 1000)}`,
        files: s.files.map(([status, path]) => ({
          status,
          path,
          async load() {
            const [a, b] = await Promise.all([
              gitFileAt(root, `${s.hash}^1`, path),
              // File chưa theo dõi nằm ở parent thứ ba của stash
              gitFileAt(root, s.hash, path).then((x) => x ?? gitFileAt(root, `${s.hash}^3`, path).catch(() => null)),
            ]);
            return { original: a ?? '', modified: b ?? '', leftLabel: 'Trước khi stash', rightLabel: s.name };
          },
        })),
        actions: [
          action(s.hash, 'pop', 'Pop', 'git-stash-pop', 'Lấy lại thay đổi rồi xoá stash', 'Đã lấy lại thay đổi và xoá stash'),
          action(s.hash, 'apply', 'Apply', 'git-stash-apply', 'Lấy lại thay đổi, vẫn giữ stash', 'Đã lấy lại thay đổi'),
          action(s.hash, 'drop', 'Xoá', 'trash', 'Xoá stash', 'Đã xoá stash'),
        ],
      }));
    },
  });
}
