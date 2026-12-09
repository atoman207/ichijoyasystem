import "server-only";
import { rgb } from "pdf-lib";
import { C, MARGIN, Sheet, centerBaseline } from "./layout";
import { PO_CANCEL_MARK, PO_DRAFT_MARK, fmtWareki } from "./render";
import type { PurchaseOrderPdfData } from "./types";

/**
 * 発注書の様式ごとの PDF (お客様のご要望 2026-12-09「カーテン縫製・その他の発注書について」)
 * ------------------------------------------------------------
 * - renderCurtainPdf  = カーテン縫製原票 (つぼみ内装の縫製原票と同じ並び。A4 横)。得意先名・受注日・納期・現場名・TEL・係員は自動、
 *                       行 (イ〜タ) は画面で入れた寸法・縫製の仕様、右に生地 (明細の品番)・タッセル個数・レール m 数・備考
 * - renderFreehandPdf = フリーハンド用の発注書 (A4 縦)。送信先・FAX 番号・納期・現場名・担当者を印字し、大きな枠に手書きする
 * - renderTateguPdf   = 建具注文表 (A4 横)。方眼の上に 4 枚立・2 枚立 (アミ側から見て) の図と、面材・アミ側・ツメ側・戸車・引手・○穴寸・塗装・備考
 * どれも発注番号を載せ、返信 FAX の照合に使う (通常の発注書と同じ)
 */

const MARKS = ["イ", "ロ", "ハ", "ニ", "ホ", "ヘ", "ト", "チ", "リ", "ヌ", "ル", "ヲ", "ワ", "カ", "ヨ", "タ"];
const GRID = rgb(0.78, 0.84, 0.9);
const HEAD = rgb(0.95, 0.95, 0.96);
const M = 28;

const mark = (data: PurchaseOrderPdfData) => (data.cancelled ? PO_CANCEL_MARK : data.draft ? PO_DRAFT_MARK : undefined);
const join = (xs: (string | undefined | false)[], sep: string) => xs.filter((x): x is string => Boolean(x && x.trim())).join(sep);

/** 罫線の枠に、見出し (小) と値 (大) を書く */
function cell(s: Sheet, x: number, top: number, w: number, h: number, label: string, value: string, opts: { size?: number; labelW?: number; fill?: boolean } = {}) {
  s.rect(x, top, w, h, { stroke: C.ink, lineWidth: 0.6, fill: opts.fill ? HEAD : undefined });
  const lw = opts.labelW ?? 0;
  if (label && lw) {
    s.rect(x, top, lw, h, { stroke: C.ink, lineWidth: 0.6, fill: HEAD });
    s.text(label, x + lw / 2, centerBaseline(top, h, 7.6), { size: 7.6, align: "center", maxWidth: lw - 4, shrinkTo: 5.5 });
  } else if (label) {
    s.text(label, x + 3, top + 8, { size: 6.4, color: C.sub, maxWidth: w - 6 });
  }
  if (value) {
    const size = opts.size ?? 10;
    const vx = x + (lw ? lw + 5 : 4);
    const base = lw || !label ? centerBaseline(top, h, size) : Math.min(top + h - 4, top + 9 + size);
    s.text(value, vx, base, { size, maxWidth: w - (vx - x) - 4, shrinkTo: 6 });
  }
}

/** 返信の欄 (仕入先が記入して FAX で返す。発注番号で照合) */
function replyLine(s: Sheet, x: number, top: number, w: number, data: PurchaseOrderPdfData): number {
  const h = 30;
  s.rect(x, top, w, h, { stroke: C.ink, lineWidth: 0.7 });
  s.text(join([`受注確認 (ご記入のうえ FAX でご返信ください${data.replyFax ? `　返信先 FAX ${data.replyFax}` : ""})`, `発注番号 ${data.number}`], "　"), x + 6, top + 11, { size: 7.6, weight: "bold", maxWidth: w - 12, shrinkTo: 6 });
  s.text("□ お受けします　□ 一部お受けします　□ お受けできません　　納品予定日　　月　　日　　貴社名・ご担当", x + 6, top + 24, { size: 8, maxWidth: w - 12, shrinkTo: 6 });
  return top + h;
}

/* ------------------------------------------------------------------ カーテン縫製原票 */

