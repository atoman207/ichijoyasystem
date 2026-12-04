/**
 * 「前の画面に戻る」の画面の並び (お客様のご要望 2026-12-04「■3」。src/components/layout/BackBar.tsx)。import なし (テストから読む)
 * 画面の場所 (パス) だけを並べる。同じ画面 (表示の切り替え・検索の値の違い) は 1 つ、1 つ前の画面に戻ったときは最後を外す
 */
export function nextStack(stack: string[], path: string): string[] {
  if (stack[stack.length - 1] === path) return stack;
  if (stack[stack.length - 2] === path) return stack.slice(0, -1);
  return [...stack, path];
}

/** 前の画面がない (通知などから直接開いた) ときの戻り先 = 1 つ上の画面 (/inquiries/<ID> → /inquiries)。いちばん上なら最初の画面 */
export function parentPath(path: string, landing: string): string {
  const parts = path.split("/").filter(Boolean);
  if (parts.length <= 1) return landing;
  return `/${parts.slice(0, -1).join("/")}`;
}
