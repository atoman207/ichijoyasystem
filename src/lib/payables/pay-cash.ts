import "server-only";
import type { Database, StoreId } from "@/lib/db/types";
import { addAudit, nowIso } from "@/lib/db/store";
import { postCash } from "@/lib/cashbook";
import { payDateOf } from "@/lib/suppliers";
import { splitsOf } from "@/lib/payables/book";
import { liveTransferOf } from "@/lib/payables/transfer";

/**
 * 店舗の現金での支払 (現金出納帳の出金の記帳で未払いの請求書を選んだとき。経理の第 1 段階 2026-12-03)。mutate の中で呼ぶ。
 * 仕入請求書を支払完了 (現金) にし、現金出納帳に出金を 1 行記帳する。支払の承認が済んだ請求書だけ・全額だけ (支払の承認の決まりは変えない)
 */
export function payPurchaseCash(db: Database, userId: string, purchaseId: string, p: { storeId: StoreId; date: string; amount: number; description?: string }): { error?: string; number?: string; supplier?: string } {
  const x = db.purchases.find((v) => v.id === purchaseId);
  if (!x || (x.storeId !== p.storeId && !splitsOf(x).some((s) => s.storeId === p.storeId))) return { error: "選んだ仕入請求書が見つかりません (この店舗の請求書を選んでください)。" };
  if (x.status === "paid") return { error: `${x.number} はすでに支払完了です。` };
  if (x.status !== "approved") return { error: `${x.number} はまだ支払の承認が済んでいません。仕入・買掛の画面で支払依頼をして、承認のあとに記帳してください。` };
  const bt = liveTransferOf(db.settings).get(x.id);
  if (bt) return { error: `${x.number} は総合振込 ${bt.no} に入っています (二重払いを防ぐため、現金の支払は記帳できません)。` };
  if (p.amount !== x.amount) return { error: `金額が請求書 ${x.number} の金額 (¥${x.amount.toLocaleString("ja-JP")}) と違います。請求書の全額を記帳してください (金額が違うときは請求書を直してから)。` };
  const supplier = db.suppliers.find((s) => s.id === x.supplierId)?.name;
  const due = payDateOf(x);
  x.status = "paid";
  x.paidAt = p.date;
  x.payMethod = "cash";
  x.paidBy = userId;
  x.payReference = "現金出納帳で記帳";
  x.updatedAt = nowIso();
  const entry = postCash(db, { storeId: p.storeId, date: p.date, direction: "out", amount: x.amount, account: "仕入 (現金払い)", counterparty: supplier, description: `${x.number} の支払${p.description ? ` (${p.description})` : x.description ? ` (${x.description})` : ""}`.slice(0, 200), source: "purchase", sourceId: x.id, userId });
  if (!entry) return { error: `${x.number} の現金の支払は、すでに現金出納帳に記帳されています。` };
  addAudit(db, { userId, action: "status", entity: "purchase", entityId: x.id, entityLabel: x.number, summary: `支払完了 (¥${x.amount.toLocaleString("ja-JP")} / ${p.date} / 現金 / 現金出納帳 ${entry.number} で記帳 / 支払予定日 ${due})`, storeId: x.storeId });
  return { number: x.number, supplier };
}

/** 現金出納帳の支払の行を消したとき、仕入請求書を支払待ちに戻す (mutate の中) */
export function unpayPurchase(db: Database, userId: string, purchaseId: string, why: string): string | undefined {
  const x = db.purchases.find((v) => v.id === purchaseId && v.status === "paid" && v.payMethod === "cash");
  if (!x) return undefined;
  const before = x.paidAt;
  x.status = "approved";
  x.paidAt = undefined;
  x.payMethod = undefined;
  x.payReference = undefined;
  x.paidBy = undefined;
  x.updatedAt = nowIso();
  addAudit(db, { userId, action: "status", entity: "purchase", entityId: x.id, entityLabel: x.number, summary: `支払完了を取り消し、支払待ちに戻した (${why} / 支払日 ${before ?? "-"})`, storeId: x.storeId, changes: [{ field: "status", before: "支払完了", after: "支払待ち" }] });
  return x.number;
}
