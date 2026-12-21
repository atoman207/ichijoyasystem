/**
 * 図面・写真への書き込みの拡大 (import なし。src/components/attachments/AnnotateDialog.tsx とテストが使う)
 * お客様のご要望 2026-12-21「■3」: 撮影した図面を拡大したまま番号を振る
 */

export const ZOOM_MIN = 1;
export const ZOOM_MAX = 6;

export const clampZoom = (z: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));

export interface Box {
  w: number;
  h: number;
}

/** 枠 (box) に収まる表示の大きさ (拡大 1 倍) */
export function fitSize(img: Box, box: Box): Box {
  if (img.w <= 0 || img.h <= 0 || box.w <= 0 || box.h <= 0) return { w: 0, h: 0 };
  const s = Math.min(box.w / img.w, box.h / img.h);
  return { w: img.w * s, h: img.h * s };
}

/** 拡大 z 倍の表示の大きさと、枠より小さいときの余白 (真ん中に置く) */
export function zoomLayout(fit: Box, box: Box, z: number): { w: number; h: number; offX: number; offY: number } {
  const w = fit.w * z;
  const h = fit.h * z;
  return { w, h, offX: Math.max(0, (box.w - w) / 2), offY: Math.max(0, (box.h - h) / 2) };
}

/** 枠の中の点 (枠の左上からの位置 mx, my) が指す画像の上の割合 (0〜1) */
export function anchorAt(fit: Box, box: Box, z: number, scroll: { left: number; top: number }, mx: number, my: number): { fx: number; fy: number } {
  const l = zoomLayout(fit, box, z);
  return { fx: l.w ? (scroll.left + mx - l.offX) / l.w : 0.5, fy: l.h ? (scroll.top + my - l.offY) / l.h : 0.5 };
}

/** 拡大を変えたあと、画像の同じ点 (fx, fy) が枠の中の同じ位置 (mx, my) に来るスクロールの位置 */
export function scrollFor(fit: Box, box: Box, z: number, a: { fx: number; fy: number }, mx: number, my: number): { left: number; top: number } {
  const l = zoomLayout(fit, box, z);
  return {
    left: Math.max(0, Math.min(Math.max(0, l.w - box.w), l.offX + a.fx * l.w - mx)),
    top: Math.max(0, Math.min(Math.max(0, l.h - box.h), l.offY + a.fy * l.h - my)),
  };
}
