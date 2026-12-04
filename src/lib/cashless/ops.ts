import "server-only";
import type { Database, Payment } from "@/lib/db/types";
import { addAudit } from "@/lib/db/store";
import { applyPayment, settlePayments, unsettleBatch } from "@/lib/payments";
import { addEvidence, linkEvidence, type EvidenceFile } from "@/lib/evidence/evidence";
import { cashlessMatch, payoutLines, payoutSettled } from "./match";
import { addSlip, cashlessPayouts, cashlessTxns, effectiveAmounts, PROVIDER_LABEL, touchPayout, touchTxn, type CashlessPayout, type CashlessTxn } from "./model";

/**
 * PayPay・カードの取引の書き込み (mutate の中で呼ぶ。問題があれば理由の文を返し、何も書かない)
 * - ひも付け (取引 ↔ 入金の記録)・取引から入金を記録 (applyPayment)・自動のひも付け
 * - 入金 (振込) の消込 (settlePayments = 未収入金の消込と手数料の記録) と取消し (unsettleBatch)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

export const txnLabel = (t: Pick<CashlessTxn, "provider" | "date" | "time" | "amount" | "txnNo" | "storeName">) =>
  `${PROVIDER_LABEL[t.provider]} ${t.date}${t.time ? ` ${t.time}` : ""} ${yen(t.amount)}${t.storeName ? ` (${t.storeName})` : ""}`;

export function findTxn(db: Pick<Database, "settings">, id: string): CashlessTxn | undefined {
  return cashlessTxns(db).find((t) => t.id === id);
}
export function findPayout(db: Pick<Database, "settings">, id: string): CashlessPayout | undefined {
  return cashlessPayouts(db).find((p) => p.id === id);
}

/** 取引の証憑 (明細・メール・控え) に入金の記録と請求書を結び付ける (証憑から入金をたどれるように) */
function linkTxnEvidence(db: Database, t: CashlessTxn, p: Payment, userId: string, now: string) {
  const inv = db.invoices.find((i) => i.id === p.invoiceId);
  for (const id of t.evidenceIds) {
    linkEvidence(db, id, { type: "payment", id: p.id, ...(inv ? { label: inv.number } : {}) }, userId, now);
    if (inv) linkEvidence(db, id, { type: "invoice", id: inv.id, label: inv.number }, userId, now);
  }
}

/** 取引と入金の記録をひも付ける */
export function linkTxnPayment(db: Database, userId: string, txnId: string, paymentId: string, by: NonNullable<CashlessTxn["linkedBy"]>, now: string): string | undefined {
  const all = cashlessTxns(db);
  const t = all.find((x) => x.id === txnId);
  if (!t) return "取引が見つかりません。";
  if (t.kind !== "sale") return "返金・取消の取引は入金の記録とひも付けません (元の取引から差し引きます)。";
  const p = db.payments.find((x) => x.id === paymentId);
  if (!p) return "入金の記録が見つかりません。";
  if (p.method !== t.method) return `入金の記録の支払方法 (${p.method === "card" ? "カード" : p.method === "paypay" ? "電子決済" : "カード・電子決済以外"}) が取引と違います。請求書の入金履歴で支払方法を直してください。`;
  const other = all.find((x) => x.id !== t.id && x.paymentId === p.id && x.kind === "sale" && !x.ignored);
  if (other) return `この入金の記録は、ほかの取引 (${txnLabel(other)}) とひも付いています。`;
  t.paymentId = p.id;
  t.linkedBy = by;
  t.linkedAt = now;
  touchTxn(db, t, userId, now);
  linkTxnEvidence(db, t, p, userId, now);
  return undefined;
}

export function unlinkTxn(db: Database, userId: string, txnId: string, now: string): { txn?: CashlessTxn; error?: string } {
  const t = findTxn(db, txnId);
  if (!t) return { error: "取引が見つかりません。" };
  if (!t.paymentId) return { error: "この取引はまだ入金の記録とひも付いていません。" };
  const p = db.payments.find((x) => x.id === t.paymentId);
  if (p?.settleId && t.payoutId) return { error: "銀行への入金を消し込んだ取引です。先に「入金 (振込) と手数料」のタブで消込を取り消してください。" };
  delete t.paymentId;
  delete t.linkedBy;
  delete t.linkedAt;
  touchTxn(db, t, userId, now);
  return { txn: t };
}