export async function renderCurtainPdf(data: PurchaseOrderPdfData): Promise<Uint8Array> {
  const s = await Sheet.create({ title: `縫製原票 ${data.number}`, subject: "カーテン縫製原票", author: data.companyName }, { landscape: true });
  s.addPage();
  const L = M;
  const R = s.w - M;
  const W = R - L;
  let t = M;

  // 表題・発注番号・宛先
  s.spacedText("縫製原票", s.w / 2, t + 16, 18, 10);
  s.text(`${data.supplierName}　御中`, L, t + 14, { size: 12, weight: "bold", maxWidth: W * 0.34, shrinkTo: 9 });
  s.text(join([data.supplierFax && `FAX ${data.supplierFax}`, data.supplierTel && `TEL ${data.supplierTel}`], "　"), L, t + 27, { size: 8, color: C.sub, maxWidth: W * 0.34 });
  s.text(join([`発注番号 ${data.number}`, data.version > 1 && (data.revisionLabel || `第${data.version}版 (訂正)`)], "　"), R, t + 12, { size: 10, weight: "bold", align: "right" });
  s.text(join([data.companyName, data.storeName, data.replyFax && `FAX ${data.replyFax}`, data.storeTel && `TEL ${data.storeTel}`], "　"), R, t + 25, { size: 8, color: C.sub, align: "right", maxWidth: W * 0.45, shrinkTo: 6.5 });
  t += 34;

  // 得意先名・受注日・納期・現場名・TEL・係員・縫裁 (手書きの原票の上の欄)
  const h1 = 24;
  const heads: [string, string, number][] = [
    ["得意先名", `一畳屋 ${data.storeName}`, 0.17],
    ["受注日", fmtWareki(data.issuedOn), 0.13],
    ["納期", data.desiredDate ? fmtWareki(data.desiredDate) : "", 0.13],
    ["現場名", (data.sites ?? []).join("・"), 0.24],
    ["TEL", data.storeTel ?? "", 0.12],
    ["係員", data.staffName ?? "", 0.11],
    ["縫裁", "", 0.1],
  ];
  let x = L;
  for (const [label, value, r] of heads) {
    cell(s, x, t, W * r, h1, label, value, { size: 9.5 });
    x += W * r;
  }
  t += h1 + 8;

  // 行の表 (左) と生地・タッセル・レール・備考 (右)
  const sideW = 178;
  const gridW = W - sideW - 8;
  const cols: { label: string; sub?: string; w: number; key: string }[] = [
    { label: "", w: 16, key: "mark" },
    { label: "品名", w: 78, key: "item" },
    { label: "リピート", w: 34, key: "repeat" },
    { label: "出来上り寸法", sub: "巾(W)", w: 42, key: "w" },
    { label: "", sub: "丈(H)", w: 42, key: "h" },
    { label: "両・片", w: 28, key: "sides" },
    { label: "裁切り寸法", sub: "巾(W)", w: 42, key: "cutW" },
    { label: "", sub: "丈(H)", w: 42, key: "cutH" },
    { label: "タッセル", sub: "本", w: 32, key: "tassel" },
    { label: "ヒダ取り", w: 32, key: "pleat" },
    { label: "芯地巾", w: 32, key: "shin" },
    { label: "フック", sub: "A・B / AJ A・B", w: 52, key: "hook" },
    { label: "パーマ", sub: "ネント", w: 32, key: "permanent" },
    { label: "窓数", w: 26, key: "windows" },
  ];
  const fixed = cols.reduce((a, c) => a + c.w, 0);
  cols.push({ label: "取付場所", w: Math.max(40, gridW - fixed), key: "place" });
  const headH = 26;
  const rowH = 19.5;
  const gTop = t;
  s.rect(L, gTop, gridW, headH, { fill: HEAD, stroke: C.ink, lineWidth: 0.7 });
  x = L;
  cols.forEach((c, i) => {
    if (c.label && !c.sub) s.text(c.label, x + c.w / 2, centerBaseline(gTop, headH, 7.6), { size: 7.6, align: "center", maxWidth: c.w - 2, shrinkTo: 5.5 });
    else {
      if (c.label) s.text(c.label, c.key === "w" || c.key === "cutW" ? x + c.w : x + c.w / 2, gTop + 10, { size: 7.4, align: "center", maxWidth: c.key === "w" || c.key === "cutW" ? c.w * 2 - 4 : c.w - 2, shrinkTo: 5.5 });
      if (c.sub) s.text(c.sub, x + c.w / 2, gTop + 21, { size: 6.4, align: "center", color: C.sub, maxWidth: c.w - 2, shrinkTo: 5 });
    }
    if (i > 0) s.line(x, gTop + (cols[i - 1].key === "w" || cols[i - 1].key === "cutW" ? 13 : 0), x, gTop + headH + rowH * MARKS.length, { width: 0.5, color: C.ink });
    x += c.w;
  });
  s.hline(L + cols.slice(0, 3).reduce((a, c) => a + c.w, 0), L + cols.slice(0, 5).reduce((a, c) => a + c.w, 0), gTop + 13, { width: 0.4, color: C.ink });
  s.hline(L + cols.slice(0, 6).reduce((a, c) => a + c.w, 0), L + cols.slice(0, 8).reduce((a, c) => a + c.w, 0), gTop + 13, { width: 0.4, color: C.ink });
  const rows = data.curtain?.rows ?? [];
  MARKS.forEach((m, i) => {
    const top = gTop + headH + rowH * i;
    s.hline(L, L + gridW, top + rowH, { width: 0.4, color: C.ink });
    const r = rows[i] as unknown as Record<string, string | undefined> | undefined;
    let cx = L;
    for (const c of cols) {
      const v = c.key === "mark" ? m : (r?.[c.key] ?? "");
      if (v) s.text(v, c.key === "item" || c.key === "place" ? cx + 3 : cx + c.w / 2, centerBaseline(top, rowH, 8.6), { size: c.key === "mark" ? 8 : 8.6, align: c.key === "item" || c.key === "place" ? "left" : "center", maxWidth: c.w - 4, shrinkTo: 5.5, weight: c.key === "item" ? "bold" : "regular" });
      cx += c.w;
    }
  });
  s.rect(L, gTop, gridW, headH + rowH * MARKS.length, { stroke: C.ink, lineWidth: 0.9 });

  // 右: 生地名・生地巾・数量 (3 行)・タッセル個数・レール m 数・備考
  const sx = L + gridW + 8;
  let st = gTop;
  const fH = 20;
  const fabrics = data.curtain?.fabrics ?? [];
  for (let i = 0; i < 3; i++) {
    const f = fabrics[i];
    cell(s, sx, st, sideW, fH, "生地名", f?.name ?? "", { labelW: 40, size: 9 });
    st += fH;
    cell(s, sx, st, sideW / 2, fH, "生地巾", f?.width ?? "", { labelW: 34, size: 8.6 });
    cell(s, sx + sideW / 2, st, sideW / 2, fH, "数量", f?.qty ?? "", { labelW: 30, size: 8.6 });
    st += fH + 4;
  }
  if (fabrics.length > 3) {
    s.text(`ほか ${fabrics.length - 3} 点 (下の備考)`, sx, st + 7, { size: 7, color: C.sub });
    st += 10;
  }
  cell(s, sx, st, sideW, fH, "タッセル個数", data.curtain?.tassels ?? "", { labelW: 62, size: 9 });
  st += fH;
  cell(s, sx, st, sideW, fH, "レール m 数", data.curtain?.railM ?? "", { labelW: 62, size: 9 });
  st += fH + 4;
  const remBottom = gTop + headH + rowH * MARKS.length;
  s.rect(sx, st, sideW, remBottom - st, { stroke: C.ink, lineWidth: 0.7 });
  s.text("備考", sx + 4, st + 10, { size: 7.4, color: C.sub });
  let ry = st + 22;
  const extra = fabrics.slice(3).map((f) => join([f.name, f.width, f.qty], " "));
  for (const l of s.ts.wrap(join([data.curtain?.remarks, ...extra], "\n"), 8.6, sideW - 10, { maxLines: Math.max(1, Math.floor((remBottom - ry) / 11.5)), multiline: true })) {
    s.text(l, sx + 5, ry, { size: 8.6 });
    ry += 11.5;
  }

  // 下: 納品先・備考・ご請求のお願い・受注確認
  t = remBottom + 7;
  s.text("納品先", L, t + 9, { size: 8, color: C.sub });
  s.text(join([data.deliveryPlace, data.deliveryAddress], "　"), L + 34, t + 9, { size: 9.5, weight: "bold", maxWidth: W * 0.55, shrinkTo: 7 });
  if (data.notes) s.text(`備考　${data.notes.replace(/\s*\n\s*/g, " / ")}`, L + W * 0.57, t + 9, { size: 8.4, maxWidth: W * 0.43, shrinkTo: 6.5 });
  t += 14;
  s.text(`【ご請求のお願い】ご請求書の明細には、発注番号 (${data.number})・区分 (カーテン)・発注店舗 (${data.storeName}) を、可能な範囲でご記載いただけますと幸いです。`, L, t + 8, { size: 7.4, weight: "bold", maxWidth: W, shrinkTo: 6 });
  t += 12;
  replyLine(s, L, t, W, data);
  return s.finish(mark(data));
}

