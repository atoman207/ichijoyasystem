import "server-only";
import type { Database, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { addAudit, nowIso } from "@/lib/db/store";
import { CASH_IN_ACCOUNTS, CASH_OUT_ACCOUNTS, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { applyPayment, settlePayments, unsettleBatch, voidPayment } from "@/lib/payments";
import { batchCount, batchDeposit, batchGrossAll, settlementsOf } from "@/lib/settlements";
import { awaitsSettlement, uncollectedAmount } from "@/lib/payment-status";
import { RECURRING_ID, recurringOf } from "@/lib/payables/recurring";
import { isLiveBatch, transferBatches } from "@/lib/payables/transfer";
import { payExpense, payPurchase, payTransferBatch, unpayExpense, unpayPurchase, unpayTransferBatch } from "@/lib/payables/pay";
import { nameKey } from "@/lib/statements/read";
import { payDateOf } from "@/lib/suppliers";
import { BANK_MATCH_LABEL, BANK_PAYERS_ID, bankPayers, findBankLine, isLinked, linkedRefs, MANUAL_CATEGORIES, MANUAL_CATEGORY_LABEL, saveSettingRow, touchLine, type BankLine, type BankMatch, type BankMatchKind, type BankRef, type ManualCategory } from "./lines";
import { FEE_SLACK, payeeOf, type BankActionKind, type PurchasePayMode } from "./match";
import { recordPrepaid, splitPurchase, undoPartialPay, voidPrepaid } from "@/lib/payables/ap-ops";
import { partialIndex } from "@/lib/payables/partial";
import { legacyOfLines, openLegacyLines, payoutLines } from "@/lib/cashless/match";
import { clearPayoutSettle, markPayoutSettledByBank, settlePayout } from "@/lib/cashless/ops";
import { DEDUCTION_LABEL, DEDUCTION_NOTE, isDeductionKind, type DeductionAlloc } from "@/lib/payment-deduction";
import { cashlessPayouts, PROVIDER_LABEL, touchTxn } from "@/lib/cashless/model";

/**
 * 銀行の明細 1 行の照合を記録する・取り消す (mutate の中で呼ぶ。問題があれば error に理由の文を返す。呼ぶ側は error のときに mutate を止める)
 * ------------------------------------------------------------
 * 記録を作る照合は、画面のボタンと同じ処理を通す: 入金の登録 = applyPayment (振込・日付 = 通帳の日付・メモ「通帳 <日付> <振込依頼人名>」)・
 * 決済会社などの入金 = settlePayments (通帳の入金額 = 手数料を引いたあと)・仕入 = payPurchase・総合振込 = payTransferBatch・
 * 経費 = payExpense・定期の支払 = 支払済みの記録。取り消すと同じ道で戻す (voidPayment・unsettleBatch・unpay*)。
 * もとからある記録に結び付けただけの照合・分類は、取り消しても結び付けを外すだけ
 */

export interface BankActionInput {
  action: BankActionKind;
  /** 入金の登録: 請求書ごとの額 */
  allocs?: { invoiceId: string; amount: number }[];
  /** 入金の登録: 請求書のない残り (理由が要る) */
  rest?: number;
  paymentIds?: string[];
  /** 消込: 以前の売上 (このシステムを使い始める前のカード・PayPay の決済) の取引の ID */
  legacyTxnIds?: string[];
  links?: { type: string; id: string }[];
  purchaseIds?: string[];
  method?: PurchasePayMethod;
  /** 仕入の支払: 一部支払 (最後の請求書を分ける) / 多い分を前払金に */
  mode?: PurchasePayMode;
  /** 前払金: 仕入先と店舗 */
  supplierId?: string;
  storeId?: StoreId;
  batchId?: string;
  recurringKey?: string;
  expenseIds?: string[];
  category?: ManualCategory;
  note?: string;
  /** 入金の登録: 振込のときに差し引かれた額 (回収値引・会費。src/lib/payment-deduction.ts) */
  deductions?: DeductionAlloc[];
  /** 消込: 決済会社の入金 (振込) の明細どおりに消し込む (cashless の payout) */
  payoutId?: string;
}

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
/** 振込で支払う仕入の支払方法 (銀行の明細から選べるもの) */
export const BANK_PURCHASE_METHODS: PurchasePayMethod[] = ["transfer", "debit", "card", "other"];

/** 結び付けの種類 → 照合の種類・入出金の向き */
const LINK_TYPES: Record<string, { kind: BankMatchKind; dir: BankLine["dir"] | "cash" }> = {
  payment: { kind: "payment", dir: "in" },
  settlement: { kind: "settlement", dir: "in" },
  cash: { kind: "cash", dir: "cash" },
  purchase: { kind: "purchase", dir: "out" },
  transfer_batch: { kind: "transfer_batch", dir: "out" },
  recurring: { kind: "recurring", dir: "out" },
  expense: { kind: "expense", dir: "out" },
};

function learn(db: Database, who: "customers" | "suppliers", line: BankLine, id: string, userId: string, now: string) {
  const key = nameKey(payeeOf(line));
  if (key.length < 2) return;
  const book = bankPayers(db.settings);
  if (book[who][key] === id) return;
  saveSettingRow(db, BANK_PAYERS_ID, { ...book, [who]: { ...book[who], [key]: id } }, userId, now);
}

/** 結び付ける記録 1 件の金額と説明 (なければ error) */
function linkTarget(db: Database, type: string, id: string): { ref?: BankRef; error?: string; cashDir?: "in" | "out" } {
  if (type === "payment") {
    const p = db.payments.find((x) => x.id === id);
    if (!p) return { error: "入金の記録が見つかりません。" };
    const inv = db.invoices.find((i) => i.id === p.invoiceId);
    return { ref: { type, id, label: `${inv?.number ?? ""} ${db.customers.find((c) => c.id === inv?.customerId)?.name ?? ""} 様 ${p.date} の入金`, amount: p.amount } };
  }
  if (type === "settlement") {
    const b = settlementsOf(db.settings).find((x) => x.id === id);
    if (!b) return { error: "消込の記録が見つかりません。" };
    return { ref: { type, id, label: `${b.date} の消込 ${batchCount(b)} 件 (対象 ${yen(batchGrossAll(b))}・手数料 ${yen(b.fee)})`, amount: batchDeposit(b) } };
  }
  if (type === "cash") {
    const c = db.cashEntries.find((x) => x.id === id);
    if (!c) return { error: "現金出納帳の行が見つかりません。" };
    const deposit = c.direction === "out" && c.account === CASH_OUT_ACCOUNTS[0];
    const withdraw = c.direction === "in" && c.account === CASH_IN_ACCOUNTS[2];
    if (!deposit && !withdraw) return { error: `現金出納帳の ${c.number} は銀行預入・銀行引出の行ではありません。` };
    return { ref: { type, id, label: `${db.stores.find((s) => s.id === c.storeId)?.name ?? ""} ${c.number} ${c.date} ${c.account}`, amount: c.amount }, cashDir: deposit ? "in" : "out" };
  }
  if (type === "purchase") {
    const p = db.purchases.find((x) => x.id === id);
    if (!p) return { error: "仕入請求書が見つかりません。" };
    if (p.status !== "paid") return { error: `${p.number} はまだ支払完了ではありません (「支払完了にする」の候補から選んでください)。` };
    return { ref: { type, id, label: `${p.number} ${db.suppliers.find((s) => s.id === p.supplierId)?.name ?? ""} ${p.paidAt ?? ""} 支払完了`, amount: p.amount } };
  }
  if (type === "transfer_batch") {
    const b = transferBatches(db.settings).find((x) => x.id === id);
    if (!b) return { error: "総合振込が見つかりません。" };
    if (!b.paid) return { error: `総合振込 ${b.no} はまだ支払完了ではありません。` };
    return { ref: { type, id, label: `総合振込 ${b.no} ${b.paid.date} 支払完了`, amount: b.total } };
  }
  if (type === "recurring") {
    const done = recurringOf(db.settings).done[id];
    const item = recurringOf(db.settings).items.find((x) => x.id === id.split(":")[0]);
    if (!done || done.status !== "paid" || !item) return { error: "支払済みの定期の支払が見つかりません。" };
    return { ref: { type, id, label: `${item.name} ${id.split(":")[1]} 支払済み`, amount: done.amount ?? 0 } };
  }
  if (type === "expense") {
    const e = db.expenses.find((x) => x.id === id);
    if (!e) return { error: "経費が見つかりません。" };
    if (e.status !== "paid") return { error: `経費 ${e.number} はまだ精算済みではありません。` };
    return { ref: { type, id, label: `${e.number} ${e.vendor} ${e.paidAt ?? ""} 精算済み`, amount: e.amount } };
  }
  return { error: "結び付ける記録の種類が正しくありません。" };
}

/** 照合を記録する */
export function applyBankAction(db: Database, userId: string, lineId: string, input: BankActionInput, today: string): { error?: string; summary?: string; line?: BankLine } {
  const line = findBankLine(db.settings, lineId);
  if (!line) return { error: "明細の行が見つかりません (取り込みを取り消した可能性があります)。" };
  if (line.match) return { error: "この明細はもう照合しています。やり直すときは、先に照合を取り消してください。" };
  if (line.date > today) return { error: "今日より先の日付の明細は照合できません。" };
  const now = nowIso();
  const note = input.note?.trim().slice(0, 200) || undefined;
  const payee = payeeOf(line);
  const memo = `通帳 ${line.date}${payee ? ` ${payee}` : ""}`.slice(0, 100);
  const dirErr = (want: BankLine["dir"]) => (line.dir !== want ? `この明細は${line.dir === "in" ? "入金" : "出金"}です。${want === "in" ? "入金" : "出金"}の照合はできません。` : undefined);
  let match: BankMatch | undefined;
  let summary = "";

  switch (input.action) {
    case "payment": {
      const e = dirErr("in");
      if (e) return { error: e };
      const allocs = (input.allocs ?? []).filter((a) => a.amount > 0);
      const rest = Math.max(0, Math.round(input.rest ?? 0));
      if (!allocs.length) return { error: "入金を登録する請求書を選んでください。" };
      if (new Set(allocs.map((a) => a.invoiceId)).size !== allocs.length) return { error: "同じ請求書を 2 回選んでいます。" };
      const total = sum(allocs.map((a) => a.amount)) + rest;
      if (total !== line.amount) return { error: `請求書に割り当てた額の合計 (${yen(total)}) が通帳の入金額 (${yen(line.amount)}) と違います。` };
      if (rest && !note) return { error: `請求書のない ${yen(rest)} の理由 (例: 前受け・次回の請求分・返金の予定) を入れてください。` };
      // 振込のときに差し引かれた額 (回収値引・会費): 選んだ請求書だけ・振込の割り当てと合わせて請求の残りまで
      const deds = (input.deductions ?? []).filter((d) => d.amount > 0);
      if (deds.some((d) => !isDeductionKind(d.kind) || !Number.isInteger(d.amount))) return { error: "差し引かれた額 (回収値引・会費) の内容が正しくありません。" };
      for (const id of new Set([...allocs.map((a) => a.invoiceId), ...deds.map((d) => d.invoiceId)])) {
        const inv = db.invoices.find((i) => i.id === id);
        if (!inv || inv.status === "void") return { error: "請求書が見つかりません。" };
        const a = sum(allocs.filter((x) => x.invoiceId === id).map((x) => x.amount));
        const d = sum(deds.filter((x) => x.invoiceId === id).map((x) => x.amount));
        if (a + d > inv.total - inv.paidAmount) return { error: `${inv.number} の残り (${yen(inv.total - inv.paidAmount)}) より多い額を割り当てています${d ? ` (差し引かれた額 ${yen(d)} を含む)` : ""}。` };
      }
      const refs: BankRef[] = [];
      const customerOf = (inv: { customerId: string }) => db.customers.find((c) => c.id === inv.customerId)?.name ?? "";
      for (const a of allocs) {
        const inv = db.invoices.find((i) => i.id === a.invoiceId)!;
        const err = applyPayment(db, userId, inv, { date: line.date, amount: a.amount, method: "transfer", memo });
        if (err) return { error: `${inv.number}: ${err}` };
        const p = db.payments[db.payments.length - 1];
        refs.push({ type: "payment", id: p.id, label: `${inv.number} ${customerOf(inv)} 様への入金`, amount: a.amount });
      }
      for (const d of deds) {
        const inv = db.invoices.find((i) => i.id === d.invoiceId)!;
        const err = applyPayment(db, userId, inv, { date: line.date, amount: d.amount, method: "other", deduction: d.kind, memo: `${DEDUCTION_LABEL[d.kind]} (${DEDUCTION_NOTE[d.kind]}) ${memo}`.slice(0, 200) });
        if (err) return { error: `${inv.number}: ${err}` };
        const p = db.payments[db.payments.length - 1];
        refs.push({ type: "payment", id: p.id, label: `${inv.number} ${customerOf(inv)} 様の${DEDUCTION_LABEL[d.kind]} (差し引かれた額)`, amount: d.amount });
      }
      const customers = new Set(allocs.map((a) => db.invoices.find((i) => i.id === a.invoiceId)!.customerId));
      if (customers.size === 1) learn(db, "customers", line, [...customers][0], userId, now);
      match = { kind: "payment", refs, created: true, ...(note ? { note } : {}), by: userId, at: now };
      const dedSum = sum(deds.map((d) => d.amount));
      summary = `入金を登録 (請求書 ${allocs.length} 件 ${yen(total - rest)}${rest ? ` · 請求書のない ${yen(rest)}` : ""}${dedSum ? ` · 差し引かれた額 ${deds.map((d) => `${DEDUCTION_LABEL[d.kind]} ${yen(d.amount)}`).join("・")}` : ""})`;
      break;
    }
    case "settle": {
      const e = dirErr("in");
      if (e) return { error: e };
      // 決済会社の入金 (振込) の明細どおり (PayPay・カードの照合の画面の「入金と手数料」と同じ消込。明細の取引は振込日で決まる)
      if (input.payoutId) {
        const payout = cashlessPayouts(db).find((p) => p.id === input.payoutId);
        if (!payout) return { error: "決済会社の入金 (振込) の明細が見つかりません。画面を開き直してください。" };
        if (payout.deposit !== line.amount) return { error: `明細の振込金額 (${yen(payout.deposit)}) と通帳の入金額 (${yen(line.amount)}) が違います。` };
        const picked = payoutLines(db, payout).filter((x) => x.picked);
        const r = settlePayout(db, userId, payout.id, picked.map((x) => x.txn.id), now);
        if (r.error) return { error: r.error };
        const batch = settlementsOf(db.settings).find((b) => b.id === payout.settleId);
        if (!batch) return { error: "消込の記録を作れませんでした。" };
        match = { kind: "settlement", refs: [{ type: "settlement", id: batch.id, label: `${PROVIDER_LABEL[payout.provider]} ${payout.date} の入金 ${r.count ?? 0} 件 (対象 ${yen(r.amount ?? 0)}・手数料 ${yen(r.fee ?? 0)})`, amount: line.amount }], created: true, ...(note ? { note } : {}), by: userId, at: now };
        summary = `${PROVIDER_LABEL[payout.provider]}の入金を明細どおりに消込 (${picked.length} 件 · 対象 ${yen(r.amount ?? 0)} · 手数料 ${yen(r.fee ?? 0)})`;
        break;
      }
      const ids = [...new Set(input.paymentIds ?? [])];
      const lgIds = [...new Set(input.legacyTxnIds ?? [])];
      const picked = ids.map((id) => db.payments.find((p) => p.id === id));
      if ((!ids.length && !lgIds.length) || picked.some((p) => !p || !awaitsSettlement(p))) return { error: "消し込む入金 (決済会社からの入金待ち・換金待ち) を選び直してください (もう消込済みの入金があります)。" };
      // 以前の売上 (12/1 より前の決済): まだ消し込んでいないことを確かめ直す
      const open = lgIds.length ? new Map(openLegacyLines(db).map((x) => [x.txn.id, x])) : new Map<string, ReturnType<typeof openLegacyLines>[number]>();
      const lgLines = lgIds.map((id) => open.get(id));
      if (lgLines.some((x) => !x)) return { error: "以前の売上の決済を選び直してください (もう消込済みか、入金の記録とひも付いた決済があります)。" };
      const legacy = legacyOfLines(lgLines.map((x) => x!));
      const gross = sum(picked.map((p) => uncollectedAmount(p!))) + (legacy?.gross ?? 0);
      const fee = gross - line.amount;
      if (fee < 0) return { error: `選んだ入金の合計 (${yen(gross)}) が通帳の入金額 (${yen(line.amount)}) より少なくなっています。選び忘れた入金がないか確かめてください。` };
      if (fee > Math.max(gross * 0.08, FEE_SLACK) && !note) return { error: `手数料 (${yen(fee)}) が対象額の 8% を超えています。選んだ入金を確かめるか、理由を入れてください。` };
      const r = settlePayments(db, userId, ids, line.date, line.amount, note ? `${memo} · ${note}` : memo, legacy);
      if (r.error) return { error: r.error };
      const batch = settlementsOf(db.settings).at(-1)!;
      for (const x of lgLines) {
        x!.txn.legacySettleId = batch.id;
        touchTxn(db, x!.txn, userId, now);
      }
      // 決済会社の明細・メールから取り込んだ同じ入金 (振込) の記録も、この消込にする
      const payout = markPayoutSettledByBank(db, userId, batch.id, { date: line.date, amount: line.amount }, now);
      match = { kind: "settlement", refs: [{ type: "settlement", id: batch.id, label: `${line.date} の消込 ${r.count} 件 (対象 ${yen(gross)}・手数料 ${yen(fee)})`, amount: line.amount }], created: true, ...(note ? { note } : {}), by: userId, at: now };
      summary = `入金待ち ${r.count} 件をまとめて消込 (対象 ${yen(gross)} · 手数料 ${yen(fee)}${legacy ? ` · うち以前の売上 ${legacy.count} 件 ${yen(legacy.gross)}` : ""}${payout ? ` · ${PROVIDER_LABEL[payout.provider]}の入金の明細 (${payout.date}) も消込済み` : ""})`;
      break;
    }
    case "link": {
      const links = input.links ?? [];
      if (!links.length) return { error: "結び付ける記録を選んでください。" };
      const linked = linkedRefs(db.settings);
      const refs: BankRef[] = [];
      let kind: BankMatchKind | undefined;
      for (const l of links) {
        const t = LINK_TYPES[l.type];
        if (!t) return { error: "結び付ける記録の種類が正しくありません。" };
        if (kind && kind !== t.kind) return { error: "種類の違う記録は一緒に結び付けられません。" };
        kind = t.kind;
        const r = linkTarget(db, l.type, l.id);
        if (r.error || !r.ref) return { error: r.error };
        const want = t.dir === "cash" ? r.cashDir : t.dir;
        if (want !== line.dir) return { error: `${r.ref.label} は${line.dir === "in" ? "入金" : "出金"}の明細には結び付けられません。` };
        if (isLinked(linked, l.type, l.id, line.id)) return { error: `${r.ref.label} はもうほかの明細に結び付けています。` };
        refs.push(r.ref);
      }
      const diff = line.amount - sum(refs.map((r) => r.amount ?? 0));
      if (diff !== 0 && Math.abs(diff) > FEE_SLACK && !note) return { error: `結び付ける記録の合計と通帳の金額が ${yen(Math.abs(diff))} 違います。合っているときは理由を入れてください。` };
      const why = diff ? `差額 ${yen(diff)}${Math.abs(diff) <= FEE_SLACK ? " (手数料など)" : ""}` : "";
      match = { kind: kind!, refs, created: false, ...(note || why ? { note: [why, note].filter(Boolean).join(" · ") } : {}), by: userId, at: now };
      summary = `${BANK_MATCH_LABEL[kind!]}の記録 ${refs.length} 件に結び付け${why ? ` (${why})` : ""}`;
      break;
    }
    case "pay_purchase": {
      const e = dirErr("out");
      if (e) return { error: e };
      const ids = [...new Set(input.purchaseIds ?? [])];
      const method = input.method && BANK_PURCHASE_METHODS.includes(input.method) ? input.method : "transfer";
      const found = ids.map((id) => db.purchases.find((p) => p.id === id));
      if (!ids.length || found.some((p) => !p)) return { error: "支払完了にする仕入請求書を選んでください。" };
      // 支払予定日の古い順 (一部支払で分けるのは最後の請求書)
      const ps = found.map((p) => p!).sort((a, b) => payDateOf(a).localeCompare(payDateOf(b)) || a.invoiceDate.localeCompare(b.invoiceDate) || a.number.localeCompare(b.number));
      const total = sum(ps.map((p) => p.amount));
      const diff = line.amount - total;
      const mode = input.mode;
      if (mode === "partial" && !(diff < 0)) return { error: `通帳の金額 (${yen(line.amount)}) が請求額の合計 (${yen(total)}) より少なくないため、一部支払にはできません。` };
      if (mode === "over" && new Set(ps.map((p) => p.supplierId)).size > 1) return { error: "多い分を前払金にするときは、1 つの仕入先の請求書だけを選んでください。" };
      if (mode === "over" && !(diff > 0)) return { error: `通帳の金額 (${yen(line.amount)}) が請求額の合計 (${yen(total)}) より多くないため、多い分の前払金はありません。` };
      if (!mode && Math.abs(diff) > FEE_SLACK) return { error: `請求額の合計 (${yen(total)}) と通帳の金額 (${yen(line.amount)}) が ${yen(Math.abs(diff))} 違います。請求額より少なく払ったときは「一部支払」、多く払ったときは「多い分を前払金に」を選んでください。金額の違う請求書 (訂正の請求書が届いた・請求額の誤り) は、仕入請求書の画面の「金額・内容の訂正」で直してから照合してください。` };
      const reference = memo;
      const refs: BankRef[] = [];
      const rests: BankRef[] = [];
      let partNote = "";
      let left = line.amount;
      for (const [i, p] of ps.entries()) {
        if (mode === "partial" && left < p.amount) {
          if (i !== ps.length - 1 || left <= 0) return { error: "通帳の金額で払いきれない請求書が 2 枚以上あります。一部支払にする請求書は 1 枚だけにしてください (選ぶ請求書を減らしてください)。" };
          const sp = splitPurchase(db, userId, p.id, left, { reason: note ? `銀行の明細 ${line.date} の一部支払 · ${note}` : `銀行の明細 ${line.date} の一部支払`, source: "bank", sourceRef: line.id });
          if (sp.error) return { error: sp.error };
          rests.push({ type: "purchase_rest", id: sp.remainder!.id, label: `${sp.remainder!.number} 残り (支払待ち)`, amount: sp.remainder!.amount });
          partNote = `${p.number} は ${yen(left)} を支払い、残り ${yen(sp.remainder!.amount)} は ${sp.remainder!.number} (支払待ち)`;
        }
        const r = payPurchase(db, userId, p.id, { paidAt: line.date, method, reference });
        if (r.error) return { error: r.error };
        left -= p.amount;
        refs.push({ type: "purchase", id: p.id, label: `${p.number} ${db.suppliers.find((s) => s.id === p.supplierId)?.name ?? ""}`, amount: p.amount });
      }
      refs.push(...rests);
      let overNote = "";
      if (mode === "over") {
        const rp = recordPrepaid(db, userId, { supplierId: ps[0].supplierId, storeId: ps[0].storeId, date: line.date, amount: diff, method, kind: "over", memo: note ?? `銀行の明細 ${line.date} で請求額より多く払った分`, source: "bank", lineId: line.id, purchaseIds: ps.map((p) => p.id) });
        if (rp.error) return { error: rp.error };
        refs.push({ type: "prepaid", id: rp.pp!.id, label: `${rp.pp!.number} 前払金 (多く払った分)`, amount: diff });
        overNote = `多い ${yen(diff)} は前払金 ${rp.pp!.number}`;
      }
      const suppliers = new Set(ps.map((p) => p.supplierId));
      if (suppliers.size === 1) learn(db, "suppliers", line, [...suppliers][0], userId, now);
      const why = !mode && diff ? `差額 ${yen(diff)} は${diff > 0 ? "当方負担" : "先方負担"}の振込手数料` : "";
      const notes = [why, partNote, overNote, note].filter(Boolean);
      match = { kind: "purchase", refs, created: true, reference, ...(notes.length ? { note: notes.join(" · ") } : {}), by: userId, at: now };
      summary = `仕入請求書 ${ps.length} 枚を支払完了 (${PURCHASE_PAY_METHOD_LABEL[method]}${[why, partNote, overNote].filter(Boolean).map((x) => ` · ${x}`).join("")})`;
      break;
    }
    case "prepay": {
      const e = dirErr("out");
      if (e) return { error: e };
      const method = input.method && BANK_PURCHASE_METHODS.includes(input.method) ? input.method : "transfer";
      const s = db.suppliers.find((x) => x.id === input.supplierId);
      if (!s) return { error: "前払金を払った仕入先を選んでください。" };
      const storeId = input.storeId && db.stores.some((x) => x.id === input.storeId) ? input.storeId : (db.stores.find((x) => x.kind === "hq")?.id ?? "hq");
      const rp = recordPrepaid(db, userId, { supplierId: s.id, storeId, date: line.date, amount: line.amount, method, kind: "prepaid", memo: note ?? `銀行の明細 ${line.date} (請求書の前の支払)`, source: "bank", lineId: line.id });
      if (rp.error) return { error: rp.error };
      learn(db, "suppliers", line, s.id, userId, now);
      match = { kind: "prepaid", refs: [{ type: "prepaid", id: rp.pp!.id, label: `${rp.pp!.number} ${s.name} 前払金`, amount: line.amount }], created: true, reference: memo, ...(note ? { note } : {}), by: userId, at: now };
      summary = `${s.name} への前払金 ${rp.pp!.number} を記録 (${PURCHASE_PAY_METHOD_LABEL[method]})`;
      break;
    }
    case "pay_transfer": {
      const e = dirErr("out");
      if (e) return { error: e };
      const b = transferBatches(db.settings).find((x) => x.id === input.batchId);
      if (!b) return { error: "総合振込が見つかりません。" };
      if (!isLiveBatch(b)) return { error: b.paid ? `総合振込 ${b.no} はもう支払完了です (「結び付け」で照合してください)。` : `総合振込 ${b.no} は取り消してあります。` };
      const diff = line.amount - b.total;
      if (diff < 0 || diff > FEE_SLACK * Math.max(1, b.count)) return { error: `総合振込 ${b.no} の合計 (${yen(b.total)}) と通帳の金額 (${yen(line.amount)}) が合いません。` };
      const r = payTransferBatch(db, userId, b.id, line.date);
      if (r.error) return { error: r.error };
      const why = diff ? `差額 ${yen(diff)} は振込手数料` : "";
      match = { kind: "transfer_batch", refs: [{ type: "transfer_batch", id: b.id, label: `総合振込 ${b.no} (${r.count} 枚)`, amount: b.total }], created: true, ...(note || why ? { note: [why, note].filter(Boolean).join(" · ") } : {}), by: userId, at: now };
      summary = `総合振込 ${b.no} を支払完了 (請求書 ${r.count} 枚${why ? ` · ${why}` : ""})`;
      break;
    }
    case "pay_recurring": {
      const e = dirErr("out");
      if (e) return { error: e };
      const key = input.recurringKey ?? "";
      const [id, month] = key.split(":");
      const book = recurringOf(db.settings);
      const item = book.items.find((x) => x.id === id);
      if (!item || !/^\d{4}-\d{2}$/.test(month ?? "")) return { error: "定期の支払が見つかりません。" };
      if (book.done[key]) return { error: `${item.name} (${month}) はもう記録してあります。` };
      saveSettingRow(db, RECURRING_ID, { ...book, done: { ...book.done, [key]: { status: "paid", date: line.date, amount: line.amount, note: memo, by: userId, at: now } } }, userId, now);
      addAudit(db, { userId, action: "update", entity: "settings", entityId: RECURRING_ID, entityLabel: item.name, summary: `定期の支払 (${item.name} ${month}): 支払済み ${line.date} ${yen(line.amount)} (銀行の明細の照合)` });
      match = { kind: "recurring", refs: [{ type: "recurring", id: key, label: `${item.name} ${month}`, amount: line.amount }], created: true, ...(note ? { note } : {}), by: userId, at: now };
      summary = `定期の支払 (${item.name} ${month}) を支払済み`;
      break;
    }
    case "pay_expense": {
      const e = dirErr("out");
      if (e) return { error: e };
      const ids = [...new Set(input.expenseIds ?? [])];
      const es = ids.map((id) => db.expenses.find((x) => x.id === id));
      if (!ids.length || es.some((x) => !x)) return { error: "精算する経費を選んでください。" };
      if (es.some((x) => x!.paymentMethod !== "transfer")) return { error: "振込で精算する経費だけを選んでください (現金の経費は現金出納帳で)。" };
      const diff = line.amount - sum(es.map((x) => x!.amount));
      if (diff < 0 || diff > FEE_SLACK) return { error: `経費の合計 (${yen(line.amount - diff)}) と通帳の金額 (${yen(line.amount)}) が合いません。` };
      const refs: BankRef[] = [];
      for (const x of es) {
        const r = payExpense(db, userId, x!.id, line.date);
        if (r.error) return { error: `${x!.number}: ${r.error}` };
        refs.push({ type: "expense", id: x!.id, label: `${x!.number} ${x!.vendor}`, amount: x!.amount });
      }
      const why = diff ? `差額 ${yen(diff)} は振込手数料` : "";
      match = { kind: "expense", refs, created: true, ...(note || why ? { note: [why, note].filter(Boolean).join(" · ") } : {}), by: userId, at: now };
      summary = `経費 ${refs.length} 件を精算済み${why ? ` (${why})` : ""}`;
      break;
    }
    case "classify": {
      const c = input.category;
      if (!c || !MANUAL_CATEGORIES[line.dir].includes(c)) return { error: "区分を選んでください。" };
      if (c === "other" && !note) return { error: "「その他」のときは内容を入れてください。" };
      match = { kind: "manual", refs: [], created: false, category: c, ...(note ? { note } : {}), by: userId, at: now };
      summary = `「${MANUAL_CATEGORY_LABEL[c]}」に分類${note ? ` (${note})` : ""}`;
      break;
    }
    default:
      return { error: "照合の種類が正しくありません。" };
  }

  line.match = match;
  touchLine(db, line, userId, now);
  addAudit(db, { userId, action: "update", entity: "accounting", entityId: line.id, entityLabel: `通帳 ${line.date} ${line.dir === "in" ? "入金" : "出金"} ${yen(line.amount)}`, summary: `銀行の明細を照合: ${summary}${payee ? ` · ${payee}` : ""}`, storeId: "hq" });
  return { summary, line };
}

/** 照合を取り消す (記録を作った照合は、同じ道で元に戻す) */
export function undoBankMatch(db: Database, userId: string, lineId: string, reason: string, today: string): { error?: string; summary?: string } {
  const line = findBankLine(db.settings, lineId);
  if (!line) return { error: "明細の行が見つかりません。" };
  const m = line.match;
  if (!m) return { error: "この明細はまだ照合していません。" };
  const why = `銀行の明細の照合を取り消し: ${reason}`.slice(0, 200);
  let summary = "";
  if (!m.created) summary = m.kind === "manual" ? `分類「${MANUAL_CATEGORY_LABEL[m.category ?? "other"]}」を外した` : "結び付けを外した (記録はそのまま)";
  else {
    switch (m.kind) {
      case "payment": {
        let n = 0;
        for (const r of m.refs) {
          if (r.type !== "payment" || !db.payments.some((p) => p.id === r.id)) continue;
          const v = voidPayment(db, userId, r.id, why, today);
          if (v.error) return { error: v.error };
          n += 1;
        }
        summary = `入金 ${n} 件を取り消した`;
        break;
      }
      case "settlement": {
        for (const r of m.refs) {
          if (r.type !== "settlement" || !settlementsOf(db.settings).some((b) => b.id === r.id)) continue;
          const u = unsettleBatch(db, userId, r.id, why);
          if (u.error) return { error: u.error };
          clearPayoutSettle(db, userId, r.id, nowIso());
          summary = `消込 ${u.count} 件を取り消し、入金待ちに戻した`;
        }
        if (!summary) summary = "消込はもう取り消してあります";
        break;
      }
      case "purchase": {
        // 多い分の前払金は充当していなければ取り消す (充当していれば断る) → 支払完了を取り消す → 一部支払で分けた請求書は、残りが支払待ちなら元に戻す
        for (const r of m.refs.filter((x) => x.type === "prepaid")) {
          const v = voidPrepaid(db, userId, r.id, why, "bank");
          if (v.error) return { error: v.error };
        }
        const ix = partialIndex(db.settings);
        const splitLinks = new Map<string, string>();
        for (const x of m.refs) {
          const k = x.type === "purchase_rest" ? ix.remainderOf.get(x.id) : undefined;
          if (k) splitLinks.set(k.purchaseId, k.id);
        }
        const notes: string[] = [];
        let n = 0;
        for (const r of m.refs.filter((x) => x.type === "purchase")) {
          n += 1;
          if (splitLinks.has(r.id)) {
            const u = undoPartialPay(db, userId, r.id, why, m.reference, splitLinks.get(r.id));
            if (u.error) return { error: u.error };
            notes.push(u.merged ? `${u.number} の一部支払を元に戻した` : `${u.number} は分けたまま (${u.note})`);
            continue;
          }
          const u = unpayPurchase(db, userId, r.id, why, m.reference);
          if (u.error) return { error: u.error };
        }
        summary = `仕入請求書 ${n} 枚を支払待ちに戻した${notes.length ? ` · ${notes.join(" · ")}` : ""}${m.refs.some((x) => x.type === "prepaid") ? " · 前払金の記録を取り消した" : ""}`;
        break;
      }
      case "prepaid": {
        for (const r of m.refs.filter((x) => x.type === "prepaid")) {
          const v = voidPrepaid(db, userId, r.id, why, "bank");
          if (v.error) return { error: v.error };
        }
        summary = "前払金の記録を取り消した";
        break;
      }
      case "transfer_batch": {
        for (const r of m.refs) {
          const u = unpayTransferBatch(db, userId, r.id, why);
          if (u.error) return { error: u.error };
          summary = `総合振込 ${u.no ?? ""} を支払待ちに戻した`;
        }
        break;
      }
      case "recurring": {
        const book = recurringOf(db.settings);
        const done = { ...book.done };
        for (const r of m.refs) {
          const d = done[r.id];
          if (d && d.status === "paid" && d.date === line.date && d.amount === line.amount) delete done[r.id];
        }
        saveSettingRow(db, RECURRING_ID, { ...book, done }, userId, nowIso());
        addAudit(db, { userId, action: "update", entity: "settings", entityId: RECURRING_ID, entityLabel: m.refs[0]?.label ?? "定期の支払", summary: `定期の支払 (${m.refs.map((r) => r.label).join("・")}): 記録を取り消し (${why})` });
        summary = "定期の支払の記録を取り消した";
        break;
      }
      case "expense": {
        for (const r of m.refs) {
          const u = unpayExpense(db, userId, r.id, why);
          if (u.error) return { error: u.error };
        }
        summary = `経費 ${m.refs.length} 件を精算待ちに戻した`;
        break;
      }
      default:
        summary = "結び付けを外した";
    }
  }
  const before = `${BANK_MATCH_LABEL[m.kind]}: ${m.refs.map((r) => r.label).join("・") || (m.category ? MANUAL_CATEGORY_LABEL[m.category] : "")}`;
  line.match = undefined;
  delete line.match;
  touchLine(db, line, userId, nowIso());
  addAudit(db, { userId, action: "update", entity: "accounting", entityId: line.id, entityLabel: `通帳 ${line.date} ${line.dir === "in" ? "入金" : "出金"} ${yen(line.amount)}`, summary: `銀行の明細の照合を取り消し: ${summary} · 理由: ${reason}`, storeId: "hq", changes: [{ field: "照合", before, after: "未照合" }] });
  return { summary };
}
