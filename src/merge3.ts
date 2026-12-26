// Gộp ba bản theo dòng (diff3): đoạn chỉ một bên sửa thì tự lấy, đoạn hai bên cùng sửa khác nhau là xung đột.
import { diffArrays } from 'diff';

export interface MergeChunk {
  kind: 'same' | 'ours' | 'theirs' | 'both' | 'conflict';
  base: string[];
  ours: string[];
  theirs: string[];
  /** Dòng đầu (đếm từ 1) ở bản của mình / của họ */
  oursStart: number;
  theirsStart: number;
}

interface Hunk {
  /** Khoảng dòng ở bản gốc / bản mới, đếm từ 0, không gồm cuối */
  b0: number;
  b1: number;
  x0: number;
  x1: number;
}

function hunks(base: string[], x: string[]): Hunk[] {
  const out: Hunk[] = [];
  let b = 0;
  let i = 0;
  for (const p of diffArrays(base, x)) {
    const n = p.count ?? p.value.length;
    if (!p.added && !p.removed) {
      b += n;
      i += n;
      continue;
    }
    let h = out[out.length - 1];
    if (!h || h.b1 !== b || h.x1 !== i) out.push((h = { b0: b, b1: b, x0: i, x1: i }));
    if (p.removed) h.b1 = b += n;
    else h.x1 = i += n;
  }
  return out;
}

const equal = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l === b[i]);

export function merge3(base: string[], ours: string[], theirs: string[]): MergeChunk[] {
  const A = hunks(base, ours);
  const B = hunks(base, theirs);
  const out: MergeChunk[] = [];
  let pos = 0; // dòng ở bản gốc đã xử lý xong
  let dA = 0; // độ lệch dòng của từng bên so với bản gốc
  let dB = 0;
  let i = 0;
  let j = 0;
  const same = (to: number) => {
    if (to <= pos) return;
    const lines = base.slice(pos, to);
    out.push({ kind: 'same', base: lines, ours: lines, theirs: lines, oursStart: pos + dA + 1, theirsStart: pos + dB + 1 });
  };
  while (i < A.length || j < B.length) {
    const start = Math.min(A[i]?.b0 ?? Infinity, B[j]?.b0 ?? Infinity);
    let end = start;
    const i0 = i;
    const j0 = j;
    // Gom các đoạn chồng hoặc chạm nhau (như git)
    for (;;) {
      if (i < A.length && A[i].b0 <= end) end = Math.max(end, A[i++].b1);
      else if (j < B.length && B[j].b0 <= end) end = Math.max(end, B[j++].b1);
      else break;
    }
    same(start);
    const grow = (list: Hunk[], from: number, to: number) => list.slice(from, to).reduce((n, h) => n + (h.x1 - h.x0) - (h.b1 - h.b0), 0);
    const a0 = start + dA;
    const b0 = start + dB;
    dA += grow(A, i0, i);
    dB += grow(B, j0, j);
    const o = ours.slice(a0, end + dA);
    const t = theirs.slice(b0, end + dB);
    out.push({
      kind: i === i0 ? 'theirs' : j === j0 ? 'ours' : equal(o, t) ? 'both' : 'conflict',
      base: base.slice(start, end),
      ours: o,
      theirs: t,
      oursStart: a0 + 1,
      theirsStart: b0 + 1,
    });
    pos = end;
  }
  same(base.length);
  return out;
}

/** Nội dung mặc định của một đoạn trong kết quả; xung đột thì giữ bản gốc chờ chọn. */
export const initialLines = (c: MergeChunk) => (c.kind === 'ours' || c.kind === 'both' ? c.ours : c.kind === 'theirs' ? c.theirs : c.base);
