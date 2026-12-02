import "server-only";
import { PDFDocument } from "pdf-lib";
import type { Database, Quote, User } from "@/lib/db/types";
import { canUseCosting } from "@/lib/auth/permissions";
import { canViewAttachment } from "@/lib/attachments";
import { buildCaseMap } from "@/lib/case-group";
import { documentSettings } from "@/lib/doc-settings";
import { quotePdfData } from "@/lib/pdf/data";
import { renderQuotePdf } from "@/lib/pdf/render";
import { renderKouteiPdf } from "@/lib/pdf/koutei";
import { C, CONTENT_W, LEFT, MARGIN, PAGE_H, PAGE_W, RIGHT, Sheet } from "@/lib/pdf/layout";
import { readObject } from "@/lib/storage";
import { ganttPages } from "@/lib/costing/koutei";
import { closedOf, kouteisFor, planOf, type KoteiSheet } from "@/lib/costing/koutei-store";
import { sheetsForQuote } from "@/lib/costing/store";
import { makerDocsOf, type MakerDoc } from "@/lib/maker-docs/store";
import { DOC_KIND_LABEL } from "@/lib/maker-docs/partno";

/**
 * 提案資料 (見積書 + 工程表 + 商品資料) を 1 つの PDF にする: お客様へメール (添付)・LINE (期限つきのリンク) で送る用。
 * 画面で印刷する提案資料 (/print/proposal/<見積>) と同じ材料。原価・粗利は入らない (見積書はいつもの PDF)。
 * - 工程表: 見積・案件・原価の計算の工程表 (新しい順)
 * - 商品資料: 見積に反映した計算に取り込んだ資料 (メーカーの資料・協力業者様から届いた資料)。利用条件が「提示 不可」のメーカーの資料は入れない
 * - PDF の資料は 1 件 20 ページまで、写真 (JPEG・PNG) は 1 枚 1 ページ
 */

export const PROPOSAL_DOC_PAGES = 20;
/** メールに添付する大きさの上限 (これより大きいときは開くリンクを本文に入れる) */
export const PROPOSAL_ATTACH_MAX = 10 * 1024 * 1024;

export interface ProposalOptions {
  kouteis: KoteiSheet[];
  docs: MakerDoc[];
}

/** 載せられる工程表と商品資料。user を渡すと見られるものだけ (画面)。渡さないときは署名つきリンク (送るときに選んだもの) */
export function proposalOptions(db: Database, q: Quote, user?: User): ProposalOptions {
  const caseId = buildCaseMap(db).caseOf(q.id);
  const costings = sheetsForQuote(db, q.id).filter((s) => !user || canUseCosting(user, s.storeId));
  const kouteis = kouteisFor(db, { quoteId: q.id, caseId, costingId: costings[0]?.id }).filter((k) => !user || canUseCosting(user, k.storeId));
  const docs = costings.flatMap((c) => makerDocsOf(db, c.id).docs).filter((d) => {
    const a = db.attachments.find((x) => x.id === d.attachmentId);
    return Boolean(a) && (!user || canViewAttachment(user, db, a!));
  });
  return { kouteis, docs };
}

export interface ProposalChoice {
  kouteiId?: string;
  docIds: string[];
}

/** 署名つきリンクの ID (見積・工程表・資料を 1 つの文字に。署名がこの文字にかかるので、あとから資料を足せない) */
export function proposalKey(quoteId: string, c: ProposalChoice): string {
  return [quoteId, c.kouteiId || "-", ...c.docIds].join(",");
}
export function parseProposalKey(key: string): { quoteId: string; choice: ProposalChoice } {
  const [quoteId = "", k = "-", ...docIds] = key.split(",");
  return { quoteId, choice: { kouteiId: k && k !== "-" ? k : undefined, docIds: docIds.filter(Boolean) } };
}

const host = (u?: string) => {
  try {
    return u ? new URL(u).hostname : "";
  } catch {
    return "";
  }
};

export interface ProposalPdf {
  bytes: Uint8Array;
  /** 入れたもの (「見積書」「工程表」「商品資料 3 件」) */
  parts: string[];
  /** 入れられなかった資料と理由 */
  skipped: string[];
}

