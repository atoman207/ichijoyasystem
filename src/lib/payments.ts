import "server-only";
import type { Database, Invoice, Payment, PaymentMethod, PaymentVoucher } from "@/lib/db/types";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { bookStartOf, inBook, postCash } from "@/lib/cashbook";
import { allocatePaid, invoiceOrderIds, isBatchInvoice, settleInvoiceOrders } from "@/lib/billing";
import { awaitsDeposit, awaitsSettlement } from "@/lib/payment-status";
import { expectedCashOf } from "@/lib/cash-expected";

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

/**
 * 入金の記録 (請求書の画面の「入金を登録」と、領収書の内訳からの入金の記録で共通。mutate の中で呼ぶ)。
 * 現金は店舗の現金出納帳に記帳し、入金予定を消し、請求書・案件の状態を進める。問題があれば理由の文を返す (書かない)
 * 現金の入金 = 現金出納帳への記帳 (お客様のご要望 2026-12-02「■2」)。現金払いの予定・領収書の発行だけでは入金にしない (src/lib/cash-expected.ts)
 * - heldBy (以前の「現場で受け取った現金」。2026-12-02 から画面では使わない。残っている記録の確認 depositCash のために読む)
 * - voucher (商品券): 自社の商品券は会計上の金額 (販売した額)、自治体などの商品券は換金待ち (お客様のご要望 2026-11-29「■1」「■3」)
 */
export function applyPayment(
  db: Database,
  userId: string,
  inv: Invoice,
  p: { date: string; amount: number; method: PaymentMethod; memo?: string; voucher?: PaymentVoucher; heldBy?: string },
): string | undefined {
  if (inv.status === "void") return "無効化された請求書には入金できません。";
  const { amount, method, date } = p;
  if (!(amount > 0)) return "入金額を入力してください。";
  const remaining = inv.total - inv.paidAmount;
  if (amount > remaining) return `入金額が残高 (${yen(remaining)}) を超えています。`;
  if (method === "voucher" && p.voucher?.kind === "own" && p.voucher.bookAmount !== undefined && (!(p.voucher.bookAmount >= 0) || p.voucher.bookAmount > amount)) return "自社の商品券の会計上の金額 (販売した額) は、0 円から額面までで入れてください。";
  const now = nowIso();
  const paymentId = newId("pay");
  const held = method === "cash" && p.heldBy ? p.heldBy : undefined;
  const voucher = method === "voucher" ? { kind: p.voucher?.kind === "own" ? ("own" as const) : ("external" as const), ...(p.voucher?.kind === "own" && p.voucher.bookAmount !== undefined ? { bookAmount: Math.round(p.voucher.bookAmount) } : {}), ...(p.voucher?.issuer?.trim() ? { issuer: p.voucher.issuer.trim().slice(0, 60) } : {}) } : undefined;
  db.payments.push({ id: paymentId, invoiceId: inv.id, date, amount, method, memo: p.memo, ...(voucher ? { voucher } : {}), ...(held ? { heldBy: held } : {}), recordedBy: userId, createdAt: now });
  // 現金の入金は店舗の現金出納帳に記帳する (現場で受け取った現金は、店舗で確認したときに記帳する)
  if (method === "cash" && !held) {
    const name = db.customers.find((c) => c.id === inv.customerId)?.name;
    postCash(db, { storeId: inv.storeId, date, direction: "in", amount, account: "売掛金回収 (現金入金)", counterparty: name, description: `${inv.number} の入金`, source: "payment", sourceId: paymentId, userId });
  }
  // 入金予定: 全額の入金・予定額を満たす入金で消す。予定額の一部の入金は予定額を減らす (予定額なし = 残高の全額の予定は、一部の入金では残す)
  if (inv.expectedDate) {
    const clearPlan = amount >= remaining || (inv.expectedAmount !== undefined && amount >= inv.expectedAmount);
    if (clearPlan) {
      inv.expectedDate = undefined;
      inv.expectedAmount = undefined;
      inv.expectedNote = undefined;
    } else if (inv.expectedAmount !== undefined) inv.expectedAmount -= amount;
  }
  inv.paidAmount += amount;
  inv.status = inv.paidAmount >= inv.total ? "paid" : "partially_paid";
  inv.updatedAt = now;
  // 受注の状態: 入金を割り当てた額 (まとめ請求は売上計上日の古い順) が受注の金額に届いた案件を入金済みに
  settleInvoiceOrders(db, inv, now);
  const what = method === "voucher" ? `商品券${voucher?.kind === "own" ? ` (自社${voucher.bookAmount !== undefined ? `・会計上 ${yen(voucher.bookAmount)}` : ""})` : " (換金待ち)"}` : PAYMENT_METHOD_LABEL[method];
  addAudit(db, { userId, action: "create", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `入金を登録 (${yen(amount)} / ${what}${held ? ` / 現場で受領・${db.users.find((u) => u.id === held)?.name ?? ""}さんが預かり中` : ""})${inv.status === "paid" ? " → 入金完了" : ""}${p.memo ? ` · ${p.memo}` : ""}`, storeId: inv.storeId });
  return undefined;
}

