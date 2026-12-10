import "server-only";
import type { Database, PurchasePayMethod } from "@/lib/db/types";
import { addAudit, nowIso } from "@/lib/db/store";
import { postCash } from "@/lib/cashbook";
import { PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { isLiveBatch, TRANSFER_PREFIX, transferBatches, transferDrift, liveTransferOf } from "@/lib/payables/transfer";
import { expenseCashStore } from "@/lib/expense-cash";

/**
 * 支払完了・精算済みの記録 (mutate の中で呼ぶ。仕入請求書の画面の「支払完了」・総合振込の「支払完了」・経費の「精算」と、
 * 銀行の入出金明細の照合で共通。決まりは 1 か所に: 支払承認済みだけ・総合振込に入っている請求書はほかの方法で払わない)。
 * 問題があれば error に理由の文を返す (何も書かない)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

/** 仕入請求書の支払完了。現金で払ったときは店舗の現金出納帳に出金として記帳する (cash = 記帳した) */
export function payPurchase(db: Database, userId: string, id: string, p: { paidAt: string; method: PurchasePayMethod; reference?: string }): { error?: string; cash?: boolean; number?: string } {
  const x = db.purchases.find((v) => v.id === id);
  if (!x) return { error: "仕入請求書が見つかりません。" };
  if (x.status !== "approved") return { error: x.status === "paid" ? `${x.number} はすでに支払完了です。` : "支払承認済み (支払待ち) の請求書のみ支払完了にできます。" };
  const bt = liveTransferOf(db.settings).get(x.id);
  if (bt) return { error: `この請求書は総合振込 ${bt.no} に入っています (二重払いを防ぐため、ここでは支払完了にできません)。「支払の管理」→「総合振込」でまとめて支払完了にするか、その振込を取り消してください。` };
  x.status = "paid";
  x.paidAt = p.paidAt;
  x.payMethod = p.method;
  x.payReference = p.reference?.slice(0, 100) || undefined;
  x.paidBy = userId;
  x.updatedAt = nowIso();
  let cash = false;
  if (p.method === "cash") {
    const supplier = db.suppliers.find((s) => s.id === x.supplierId)?.name;
    cash = Boolean(postCash(db, { storeId: x.storeId, date: p.paidAt, direction: "out", amount: x.amount, account: "仕入 (現金払い)", counterparty: supplier, description: `${x.number} の支払${x.description ? ` (${x.description})` : ""}`, source: "purchase", sourceId: x.id, userId }));
  }
  addAudit(db, { userId, action: "status", entity: "purchase", entityId: id, entityLabel: x.number, summary: `支払完了 (${yen(x.amount)} / ${p.paidAt} / ${PURCHASE_PAY_METHOD_LABEL[p.method]}${x.payReference ? ` / ${x.payReference}` : ""})`, storeId: x.storeId });
  return { cash, number: x.number };
}

/**
 * 銀行の明細の照合で支払完了にした仕入請求書を支払待ちに戻す (照合の取り消し)。現金の支払はここでは戻さない (現金出納帳の行を消す)。
 * reference が違う (あとでほかの方法で支払い直した) ときは戻さない
 */
export function unpayPurchase(db: Database, userId: string, id: string, why: string, reference?: string): { error?: string; number?: string } {
  const x = db.purchases.find((v) => v.id === id);
  if (!x) return { error: "仕入請求書が見つかりません。" };
  if (x.status !== "paid") return { number: x.number };
  if (x.payMethod === "cash") return { error: `${x.number} は現金で支払完了にしています (現金出納帳の行を消すと支払待ちに戻ります)。` };
  if (reference && x.payReference !== reference) return { error: `${x.number} はあとで別の記録で支払完了にしています (${x.payReference ?? "記録なし"})。` };
  const before = x.paidAt;
  x.status = "approved";
  x.paidAt = undefined;
  x.payMethod = undefined;
  x.payReference = undefined;
  x.paidBy = undefined;
  x.updatedAt = nowIso();
  addAudit(db, { userId, action: "status", entity: "purchase", entityId: x.id, entityLabel: x.number, summary: `支払完了を取り消し、支払待ちに戻した (${why} / 支払日 ${before ?? "-"})`, storeId: x.storeId, changes: [{ field: "status", before: "支払完了", after: "支払待ち" }] });
  return { number: x.number };
}

/** 総合振込を支払完了にする (入っている請求書をまとめて支払完了) */
export function payTransferBatch(db: Database, userId: string, batchId: string, date: string): { error?: string; no?: string; count?: number } {
  const row = db.settings.find((s) => s.id === `${TRANSFER_PREFIX}${batchId}`);
  const b = row && transferBatches([row])[0];
  if (!row || !b) return { error: "総合振込が見つかりません。" };
  if (!isLiveBatch(b)) return { error: b.paid ? "この振込はすでに支払完了です。" : "取り消した振込です。" };
  const drift = transferDrift(db, b, { bank: false });
  if (drift) return { error: drift };
  const now = nowIso();
  const ids = new Set(b.rows.flatMap((r) => r.purchaseIds));
  markPaidByTransfer(db, userId, ids, date, b.no, now);
  Object.assign(row, { value: { ...b, paid: { date, by: userId, at: now } }, updatedBy: userId, updatedAt: now });
  addAudit(db, { userId, action: "status", entity: "accounting", entityId: b.id, entityLabel: `総合振込 ${b.no}`, summary: `総合振込を支払完了 (${b.no} / ${date} / ${b.count} 件 ${yen(b.total)} / 請求書 ${ids.size} 枚)`, storeId: "hq" });
  return { no: b.no, count: ids.size };
}

/** 総合振込に入れた請求書を支払完了にする (総合振込の支払完了と、銀行の総合振込の明細からの記録で共通) */
export function markPaidByTransfer(db: Database, userId: string, ids: Set<string>, date: string, no: string, now = nowIso(), note = ""): number {
  let n = 0;
  for (const p of db.purchases) {
    if (!ids.has(p.id)) continue;
    p.status = "paid";
    p.paidAt = date;
    p.payMethod = "bulk_transfer";
    p.payReference = `総合振込 ${no}`;
    p.paidBy = userId;
    p.updatedAt = now;
    addAudit(db, { userId, action: "status", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `支払完了 (${yen(p.amount)} / ${date} / 総合振込 ${no}${note})`, storeId: p.storeId });
    n += 1;
  }
  return n;
}

/** 総合振込の支払完了を取り消す (請求書を支払待ちに戻す。照合の取り消し) */
export function unpayTransferBatch(db: Database, userId: string, batchId: string, why: string): { error?: string; no?: string } {
  const row = db.settings.find((s) => s.id === `${TRANSFER_PREFIX}${batchId}`);
  const b = row && transferBatches([row])[0];
  if (!row || !b) return { error: "総合振込が見つかりません。" };
  if (!b.paid) return { no: b.no };
  const ids = new Set(b.rows.flatMap((r) => r.purchaseIds));
  const now = nowIso();
  for (const p of db.purchases) {
    if (!ids.has(p.id) || p.status !== "paid" || p.payReference !== `総合振込 ${b.no}`) continue;
    p.status = "approved";
    p.paidAt = undefined;
    p.payMethod = undefined;
    p.payReference = undefined;
    p.paidBy = undefined;
    p.updatedAt = now;
    addAudit(db, { userId, action: "status", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `支払完了を取り消し、支払待ちに戻した (${why} / 総合振込 ${b.no})`, storeId: p.storeId, changes: [{ field: "status", before: "支払完了", after: "支払待ち" }] });
  }
  const { paid: _paid, ...rest } = b;
  void _paid;
  Object.assign(row, { value: rest, updatedBy: userId, updatedAt: now });
  addAudit(db, { userId, action: "status", entity: "accounting", entityId: b.id, entityLabel: `総合振込 ${b.no}`, summary: `総合振込の支払完了を取り消し (${b.no} / ${why})`, storeId: "hq" });
  return { no: b.no };
}

/** 経費の精算 (承認済みだけ)。現金の経費は店舗の現金出納帳に出金として記帳する (cash = 記帳した) */
export function payExpense(db: Database, userId: string, id: string, paidAt: string): { error?: string; cash?: boolean; number?: string } {
  const e = db.expenses.find((x) => x.id === id);
  if (!e) return { error: "経費が見つかりません。" };
  if (e.status !== "approved") return { error: "承認済みの経費のみ精算できます。" };
  e.status = "paid";
  e.paidAt = paidAt;
  e.paidBy = userId;
  e.updatedAt = nowIso();
  let cash = false;
  // 現金の経費は「現金で精算する店舗」(空 = 経費の店舗) の現金出納帳に出金として記帳する (お客様のご要望 2026-12-10。src/lib/expense-cash.ts)
  const cashStore = expenseCashStore(e);
  if (cashStore) {
    cash = Boolean(postCash(db, { storeId: cashStore, date: paidAt, direction: "out", amount: e.amount, account: e.account, counterparty: db.users.find((u) => u.id === e.submittedBy)?.name, description: `${e.number} ${e.vendor} の精算${e.description ? ` (${e.description})` : ""}`, source: "expense", sourceId: e.id, userId }));
  }
  const where = cash && cashStore !== e.storeId ? ` / ${db.stores.find((x) => x.id === cashStore)?.name ?? cashStore}の現金出納帳に記帳` : "";
  addAudit(db, { userId, action: "status", entity: "expense", entityId: id, entityLabel: e.number, summary: `経費を精算済みに変更 (${yen(e.amount)} / 精算日 ${paidAt}${where})`, storeId: e.storeId });
  return { cash, number: e.number };
}

/** 振込で精算した経費を承認済み (精算待ち) に戻す (銀行の明細の照合の取り消し) */
export function unpayExpense(db: Database, userId: string, id: string, why: string): { error?: string; number?: string } {
  const e = db.expenses.find((x) => x.id === id);
  if (!e) return { error: "経費が見つかりません。" };
  if (e.status !== "paid") return { number: e.number };
  if (e.paymentMethod === "cash") return { error: `${e.number} は現金の経費です (現金出納帳で直してください)。` };
  const before = e.paidAt;
  e.status = "approved";
  e.paidAt = undefined;
  e.paidBy = undefined;
  e.updatedAt = nowIso();
  addAudit(db, { userId, action: "status", entity: "expense", entityId: e.id, entityLabel: e.number, summary: `精算を取り消し、精算待ちに戻した (${why} / 精算日 ${before ?? "-"})`, storeId: e.storeId, changes: [{ field: "status", before: "精算済み", after: "承認済み" }] });
  return { number: e.number };
}
