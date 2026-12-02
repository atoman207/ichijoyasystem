import "server-only";
import type { Database } from "@/lib/db/types";
import { addAudit, nowIso } from "@/lib/db/store";
import { applyPayment, voidPayment } from "@/lib/payments";
import { awaitsDeposit } from "@/lib/payment-status";
import { activeReceipts, partLabel } from "@/lib/receipts";

/**
 * 「全額を現金」で記録した入金を、現金 + その場で販売した自社の商品券 に直す (お客様のご依頼 2026-12-02: 西店の商品券の案件)。
 * ------------------------------------------------------------
 * 起きていたこと: 領収書・入金は「現金 158,400 円」1 件 (以前の「現場で受領・店舗の確認待ち」) のまま、現金出納帳には手で
 * 「売掛金回収 98,400 円」と「その他の入金 50,000 円 (商品券 6 万)」の 2 行を記帳していた (請求書とつながっていない)。
 * 直し方 (画面の操作と同じ処理だけを使う。行は増やさない・番号は変えない):
 * 1. 現金の入金 (まだ現金出納帳に入っていないもの) を取り消す
 * 2. 手で記帳した現金の行を、その請求書の現金の入金にする (adoptCashId)
 * 3. 商品券の入金 (自社・額面・販売した額・その場で販売・プレミアム分) を登録し、手で記帳した販売の行を「商品券」の行にする (adoptSaleCashId)
 * 4. 領収書の内訳 (社内の記録) を 現金 + 商品券 にする。領収金額・宛名・番号は変えない
 * 確かめ (plan) で 1 つでも合わなければ何も書かない
 */
export interface VoucherFixInput {
  /** 請求書の番号 (INV-…) */
  invoice: string;
  /** 現金の行の番号 (CASH-…。手で記帳した売掛金回収) */
  cashLine: string;
  /** 商品券の販売の現金の行の番号 (CASH-…。手で記帳) */
  saleLine: string;
  /** 商品券の額面 */
  face: number;
  /** プレミアム分 (額面 − 販売した額) を後日の銀行入金 (未収入金) として待つ */
  premiumWait: boolean;
}

export interface VoucherFixPlan {
  ok: boolean;
  problems: string[];
  steps: string[];
}

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

function resolve(db: Database, input: VoucherFixInput) {
  const problems: string[] = [];
  const inv = db.invoices.find((i) => i.number === input.invoice);
  const cash = db.cashEntries.find((c) => c.number === input.cashLine);
  const sale = db.cashEntries.find((c) => c.number === input.saleLine);
  if (!inv) problems.push(`請求書 ${input.invoice} が見つかりません。`);
  if (!cash) problems.push(`現金出納帳の行 ${input.cashLine} が見つかりません。`);
  if (!sale) problems.push(`現金出納帳の行 ${input.saleLine} が見つかりません。`);
  if (!inv || !cash || !sale) return { problems };
  for (const c of [cash, sale]) {
    if (c.source !== "manual" || c.direction !== "in") problems.push(`${c.number} は手で記帳した入金の行ではありません (すでに直した可能性があります)。`);
    if (c.storeId !== inv.storeId) problems.push(`${c.number} は請求書の店舗の行ではありません。`);
  }
  if (!Number.isInteger(input.face) || input.face <= 0) problems.push("商品券の額面を正しく入れてください。");
  if (sale.amount > input.face) problems.push("販売した額 (記帳の金額) が額面より大きくなっています。");
  if (cash.amount + input.face !== inv.total) problems.push(`現金 ${yen(cash.amount)} + 商品券 ${yen(input.face)} が請求の金額 ${yen(inv.total)} と合いません。`);
  const pays = db.payments.filter((p) => p.invoiceId === inv.id);
  const old = pays.length === 1 ? pays[0] : undefined;
  if (!old || old.method !== "cash" || old.amount !== inv.total) problems.push("入金の記録が「全額を現金で 1 件」ではありません (すでに直した可能性があります)。");
  else if (!awaitsDeposit(old) || db.cashEntries.some((c) => c.sourceId === old.id)) problems.push("現金の入金がすでに現金出納帳に記帳されています (現金出納帳の「訂正」で取り消してください)。");
  const receipts = activeReceipts(db, inv.id);
  const receipt = receipts.length === 1 ? receipts[0] : undefined;
  if (receipts.length > 1) problems.push("有効な領収書が 2 枚以上あります。");
  if (receipt && receipt.amount !== inv.total) problems.push("領収書の金額が請求の金額と違います。");
  return { problems, inv, cash, sale, old, receipt };
}

