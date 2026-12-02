import "server-only";
import { rgb } from "pdf-lib";
import type { GanttPage } from "@/lib/costing/koutei";
import { C, CONTENT_W, LEFT, MARGIN, PAGE_W, RIGHT, Sheet, centerBaseline } from "./layout";

/**
 * 工程表の PDF (お客様へメール・LINE で送る提案資料用。画面・印刷の KouteiChart と同じ内容を A4 縦に描く)
 * 1 ページ = 18 日。左の列 = 工事の見出し、日付の列に棒 (工程の名前)。休業日は灰色
 */

export interface KouteiPdfMeta {
  customer: string;
  site: string;
  orderNumber?: string;
  staff: string;
  remarks: string;
  company: string;
}

const MIN_ROWS = 8;
const BAR_FILL = rgb(0.86, 0.92, 0.996);
const BAR_LINE = rgb(0.15, 0.39, 0.92);
const BAR_INK = rgb(0.12, 0.23, 0.54);
const CLOSED = rgb(0.9, 0.91, 0.92);
const HEAD = rgb(0.953, 0.965, 0.984);
const RED = rgb(0.73, 0.11, 0.11);
const BLUE = rgb(0.11, 0.31, 0.85);

export async function renderKouteiPdf(pages: GanttPage[], meta: KouteiPdfMeta): Promise<Uint8Array> {
  const s = await Sheet.create({ title: `工程表 ${meta.customer} 様`, subject: "工程表", author: meta.company });
  pages.forEach((pg, pi) => {
    s.addPage();
    let t = MARGIN;
    // 表題
    s.spacedText("工程表", PAGE_W / 2, t + 18, 18, 12);
    if (pages.length > 1) s.text(`(${pi + 1}/${pages.length})`, RIGHT, t + 18, { size: 8, color: C.sub, align: "right" });
    t += 34;
    // お客様・工事場所・会社
    s.text(`${meta.customer} 様`, LEFT, t + 12, { size: 12, weight: "bold", maxWidth: CONTENT_W * 0.3, shrinkTo: 8 });
    s.text(`工事場所：${meta.site}`, LEFT + CONTENT_W * 0.32, t + 12, { size: 9, maxWidth: CONTENT_W * 0.44, shrinkTo: 6.5 });
    s.text("株式会社　一畳屋", RIGHT, t + 12, { size: 10.5, weight: "bold", align: "right" });
    t += 17;
    s.hline(LEFT, RIGHT, t, { width: 0.9, color: C.ink });
    t += 13;
    s.text(`担当者　：　${meta.staff}`, RIGHT, t, { size: 9, align: "right", maxWidth: CONTENT_W * 0.35, shrinkTo: 7 });
    s.text(`工事№ ${meta.orderNumber ?? ""}`, RIGHT - CONTENT_W * 0.37, t, { size: 9, align: "right" });
    t += 8;

    // 表
    const n = pg.days.length;
    const groupW = CONTENT_W * 0.19;
    const dayW = (CONTENT_W - groupW) / n;
    const headH = 14;
    const rows = [...pg.rows, ...Array.from({ length: Math.max(0, MIN_ROWS - pg.rows.length) }, () => null)];
    const remarkH = 44;
    const room = 841.89 - MARGIN - 30 - t - headH * 2 - remarkH;
    const rowH = Math.max(11, Math.min(22, room / rows.length));
    const x0 = LEFT;
    const dx = (i: number) => x0 + groupW + dayW * i;
    const line = { width: 0.6, color: C.ink };
    // 見出し (日付・曜日)
    s.rect(x0, t, groupW, headH * 2, { fill: HEAD });
    s.text("工事", x0 + groupW / 2, centerBaseline(t, headH * 2, 9), { size: 9, align: "center" });
    pg.days.forEach((d, i) => {
      if (d.closed) s.rect(dx(i), t, dayW, headH * 2, { fill: CLOSED });
      s.text(i === 0 || d.day === 1 ? `${d.month}/${d.day}` : String(d.day), dx(i) + dayW / 2, centerBaseline(t, headH, 8), { size: 8, align: "center", maxWidth: dayW - 1, shrinkTo: 5.5 });
      s.text(d.wd, dx(i) + dayW / 2, centerBaseline(t + headH, headH, 8), { size: 8, align: "center", color: d.wd === "日" ? RED : d.wd === "土" ? BLUE : C.ink });
    });
    const bodyTop = t + headH * 2;
    // 行
    rows.forEach((row, ri) => {
      const top = bodyTop + rowH * ri;
      pg.days.forEach((d, i) => {
        if (d.closed) s.rect(dx(i), top, dayW, rowH, { fill: CLOSED });
      });
      if (row?.first) s.text(row.group, x0 + 3, centerBaseline(top, rowH, 8.5), { size: 8.5, maxWidth: groupW - 6, shrinkTo: 5.5 });
    });
    const bodyBottom = bodyTop + rowH * rows.length;
    // 罫線
    for (let i = 0; i <= n; i++) s.line(dx(i), t, dx(i), bodyBottom, line);
    s.line(x0, t, x0, bodyBottom + remarkH, line);
    s.line(RIGHT, t, RIGHT, bodyBottom + remarkH, line);
    s.hline(x0, RIGHT, t, line);
    s.hline(x0 + groupW, RIGHT, t + headH, line);
    for (let r = 0; r <= rows.length; r++) s.hline(x0, RIGHT, bodyTop + rowH * r, line);
    // 棒 (罫線の上に重ねる)
    rows.forEach((row, ri) => {
      const top = bodyTop + rowH * ri;
      for (const b of row?.bars ?? []) {
        const bx = dx(b.col) + 1.5;
        const bw = dayW * b.span - 3;
        const bh = Math.min(15, rowH - 4);
        const btop = top + (rowH - bh) / 2;
        s.rect(bx, btop, bw, bh, { fill: BAR_FILL, stroke: BAR_LINE, lineWidth: 0.7 });
        const label = `${b.cont === "left" || b.cont === "both" ? "◀ " : ""}${b.label}${b.cont === "right" || b.cont === "both" ? " ▶" : ""}`;
        // 棒に入る大きさに縮める (ぎりぎりの幅だと末尾が「…」になるので少し余裕を持たせる)
        const lw = s.ts.width(s.ts.clean(label), 7.5);
        const size = lw > bw - 3 ? Math.max(4.5, ((7.5 * (bw - 3)) / lw) * 0.97) : 7.5;
        s.text(label, bx + bw / 2, centerBaseline(btop, bh, size), { size, align: "center", color: BAR_INK, maxWidth: bw - 1 });
      }
    });
    // 備考
    s.hline(x0, RIGHT, bodyBottom + remarkH, line);
    s.line(x0 + groupW, bodyBottom, x0 + groupW, bodyBottom + remarkH, line);
    s.text("備考", x0 + 3, bodyBottom + 12, { size: 8.5 });
    let rt = bodyBottom + 12;
    for (const ln of meta.remarks.split(/\r?\n/).flatMap((l) => s.ts.wrap(l, 8.5, CONTENT_W - groupW - 8, { maxLines: 2 })).slice(0, 3)) {
      s.text(ln, x0 + groupW + 4, rt, { size: 8.5 });
      rt += 12;
    }
    s.text(meta.company, RIGHT, bodyBottom + remarkH + 14, { size: 9, align: "right" });
  });
  return s.finish();
}
