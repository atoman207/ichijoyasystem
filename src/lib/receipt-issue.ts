import "server-only";
import type { Database, Receipt, User } from "@/lib/db/types";
import { addAudit, newId, nextNumber, nowIso } from "@/lib/db/store";
import { canCorrectPayment, canIssueReceipt, canVoidReceipt } from "@/lib/auth/permissions";
import { invoiceAccessInfo } from "@/lib/case-access";
import { RECEIPT_TO_PAYMENT, activeReceipts, canFixReceiptPayments, partLabel, receiptError, receiptHeading, receiptLinkedPayments, receiptRevisionChanges, receiptTax, type ReceiptRevision } from "@/lib/receipts";
import { outputsOf } from "@/lib/doc-outputs";
import { applyPayment, voidPayment } from "@/lib/payments";
import { bookStartOf, inBook } from "@/lib/cashbook";

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

/** 新しい領収書を作る (mutate の中。問題があれば理由の文を返す) */
export function makeReceipt(db: Database, user: User, input: { invoiceId: string; amount: number; parts: Receipt["parts"]; issueDate: string; addressee?: string; honorific?: "様" | "御中"; purpose?: string; note?: string; via?: string; replacesId?: string }): { receipt?: Receipt; error?: string } {
  const inv = db.invoices.find((x) => x.id === input.invoiceId);
  if (!inv) return { error: "請求書が見つかりません。" };
  if (!canIssueReceipt(user, invoiceAccessInfo(db, user, inv).access)) return { error: "この請求書の領収書を発行する権限がありません。" };
  const err = receiptError({ amount: input.amount, parts: input.parts }, inv, db);
  if (err) return { error: err };
  const order = db.orders.find((o) => o.id === inv.orderId);
  const customer = db.customers.find((c) => c.id === inv.customerId);
  const head = receiptHeading(customer, inv, order);
  const now = nowIso();
  db.receipts ??= [];
  const r: Receipt = {
    id: newId("rc"),
    number: nextNumber(db, "R", db.receipts, input.issueDate),
    invoiceId: inv.id,
    orderId: order?.id,
    customerId: inv.customerId,
    storeId: inv.storeId,
    issueDate: input.issueDate,
    addressee: input.addressee?.trim() || head.addressee,
    honorific: input.honorific ?? head.honorific,
    purpose: input.purpose?.trim() || head.purpose,
    amount: input.amount,
    tax: receiptTax(inv, input.amount),
    ...(inv.taxExempt ? { taxExempt: true } : {}),
    parts: input.parts,
    status: "issued",
    ...(input.replacesId ? { replacesId: input.replacesId } : {}),
    ...(input.note?.trim() ? { note: input.note.trim().slice(0, 200) } : {}),
    createdBy: user.id,
    createdAt: now,
    updatedAt: now,
  };
  db.receipts.push(r);
  addAudit(db, {
    userId: user.id,
    action: "create",
    entity: "receipt",
    entityId: r.id,
    entityLabel: r.number,
    summary: `領収書を発行 (${inv.number} / ${yen(r.amount)} / ${r.parts.map((p) => `${partLabel(p)} ${yen(p.amount)}`).join("・")}${inv.paidAmount < activeReceipts(db, inv.id).reduce((a, x) => a + x.amount, 0) ? " · 入金の記録より先に発行" : ""}${input.via ? ` · ${input.via}` : ""})`,
    storeId: inv.storeId,
  });
  return { receipt: r };
}


export interface ReviseResult {
  receipt?: Receipt;
  /** edit = 同じ番号のまま直した (まだ印刷していない) / reissue = 前の領収書を取り消して新しい番号で発行した (印刷済み) */
  mode?: "edit" | "reissue";
  previous?: string;
  changes?: { field: string; before: string; after: string }[];
  /** 一緒に直した入金 (取り消した額・記録し直した額) */
  payments?: { voided: number; recorded: number; count: number };
  /** 金額・内訳を変えたが入金の記録はそのまま (直せない・直さないを選んだ) */
  paymentsLeft?: number;
  error?: string;
}

/**
 * 発行した領収書の修正 (宛名・敬称・但し書き・領収日・領収金額・お支払の内訳・備考。mutate の中)。
 * お客様のご要望 2026-11-30「発行時や発行後に宛名・支払い内訳等を編集できるように」。
 * - まだ印刷していない領収書 (出力の記録なし) は同じ番号のまま直す。印刷した領収書は取り消し (理由 = 内容の修正) + 新しい番号で発行 (replacesId)
 * - fixPayments: 領収書の内訳で記録した入金を取り消して、新しい内訳で記録し直す (canFixReceiptPayments)。現金出納帳に記帳した現金は
 *   逆の行で打ち消し (voidPayment)、記録し直す現金は今日の日付で記帳する (締めた日の残高を変えない)。ほかの入金は元の入金日
 */
