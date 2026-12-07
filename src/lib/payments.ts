import "server-only";
import type { Database, Invoice, Payment, PaymentDeduction, PaymentMethod, PaymentVoucher } from "@/lib/db/types";
import { isDeductionKind } from "@/lib/payment-deduction";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { bookStartOf, inBook, postCash } from "@/lib/cashbook";
import { allocatePaid, invoiceOrderIds, isBatchInvoice, settleInvoiceOrders } from "@/lib/billing";
import { awaitsDeposit, awaitsSettlement, bookAmountOf, uncollectedAmount, uncollectedKind, type UncollectedKind } from "@/lib/payment-status";
import { SETTLEMENTS_ID, settlementsOf, type SettlementBatch, type SettlementLegacy } from "@/lib/settlements";
import { expectedCashOf } from "@/lib/cash-expected";

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

/** その場で販売した自社の商品券の現金 (販売した額) の現金出納帳の科目 */
export const VOUCHER_SALE_ACCOUNT = "商品券";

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
  p: { date: string; amount: number; method: PaymentMethod; memo?: string; voucher?: PaymentVoucher; heldBy?: string; adoptCashId?: string; adoptSaleCashId?: string; deduction?: PaymentDeduction },
): string | undefined {
  if (inv.status === "void") return "無効化された請求書には入金できません。";
  const { amount, method, date } = p;
  if (!(amount > 0)) return "入金額を入力してください。";
  // 差し引かれた額 (回収値引・会費。src/lib/payment-deduction.ts) は method = other の印。お金は受け取っていない
  if (p.deduction && (!isDeductionKind(p.deduction) || method !== "other")) return "差し引かれた額 (回収値引・会費) の記録が正しくありません。";
  const remaining = inv.total - inv.paidAmount;
  if (amount > remaining) return `入金額が残高 (${yen(remaining)}) を超えています。`;
  if (method === "voucher" && p.voucher?.kind === "own" && p.voucher.bookAmount !== undefined && (!(p.voucher.bookAmount >= 0) || p.voucher.bookAmount > amount)) return "自社の商品券の会計上の金額 (販売した額) は、0 円から額面までで入れてください。";
  // その場で販売した・プレミアム分は後日入金 のときは、販売した額がないと正しく記帳できない (空欄のままだと額面の現金が入ったことになっていた)
  if (method === "voucher" && p.voucher?.kind === "own" && (p.voucher.soldCash || p.voucher.premiumWait)) {
    if (p.voucher.bookAmount === undefined || !(p.voucher.bookAmount > 0)) return "商品券を販売した額 (お客様から受け取った額。例: 額面 6 万円を 5 万円で販売 → 50000) を入れてください。";
    if (p.voucher.premiumWait && p.voucher.bookAmount >= amount) return "販売した額が額面と同じため、プレミアム分はありません。「プレミアム分は後日、銀行口座に入金される」を外すか、販売した額を直してください。";
  }
  const now = nowIso();
  const paymentId = newId("pay");
  const held = method === "cash" && p.heldBy ? p.heldBy : undefined;
  const own = method === "voucher" && p.voucher?.kind === "own";
  const voucher: PaymentVoucher | undefined =
    method === "voucher"
      ? {
          kind: own ? "own" : "external",
          ...(own && p.voucher?.bookAmount !== undefined ? { bookAmount: Math.round(p.voucher.bookAmount) } : {}),
          ...(p.voucher?.issuer?.trim() ? { issuer: p.voucher.issuer.trim().slice(0, 60) } : {}),
          // その場で販売して現金で受け取った・プレミアム分は後日入金 (お客様のご説明 2026-12-02「■5」)。プレミアム分のない商品券には付けない
          ...(own && p.voucher?.soldCash ? { soldCash: true } : {}),
          ...(own && p.voucher?.premiumWait && p.voucher.bookAmount !== undefined && p.voucher.bookAmount < amount ? { premiumWait: true } : {}),
        }
      : undefined;
  db.payments.push({ id: paymentId, invoiceId: inv.id, date, amount, method, memo: p.memo, ...(voucher ? { voucher } : {}), ...(p.deduction ? { deduction: p.deduction } : {}), ...(held ? { heldBy: held } : {}), recordedBy: userId, createdAt: now });
  // 現金の入金は店舗の現金出納帳に記帳する (現場で受け取った現金は、店舗で確認したときに記帳する)
  if (method === "cash" && !held) {
    const name = db.customers.find((c) => c.id === inv.customerId)?.name;
    // adoptCashId: 現金出納帳に手で記帳済みの入金の行を、この入金の行にする (行を増やさない。現金出納帳にあるのに売掛金が消えていない入金の消込)
    const adopt = p.adoptCashId ? db.cashEntries.find((c) => c.id === p.adoptCashId && c.source === "manual" && c.direction === "in" && c.storeId === inv.storeId && c.amount === amount) : undefined;
    if (p.adoptCashId && !adopt) {
      db.payments.pop();
      return "現金出納帳の記帳が見つからないか、金額・店舗が合いません (画面を開き直してください)。";
    }
    if (adopt) {
      adopt.source = "payment";
      adopt.sourceId = paymentId;
      adopt.account = "売掛金回収 (現金入金)";
      adopt.counterparty = adopt.counterparty || name;
      adopt.description = `${inv.number} の入金${adopt.description ? ` (${adopt.description})` : ""}`.slice(0, 200);
      adopt.updatedAt = now;
    } else postCash(db, { storeId: inv.storeId, date, direction: "in", amount, account: "売掛金回収 (現金入金)", counterparty: name, description: `${inv.number} の入金`, source: "payment", sourceId: paymentId, userId });
  }
  // その場で販売した自社の商品券: 販売した額 (受け取った現金) を現金出納帳に「商品券」の入金として記帳する (お客様のご説明 2026-12-02「■5」)
  if (voucher?.soldCash) {
    const name = db.customers.find((c) => c.id === inv.customerId)?.name;
    const book = bookAmountOf({ amount, method, voucher });
    // adoptSaleCashId: 商品券の販売の現金を、現金出納帳に手で記帳済みの入金の行 (別の科目で記帳した行) で済ませる (行を増やさない。記帳の訂正)
    const sale = p.adoptSaleCashId ? db.cashEntries.find((c) => c.id === p.adoptSaleCashId && c.source === "manual" && c.direction === "in" && c.storeId === inv.storeId && c.amount === book) : undefined;
    if (p.adoptSaleCashId && !sale) {
      db.payments.pop();
      return "商品券の販売の記帳が見つからないか、金額 (販売した額)・店舗が合いません。";
    }
    if (sale) {
      const was = [sale.description, sale.counterparty].filter(Boolean).join("・");
      sale.source = "payment";
      sale.sourceId = paymentId;
      sale.account = VOUCHER_SALE_ACCOUNT;
      sale.counterparty = name ?? sale.counterparty;
      sale.description = `${inv.number} 商品券の販売 (額面 ${yen(amount)}・その場で使用)${was ? ` (${was})` : ""}`.slice(0, 200);
      sale.updatedAt = now;
    } else
      postCash(db, { storeId: inv.storeId, date, direction: "in", amount: book, account: VOUCHER_SALE_ACCOUNT, counterparty: name, description: `${inv.number} 商品券の販売 (額面 ${yen(amount)}・その場で使用)`, source: "payment", sourceId: paymentId, userId });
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
  const what = method === "voucher" ? `商品券${voucher?.kind === "own" ? ` (自社${voucher.bookAmount !== undefined ? `・会計上 ${yen(voucher.bookAmount)}` : ""}${voucher.soldCash ? "・その場で販売 (現金出納帳に記帳)" : ""}${voucher.premiumWait ? "・プレミアム分は入金待ち" : ""})` : " (換金待ち)"}` : PAYMENT_METHOD_LABEL[method];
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
export interface PostPart {
  method: PaymentMethod;
  amount: number;
  voucher?: PaymentVoucher;
}

/**
 * items の cash = 現金出納帳に記帳する現金 (0 でもよい)、others = 一緒に受け取ったほかの支払方法 (カード・電子決済・商品券・振込など。
 * お客様のご要望 2026-12-02「■4」: 売上 30 万円 = 現金 10 万円 + カード 20 万円 → 現金出納帳には 10 万円だけ、カードは未収入金へ)
 */
export function postExpectedCash(db: Database, userId: string, items: { invoiceId: string; amount: number; others?: PostPart[] }[], date: string): { count: number; amount: number; other: number; paid: number; sale: number; error?: string } {
  let count = 0;
  let amount = 0;
  let other = 0;
  let paid = 0;
  // その場で販売した商品券の代金 (現金出納帳に「商品券」として記帳した額)
  let sale = 0;
  const out = (error?: string) => ({ count, amount, other, paid, sale, error });
  for (const it of items) {
    const inv = db.invoices.find((i) => i.id === it.invoiceId);
    if (!inv) return out("請求書が見つかりません (画面を開き直してください)。");
    const others = (it.others ?? []).filter((x) => x.amount !== 0);
    if (!Number.isInteger(it.amount) || it.amount < 0 || others.some((x) => !Number.isInteger(x.amount) || x.amount < 0)) return out(`${inv.number} の金額を正しく入れてください。`);
    if (it.amount === 0 && !others.length) return out(`${inv.number} の受け取った金額を 1 円以上で入れてください。`);
    if (others.some((x) => x.method === "cash")) return out(`${inv.number}: 現金は「現金」の欄に入れてください。`);
    if (others.filter((x) => x.method === "voucher").length > 1) return out(`${inv.number}: 商品券は 1 つの欄にまとめて入れてください (販売した額を 2 回記帳しないように)。`);
    if (others.some((x) => x.method === "voucher" && x.voucher?.kind === "own" && x.voucher.bookAmount === undefined)) return out(`${inv.number}: 自社の商品券は、販売した額 (お客様から受け取った額。例: 額面 6 万円を 5 万円で販売 → 50000) を入れてください。`);
    const sum = it.amount + others.reduce((a, x) => a + x.amount, 0);
    if (sum > inv.total - inv.paidAmount) return out(`${inv.number}: 内訳の合計 (${yen(sum)}) が請求の残り (${yen(inv.total - inv.paidAmount)}) を超えています。`);
    const exp = expectedCashOf(db, inv);
    const receipt = exp?.basis === "receipt" ? exp.receipts.filter((r) => r.cash > 0).at(-1) : undefined;
    if (it.amount > 0) {
      const err = applyPayment(db, userId, inv, { date, amount: it.amount, method: "cash", memo: receipt ? `領収書 ${receipt.number} (現金)` : "現金出納帳で記帳" });
      if (err) return out(`${inv.number}: ${err}`);
      amount += it.amount;
    }
    for (const x of others) {
      const err = applyPayment(db, userId, inv, { date, amount: x.amount, method: x.method, memo: "現金出納帳の入金予定で内訳を登録", voucher: x.method === "voucher" ? x.voucher : undefined });
      if (err) return out(`${inv.number}: ${err}`);
      other += x.amount;
      if (x.method === "voucher" && x.voucher?.kind === "own" && x.voucher.soldCash) sale += x.voucher.bookAmount ?? 0;
    }
    count += 1;
    if (inv.status === "paid") paid += 1;
  }
  return count ? out() : out("記帳する現金を選んでください。");
}

/**
 * 現金出納帳に手で記帳した入金の行を、請求書の入金にする (お客様のご要望 2026-12-02「■3」: 現金出納帳に入金の記載があるのに
 * 売掛金が消し込まれていない、を防ぐ)。行は増やさず、その行が入金の記録の行になる (applyPayment の adoptCashId)
 */
export function linkCashEntry(db: Database, userId: string, cashId: string, invoiceId: string): { error?: string; number?: string } {
  const c = db.cashEntries.find((x) => x.id === cashId);
  if (!c || c.source !== "manual" || c.direction !== "in") return { error: "消し込む記帳 (手で記帳した入金) が見つかりません。" };
  const inv = db.invoices.find((i) => i.id === invoiceId);
  if (!inv) return { error: "請求書が見つかりません。" };
  if (inv.storeId !== c.storeId) return { error: "この店舗の請求書を選んでください。" };
  const err = applyPayment(db, userId, inv, { date: c.date, amount: c.amount, method: "cash", memo: `現金出納帳 ${c.number} を消込`, adoptCashId: c.id });
  return err ? { error: err } : { number: inv.number };
}

/**
 * 決済会社からの入金・商品券の換金をまとめて消し込む (お客様のご要望 2026-11-29: 複数案件分がまとめて入金される。手数料は通帳でまとめて仕訳するので案件には付けない)。
 * deposit = 通帳に入った額 (任意)。選んだ入金の合計との差 = 手数料などとしてメモに残す
 */
export function settlePayments(db: Database, userId: string, paymentIds: string[], settledOn: string, deposit?: number, memo?: string, legacy?: SettlementLegacy): { count: number; amount: number; note: string; fee?: number; batchId?: string; error?: string } {
  const picked = paymentIds.map((id) => db.payments.find((x) => x.id === id)).filter((p): p is Payment => Boolean(p && awaitsSettlement(p)));
  const old = legacy && legacy.gross > 0 && legacy.count > 0 ? legacy : undefined;
  if (!picked.length && !old) return { count: 0, amount: 0, note: "", error: "消し込む入金 (決済会社からの入金待ち・換金待ち) を選んでください。" };
  // 入金の対象額 = 未収入金の額 (自社の商品券はプレミアム分だけ)。以前の売上 (このシステムを使い始める前の決済) は別に持ち、手数料は振込 1 回分の全体
  const amount = picked.reduce((a, p) => a + uncollectedAmount(p), 0);
  const all = amount + (old?.gross ?? 0);
  if (deposit !== undefined && deposit > all) return { count: 0, amount, note: "", error: `通帳に入った金額 (${yen(deposit)}) が、選んだ入金の合計 (${yen(all)}) より多くなっています。選び忘れた入金がないか確かめてください。` };
  const fee = deposit !== undefined && deposit >= 0 ? all - deposit : undefined;
  const count = picked.length + (old?.count ?? 0);
  const note = `${settledOn} に ${count} 件 ${yen(all)} をまとめて消込${old ? ` (うち以前の売上 ${old.count} 件 ${yen(old.gross)})` : ""}${deposit !== undefined ? ` (通帳の入金 ${yen(deposit)}${fee ? `・差額 ${yen(fee)} は支払手数料など` : ""})` : ""}`;
  const now = nowIso();
  // 1 回の振込の記録 (入金の対象額・手数料・実際の銀行入金額。お客様のご要望 2026-12-02「■6」)
  const batch: SettlementBatch = {
    id: newId("stl"),
    date: settledOn,
    kinds: [...new Set([...picked.map((p) => uncollectedKind(p)), ...(old?.parts.map((x) => x.kind) ?? [])].filter((k): k is UncollectedKind => Boolean(k)))],
    gross: amount,
    ...(deposit !== undefined ? { deposit } : {}),
    fee: fee ?? 0,
    paymentIds: picked.map((p) => p.id),
    // 以前の売上で店舗の決まっていない取引は本部 (全店舗を見る人の画面に出す)
    storeIds: [...new Set([...picked.map((p) => db.invoices.find((i) => i.id === p.invoiceId)?.storeId), ...(old?.parts.map((x) => x.storeId ?? "hq") ?? [])].filter((x): x is string => Boolean(x)))],
    ...(old ? { legacy: { gross: old.gross, count: old.count, parts: old.parts.map((x) => ({ ...x })), txnIds: [...old.txnIds] } } : {}),
    ...(memo?.trim() ? { note: memo.trim().slice(0, 200) } : {}),
    by: userId,
    at: now,
  };
  const list = [...settlementsOf(db.settings), batch];
  const row = db.settings.find((x) => x.id === SETTLEMENTS_ID);
  if (row) Object.assign(row, { value: { list }, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: SETTLEMENTS_ID, value: { list }, updatedBy: userId, updatedAt: now });
  for (const p of picked) {
    p.settledOn = settledOn;
    p.settleId = batch.id;
    p.settleNote = note.slice(0, 300);
    const inv = db.invoices.find((i) => i.id === p.invoiceId);
    if (inv) addAudit(db, { userId, action: "update", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `${uncollectedKind(p) === "premium" ? "商品券のプレミアム分" : PAYMENT_METHOD_LABEL[p.method]} の入金を確認 (${yen(uncollectedAmount(p))} / ${settledOn} · まとめて消込 ${count} 件)`, storeId: inv.storeId });
  }
  if (old) addAudit(db, { userId, action: "update", entity: "settings", entityId: SETTLEMENTS_ID, entityLabel: `消込 ${settledOn}`, summary: `以前の売上 (このシステムを使い始める前のカード・PayPay の決済) ${old.count} 件 ${yen(old.gross)} の銀行への入金を確認 (${settledOn} · まとめて消込 ${count} 件)`, storeId: old.parts[0]?.storeId ?? "hq" });
  return { count, amount, note, fee, batchId: batch.id };
}

/**
 * まとめて消し込んだ入金の取消し (日付・金額・選んだ入金の間違い。お客様のご要望 2026-12-02「■6」: 修正できること)。
 * 入金待ちに戻し、消込の記録を消す (変更履歴に残す)
 */
export function unsettleBatch(db: Database, userId: string, batchId: string, reason: string): { count: number; error?: string } {
  const list = settlementsOf(db.settings);
  const b = list.find((x) => x.id === batchId);
  if (!b) return { count: 0, error: "消込の記録が見つかりません。" };
  let count = 0;
  for (const p of db.payments) {
    if (p.settleId !== b.id) continue;
    p.settledOn = undefined;
    p.settleId = undefined;
    p.settleNote = undefined;
    count += 1;
  }
  const now = nowIso();
  const row = db.settings.find((x) => x.id === SETTLEMENTS_ID);
  if (row) Object.assign(row, { value: { list: list.filter((x) => x.id !== b.id) }, updatedBy: userId, updatedAt: now });
  addAudit(db, { userId, action: "delete", entity: "settings", entityId: SETTLEMENTS_ID, entityLabel: `消込 ${b.date}`, summary: `決済会社からの入金・換金の消込を取消し (${b.date} · ${count} 件 ${yen(b.gross)}${b.legacy ? ` · 以前の売上 ${b.legacy.count} 件 ${yen(b.legacy.gross)}` : ""}${b.deposit !== undefined ? ` · 通帳 ${yen(b.deposit)}` : ""}) · 理由: ${reason}`, changes: [{ field: "deletedRecord", before: { ...b }, after: null }] });
  return { count };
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