export async function buildProposalPdf(db: Database, q: Quote, choice: ProposalChoice, user?: User): Promise<ProposalPdf | { error: string }> {
  const data = quotePdfData(db, q);
  if (!data) return { error: "見積書を作成できませんでした。" };
  const opts = proposalOptions(db, q, user);
  const out = await PDFDocument.create();
  const parts: string[] = [];
  const skipped: string[] = [];
  const append = async (bytes: Uint8Array, maxPages?: number) => {
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
    const idx = src.getPageIndices().slice(0, maxPages ?? Infinity);
    for (const p of await out.copyPages(src, idx)) out.addPage(p);
    return { used: idx.length, total: src.getPageCount() };
  };
  await append(await renderQuotePdf(data));
  parts.push("見積書");

  // 工程表
  if (choice.kouteiId) {
    const k = opts.kouteis.find((x) => x.id === choice.kouteiId);
    const pages = k ? ganttPages(k.state, planOf(db, k), closedOf(db)) : [];
    if (!k || !pages.length) skipped.push("工程表 (工程がありません)");
    else {
      const customer = db.customers.find((c) => c.id === q.customerId);
      const order = db.orders.find((o) => o.quoteId === q.id && o.status !== "cancelled");
      const ds = documentSettings(db);
      await append(await renderKouteiPdf(pages, { customer: customer?.type === "corporate" ? customer.name : (customer?.name ?? "").split(/[\s　]+/)[0], site: k.site, orderNumber: order?.number, staff: k.staffName, remarks: k.state.remarks, company: ds.companyName.replace(/^株式会社\s*/, "株式会社　") }));
      parts.push("工程表");
    }
  }

  // 商品資料
  let docCount = 0;
  const images: { d: MakerDoc; bytes: Buffer; type: "jpg" | "png" }[] = [];
  for (const id of choice.docIds) {
    const d = opts.docs.find((x) => x.id === id);
    if (!d) continue;
    if (d.present === "ng") {
      skipped.push(`${d.title} (メーカーの利用条件でお客様への提示に使わない資料)`);
      continue;
    }
    const a = db.attachments.find((x) => x.id === d.attachmentId)!;
    const bytes = await readObject(a.storageKey);
    if (!bytes) {
      skipped.push(`${d.title} (ファイルが見つかりません)`);
      continue;
    }
    if (d.contentType === "application/pdf") {
      try {
        // 写真のページを先に出してから PDF を続ける (選んだ順を保つ)
        await flushImages(out, images);
        const r = await append(bytes, PROPOSAL_DOC_PAGES);
        if (r.total > r.used) skipped.push(`${d.title} の ${r.used + 1} ページ目以降 (1 件 ${PROPOSAL_DOC_PAGES} ページまで)`);
        docCount++;
      } catch {
        skipped.push(`${d.title} (PDF を読み込めません)`);
      }
    } else if (d.contentType === "image/jpeg" || d.contentType === "image/png") {
      images.push({ d, bytes, type: d.contentType === "image/png" ? "png" : "jpg" });
      docCount++;
    } else skipped.push(`${d.title} (この形式の写真は PDF に入れられません。印刷の画面をお使いください)`);
  }
  await flushImages(out, images);
  if (docCount) parts.push(`商品資料 ${docCount} 件`);
  out.setTitle(`ご提案資料 ${q.number}`);
  out.setLanguage("ja-JP");
  return { bytes: await out.save(), parts, skipped };
}

/** 写真のページ (1 枚 1 ページ。上に資料の種類・メーカー・品番、右に出典) を作って足す */
async function flushImages(out: PDFDocument, images: { d: MakerDoc; bytes: Buffer; type: "jpg" | "png" }[]): Promise<void> {
  if (!images.length) return;
  const s = await Sheet.create({ title: "商品資料", subject: "商品資料", author: "" });
  const used: typeof images = [];
  for (const im of images) {
    let img;
    try {
      img = im.type === "png" ? await s.doc.embedPng(im.bytes) : await s.doc.embedJpg(im.bytes);
    } catch {
      continue;
    }
    used.push(im);
    s.addPage();
    const d = im.d;
    s.text(`${DOC_KIND_LABEL[d.kind]}${d.maker || d.partNo ? ` · ${[d.maker, d.partNo].filter(Boolean).join(" ")}` : ""}`, LEFT, MARGIN + 10, { size: 10, weight: "bold", maxWidth: CONTENT_W * 0.65, shrinkTo: 7 });
    const h = host(d.pageUrl ?? d.url);
    if (h) s.text(`出典: ${h}`, RIGHT, MARGIN + 10, { size: 8, color: C.sub, align: "right", maxWidth: CONTENT_W * 0.33 });
    const top = MARGIN + 22;
    const maxW = CONTENT_W;
    const maxH = PAGE_H - top - MARGIN - 20;
    const scale = Math.min(maxW / img.width, maxH / img.height, 1.5);
    const w = img.width * scale;
    const hh = img.height * scale;
    s.page.drawImage(img, { x: (PAGE_W - w) / 2, y: PAGE_H - top - hh, width: w, height: hh });
  }
  images.length = 0;
  if (!used.length) return;
  const bytes = await s.doc.save();
  const src = await PDFDocument.load(bytes);
  for (const p of await out.copyPages(src, src.getPageIndices())) out.addPage(p);
}
