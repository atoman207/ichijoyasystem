/**
 * 図面・写真への書き込みの番号 (import なし。src/components/attachments/AnnotateDialog.tsx とテストが使う)
 * お客様のご要望 2026-12-09「⑥」: 番号の色は赤・青・緑の 3 色から選び、色ごとに 1 から数える。数字の大きさを選べる
 */

/** 番号に使える色 (赤・青・緑) */
export const NUMBER_COLORS = [
  { id: "#dc2626", label: "赤" },
  { id: "#2563eb", label: "青" },
  { id: "#16a34a", label: "緑" },
] as const;

/** 番号の大きさ (画像の長い辺に対する丸の半径の割合) */
export const NUMBER_SIZES = [
  { id: "s", label: "小", ratio: 0.014 },
  { id: "m", label: "中", ratio: 0.022 },
  { id: "l", label: "大", ratio: 0.032 },
  { id: "xl", label: "特大", ratio: 0.045 },
] as const;
export type NumberSize = (typeof NUMBER_SIZES)[number]["id"];

/** 次の番号 (色ごとに 1 から。戻した番号の分は詰める) */
export function nextNumberOf(ops: readonly { kind: string; color: string }[], color: string): number {
  return ops.filter((o) => o.kind === "number" && o.color === color).length + 1;
}

/** 番号の丸の半径 (px)。画像の長い辺 base に対する割合、小さすぎないように 10px 以上 */
export function numberRadius(base: number, size: NumberSize): number {
  return Math.max(10, Math.round(base * (NUMBER_SIZES.find((x) => x.id === size)?.ratio ?? 0.022)));
}
