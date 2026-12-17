import "server-only";
import { rgb } from "pdf-lib";
import { C, Sheet, centerBaseline, fmtJpDate } from "./layout";

/**
 * FAX 送付状 (頭紙。お客様のご要望 2026-12-13「■3」: 送る帳票の種類・内容に応じて自動で作る)
 * ------------------------------------------------------------
 * A4 縦 1 枚。宛先 (宛名・FAX 番号)・送信元 (会社・店舗・住所・TEL・FAX・担当)・日付・送信枚数 (本状を含む)・件名・本文・
 * 送付内容 (帳票の番号・金額とファイルのページ数)。FAX で読みやすいよう、太めの罫線と大きめの文字にする
 */

export interface FaxCoverData {
  /** YYYY-MM-DD */
  date: string;
  toName: string;
  toFax: string;
  fromCompany: string;
  /** 施工担当店舗 (案件の店舗。会社名・住所の下に載せる。お客様のご要望 2026-12-17「■4」) */
  caseStore?: string;
  fromPostal?: string;
  fromAddress?: string;
  fromTel?: string;
  fromFax?: string;
  staffName?: string;
  subject: string;
  body: string;
  items: { label: string; pages: number }[];
  /** 本状を含めた枚数 */
  totalPages: number;
}

const HEAD = rgb(0.94, 0.94, 0.95);
const M = 44;

