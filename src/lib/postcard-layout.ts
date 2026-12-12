/**
 * 何枚かのアンケートはがきを並べて撮影・スキャンした 1 枚の画像から、はがき 1 枚ずつの範囲を決める (お客様のご要望 2026-12-13)
 * ------------------------------------------------------------
 * AI (src/lib/ai/postcard-split.ts) が答えた はがきの四隅 (画像の幅・高さを 1000 とした位置) を確かめて整え、
 * 切り出す範囲 (画素) と向きを決める。import なし (テスト・サーバーで共通)
 * - 小さすぎる・つぶれた範囲は捨てる、ほとんど重なる範囲 (同じはがきを 2 回) は 1 つにする
 * - 並びは 上の段から順に、同じ段は左から (写真の並べ方どおりの番号)
 * - 切り出しは AI の範囲のずれに備えて少し広く (隣のはがきの端が少し入るのは、読み取りの指示で除く)
 */

export const BOX_SCALE = 1000;

/** はがきの上の辺が画像のどちらを向いているか */
export type CardUp = "top" | "right" | "bottom" | "left";

export interface CardBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  up: CardUp;
  /** はがきの一部が画像の外に出ている */
  cut: boolean;
  /** AI が区切りを決めるときに見た はがき No. (確かめ用。読めなければ空) */
  no: string;
}

const UPS: CardUp[] = ["top", "right", "bottom", "left"];
/** 幅・高さの最小 (画像の 4%)。これより小さいものは はがきではない */
const MIN_SIDE = 40;
/** これ以上重なれば同じはがき (重なり ÷ 小さいほうの面積) */
const SAME_OVERLAP = 0.6;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const clamp = (v: number) => Math.min(BOX_SCALE, Math.max(0, v));
const area = (b: Pick<CardBox, "left" | "top" | "right" | "bottom">) => Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);

function overlap(a: CardBox, b: CardBox): number {
  const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return w > 0 && h > 0 ? w * h : 0;
}

/** AI の答えの 1 件 → 範囲 (読めない値は null) */
export function toCardBox(raw: unknown): CardBox | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const [l, t, rt, b] = [num(r.left), num(r.top), num(r.right), num(r.bottom)];
  if (l === null || t === null || rt === null || b === null) return null;
  const box: CardBox = {
    left: clamp(Math.min(l, rt)),
    right: clamp(Math.max(l, rt)),
    top: clamp(Math.min(t, b)),
    bottom: clamp(Math.max(t, b)),
    up: UPS.includes(r.up as CardUp) ? (r.up as CardUp) : "top",
    cut: r.cut === true,
    no: typeof r.no === "string" ? r.no.replace(/\s+/g, "").slice(0, 20) : "",
  };
  if (box.right - box.left < MIN_SIDE || box.bottom - box.top < MIN_SIDE) return null;
  return box;
}

/**
 * AI の答えを整える: 読めない・小さすぎる範囲を捨て、同じはがきの重なった範囲を 1 つにし、上の段から左から順に並べる。
 * dropped = 捨てた数 (確かめの注意に使う)
 */
export function cleanCardBoxes(raw: unknown): { boxes: CardBox[]; dropped: number } {
  const list = Array.isArray(raw) ? raw : [];
  const valid = list.map(toCardBox).filter((b): b is CardBox => b !== null);
  // 大きい順に見て、すでに残した範囲とほとんど重なるものは捨てる
  const kept: CardBox[] = [];
  for (const b of [...valid].sort((x, y) => area(y) - area(x))) {
    if (kept.some((k) => overlap(k, b) / Math.min(area(k), area(b)) >= SAME_OVERLAP)) continue;
    kept.push(b);
  }
  return { boxes: readingOrder(kept), dropped: list.length - kept.length };
}

/** 上の段から順に、同じ段は左から (中心の高さが はがきの高さの半分より近ければ同じ段) */
export function readingOrder(boxes: CardBox[]): CardBox[] {
  const cy = (b: CardBox) => (b.top + b.bottom) / 2;
  const sorted = [...boxes].sort((a, b) => cy(a) - cy(b) || a.left - b.left);
  const rows: CardBox[][] = [];
  for (const b of sorted) {
    const row = rows[rows.length - 1];
    const ref = row?.[0];
    if (ref && Math.abs(cy(b) - cy(ref)) < Math.min(ref.bottom - ref.top, b.bottom - b.top) / 2) row.push(b);
    else rows.push([b]);
  }
  return rows.flatMap((r) => r.sort((a, b) => a.left - b.left));
}

/**
 * 切り出す範囲 (画素)。AI の範囲のずれに備えて、はがきの幅・高さの pad の割合だけ広げる (画像の外には出さない)
 */
export function cropRect(b: CardBox, width: number, height: number, pad = 0.06): { left: number; top: number; width: number; height: number } {
  const x0 = (b.left / BOX_SCALE) * width;
  const x1 = (b.right / BOX_SCALE) * width;
  const y0 = (b.top / BOX_SCALE) * height;
  const y1 = (b.bottom / BOX_SCALE) * height;
  const px = (x1 - x0) * pad;
  const py = (y1 - y0) * pad;
  const left = Math.max(0, Math.floor(x0 - px));
  const top = Math.max(0, Math.floor(y0 - py));
  const right = Math.min(width, Math.ceil(x1 + px));
  const bottom = Math.min(height, Math.ceil(y1 + py));
  return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/** はがきをまっすぐにするための右回りの回転 (度)。上の辺が右を向いていれば左に 90 度 = 右に 270 度 */
export function uprightRotation(up: CardUp): 0 | 90 | 180 | 270 {
  return up === "right" ? 270 : up === "bottom" ? 180 : up === "left" ? 90 : 0;
}

/** はがき No. をくらべる形 (空白・全角・前の「No.」を外す) */
export function postcardNoKey(v: unknown): string {
  return typeof v === "string"
    ? v
        .normalize("NFKC")
        .replace(/\s+/g, "")
        .replace(/^no\.?/i, "")
        .toUpperCase()
    : "";
}

/** 区切りを決めたときに見た No. と、切り出して読んだ No. が違うか (どちらも 3 文字以上読めたときだけ) */
export function postcardNoMismatch(seen: string, read: unknown): boolean {
  const a = postcardNoKey(seen);
  const b = postcardNoKey(read);
  return a.length >= 3 && b.length >= 3 && a !== b;
}