/* ------------------------------------------------------------------ フリーハンド用の発注書 */

export async function renderFreehandPdf(data: PurchaseOrderPdfData): Promise<Uint8Array> {
  const s = await Sheet.create({ title: `発注書 ${data.number}`, subject: "発注書 (手書き)", author: data.companyName });
  s.addPage();
  const L = MARGIN;
  const R = s.w - MARGIN;
  const W = R - L;
  let t = MARGIN;

  // 左上: 会社・担当 / 右上: 日付・発注番号 (手書きの発注書と同じ並び)
  const boxW = W * 0.5;
  s.rect(L, t, boxW, 74, { stroke: C.ink, lineWidth: 0.8 });
  s.text(`${data.companyName}　${data.storeName}`, L + 8, t + 17, { size: 11.5, weight: "bold", maxWidth: boxW - 16, shrinkTo: 8 });
  s.text(`担当：${data.staffName ?? ""}`, L + 8, t + 33, { size: 10, maxWidth: boxW - 16 });
  for (const [i, l] of s.ts.wrap(data.storeAddress, 7.6, boxW - 16, { maxLines: 2 }).entries()) s.text(l, L + 8, t + 47 + i * 10, { size: 7.6, color: C.sub });
  s.text(join([data.storeTel && `TEL ${data.storeTel}`, data.replyFax && `FAX ${data.replyFax}`], "　"), L + 8, t + 68, { size: 8.6, weight: "bold", maxWidth: boxW - 16, shrinkTo: 6.5 });
  s.text(fmtWareki(data.issuedOn), R, t + 14, { size: 10.5, align: "right" });
  s.text(join([`発注番号 ${data.number}`, data.version > 1 && (data.revisionLabel || `第${data.version}版 (訂正)`)], "　"), R, t + 30, { size: 10.5, weight: "bold", align: "right" });
  t += 92;
  s.spacedText("発注書", s.w / 2, t + 16, 22, 18);
  t += 34;

  // 送信先・FAX 番号・件名・現場名・納期・送信枚数
  const line = (label: string, value: string, opts: { suffix?: string; size?: number } = {}) => {
    s.text(label, L + 4, t + 15, { size: 10.5 });
    if (value) s.text(value, L + 84, t + 15, { size: opts.size ?? 12, weight: "bold", maxWidth: W - 84 - (opts.suffix ? s.ts.width(opts.suffix, 10.5) + 10 : 0), shrinkTo: 8 });
    if (opts.suffix) s.text(opts.suffix, R - 4, t + 15, { size: 10.5, align: "right" });
    s.hline(L + 80, R, t + 20, { width: 0.6, color: C.ink });
    t += 27;
  };
  line("送信先", data.supplierName, { suffix: "御中", size: 13 });
  line("FAX 番号", data.supplierFax ?? "");
  if (data.subject) line("件名", data.subject);
  line("現場名", (data.sites ?? []).join("・"));
  line("納期", data.desiredDate ? fmtWareki(data.desiredDate) : "");
  line("納品先", join([data.deliveryPlace, data.deliveryAddress], "　"), { size: 10 });
  line("送信枚数", "", { suffix: "枚 (本紙含む)" });

  // 手書きの枠 (先に印字する文は左上。罫線は薄い点線)
  t += 6;
  const replyH = 30;
  const bottom = s.h - MARGIN - replyH - 34;
  s.rect(L, t, W, bottom - t, { stroke: C.ink, lineWidth: 1 });
  for (let y = t + 26; y < bottom - 6; y += 26) s.hline(L + 8, R - 8, y, { width: 0.4, color: GRID, dash: [2, 2] });
  let by = t + 18;
  for (const l of s.ts.wrap(data.body, 12, W - 24, { maxLines: 12, multiline: true })) {
    s.text(l, L + 12, by, { size: 12, weight: "bold" });
    by += 26;
  }
  s.text("ご不明な点はご連絡ください。以上、よろしくお願いいたします。", R, bottom + 14, { size: 9, align: "right" });
  replyLine(s, L, bottom + 22, W, data);
  return s.finish(mark(data));
}