/**
 * 現場で受け取った現金を店舗で確認する (持ち帰った現金を数えて確かめたとき)。ここで現金出納帳に記帳する (1 件の入金につき 1 行。二重に記帳しない)。
 * 記帳の日 = 確認した日 (店舗の手元の現金が増えた日)。問題があれば理由の文を返す
 */
export function depositCash(db: Database, userId: string, paymentIds: string[], date: string): { count: number; amount: number; error?: string } {
  let count = 0;
  let amount = 0;
  const now = nowIso();
  for (const id of paymentIds) {
    const p = db.payments.find((x) => x.id === id);
    if (!p || !awaitsDeposit(p)) continue;
    const inv = db.invoices.find((i) => i.id === p.invoiceId);
    if (!inv) continue;
    const name = db.customers.find((c) => c.id === inv.customerId)?.name;
    const holder = db.users.find((u) => u.id === p.heldBy)?.name ?? "";
    postCash(db, { storeId: inv.storeId, date, direction: "in", amount: p.amount, account: "売掛金回収 (現金入金)", counterparty: name, description: `${inv.number} の入金 (現場で受領 ${p.date}・${holder}さん)`, source: "payment", sourceId: p.id, userId });
    p.depositedAt = now;
    p.depositedBy = userId;
    addAudit(db, { userId, action: "update", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `現場で受け取った現金を店舗で確認し、現金出納帳に記帳 (${yen(p.amount)} / ${holder}さん → 店舗)`, storeId: inv.storeId });
    count += 1;
    amount += p.amount;
  }
  return count ? { count, amount } : { count, amount, error: "確認する現金 (現場で受け取り、まだ店舗で確認していない現金) が見つかりません。" };
}

/**
 * 現金の入金予定を現金出納帳に記帳して、入金を確定する (お客様のご要望 2026-12-02「■2」: 現金出納帳への記帳をもって入金確定・売掛金の消込)。
 * 請求書ごとに 受け取った額 (予定と違ってもよい。請求の残りまで) を、入金の記録 + 現金出納帳の行 (1 件 1 行) にする。
 * 領収書を発行済みの現金は memo に領収書の番号を残す (領収書の修正で入金も直せるように = receiptLinkedPayments)。
 * どれか 1 件でも記帳できなければ理由を返す (呼ぶ側で全体を取りやめる)
 */
export function postExpectedCash(db: Database, userId: string, items: { invoiceId: string; amount: number }[], date: string): { count: number; amount: number; paid: number; error?: string } {
  let count = 0;
  let amount = 0;
  let paid = 0;
  for (const it of items) {
    const inv = db.invoices.find((i) => i.id === it.invoiceId);
    if (!inv) return { count, amount, paid, error: "請求書が見つかりません (画面を開き直してください)。" };
    if (!Number.isInteger(it.amount) || it.amount <= 0) return { count, amount, paid, error: `${inv.number} の受け取った金額を 1 円以上で入れてください。` };
    const exp = expectedCashOf(db, inv);
    const receipt = exp?.basis === "receipt" ? exp.receipts[exp.receipts.length - 1] : undefined;
    const err = applyPayment(db, userId, inv, { date, amount: it.amount, method: "cash", memo: receipt ? `領収書 ${receipt.number} (現金)` : "現金出納帳で記帳" });
    if (err) return { count, amount, paid, error: `${inv.number}: ${err}` };
    count += 1;
    amount += it.amount;
    if (inv.status === "paid") paid += 1;
  }
  return count ? { count, amount, paid } : { count, amount, paid, error: "記帳する現金を選んでください。" };
}

/**
 * 決済会社からの入金・商品券の換金をまとめて消し込む (お客様のご要望 2026-11-29: 複数案件分がまとめて入金される。手数料は通帳でまとめて仕訳するので案件には付けない)。
 * deposit = 通帳に入った額 (任意)。選んだ入金の合計との差 = 手数料などとしてメモに残す
 */
