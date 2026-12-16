// Tiện ích đường dẫn (chủ yếu cho Windows).

export function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export function dirname(p: string): string {
  const trimmed = p.replace(/[\\/]+$/, '');
  const i = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  if (i < 0) return trimmed;
  // Giữ dấu "\" của gốc ổ đĩa: "D:\file" -> "D:\"
  return i === 2 && trimmed[1] === ':' ? trimmed.slice(0, 3) : trimmed.slice(0, i);
}

/** Khoá so sánh đường dẫn: Windows không phân biệt hoa thường, bỏ "\" cuối. */
export function pathKey(p: string): string {
  return p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

/** Đường dẫn tương đối so với root, để hiển thị. */
export function relative(root: string, p: string): string {
  const r = pathKey(root);
  const k = pathKey(p);
  if (k === r) return '';
  if (k.startsWith(r + '\\')) return p.slice(root.replace(/[\\/]+$/, '').length + 1);
  return p;
}