export async function renderFaxCoverPdf(d: FaxCoverData): Promise<Uint8Array> {
  const s = await Sheet.create({ title: `FAX送付状 ${d.subject}`.trim(), subject: "FAX送付状", author: d.fromCompany });
  s.addPage();
  const L = M;
  const R = s.w - M;
  const W = R - L;
  let t = M;

  // 表題と日付
  s.text(fmtJpDate(d.date), R, t + 10, { size: 10.5, align: "right" });
  t += 26;
  s.spacedText("FAX送付状", s.w / 2, t + 22, 26, 12);
  t += 40;
  s.hline(L, R, t, { width: 1.6, color: C.ink });
  t += 14;

  // 宛先 (左) と送信元 (右)
  const colW = (W - 16) / 2;
  const boxH = 142;
  s.rect(L, t, colW, boxH, { stroke: C.ink, lineWidth: 0.9 });
  s.rect(L, t, colW, 20, { fill: HEAD, stroke: C.ink, lineWidth: 0.9 });
  s.text("宛先", L + 8, centerBaseline(t, 20, 10), { size: 10, weight: "bold" });
  const toLines = s.ts.wrap(d.toName || "", 15, colW - 16, { weight: "bold", maxLines: 2 });
  toLines.forEach((line, i) => s.text(line, L + 8, t + 44 + i * 20, { size: 15, weight: "bold", maxWidth: colW - 16 }));
  s.text(`FAX：${d.toFax}`, L + 8, t + boxH - 14, { size: 14, weight: "bold", maxWidth: colW - 16 });

  const FX = L + colW + 16;
  s.rect(FX, t, colW, boxH, { stroke: C.ink, lineWidth: 0.9 });
  s.rect(FX, t, colW, 20, { fill: HEAD, stroke: C.ink, lineWidth: 0.9 });
  s.text("送信元", FX + 8, centerBaseline(t, 20, 10), { size: 10, weight: "bold" });
  const fromRows = [
    { text: d.fromCompany, size: 12.5, bold: true },
    { text: [d.fromPostal ? `〒${d.fromPostal}` : "", d.fromAddress ?? ""].filter(Boolean).join(" "), size: 9, bold: false },
    { text: d.caseStore ? `施工担当店舗：${d.caseStore}` : "", size: 10.5, bold: true },
    { text: d.fromTel ? `TEL：${d.fromTel}` : "", size: 10.5, bold: false },
    { text: d.fromFax ? `FAX：${d.fromFax}` : "", size: 10.5, bold: false },
    { text: d.staffName ? `担当：${d.staffName}` : "", size: 10.5, bold: false },
  ].filter((r) => r.text);
  let fy = t + 36;
  for (const r of fromRows) {
    s.text(r.text, FX + 8, fy, { size: r.size, weight: r.bold ? "bold" : "regular", maxWidth: colW - 16, shrinkTo: 7 });
    fy += r.size + 6;
  }
  t += boxH + 14;

  // 送信枚数・件名
  const rowH = 30;
  const labelW = 78;
  const row = (label: string, value: string, size: number) => {
    s.rect(L, t, W, rowH, { stroke: C.ink, lineWidth: 0.9 });
    s.rect(L, t, labelW, rowH, { fill: HEAD, stroke: C.ink, lineWidth: 0.9 });
    s.text(label, L + labelW / 2, centerBaseline(t, rowH, 10.5), { size: 10.5, weight: "bold", align: "center" });
    s.text(value, L + labelW + 10, centerBaseline(t, rowH, size), { size, weight: "bold", maxWidth: W - labelW - 20, shrinkTo: 9 });
    t += rowH;
  };
  row("送信枚数", `本状を含め ${d.totalPages} 枚`, 13);
  row("件名", d.subject || "書類送付のご案内", 13);
  t += 14;

  // 本文
  const bodyLines = s.ts.wrap(d.body || "", 11.5, W - 24, { multiline: true, maxLines: 14 });
  const bodyH = Math.max(110, 22 + bodyLines.length * 19);
  s.rect(L, t, W, bodyH, { stroke: C.ink, lineWidth: 0.9 });
  bodyLines.forEach((line, i) => s.text(line, L + 12, t + 24 + i * 19, { size: 11.5 }));
  t += bodyH + 16;

  // 送付内容
  s.text("送付内容", L, t + 10, { size: 11, weight: "bold" });
  t += 18;
  const itemH = 24;
  const pagesW = 70;
  s.rect(L, t, W, itemH, { fill: HEAD, stroke: C.ink, lineWidth: 0.9 });
  s.text("書類", L + 10, centerBaseline(t, itemH, 10), { size: 10, weight: "bold" });
  s.text("枚数", R - pagesW / 2, centerBaseline(t, itemH, 10), { size: 10, weight: "bold", align: "center" });
  s.line(R - pagesW, t, R - pagesW, t + itemH, { width: 0.9, color: C.ink });
  t += itemH;
  const room = Math.max(1, Math.floor((s.h - M - 60 - t) / itemH));
  const items = d.items.slice(0, room);
  const rest = d.items.length - items.length;
  for (const [i, it] of items.entries()) {
    s.rect(L, t, W, itemH, { stroke: C.ink, lineWidth: 0.6 });
    s.line(R - pagesW, t, R - pagesW, t + itemH, { width: 0.6, color: C.ink });
    const label = i === items.length - 1 && rest > 0 ? `${it.label} ほか ${rest} 件` : it.label;
    s.text(`${i + 1}. ${label}`, L + 10, centerBaseline(t, itemH, 10.5), { size: 10.5, maxWidth: W - pagesW - 20, shrinkTo: 7.5 });
    s.text(`${it.pages} 枚`, R - pagesW / 2, centerBaseline(t, itemH, 10.5), { size: 10.5, align: "center" });
    t += itemH;
  }

  // 注意書き
  s.text("※ 送信枚数が足りない場合や、文字が読み取りにくい場合は、お手数ですが上記の送信元までご連絡ください。", L, s.h - M - 20, { size: 8.5, color: C.sub, maxWidth: W, shrinkTo: 7 });
  s.text("※ このFAXがお心当たりのない方に届いた場合は、恐れ入りますが破棄のうえ、ご一報くださいますようお願いいたします。", L, s.h - M - 8, { size: 8.5, color: C.sub, maxWidth: W, shrinkTo: 7 });
  return s.finish();
}