export function settlePayments(db: Database, userId: string, paymentIds: string[], settledOn: string, deposit?: number): { count: number; amount: number; note: string; error?: string } {
  const picked = paymentIds.map((id) => db.payments.find((x) => x.id === id)).filter((p): p is Payment => Boolean(p && awaitsSettlement(p)));
  if (!picked.length) return { count: 0, amount: 0, note: "", error: "消し込む入金 (決済会社からの入金待ち・換金待ち) を選んでください。" };
  const amount = picked.reduce((a, p) => a + p.amount, 0);
  const fee = deposit !== undefined && deposit >= 0 ? amount - deposit : undefined;
  const note = `${settledOn} に ${picked.length} 件 ${yen(amount)} をまとめて消込${deposit !== undefined ? ` (通帳の入金 ${yen(deposit)}${fee ? `・差額 ${yen(fee)} は手数料など (通帳でまとめて仕訳)` : ""})` : ""}`;
  for (const p of picked) {
    p.settledOn = settledOn;
    p.settleNote = note.slice(0, 300);
    const inv = db.invoices.find((i) => i.id === p.invoiceId);
    if (inv) addAudit(db, { userId, action: "update", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `${PAYMENT_METHOD_LABEL[p.method]} の入金を確認 (${yen(p.amount)} / ${settledOn} · まとめて消込 ${picked.length} 件)`, storeId: inv.storeId });
  }
  return { count: picked.length, amount, note };
}

/**
 * 入金の取消し (お客様のご要望 2026-11-29「■3 入金登録の訂正」: 内訳・金額・方法の誤り)。訂正は「取り消して正しい内容で登録し直す」。
 * - 入金の記録は消し、変更履歴に取り消した内容 (deletedRecord) と理由を残す
 * - 現金出納帳に記帳した現金は、消さずに逆の行 (出金「入金の取消し」) で打ち消す (締めた日の残高を変えない)
 * - 請求書の入金額・状態と、入金済みにした案件の状態を戻す。領収書はそのまま (入金の記録との違いは領収書の欄で知らせる)
 */
export function voidPayment(db: Database, userId: string, paymentId: string, reason: string, date: string): { payment?: Payment; invoice?: Invoice; error?: string } {
  const idx = db.payments.findIndex((x) => x.id === paymentId);
  const p = idx >= 0 ? db.payments[idx] : undefined;
  if (!p) return { error: "入金の記録が見つかりません (すでに取り消された可能性があります)。" };
  const inv = db.invoices.find((i) => i.id === p.invoiceId);
  if (!inv) return { error: "請求書が見つかりません。" };
  const now = nowIso();
  // 現金出納帳: 記帳した行があれば逆の行で打ち消す (同じ入金から 2 回は打ち消さない)
  const posted = db.cashEntries.find((c) => c.source === "payment" && c.sourceId === p.id);
  if (posted && !db.cashEntries.some((c) => c.source === "payment_void" && c.sourceId === p.id)) {
    // 繰越 (帳簿の起点) より前の記帳は繰越の額に入っていて残高に数えない。打ち消しの行も同じ日付にして帳簿の外に置く
    // (今日の日付にすると、元の行は数えずに打ち消しだけを数え、残高が足りなくなっていた)
    const voidOn = inBook(posted, bookStartOf(db.cashEntries, posted.storeId)) ? date : posted.date;
    postCash(db, { storeId: posted.storeId, date: voidOn, direction: "out", amount: posted.amount, account: "入金の取消し", counterparty: posted.counterparty, description: `${inv.number} の入金 (${posted.date} 記帳) を取消し: ${reason}`.slice(0, 200), source: "payment_void", sourceId: p.id, userId });
  }
  db.payments.splice(idx, 1);
  inv.paidAmount = Math.max(0, inv.paidAmount - p.amount);
  inv.status = inv.paidAmount >= inv.total ? "paid" : inv.paidAmount > 0 ? "partially_paid" : inv.dueDate && inv.dueDate < date ? "overdue" : "issued";
  inv.updatedAt = now;
  // 入金済みにした案件を戻す (入金を割り当てた額が受注の金額に届かなくなった案件)
  const alloc = allocatePaid(inv, inv.paidAmount);
  const ids = new Set(invoiceOrderIds(inv));
  for (const o of db.orders) {
    if (!ids.has(o.id) || o.status !== "paid") continue;
    const full = isBatchInvoice(inv) ? (alloc.get(o.id) ?? 0) >= o.total : inv.status === "paid";
    if (full) continue;
    o.status = "invoiced";
    o.updatedAt = now;
  }
  addAudit(db, {
    userId,
    action: "delete",
    entity: "payment",
    entityId: inv.id,
    entityLabel: inv.number,
    summary: `入金を取消し (${yen(p.amount)} / ${PAYMENT_METHOD_LABEL[p.method]} / ${p.date}) · 理由: ${reason}${posted ? " · 現金出納帳に打ち消しの行" : ""}`,
    storeId: inv.storeId,
    // 取り消した入金の内容 (顧客の削除と同じ形: field = deletedRecord)
    changes: [
      { field: "入金", before: `${p.date} ${PAYMENT_METHOD_LABEL[p.method]} ${yen(p.amount)}`, after: "取消し" },
      { field: "deletedRecord", before: { ...p }, after: null },
    ],
  });
  return { payment: p, invoice: inv };
}
