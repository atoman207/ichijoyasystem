import "server-only";
import type { Database, PaymentMethod, PaymentVoucher, User } from "@/lib/db/types";
import { isDateKey } from "@/lib/calendar";
import { closedReason } from "@/lib/mgmt/close";
import { bookStartOf } from "@/lib/cashbook";
import { applyPayment, voidPayment } from "@/lib/payments";
import { changeSalesDate, pendingDateChange } from "@/lib/sales-date";
import { findBankLine, touchLine } from "@/lib/bank/lines";

/**
 * お客様に確かめた売上日・入金の訂正 (お客様のご回答 2026-12-04「■2」「■3」)。開発担当が /api/cron/data-fix?task=ledger-corrections で使う。
 * ------------------------------------------------------------
 * - salesDates: 受注の売上日 (売上計上日) を直す。処理は画面の「売上日を保存」と同じ changeSalesDate (変更履歴・経過メモだけ)
 * - payments: 入金を登録する (replace があればその入金を取り消してから登録し直す = 入金の訂正と同じ)。処理は請求書の「入金を登録」と同じ applyPayment
 *   ・現金は現金出納帳を始める前 (繰越の日より前) の入金だけ。帳簿の外の行になり、現金出納帳の残高は変わらない
 *     (繰越のあとの現金は現金出納帳の画面で記帳する = 入金の確定は現金出納帳への記帳)
 *   ・カード・PayPay は決済日の入金 (銀行に入金されるまでは未収入金)
 *   ・同じ日・金額・方法の入金がもうあれば何もしない (何度実行しても同じ)
 *   ・bankLine (銀行の明細の行の ID) があれば、登録した入金をその行に結び付ける (振込。日付・金額が同じで、まだ照合していない行だけ)。
 *     bankRest (+ bankNote) = 同じ振込に入っている請求書のない額 (例: 畳プレミアム商品券の代金。お客様のご回答 2026-12-07)。行の金額 = 入金額 + bankRest
 *   ・商品券 (method = voucher) は voucher (kind own / external・販売した額 bookAmount・プレミアム分は後日入金 premiumWait) で登録する。
 *     その場で現金で販売した商品券 (soldCash = 現金出納帳に記帳する) はここでは扱わない (現金出納帳の画面で)
 * 金額・お客様は変えない。月次確定した月は断る。途中で 1 件でも断られたら、何も書かない。
 */

export interface LedgerCorrectionSpec {
  salesDates?: { order: string; date: string; reason: string }[];
  payments?: { invoice: string; date: string; amount: number; method: PaymentMethod; reason: string; memo?: string; replace?: string; bankLine?: string; bankRest?: number; bankNote?: string; voucher?: PaymentVoucher }[];
}

export interface LedgerCorrectionPlan {
  salesDates: { orderId: string; number: string; from?: string; to: string; reason: string }[];
  payments: { invoiceId: string; number: string; store: string; date: string; amount: number; method: PaymentMethod; memo?: string; replace?: { id: string; date: string; amount: number; method: PaymentMethod }; reason: string; bankLine?: string; bankRest?: number; bankNote?: string; voucher?: PaymentVoucher }[];
  skipped: string[];
  problems: string[];
}

const METHODS: PaymentMethod[] = ["cash", "card", "paypay", "transfer", "voucher"];