/** 取引から入金を記録する (請求書の「入金を登録」と同じ applyPayment。日付 = 決済の日・額 = 返金を差し引いた額)。作った入金の記録を返す */
export function recordTxnPayment(db: Database, userId: string, txnId: string, invoiceId: string, now: string): { payment?: Payment; error?: string } {
  const all = cashlessTxns(db);
  const t = all.find((x) => x.id === txnId);
  if (!t) return { error: "取引が見つかりません。" };
  if (t.kind !== "sale" || t.ignored) return { error: "この取引からは入金を記録できません。" };
  if (t.paymentId && db.payments.some((p) => p.id === t.paymentId)) return { error: "この取引はすでに入金の記録とひも付いています。" };
  const amount = effectiveAmounts(all).get(t.id) ?? t.amount;
  if (amount <= 0) return { error: "全額を返金・取消した取引です。入金の記録は要りません。" };
  const inv = db.invoices.find((i) => i.id === invoiceId);
  if (!inv) return { error: "請求書が見つかりません。" };
  const memo = [`${PROVIDER_LABEL[t.provider]}の決済`, t.time ? `${t.date} ${t.time}` : t.date, t.txnNo ? `取引番号 ${t.txnNo}` : "", t.approvalNo ? `承認番号 ${t.approvalNo}` : "", t.cardLast4 ? `カード下4桁 ${t.cardLast4}` : ""].filter(Boolean).join(" · ");
  const before = db.payments.length;
  const err = applyPayment(db, userId, inv, { date: t.date, amount, method: t.method, memo: memo.slice(0, 200) });
  if (err) return { error: `${inv.number}: ${err}` };
  const p = db.payments.length > before ? db.payments[db.payments.length - 1] : undefined;
  if (!p) return { error: "入金を記録できませんでした。" };
  const e = linkTxnPayment(db, userId, t.id, p.id, "record", now);
  if (e) return { error: e };
  addAudit(db, { userId, action: "create", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `${txnLabel({ ...t, amount })} の決済を入金として記録 (${t.method === "card" ? "カード" : "電子決済"} · 決済会社からの入金待ち)`, storeId: inv.storeId });
  return { payment: p };
}

/** 照合して、相手が 1 つに決まる取引を自動でひも付ける。ひも付けた件数 */
export function applyAutoLinks(db: Database, userId: string, now: string): number {
  const r = cashlessMatch(db);
  let n = 0;
  for (const l of r.autoLinks) if (!linkTxnPayment(db, userId, l.txnId, l.paymentId, l.slip ? "slip" : "auto", now)) n += 1;
  return n;
}

export function ignoreTxn(db: Database, userId: string, txnId: string, reason: string, now: string): string | undefined {
  const t = findTxn(db, txnId);
  if (!t) return "取引が見つかりません。";
  if (!reason.trim()) return "対応不要にする理由を入れてください。";
  if (t.paymentId && db.payments.some((p) => p.id === t.paymentId)) return "入金の記録とひも付いた取引です。先にひも付けを外してください。";
  t.ignored = { by: userId, at: now, reason: reason.trim().slice(0, 200) };
  touchTxn(db, t, userId, now);
  return undefined;
}

export function restoreTxn(db: Database, userId: string, txnId: string, now: string): string | undefined {
  const t = findTxn(db, txnId);
  if (!t) return "取引が見つかりません。";
  delete t.ignored;
  touchTxn(db, t, userId, now);
  return undefined;
}

/**
 * 入金 (振込) を消し込む: 選んだ取引の入金の記録を、振込の日・実際の振込金額で settlePayments (対象額 − 振込金額 = 手数料として 1 回の振込の記録に残る。
 * 会計データは振込 1 回ごとに 普通預金・支払手数料 / 未収入金)
 */
export function settlePayout(db: Database, userId: string, payoutId: string, txnIds: string[], now: string): { count?: number; amount?: number; fee?: number; error?: string } {
  const payout = findPayout(db, payoutId);
  if (!payout) return { error: "入金 (振込) の記録が見つかりません。" };
  if (payoutSettled(db, payout)) return { error: "この入金はもう消し込んであります。" };
  const want = new Set(txnIds);
  const lines = payoutLines(db, payout).filter((l) => want.has(l.txn.id));
  if (!lines.length) return { error: "この入金にまとめる取引を選んでください (入金の記録とひも付いた、決済会社からの入金待ちの取引)。" };
  const res = settlePayments(db, userId, lines.map((l) => l.payment.id), payout.date, payout.deposit, `${PROVIDER_LABEL[payout.provider]}からの入金 ${payout.date}`);
  if (res.error) return { error: res.error };
  const batchId = db.payments.find((p) => p.id === lines[0].payment.id)?.settleId;
  payout.settleId = batchId;
  payout.settledAt = now;
  delete payout.needsCheck;
  touchPayout(db, payout, userId, now);
  for (const l of lines) {
    l.txn.payoutId = payout.id;
    touchTxn(db, l.txn, userId, now);
  }
  if (batchId) for (const id of payout.evidenceIds) linkEvidence(db, id, { type: "settlement", id: batchId, label: `${PROVIDER_LABEL[payout.provider]} ${payout.date}` }, userId, now);
  return { count: res.count, amount: res.amount, fee: res.fee };
}

