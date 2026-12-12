import { NextResponse } from "next/server";
import { syncDb } from "@/lib/db/store";
import { deliveryPdfData, invoicePdfData, pdfHeaders, quotePdfData, receiptPdfData, receiptRecordPdfData } from "@/lib/pdf/data";
import { toDateKey } from "@/lib/format";
import { renderInvoicePdf, renderQuotePdf, renderReceiptPdf } from "@/lib/pdf/render";
import { DOC_KINDS, verifyDocLink, type DocKind } from "@/lib/notify/doc-link";
import { buildProposalPdf, parseProposalKey } from "@/lib/proposal";
import { parsePoDocId } from "@/lib/po-line";
import { purchaseOrderPdfBytes } from "@/lib/po-pdf";
import { poFileName } from "@/lib/purchase-orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * お客様に送った見積書・請求書・領収書の PDF と、仕入先に LINE で送った発注書 (ログインなし・期限つきの署名リンク)
 * /api/doc/<quote|invoice|receipt|delivery|proposal|purchase_order>/<ID>?exp=<期限>&sig=<署名>
 * (delivery = 納品書 (受注の ID)・receipt = 領収書の台帳の ID。以前に送った領収書のリンクは請求書の ID)
 * 署名が合わない・期限切れ・無効化した請求書は開けない。検索エンジンに載らないよう noindex を付ける
 */
export async function GET(req: Request, { params }: { params: Promise<{ kind: string; id: string }> }) {
  const { kind, id } = await params;
  const url = new URL(req.url);
  const text = (msg: string, status: number) => new NextResponse(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "X-Robots-Tag": "noindex", "Cache-Control": "no-store" } });
  if (!DOC_KINDS.includes(kind as DocKind)) return text("リンクが正しくありません。", 404);
  const check = verifyDocLink(kind as DocKind, id, url.searchParams.get("exp"), url.searchParams.get("sig"));
  if (check === "invalid") return text("リンクが正しくありません。", 403);
  if (check === "expired") return text("リンクの有効期限が切れています。お手数ですが、株式会社一畳屋までご連絡ください。", 410);
  const db = await syncDb();
  try {
    let bytes: Uint8Array;
    let name: string;
    if (kind === "purchase_order") {
      // 発注書: 送った版だけ (訂正・取消のあとは古いリンクで開かない)
      const ref = parsePoDocId(id);
      const po = ref ? db.purchaseOrders.find((x) => x.id === ref.poId) : undefined;
      if (!po || !ref) return text("発注書が見つかりません。", 404);
      if (po.status === "cancelled") return text("この発注書は取り消されました。株式会社一畳屋までご連絡ください。", 410);
      if (po.version !== ref.version) return text("この発注書は訂正されました。新しい発注書をご確認ください。", 410);
      bytes = await purchaseOrderPdfBytes(db, po);
      name = poFileName(po);
    } else if (kind === "proposal") {
      // 提案資料: 送るときに選んだ 見積書・工程表・商品資料 (署名が選んだ内容にかかる)
      const { quoteId, choice } = parseProposalKey(id);
      const q = db.quotes.find((x) => x.id === quoteId && !x.deleted);
      if (!q) return text("資料が見つかりません。", 404);
      const r = await buildProposalPdf(db, q, choice);
      if ("error" in r) return text("資料が見つかりません。", 404);
      bytes = r.bytes;
      name = `ご提案資料_${q.number}.pdf`;
    } else if (kind === "delivery") {
      // 納品書 (受注 1 件。お客様のご要望 2026-12-13「■3」: 帳票を LINE で送る)
      const o = db.orders.find((x) => x.id === id && x.status !== "cancelled" && !x.deleted);
      if (!o) return text("納品書が見つかりません。", 404);
      bytes = await renderInvoicePdf(deliveryPdfData(db, o, toDateKey(new Date())));
      name = `納品書_${o.number}.pdf`;
    } else if (kind === "receipt" && (db.receipts ?? []).some((r) => r.id === id)) {
      // 領収書の台帳の領収書 (取り消した領収書は開けない)
      const r = (db.receipts ?? []).find((x) => x.id === id)!;
      if (r.status === "void") return text("この領収書は取り消されました。株式会社一畳屋までご連絡ください。", 410);
      bytes = await renderReceiptPdf(receiptRecordPdfData(db, r, false));
      name = `領収書_${r.number}.pdf`;
    } else if (kind === "quote") {
      const q = db.quotes.find((x) => x.id === id);
      const data = q ? quotePdfData(db, q) : null;
      if (!q || !data) return text("見積書が見つかりません。", 404);
      bytes = await renderQuotePdf(data);
      name = `御見積書_${q.number}.pdf`;
    } else {
      const inv = db.invoices.find((x) => x.id === id);
      if (!inv || inv.status === "void") return text("請求書が見つかりません。", 404);
      if (kind === "invoice") {
        bytes = await renderInvoicePdf(invoicePdfData(db, inv));
        name = `御請求書_${inv.number}.pdf`;
      } else {
        const data = receiptPdfData(db, inv);
        if (!data) return text("領収書はまだ発行できません。", 404);
        bytes = await renderReceiptPdf(data);
        name = `領収書_${inv.number}.pdf`;
      }
    }
    return new NextResponse(Buffer.from(bytes), { status: 200, headers: { ...pdfHeaders(name, false), "X-Robots-Tag": "noindex" } });
  } catch (err) {
    console.error("[doc] pdf failed:", err);
    return text("PDF を作成できませんでした。時間をおいて、もう一度お試しください。", 500);
  }
}
