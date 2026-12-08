import "server-only";
import { PDFDocument } from "pdf-lib";
import type { Database, PoScan, PurchaseOrder, User } from "@/lib/db/types";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import { putObject, removeObjects } from "@/lib/storage";
import { canEditPurchaseOrder } from "@/lib/auth/permissions";
import { FaxError, sniffType } from "@/lib/fax/inbound";
import { stopPendingRetries } from "@/lib/fax/outbound";
import { MAX_PO_SCANS, PO_FORM_LABEL, formKindOf, isHandwrittenForm } from "@/lib/po-form";

/**
 * 手書きの発注書の取り込み (お客様のご要望 2026-12-09「②」: フリーハンド用・建具注文表を印刷して手書き → 撮影・スキャンして取り込み → FAX)
 * ------------------------------------------------------------
 * 本体は storage.ts の purchase-orders/<発注書>/scan-<ID>.<pdf|jpg|png>、発注書の formSheet.scans に名前・種類・ページ数。
 * 送るとき (FAX・FAX 機の記録・LINE) は取り込んだ順に 1 つの PDF にする (src/lib/po-pdf.ts)。
 * 送った発注書に取り込み直したときは版を上げる (訂正版としてもう一度送る)
 */

export const MAX_SCAN_BYTES = Math.floor(9.5 * 1024 * 1024);

const EXT: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };

function sentVersion(db: Database, po: PurchaseOrder): boolean {
  return db.faxMessages.some((f) => f.purchaseOrderId === po.id && f.direction === "outbound" && f.poVersion === po.version && ["sent", "manual", "sending", "queued", "unknown"].includes(f.status)) || po.status === "sent";
}

/** 送った版に手を入れるときは版を上げる (訂正版) */
function bumpIfSent(db: Database, po: PurchaseOrder, why: string): boolean {
  if (!sentVersion(db, po)) return false;
  po.version += 1;
  po.status = "issued";
  stopPendingRetries(db, po.id, why);
  return true;
}

function checkEditable(db: Database, user: User, poId: string): PurchaseOrder {
  const po = db.purchaseOrders.find((p) => p.id === poId);
  if (!po) throw new FaxError("発注書が見つかりません。");
  if (!canEditPurchaseOrder(user, po)) throw new FaxError("この発注書を変更する権限がありません。");
  if (po.status === "cancelled" || po.status === "completed") throw new FaxError("取り消した・完了した発注書には取り込めません。");
  if (!isHandwrittenForm(formKindOf(po.formSheet))) throw new FaxError("手書きの発注書を取り込めるのは、フリーハンド用の発注書・建具注文表だけです (「編集」で様式を選べます)。");
  if (db.faxMessages.some((f) => f.purchaseOrderId === po.id && f.direction === "outbound" && (f.status === "queued" || f.status === "sending"))) throw new FaxError("FAX の送信を処理中です。結果が出てから取り込んでください。");
  return po;
}

/** 撮影・スキャンした手書きの発注書を取り込む */
export async function addPoScan(user: User, db: Database, poId: string, bytes: Buffer, name: string): Promise<{ scan: PoScan; bumped: boolean }> {
  checkEditable(db, user, poId);
  if (!bytes.length) throw new FaxError("ファイルが空です。");
  if (bytes.length > MAX_SCAN_BYTES) throw new FaxError("ファイルが大きすぎます (1 ファイル 9.5 MB まで)。");
  const contentType = sniffType(bytes);
  if (!contentType) throw new FaxError("PDF・JPEG・PNG のファイルを選んでください (iPhone の写真は「カメラ」の設定で「互換性優先」にするか、PDF に保存してください)。");
  let pages = 1;
  if (contentType === "application/pdf") {
    try {
      pages = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
    } catch {
      throw new FaxError(`「${name}」を PDF として読めません。パスワードのない PDF を選んでください。`);
    }
    if (pages > 30) throw new FaxError("FAX は 1 回 30 ページまでです。");
  }
  const id = newId("pos");
  const key = `purchase-orders/${poId.replace(/[^A-Za-z0-9_-]/g, "")}/scan-${id}.${EXT[contentType]}`;
  await putObject(key, bytes);
  try {
    return await mutate((d) => {
      const po = checkEditable(d, user, poId);
      const scans = po.formSheet?.scans ?? [];
      if (scans.length >= MAX_PO_SCANS) throw new FaxError(`取り込めるのは ${MAX_PO_SCANS} 枚までです。`);
      const scan: PoScan = { key, name: name.slice(0, 120) || "手書きの発注書", contentType, size: bytes.length, pages, at: nowIso(), by: user.id };
      const before = scans.map((x) => x.name);
      po.formSheet = { ...(po.formSheet ?? { kind: "freehand" }), scans: [...scans, scan] };
      const bumped = bumpIfSent(d, po, `手書きの発注書を取り込み直した (第${po.version + 1}版)`);
      po.updatedBy = user.id;
      po.updatedAt = nowIso();
      addAudit(d, { userId: user.id, action: "update", entity: "purchase_order", entityId: po.id, entityLabel: po.number, summary: `${PO_FORM_LABEL[formKindOf(po.formSheet)]}を取り込み (${scan.name}・${pages} ページ)${bumped ? `・第${po.version}版` : ""}`, storeId: po.storeId, changes: [{ field: "formSheet", before: before.join("、") || "-", after: [...before, scan.name].join("、") }] });
      return { scan, bumped };
    });
  } catch (err) {
    await removeObjects([key]).catch(() => undefined);
    throw err;
  }
}

/** 取り込んだ手書きの発注書を外す (ファイルは消さない = 送った記録の PDF は FAX の記録に別に残る) */
export async function removePoScan(user: User, poId: string, key: string): Promise<string> {
  return mutate((d) => {
    const po = checkEditable(d, user, poId);
    const scans = po.formSheet?.scans ?? [];
    const hit = scans.find((x) => x.key === key);
    if (!hit) throw new FaxError("取り込んだ発注書が見つかりません。");
    po.formSheet = { ...(po.formSheet ?? { kind: "freehand" }), scans: scans.filter((x) => x.key !== key) };
    const bumped = bumpIfSent(d, po, "取り込んだ手書きの発注書を外した");
    po.updatedBy = user.id;
    po.updatedAt = nowIso();
    addAudit(d, { userId: user.id, action: "update", entity: "purchase_order", entityId: po.id, entityLabel: po.number, summary: `取り込んだ手書きの発注書を外しました (${hit.name})${bumped ? `・第${po.version}版` : ""}`, storeId: po.storeId, changes: [{ field: "formSheet", before: scans.map((x) => x.name).join("、"), after: po.formSheet.scans?.map((x) => x.name).join("、") || "-" }] });
    return hit.name;
  });
}