/* ------------------------------------------------------------------ 建具注文表 */

export async function renderTateguPdf(data: PurchaseOrderPdfData): Promise<Uint8Array> {
  const s = await Sheet.create({ title: `建具注文表 ${data.number}`, subject: "建具注文表 (手書き)", author: data.companyName }, { landscape: true });
  s.addPage();
  const L = M;
  const R = s.w - M;
  const W = R - L;
  let t = M;

  // 見出し: 表題・発注先・現場名・部・担当・納期・発注番号
  s.spacedText("建具注文表", L + 70, t + 16, 17, 8);
  s.text(`${data.supplierName}　御中`, L + 160, t + 15, { size: 12, weight: "bold", maxWidth: W * 0.3, shrinkTo: 8 });
  s.text(join([`発注番号 ${data.number}`, data.version > 1 && (data.revisionLabel || `第${data.version}版 (訂正)`)], "　"), R, t + 12, { size: 10, weight: "bold", align: "right" });
  s.text(join([fmtWareki(data.issuedOn), `(株)一畳屋 ${data.storeName}`, `担当 ${data.staffName ?? ""}`, data.replyFax && `FAX ${data.replyFax}`], "　"), R, t + 26, { size: 8.4, align: "right", maxWidth: W * 0.55, shrinkTo: 6.5 });
  t += 36;
  const h1 = 22;
  const heads: [string, string, number][] = [
    ["現場名", (data.sites ?? []).join("・"), 0.34],
    ["部屋 (部)", "", 0.16],
    ["件名", data.subject ?? "", 0.24],
    ["納期", data.desiredDate ? fmtWareki(data.desiredDate) : "", 0.26],
  ];
  let x = L;
  for (const [label, value, r] of heads) {
    cell(s, x, t, W * r, h1, label, value, { labelW: 46, size: 10 });
    x += W * r;
  }
  t += h1 + 6;

  // 方眼 (5 mm)
  const replyH = 30;
  const gBottom = s.h - M - replyH - 16;
  const step = 14.17;
  s.rect(L, t, W, gBottom - t, { stroke: C.ink, lineWidth: 0.8 });
  for (let gx = L + step; gx < R - 1; gx += step) s.line(gx, t, gx, gBottom, { width: 0.25, color: GRID });
  for (let gy = t + step; gy < gBottom - 1; gy += step) s.hline(L, R, gy, { width: 0.25, color: GRID });

  // 4 枚立・2 枚立 (アミ側から見て) の図と、項目 (面材・アミ側・ツメ側・戸車・引手・○穴寸・塗装・備考)
  const items = ["面材", "アミ側", "ツメ側", "戸車", "引手", "○穴寸", "塗装", "備考"];
  const bandH = (gBottom - t) / 2;
  const listX = L + W * 0.66;
  const drawBand = (top: number, panels: number, label: string, withBody: boolean) => {
    s.text(label, L + 10, top + 16, { size: 10, weight: "bold" });
    const pw = 58;
    const ph = bandH - 60;
    const gap = 16;
    const x0 = L + 24;
    for (let i = 0; i < panels; i++) {
      const px = x0 + i * (pw + gap);
      s.rect(px, top + 34, pw, ph, { stroke: C.ink, lineWidth: 0.9, fill: rgb(1, 1, 1) });
      s.hline(px - 4, px + pw + 4, top + 28, { width: 0.6, color: C.ink });
      s.hline(px - 4, px + pw + 4, top + 34 + ph + 6, { width: 0.6, color: C.ink });
    }
    // 断面 (戸車)
    const cx = x0 + panels * (pw + gap) + 18;
    s.rect(cx, top + 34, 26, ph, { stroke: C.ink, lineWidth: 0.8, fill: rgb(1, 1, 1) });
    s.text("戸車", cx + 13, top + 28, { size: 7.4, align: "center", color: C.sub });
    s.rect(listX - 8, top + 10, R - listX, bandH - 20, { fill: rgb(1, 1, 1) });
    let ly = top + 26;
    const lh = (bandH - 34) / items.length;
    items.forEach((it, i) => {
      s.text(`${it}：`, listX, ly, { size: 9.5 });
      s.hline(listX + 48, R - 12, ly + 3, { width: 0.5, color: C.rule, dash: [1.5, 2] });
      if (withBody && i === items.length - 1 && data.body) s.text(data.body.replace(/\s*\n\s*/g, " / "), listX + 50, ly, { size: 8.6, maxWidth: R - 14 - listX - 50, shrinkTo: 6 });
      ly += lh;
    });
  };
  drawBand(t, 4, "4枚立 (アミ側から見て)", true);
  s.hline(L, R, t + bandH, { width: 0.6, color: C.ink });
  drawBand(t + bandH, 2, "2枚立 (アミ側から見て)", false);

  // 納品先・受注確認
  s.text(`納品先　${join([data.deliveryPlace, data.deliveryAddress], "　")}`, L, gBottom + 11, { size: 9, weight: "bold", maxWidth: W, shrinkTo: 7 });
  replyLine(s, L, gBottom + 15, W, data);
  return s.finish(mark(data));
}