export function planVoucherFix(db: Database, input: VoucherFixInput): VoucherFixPlan {
  const r = resolve(db, input);
  if (r.problems.length || !r.inv || !r.cash || !r.sale || !r.old) return { ok: false, problems: r.problems, steps: [] };
  const premium = input.face - r.sale.amount;
  return {
    ok: true,
    problems: [],
    steps: [
      `${r.inv.number}: 入金「現金 ${yen(r.old.amount)}」(店舗の確認待ち) を取り消す`,
      `${r.cash.number} (${yen(r.cash.amount)}・${r.cash.account}) を ${r.inv.number} の現金の入金にする`,
      `商品券の入金 ${yen(input.face)} (自社・販売した額 ${yen(r.sale.amount)}・その場で販売${premium > 0 ? `・プレミアム分 ${yen(premium)} は${input.premiumWait ? "後日の入金待ち (未収入金)" : "入金待ちにしない"}` : ""}) を登録し、${r.sale.number} (${r.sale.account}) を科目「商品券」の行にする`,
      ...(r.receipt ? [`領収書 ${r.receipt.number} の内訳を「現金 ${yen(r.cash.amount)}・商品券 ${yen(input.face)}」にする (領収金額・宛名・番号はそのまま)`] : []),
    ],
  };
}

/** mutate の中で呼ぶ。合わなければ例外 (mutate が全体を元に戻す) */
export function applyVoucherFix(db: Database, userId: string, input: VoucherFixInput, today: string): VoucherFixPlan {
  const plan = planVoucherFix(db, input);
  const r = resolve(db, input);
  if (!plan.ok || !r.inv || !r.cash || !r.sale || !r.old) return plan;
  const { inv, cash, sale, old, receipt } = r;
  const reason = "支払方法の訂正 (現金 + 商品券)";
  const memo = (label: string) => (receipt ? `領収書 ${receipt.number} (${label})` : reason);
  const v = voidPayment(db, userId, old.id, reason, today);
  if (v.error) throw new Error(v.error);
  const e1 = applyPayment(db, userId, inv, { date: cash.date, amount: cash.amount, method: "cash", memo: memo("現金"), adoptCashId: cash.id });
  if (e1) throw new Error(e1);
  const e2 = applyPayment(db, userId, inv, { date: sale.date, amount: input.face, method: "voucher", memo: memo("商品券"), voucher: { kind: "own", bookAmount: sale.amount, soldCash: true, premiumWait: input.premiumWait }, adoptSaleCashId: sale.id });
  if (e2) throw new Error(e2);
  if (receipt) {
    const before = receipt.parts.map((p) => `${partLabel(p)} ${yen(p.amount)}`).join("・");
    receipt.parts = [
      { method: "cash", amount: cash.amount },
      { method: "voucher", amount: input.face },
    ];
    receipt.updatedAt = nowIso();
    const after = receipt.parts.map((p) => `${partLabel(p)} ${yen(p.amount)}`).join("・");
    addAudit(db, { userId, action: "update", entity: "receipt", entityId: receipt.id, entityLabel: receipt.number, summary: `領収書の内訳を訂正 (${reason}。領収金額・宛名・番号はそのまま)`, storeId: receipt.storeId, changes: [{ field: "お支払の内訳", before, after }] });
  }
  if (inv.paidAmount !== inv.total) throw new Error("訂正のあとの入金額が請求の金額と合いません。");
  return plan;
}