/** 消込の取消し (入金待ちに戻す) */
export function cancelPayoutSettle(db: Database, userId: string, payoutId: string, reason: string, now: string): { count?: number; error?: string } {
  const payout = findPayout(db, payoutId);
  if (!payout) return { error: "入金 (振込) の記録が見つかりません。" };
  if (!reason.trim()) return { error: "取り消す理由を入れてください。" };
  let count = 0;
  if (payout.settleId && payoutSettled(db, payout)) {
    const r = unsettleBatch(db, userId, payout.settleId, reason.trim());
    if (r.error) return { error: r.error };
    count = r.count;
  }
  delete payout.settleId;
  delete payout.settledAt;
  touchPayout(db, payout, userId, now);
  for (const t of cashlessTxns(db)) {
    if (t.payoutId !== payout.id) continue;
    delete t.payoutId;
    touchTxn(db, t, userId, now);
  }
  return { count };
}

export interface SlipInput {
  invoiceId: string;
  date: string;
  time?: string;
  amount: number;
  approvalNo?: string;
  cardLast4?: string;
  brand?: string;
  terminal?: string;
  merchant?: string;
  /** 取消・返品の控え (入金は記録せず、控えを証憑として残すだけ) */
  cancel?: boolean;
  evidence: { id: string; month: string; files: EvidenceFile[] };
}

/**
 * カードの加盟店控えから入金を記録する: applyPayment (カード・決済会社からの入金待ち) → 控えの写真を証憑 (card_slip) に → 控えの記録 (承認番号・下 4 桁。
 * あとで取り込むカードの明細の取引と、承認番号・下 4 桁・金額・日付でひも付く)。取消の控えは証憑だけ
 */
export function recordCardSlip(db: Database, userId: string, s: SlipInput, now: string): { payment?: Payment; evidenceId?: string; error?: string } {
  const inv = db.invoices.find((i) => i.id === s.invoiceId);
  if (!inv) return { error: "請求書が見つかりません。" };
  const detail = [s.brand, s.cardLast4 ? `下4桁 ${s.cardLast4}` : "", s.approvalNo ? `承認番号 ${s.approvalNo}` : ""].filter(Boolean).join(" · ");
  let payment: Payment | undefined;
  if (!s.cancel) {
    const before = db.payments.length;
    const err = applyPayment(db, userId, inv, { date: s.date, amount: s.amount, method: "card", memo: `カード (加盟店控え)${detail ? ` ${detail}` : ""}`.slice(0, 200) });
    if (err) return { error: `${inv.number}: ${err}` };
    payment = db.payments.length > before ? db.payments[db.payments.length - 1] : undefined;
    if (!payment) return { error: "入金を記録できませんでした。" };
  }
  const ev = addEvidence(
    db,
    {
      id: s.evidence.id,
      month: s.evidence.month,
      kind: "card_slip",
      title: `カードの加盟店控え${s.cancel ? " (取消)" : ""} ${inv.number}${detail ? ` ${detail}` : ""}`.slice(0, 200),
      date: s.date,
      amount: s.cancel ? -s.amount : s.amount,
      ...(s.merchant || s.brand ? { counterparty: s.merchant || s.brand } : {}),
      source: "photo",
      receivedAt: now,
      storeId: inv.storeId,
      files: s.evidence.files,
      refs: [{ type: "invoice", id: inv.id, label: inv.number }, ...(payment ? [{ type: "payment", id: payment.id, label: inv.number }] : [])],
      ...(s.cancel ? { note: "取消・返品の控え (入金は記録していません)" } : {}),
    },
    userId,
    now,
  );
  if (payment) {
    addSlip(db, { id: `cs_${payment.id}`, paymentId: payment.id, invoiceId: inv.id, storeId: inv.storeId, date: s.date, ...(s.time ? { time: s.time } : {}), amount: s.amount, ...(s.approvalNo ? { approvalNo: s.approvalNo } : {}), ...(s.cardLast4 ? { cardLast4: s.cardLast4 } : {}), ...(s.brand ? { brand: s.brand } : {}), ...(s.terminal ? { terminal: s.terminal } : {}), evidenceId: ev.doc.id, by: userId, at: now }, userId, now);
    addAudit(db, { userId, action: "create", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `カードの加盟店控えから入金を記録 (¥${s.amount.toLocaleString("ja-JP")} / ${s.date}${detail ? ` · ${detail}` : ""} · 決済会社からの入金待ち)`, storeId: inv.storeId });
  } else addAudit(db, { userId, action: "create", entity: "evidence", entityId: ev.doc.id, entityLabel: inv.number, summary: `カードの取消の控えを保存 (¥${s.amount.toLocaleString("ja-JP")} / ${s.date}${detail ? ` · ${detail}` : ""})`, storeId: inv.storeId });
  applyAutoLinks(db, userId, now);
  return { payment, evidenceId: ev.doc.id };
}