export function planLedgerCorrections(db: Database, spec: LedgerCorrectionSpec): LedgerCorrectionPlan {
  const plan: LedgerCorrectionPlan = { salesDates: [], payments: [], skipped: [], problems: [] };
  // 同じ請求書に 2 件以上の入金を登録するとき (商品券 + 振込など) は、前の入金を差し引いた残りで確かめる
  const planned = new Map<string, number>();
  const lines = new Set<string>();
  for (const s of spec.salesDates ?? []) {
    const o = db.orders.find((x) => x.number === s.order);
    if (!o) {
      plan.problems.push(`${s.order}: 受注が見つかりません`);
      continue;
    }
    if (!isDateKey(s.date)) plan.problems.push(`${s.order}: 売上日 ${s.date} が日付ではありません`);
    else if (o.salesDate === s.date) plan.skipped.push(`${s.order}: 売上日はもう ${s.date} です`);
    else if (o.status === "cancelled" || o.deleted) plan.problems.push(`${s.order}: 取消し・削除した受注です`);
    else if (pendingDateChange(db, o.id)) plan.problems.push(`${s.order}: 承認待ちの施工完了日の変更があります`);
    else {
      const closed = [o.salesDate, s.date].map((d) => closedReason(db, d, "売上日の変更")).find(Boolean);
      if (closed) plan.problems.push(`${s.order}: ${closed}`);
      else plan.salesDates.push({ orderId: o.id, number: o.number, from: o.salesDate, to: s.date, reason: s.reason });
    }
  }
  for (const p of spec.payments ?? []) {
    const inv = db.invoices.find((i) => i.number === p.invoice);
    if (!inv) {
      plan.problems.push(`${p.invoice}: 請求書が見つかりません`);
      continue;
    }
    const where = `${p.invoice}`;
    if (!isDateKey(p.date)) {
      plan.problems.push(`${where}: 入金日 ${p.date} が日付ではありません`);
      continue;
    }
    if (!METHODS.includes(p.method)) {
      plan.problems.push(`${where}: 支払方法 ${p.method} はここでは登録しません`);
      continue;
    }
    if (!(Number.isInteger(p.amount) && p.amount > 0)) {
      plan.problems.push(`${where}: 金額を確かめてください`);
      continue;
    }
    if (p.method === "voucher") {
      const v = p.voucher;
      if (!v || (v.kind !== "own" && v.kind !== "external")) {
        plan.problems.push(`${where}: 商品券は voucher (kind own / external) を入れてください`);
        continue;
      }
      if (v.soldCash) {
        plan.problems.push(`${where}: その場で現金で販売した商品券は現金出納帳の画面で記帳してください`);
        continue;
      }
      if (v.kind === "own" && v.premiumWait && !(Number.isInteger(v.bookAmount) && v.bookAmount! > 0 && v.bookAmount! < p.amount)) {
        plan.problems.push(`${where}: プレミアム分は後日入金の商品券は、販売した額 (bookAmount) を額面より少なく入れてください`);
        continue;
      }
    } else if (p.voucher) {
      plan.problems.push(`${where}: voucher は商品券 (method = voucher) のときだけ入れます`);
      continue;
    }
    if (db.payments.some((x) => x.invoiceId === inv.id && x.date === p.date && x.amount === p.amount && x.method === p.method && !x.heldBy)) {
      plan.skipped.push(`${where}: ${p.date} の入金 ${p.amount} 円はもう登録されています`);
      continue;
    }
    if (inv.status === "void") {
      plan.problems.push(`${where}: 無効化された請求書です`);
      continue;
    }
    const old = p.replace ? db.payments.find((x) => x.id === p.replace) : undefined;
    if (p.replace && (!old || old.invoiceId !== inv.id)) {
      plan.problems.push(`${where}: 取り消す入金 ${p.replace} がこの請求書にありません`);
      continue;
    }
    if (old && db.cashEntries.some((c) => c.source === "payment" && c.sourceId === old.id)) {
      // 現金出納帳に記帳済みの入金は、画面の「訂正 (取り消してやり直す)」で直す (打ち消しの行が残る)
      plan.problems.push(`${where}: 取り消す入金は現金出納帳に記帳済みです。現金出納帳の画面で訂正してください`);
      continue;
    }
    const remaining = inv.total - inv.paidAmount + (old?.amount ?? 0) - (planned.get(inv.id) ?? 0);
    if (p.amount > remaining) {
      plan.problems.push(`${where}: 入金額 ${p.amount} 円が残高 ${remaining} 円を超えています`);
      continue;
    }
    if (p.method === "cash") {
      const start = bookStartOf(db.cashEntries, inv.storeId);
      if (!start || p.date >= start) {
        plan.problems.push(`${where}: 現金出納帳を始めたあとの現金 (${start ?? "繰越なし"}) は、現金出納帳の画面で記帳してください`);
        continue;
      }
    }
    const rest = p.bankRest ?? 0;
    if (p.bankRest !== undefined && (!p.bankLine || !(Number.isInteger(rest) && rest > 0) || !p.bankNote?.trim())) {
      plan.problems.push(`${where}: bankRest は銀行の明細の行 (bankLine) と理由 (bankNote) と一緒に、正の整数で入れてください`);
      continue;
    }
    if (p.bankLine) {
      const line = findBankLine(db.settings, p.bankLine);
      const mine = line?.match?.refs.every((r) => r.type === "payment" && r.id === old?.id);
      if (!line || line.dir !== "in" || line.amount !== p.amount + rest || line.date !== p.date || p.method !== "transfer") {
        plan.problems.push(`${where}: 銀行の明細の行 ${p.bankLine} が見つからないか、日付・金額${rest ? ` (入金額 + 請求書のない ${rest} 円)` : ""}・振込が合いません`);
        continue;
      }
      if (lines.has(p.bankLine)) {
        plan.problems.push(`${where}: 銀行の明細の行 ${p.bankLine} を 2 回使っています`);
        continue;
      }
      if (line.match && !mine) {
        plan.problems.push(`${where}: 銀行の明細の行 ${p.bankLine} はもう照合済みです`);
        continue;
      }
    }
    const closed = [p.date, old?.date].map((d) => closedReason(db, d, "入金の訂正")).find(Boolean);
    if (closed) {
      plan.problems.push(`${where}: ${closed}`);
      continue;
    }
    planned.set(inv.id, (planned.get(inv.id) ?? 0) + p.amount);
    if (p.bankLine) lines.add(p.bankLine);
    plan.payments.push({
      invoiceId: inv.id,
      number: inv.number,
      store: inv.storeId,
      date: p.date,
      amount: p.amount,
      method: p.method,
      memo: p.memo,
      replace: old ? { id: old.id, date: old.date, amount: old.amount, method: old.method } : undefined,
      reason: p.reason,
      ...(p.bankLine ? { bankLine: p.bankLine } : {}),
      ...(rest ? { bankRest: rest, bankNote: p.bankNote!.trim() } : {}),
      ...(p.voucher ? { voucher: p.voucher } : {}),
    });
  }
  return plan;
}

