import "server-only";
import type { Database, PurchaseOrder } from "@/lib/db/types";
import { renderPurchaseOrderPdf } from "@/lib/pdf/render";
import { renderCurtainPdf, renderFreehandPdf, renderTateguPdf } from "@/lib/pdf/po-forms";
import { purchaseOrderPdfData } from "@/lib/purchase-orders";
import { formKindOf, isHandwrittenForm } from "@/lib/po-form";
import { readObject } from "@/lib/storage";

/**
 * 発注書の PDF (様式ごと。お客様のご要望 2026-12-09)
 * - 通常の材料発注書・カーテン縫製原票 = システムで作る PDF
 * - フリーハンド・建具注文表 = 取り込んだ手書きの発注書 (撮影・スキャン) を 1 つの PDF に。まだなければ (または blank) 印刷用の用紙
 * FAX の送信・FAX 機の記録・画面の PDF・LINE のリンクはすべてここを通す (送った内容と画面の内容を同じにする)
 */
export async function purchaseOrderPdfBytes(db: Database, po: PurchaseOrder, opts: { blank?: boolean } = {}): Promise<Uint8Array> {
  const kind = formKindOf(po.formSheet);
  const scans = po.formSheet?.scans ?? [];
  if (isHandwrittenForm(kind) && scans.length && !opts.blank) {
    const { composeFaxPdf } = await import("@/lib/fax/general");
    const parts = [];
    for (const sc of scans) {
      const bytes = await readObject(sc.key);
      if (!bytes) throw new Error(`取り込んだ発注書「${sc.name}」が見つかりません。取り込み直してください。`);
      parts.push({ name: sc.name, bytes, contentType: sc.contentType });
    }
    return (await composeFaxPdf(parts)).bytes;
  }
  const data = purchaseOrderPdfData(db, po);
  // 手書きの用紙は印刷して書き込み、そのまま送る紙になるので「下書き」の透かしを入れない (取消は入れる)
  if (isHandwrittenForm(kind)) data.draft = false;
  if (kind === "curtain") return renderCurtainPdf(data);
  if (kind === "freehand") return renderFreehandPdf(data);
  if (kind === "tategu") return renderTateguPdf(data);
  return renderPurchaseOrderPdf(data);
}
