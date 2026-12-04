import "server-only";
import type { Channel, Database, Invoice, Order, StoreId, User } from "@/lib/db/types";
import { addAudit, newId, nextNumber, nowIso } from "@/lib/db/store";
import { CHANNEL_LABEL } from "@/lib/constants";
import { yen } from "@/lib/format";
import { applyOrderHolds } from "@/lib/cashless/ops";
import { batchAmounts, batchLines, batchTitle, invoiceCoversOrder, isRecognizedSale } from "@/lib/billing";

/**
 * まとめ請求書を 1 枚作る (締め日のまとめ請求の画面と「今日の請求・送付」のまとめての発行で共通。mutate の中で呼ぶ)。
 * 誤りは { error } で返す (呼び出し側で fail する。店舗の権限は呼び出し側で確かめる)
 */
export function createBatchInvoice(
  db: Database,
  user: User,
  p: { customerId: string; storeId: StoreId; periodFrom: string; periodTo: string; issueDate: string; dueDate: string; orderIds: string[]; sentVia: Channel; title?: string; notes?: string },
): { invoiceId: string; number: string; count: number; total: number } | { error: string } {
  const c = db.customers.find((x) => x.id === p.customerId);
  if (!c) return { error: "お客様が見つかりません。" };
  if (!db.stores.some((s) => s.id === p.storeId)) return { error: "店舗が正しくありません。" };
  const orders: Order[] = [];
  for (const id of p.orderIds) {
    const o = db.orders.find((x) => x.id === id);
    if (!o || o.customerId !== c.id) return { error: "このお客様の案件ではないものが含まれています。画面を開き直してください。" };
    if (o.storeId !== p.storeId) return { error: `${o.number} はほかの店舗の案件です。まとめ請求は店舗ごとに発行します。` };
    if (o.status !== "completed" || !isRecognizedSale(o)) return { error: `${o.number} は施工完了・請求前の案件ではありません (状態が変わった可能性があります)。画面を開き直してください。` };
    if (db.invoices.some((i) => i.status !== "void" && invoiceCoversOrder(i, o.id))) return { error: `${o.number} はすでに請求書を発行しています。` };
    if (o.salesDate! > p.periodTo) return { error: `${o.number} の売上計上日 (${o.salesDate}) は締め日 (${p.periodTo}) より後です。次の締めで請求してください。` };
    if (o.salesDate! > p.issueDate) return { error: `請求書の発行日は、案件の売上計上日 (${o.number}: ${o.salesDate}) 以降の日付にしてください。` };
    orders.push(o);
  }
  if (!orders.length) return { error: "請求する案件を選んでください。" };
  const lines = batchLines(db, c, orders);
  const amounts = batchAmounts(lines);
  const now = nowIso();
  const invoiceId = newId("inv");
  const number = nextNumber(db, "INV", db.invoices, p.issueDate);
  const invoice: Invoice = {
    id: invoiceId,
    number,
    orderId: lines[0].orderId,
    orderIds: lines.map((l) => l.orderId),
    periodFrom: p.periodFrom,
    periodTo: p.periodTo,
    orderLines: lines,
    customerId: c.id,
    storeId: p.storeId,
    issueDate: p.issueDate,
    dueDate: p.dueDate,
    subtotal: amounts.subtotal,
    tax: amounts.tax,
    total: amounts.total,
    paidAmount: 0,
    status: "issued",
    sentVia: p.sentVia,
    title: p.title?.slice(0, 100) || batchTitle(p.periodTo, lines.length),
    taxIncluded: true,
    notes: p.notes?.slice(0, 500) || undefined,
    createdBy: user.id,
    createdAt: now,
    updatedAt: now,
  };
  db.invoices.push(invoice);
  for (const o of orders) {
    o.invoiceId = invoiceId;
    o.status = "invoiced";
    o.updatedAt = now;
    o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "note", body: `締め日 (${p.periodTo}) のまとめ請求書 ${number} に含めて請求しました (${lines.length} 件 · 合計 ${yen(amounts.total)})` });
  }
  db.commLogs.push({ id: newId("cl"), customerId: c.id, storeId: p.storeId, channel: p.sentVia, direction: "outbound", subject: `ご請求書 ${number} (${p.periodTo} 締め)`, body: `${p.periodFrom}〜${p.periodTo} に施工完了した ${lines.length} 件をまとめたご請求書 (${yen(amounts.total)}) を発行しました (送付方法: ${CHANNEL_LABEL[p.sentVia]})。お支払期限: ${p.dueDate}`, at: now, userId: user.id, relatedType: "invoice", relatedId: invoiceId });
  addAudit(db, { userId: user.id, action: "create", entity: "invoice", entityId: invoiceId, entityLabel: number, summary: `締め日のまとめ請求書を発行 (${c.name} · ${p.periodTo} 締め · ${lines.length} 件: ${lines.map((l) => l.number).join("・")} · ${yen(amounts.total)} / ${CHANNEL_LABEL[p.sentVia]})`, storeId: p.storeId });
  // 請求書の発行の前に受けた PayPay の決済・撮影したカードの控え (受注の入金として予約) を入金として記録する
  applyOrderHolds(db, now, orders.map((o) => o.id));
  return { invoiceId, number, count: lines.length, total: amounts.total };
}