export function reviseReceipt(db: Database, user: User, id: string, next: ReceiptRevision, opts: { fixPayments: boolean; today: string }): ReviseResult {
  const r = (db.receipts ?? []).find((x) => x.id === id);
  if (!r || r.status !== "issued") return { error: "有効な領収書が見つかりません (取り消し済みの可能性があります)。" };
  if (!canVoidReceipt(user, r)) return { error: "この領収書を直せるのは、請求書の店舗の社員・本部・管理者と発行した本人です。" };
  const inv = db.invoices.find((x) => x.id === r.invoiceId);
  if (!inv) return { error: "請求書が見つかりません。" };
  const addressee = next.addressee.trim().slice(0, 80);
  const purpose = next.purpose.trim().slice(0, 80);
  const note = next.note?.trim().slice(0, 200) || undefined;
  if (!addressee) return { error: "宛名を入力してください。" };
  if (!purpose) return { error: "但し書きを入力してください。" };
  const rev: ReceiptRevision = { ...next, addressee, purpose, note };
  const { changes, money, amountChanged } = receiptRevisionChanges(r, rev);
  if (!changes.length) return { error: "前の領収書と同じ内容です。直す内容を入れてください。" };
  const err = receiptError({ amount: rev.amount, parts: rev.parts }, inv, db, { replacing: r.id });
  if (err) return { error: err };
  const links = money ? receiptLinkedPayments(db, r) : [];
  const fix = opts.fixPayments && links.length > 0;
  if (fix) {
    const can = canFixReceiptPayments(links, { userId: user.id, manager: canCorrectPayment(user, inv.storeId), amountChanged, cashEntries: db.cashEntries });
    if (!can.ok) return { error: can.reason ?? "この入金の記録は直せません。" };
  }
  const printed = outputsOf(db, "receipt", r.id).length > 0;
  const oldAmount = r.amount;
  const oldParts = r.parts;
  const summaryOf = changes.map((c) => c.field).join("・");
  const now = nowIso();
  let target: Receipt;
  let mode: "edit" | "reissue";
  if (!printed) {
    r.addressee = addressee;
    r.honorific = rev.honorific;
    r.purpose = purpose;
    r.issueDate = rev.issueDate;
    r.amount = rev.amount;
    r.tax = receiptTax(inv, rev.amount);
    r.parts = rev.parts;
    if (note) r.note = note;
    else delete r.note;
    r.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "receipt", entityId: r.id, entityLabel: r.number, summary: `領収書を修正 (${summaryOf}。印刷の前のため同じ番号)`, storeId: r.storeId, changes });
    target = r;
    mode = "edit";
  } else {
    r.status = "void";
    r.voidReason = `内容の修正 (再発行): ${summaryOf}`.slice(0, 200);
    r.voidedAt = now;
    r.voidedBy = user.id;
    r.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "receipt", entityId: r.id, entityLabel: r.number, summary: `領収書を取り消し (${summaryOf}を直して再発行)`, storeId: r.storeId, changes: [{ field: "状態", before: "発行済み", after: "取り消し (再発行)" }, ...changes] });
    const made = makeReceipt(db, user, { invoiceId: r.invoiceId, amount: rev.amount, parts: rev.parts, issueDate: rev.issueDate, addressee, honorific: rev.honorific, purpose, note, via: `${r.number} の再発行 (${summaryOf}の修正)`, replacesId: r.id });
    if (made.error || !made.receipt) return { error: made.error ?? "領収書を発行し直せませんでした。" };
    target = made.receipt;
    mode = "reissue";
  }
  let payments: ReviseResult["payments"];
  if (fix) {
    const voided = links.reduce((a, p) => a + p.amount, 0);
    const postedLines = links.flatMap((p) => db.cashEntries.filter((c) => c.source === "payment" && c.sourceId === p.id));
    // 繰越 (帳簿の起点) より前に記帳した現金は、打ち消しも記録し直しも元の日付 (帳簿の外) にする (voidPayment と同じ)
    const posted = postedLines.some((c) => inBook(c, bookStartOf(db.cashEntries, c.storeId)));
    const date = links.map((p) => p.date).sort()[0] ?? opts.today;
    const held = links.find((p) => p.method === "cash" && p.heldBy && !p.depositedAt)?.heldBy;
    const voucher = links.find((p) => p.method === "voucher")?.voucher;
    for (const p of links) {
      const v = voidPayment(db, user.id, p.id, `領収書 ${r.number} の内訳の修正`, opts.today);
      if (v.error) return { error: v.error };
    }
    // 現金は現金出納帳に記帳したときに入金が確定する (お客様のご要望 2026-12-02「■2」)。まだ記帳していない現金 (入金予定) は記録し直さず、
    // 入金予定のまま新しい内訳の額になる。記帳済みの現金 (links に現金の入金がある) は、打ち消して新しい額で記帳し直す
    // 商品券も同じ (2026-12-03): 記録済みの商品券があるときだけ記録し直す。まだなら入金予定のまま (現金出納帳で記帳する)
    const cashBooked = links.some((p) => p.method === "cash");
    const voucherBooked = links.some((p) => p.method === "voucher");
    const later = (parts: Receipt["parts"]) => parts.filter((p) => (p.method === "cash" && !cashBooked) || (p.method === "voucher" && !voucherBooked)).reduce((a, p) => a + p.amount, 0);
    // 記録し直す額 = 新しい領収金額 − 現金出納帳で記帳する分 − 前の領収書のうち入金に記録していなかった分 (請求の残りまで)
    let left = Math.max(0, Math.min(rev.amount - later(rev.parts) - Math.max(0, oldAmount - later(oldParts) - voided), inv.total - inv.paidAmount));
    let recorded = 0;
    let count = 0;
    for (const part of rev.parts) {
      const method = RECEIPT_TO_PAYMENT[part.method];
      if ((method === "cash" && !cashBooked) || (method === "voucher" && !voucherBooked)) continue;
      const amount = Math.min(part.amount, left);
      if (amount <= 0) continue;
      const e = applyPayment(db, user.id, inv, {
        date: method === "cash" && posted && !held ? opts.today : date,
        amount,
        method,
        memo: `領収書 ${target.number} (${partLabel(part)})`,
        voucher: method === "voucher" ? voucher : undefined,
        heldBy: method === "cash" ? held : undefined,
      });
      if (e) return { error: e };
      left -= amount;
      recorded += amount;
      count++;
    }
    payments = { voided, recorded, count };
  }
  return { receipt: target, mode, previous: mode === "reissue" ? r.number : undefined, changes, payments, paymentsLeft: !fix && links.length ? links.reduce((a, p) => a + p.amount, 0) : undefined };
}