export function applyLedgerCorrections(db: Database, userId: string, spec: LedgerCorrectionSpec, today: string): LedgerCorrectionPlan & { done: string[] } {
  const plan = planLedgerCorrections(db, spec);
  const done: string[] = [];
  if (plan.problems.length) return { ...plan, done };
  const user = { id: userId } as User;
  for (const s of plan.salesDates) {
    const o = db.orders.find((x) => x.id === s.orderId)!;
    const r = changeSalesDate(db, user, o, s.to, s.reason, "/");
    if (r.state === "applied") done.push(`${s.number}: 売上日 ${s.from ?? "未登録"} → ${s.to}`);
  }
  for (const p of plan.payments) {
    const inv = db.invoices.find((i) => i.id === p.invoiceId)!;
    if (p.replace) {
      const r = voidPayment(db, userId, p.replace.id, p.reason, today);
      // 途中で断られたら全部をやめる (mutate の中で投げると書き込まない)
      if (r.error) throw new Error(`${p.number}: ${r.error}`);
    }
    const err = applyPayment(db, userId, inv, { date: p.date, amount: p.amount, method: p.method, memo: p.memo ?? p.reason, ...(p.voucher ? { voucher: p.voucher } : {}) });
    if (err) throw new Error(`${p.number}: ${err}`);
    if (p.bankLine) {
      const line = findBankLine(db.settings, p.bankLine)!;
      const pay = db.payments[db.payments.length - 1];
      const name = db.customers.find((c) => c.id === inv.customerId)?.name ?? "";
      const at = new Date().toISOString();
      line.match = { kind: "payment", refs: [{ type: "payment", id: pay.id, label: `${inv.number} ${name} 様への入金`, amount: pay.amount }], created: false, note: `入金の訂正 (${p.reason})${p.bankRest ? ` · 請求書のない ${p.bankRest} 円: ${p.bankNote}` : ""}`.slice(0, 300), by: userId, at };
      touchLine(db, line, userId, at);
    }
    done.push(`${p.number}: ${p.date} ${p.method} ${p.amount}${p.replace ? ` (${p.replace.date} の入金を取り消して登録し直し)` : ""}`);
  }
  return { ...plan, done };
}
