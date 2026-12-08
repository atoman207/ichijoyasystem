import type { Customer, Database, Invoice, Payment, PurchaseInvoice, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { CASH_IN_ACCOUNTS, CASH_OUT_ACCOUNTS } from "@/lib/constants";
import { awaitsSettlement, UNCOLLECTED_LABEL, uncollectedAmount, uncollectedKind, type UncollectedKind } from "@/lib/payment-status";
import { batchCount, batchDeposit, batchGrossAll, settlementsOf } from "@/lib/settlements";
import { purchaseMethodOf } from "@/lib/ar-ap";
import { payDateOf } from "@/lib/suppliers";
import { payPlan } from "@/lib/payables/schedule";
import { recurringOf, recurringRows } from "@/lib/payables/recurring";
import { isLiveBatch, liveTransferOf, transferBatches, transferSender } from "@/lib/payables/transfer";
import { documentSettings } from "@/lib/doc-settings";
import { dayDiff, nameKey, nameScore } from "@/lib/statements/read";
import { BANK_FEES } from "./parse";
import { cashlessPayouts, cashlessSettings, feeRateOf, feeTaxOf, FEE_TAX_RATE, PROVIDER_LABEL, type CashlessPayout } from "@/lib/cashless/model";
import { openLegacyLines, payoutLines, payoutSettled, type PayoutLine } from "@/lib/cashless/match";
import { assignDeductions, DEDUCTION_LABEL, duesCandidates, duesRateOf, type DeductionAlloc } from "@/lib/payment-deduction";
import { prepaidUseIndex } from "@/lib/payables/prepaid";
import { bankPayers, isLinked, linkedRefs, MANUAL_CATEGORY_LABEL, type BankLine, type BankMatchKind, type BankRef, type ManualCategory } from "./lines";

/**
 * 銀行の明細 1 行の照合の候補 (点数と理由つき。決めるのは人。サーバー・テストで共通の計算。import は型と計算の部品だけ)
 * ------------------------------------------------------------
 * 入金: ① もう記録してある入金 (振込の入金・決済会社の入金の消込・店舗の現金の預け入れ) に結び付ける
 *       ② お客様の振込 → 請求書に入金を登録 (振込依頼人名 × お客様の名前・フリガナ・担当者、請求の残り・複数の請求書の合計・
 *          振込手数料を差し引いた額・一部の入金)
 *       ③ カード・PayPay・商品券の換金・プレミアム分 → 入金待ちの入金をまとめて消込 (手数料 = 対象額 − 通帳の入金額)
 *       ④ 利息などは分類
 * 出金: ① もう記録してある支払 (支払完了の仕入・総合振込・精算済みの経費・定期の支払・店舗の現金の引き出し) に結び付ける
 *       ② 支払承認済みの仕入請求書 (仕入先の名前・フリガナ・口座名義 × 金額 (当方・先方負担の手数料も)・支払予定表の振込額)
 *       ③ 総合振込 (1 回分の合計。当方負担の手数料込みも) ④ 定期の支払 ⑤ 振込で精算する経費 ⑥ 振込手数料などは分類
 *       ⑦ 名前の合う仕入先で金額が合わないとき: 一部支払 (請求額より少ない) / 多い分を前払金 / 請求書のない前払金 (どれも「参考」・まとめての照合に入れない)
 */

export type BankActionKind = "payment" | "settle" | "link" | "pay_purchase" | "pay_transfer" | "pay_recurring" | "pay_expense" | "prepay" | "classify";

/** 仕入の支払で請求額と通帳の金額が合わないとき: partial = 一部支払 (最後の請求書を分け、残りは支払待ち) / over = 多い分を前払金に */
export type PurchasePayMode = "partial" | "over";

export interface Candidate {
  /** 行の中で一意 */
  key: string;
  action: BankActionKind;
  matchKind: BankMatchKind;
  title: string;
  score: number;
  reasons: string[];
  /** 注意 (差額など) */
  warn?: string;
  /** 結び付ける・作る記録の内訳 (画面に出す) */
  refs: BankRef[];
  /** 入金の登録: 請求書ごとの額 */
  allocs?: { invoiceId: string; amount: number }[];
  /** 入金の登録: 請求書のない残り (過入金) */
  rest?: number;
  /** 消込: 入金の ID */
  paymentIds?: string[];
  /** 消込: 以前の売上 (このシステムを使い始める前のカード・PayPay の決済) の取引の ID */
  legacyTxnIds?: string[];
  /** 結び付け: 種類と ID */
  links?: { type: string; id: string }[];
  purchaseIds?: string[];
  method?: PurchasePayMethod;
  /** 仕入の支払: 一部支払・多い分を前払金 */
  mode?: PurchasePayMode;
  /** 前払金: 仕入先と店舗 (会計データの部門) */
  supplierId?: string;
  storeId?: StoreId;
  batchId?: string;
  recurringKey?: string;
  expenseIds?: string[];
  category?: ManualCategory;
  /** 分類: 照合に残すメモ (人が書いたメモがなければこれ) */
  note?: string;
  /** 入金の登録: 振込のときに差し引かれた額 (回収値引・会費。src/lib/payment-deduction.ts) */
  deductions?: DeductionAlloc[];
  /** 消込: 決済会社の入金 (振込) の明細の記録 (cashless の payout。明細どおりの取引で消し込む) */
  payoutId?: string;
}

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const OPEN_INVOICE = new Set<Invoice["status"]>(["issued", "partially_paid", "overdue"]);
/** 差額を振込手数料とみなす上限 */
export const FEE_SLACK = 1000;

/** 摘要から名前の前に付く言葉 (振込・振替・ネットなど) を外す (NFKC のあと)。英数字の言葉は区切りがあるときだけ (名前の先頭を削らない) */
const PREFIX = [
  /^(?:口座振替|自動振替|振込|振替|入金|出金|フリコミ|フリカエ|コウザフリカエ|ジドウフリカエ|ニユウキン|ニュウキン|電信|デンシン)[\s　:：.]*/,
  /^(?:IB|ATM|ネツト|ネット|\d{2,})[\s　:：.]+/i,
  // インターネットバンキングの振込は「IBトウカイキキコウギ」「IBカ) セルモ」のように区切りなしで IB を付ける (肥後銀行)。カナ・法人の略号の前の IB だけ外す
  /^IB(?=[ァ-ヺ(（])/,
  /^[*＊・.:：]+\s*/,
];
export function payeeOf(l: Pick<BankLine, "payer" | "description">): string {
  let s = (l.payer || l.description || "").normalize("NFKC").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 6; i++) {
    const t = PREFIX.reduce((x, re) => x.replace(re, ""), s).trim();
    if (t === s) break;
    s = t;
  }
  return s;
}

const textOf = (l: Pick<BankLine, "payer" | "description" | "kindLabel">) => `${l.payer ?? ""} ${l.description} ${l.kindLabel ?? ""}`.normalize("NFKC").toUpperCase();

const HINT: Record<UncollectedKind, RegExp> = {
  paypay: /PAYPAY|ペイペイ/,
  card: /カ-ド|カード|CARD|JCB|VISA|ジエ-シ-ビ-|ジエーシービー|ミツイスミトモ|セゾン|ニコス|NICOS|ダイナ-ス|ダイナース|アメツクス|AMEX|タイムズ|タイムス|TIMES|パ-ク24|パーク24|PARK24|スクエア|SQUARE|エアペイ|AIRPAY|リクル-ト|リクルート|GMO|ストライプ|STRIPE|ラクテン|クレジツト|クレジット/,
  voucher: /県|ケンチヨウ|シヤクシヨ|市役所|ヤクバ|役場|シヨウコウカイ|ショウコウカイ|商工会|シヨウヒンケン|商品券|ジチタイ|(?:マチ|町)$/,
  premium: /県|ケンチヨウ|シヤクシヨ|市役所|ヤクバ|役場|シヨウコウカイ|ショウコウカイ|商工会|シヨウヒンケン|商品券|プレミアム/,
};
/** 決済の手数料の目安の率 (候補の並びにだけ使う。PayPay・カードは PayPay・カードの照合の設定の率 (+ 消費税) を使う = matchContext の feeRate) */
const FEE_RATE: Record<UncollectedKind, number> = { card: 0.0324, paypay: 0.02178, voucher: 0, premium: 0 };
const FEE_MAX_RATE: Record<UncollectedKind, number> = { card: 0.05, paypay: 0.04, voucher: 0, premium: 0 };

const FEE_WORDS = /手数料|テスウリヨウ|テスウリョウ/;
const INTEREST_WORDS = /利息|リソク|リシ|利子/;
const TAX_WORDS = /税|ゼイ|シヤカイホケン|社会保険|ネンキン|年金|ケンコウホケン|健康保険/;
const SALARY_WORDS = /給与|キユウヨ|キュウヨ|賞与|シヨウヨ/;
const DEBIT_WORDS = /振替|フリカエ|口座振替|引落|ヒキオトシ/;
/** 自社の口座の間の移動 (インターネットバンキングの資金移動・定期預金・積立) */
const INTERNAL_WORDS = /資金移動|シキンイドウ|預金振替|ヨキンフリカエ|定期預金|テイキヨキン|積立|ツミタテ/;
/** 「資金移動」は自社の口座の間の移動とは限らない (肥後銀行のインターネットバンキングは、ほかの会社・人への振込も「ＩＢ資金移動」と書く) */
const MOVE_WORDS = /資金移動|シキンイドウ/;
/** 借入・返済 (日本政策金融公庫・商工中金・保証協会の付く融資など) */
const LOAN_WORDS = /返済|ヘンサイ|ローン|貸付|カシツケ|国金|コクキン|公庫|ニツポンコウコ|セイサクキンユウ|商工中金|シヨウコウチユウキン|借入|カリイレ|融資|保証協会|ホシヨウキヨウカイ/;
// (短いカナの言葉は使わない: 「ユウシ」は「キユウシユウ」(九州) の中にもある)
/** 公共料金・通信・保険・リース (経費の記録と結び付かない引き落とし) */
const UTILITY_WORDS = /電気|デンキ|電力|デンリヨク|ガス|水道|スイドウ|電話|デンワ|NTT|ドコモ|DOCOMO|KDDI|ソフトバンク|SOFTBANK|保険|ホケン|共済|キヨウサイ|リ-ス|リース/;
const CASH_WORDS = /ATM|現金|ゲンキン|預入|アズケイレ|引出|ヒキダシ|カ-ド|カード/;

/** 以前の売上 (このシステムを使い始める前のカード・PayPay の決済。以前のシステムで計上済み) */
export interface LegacyItem {
  txnId: string;
  date: string;
  amount: number;
  kind: "card" | "paypay";
  storeId?: StoreId;
  label: string;
}

export interface MatchContext {
  db: Database;
  linked: Map<string, string>;
  payers: ReturnType<typeof bankPayers>;
  /** お客様ごとの未入金の請求書 (古い順) */
  openByCustomer: Map<string, Invoice[]>;
  /** 仕入先ごとの支払承認済みの請求書 (総合振込に入っていないもの。支払予定日の古い順) */
  approvedBySupplier: Map<string, PurchaseInvoice[]>;
  /** 決済会社などからの入金待ち */
  awaiting: Payment[];
  /** 以前の売上 (このシステムを使い始める前のカード・PayPay の決済) で、銀行への入金をまだ消し込んでいないもの */
  legacy: LegacyItem[];
  invoiceById: Map<string, Invoice>;
  customerName: Map<string, string>;
  customerById: Map<string, Customer>;
  /** 支払予定表 (月ごとに 1 回だけ作る) */
  planOf: (month: string) => ReturnType<typeof payPlan>;
  /** 決済の手数料の目安の率 (PayPay・カードの照合の設定。消費税を足す設定なら税込の率) */
  feeRate: Record<UncollectedKind, number>;
  /** 前払金の充当で支払完了にした仕入請求書 */
  prepaidPaid: Set<string>;
  /** まだ消し込んでいない決済会社の入金 (振込) の明細と、明細どおりの取引 (picked) */
  payouts: { payout: CashlessPayout; lines: PayoutLine[] }[];
  /** 自社の名前 (総合振込の振込元の依頼人名・帳票の会社名。資金移動の相手が自社かを見分ける) */
  ownNames: string[];
}

function feeRates(db: Database): Record<UncollectedKind, number> {
  const set = cashlessSettings(db);
  const of = (p: "paypay" | "card", fallback: number) => {
    const r = feeRateOf(set, p);
    return r === undefined ? fallback : (r / 100) * (feeTaxOf(set, p) ? 1 + FEE_TAX_RATE : 1);
  };
  return { ...FEE_RATE, paypay: of("paypay", FEE_RATE.paypay), card: of("card", FEE_RATE.card) };
}

export function matchContext(db: Database): MatchContext {
  const plans = new Map<string, ReturnType<typeof payPlan>>();
  const openByCustomer = new Map<string, Invoice[]>();
  for (const inv of db.invoices) {
    if (!OPEN_INVOICE.has(inv.status) || inv.total - inv.paidAmount <= 0) continue;
    const list = openByCustomer.get(inv.customerId) ?? [];
    list.push(inv);
    openByCustomer.set(inv.customerId, list);
  }
  for (const list of openByCustomer.values()) list.sort((a, b) => a.issueDate.localeCompare(b.issueDate) || a.number.localeCompare(b.number));
  const live = liveTransferOf(db.settings);
  const approvedBySupplier = new Map<string, PurchaseInvoice[]>();
  for (const p of db.purchases) {
    if (p.status !== "approved" || live.has(p.id)) continue;
    const list = approvedBySupplier.get(p.supplierId) ?? [];
    list.push(p);
    approvedBySupplier.set(p.supplierId, list);
  }
  for (const list of approvedBySupplier.values()) list.sort((a, b) => payDateOf(a).localeCompare(payDateOf(b)) || a.invoiceDate.localeCompare(b.invoiceDate));
  return {
    db,
    ownNames: [transferSender(db.settings)?.clientName, documentSettings(db).companyName].filter((x): x is string => Boolean(x && nameKey(x).length >= 2)),
    feeRate: feeRates(db),
    prepaidPaid: new Set(prepaidUseIndex(db.settings).keys()),
    linked: linkedRefs(db.settings),
    payers: bankPayers(db.settings),
    openByCustomer,
    approvedBySupplier,
    awaiting: db.payments.filter((p) => awaitsSettlement(p)).sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt)),
    payouts: cashlessPayouts(db)
      .filter((p) => !payoutSettled(db, p) && p.deposit > 0)
      .map((payout) => ({ payout, lines: payoutLines(db, payout).filter((x) => x.picked) })),
    legacy: openLegacyLines(db).map((x) => ({ txnId: x.txn.id, date: x.txn.date, amount: x.amount, kind: x.txn.method === "card" ? "card" : "paypay", ...(x.storeId ? { storeId: x.storeId } : {}), label: `${x.txn.date}${x.txn.time ? ` ${x.txn.time}` : ""} · ${PROVIDER_LABEL[x.txn.provider]} · 以前の売上 (12/1 より前の決済)${x.storeId ? ` · ${db.stores.find((s) => s.id === x.storeId)?.name ?? ""}` : ""}` })),
    invoiceById: new Map(db.invoices.map((i) => [i.id, i])),
    customerName: new Map(db.customers.map((c) => [c.id, c.name])),
    customerById: new Map(db.customers.map((c) => [c.id, c])),
    planOf: (m) => {
      let p = plans.get(m);
      if (!p) plans.set(m, (p = payPlan(db, m)));
      return p;
    },
  };
}

const within = (a: string, b: string, before: number, after: number) => {
  const d = dayDiff(b, a);
  return d >= -before && d <= after;
};

/** 小さな組み合わせ (n ≤ 14・k ≤ 4) で合計が target の組 (古い順に並べた配列の番号) */
function combos(values: number[], target: number, maxK = 4): number[][] {
  const n = Math.min(values.length, 14);
  const out: number[][] = [];
  const pick: number[] = [];
  const walk = (start: number, sum: number) => {
    if (out.length >= 3) return;
    if (sum === target && pick.length) {
      out.push([...pick]);
      return;
    }
    if (pick.length >= maxK || sum > target) return;
    for (let i = start; i < n; i++) {
      pick.push(i);
      walk(i + 1, sum + values[i]);
      pick.pop();
    }
  };
  walk(0, 0);
  return out;
}

/** 名前の近さと理由 (覚えた名前 = 1) */
function nameMatch(payee: string, names: (string | undefined)[], learned: boolean): { score: number; why?: string } {
  if (learned) return { score: 1, why: "前にこの名前の明細をこの相手の記録にしました" };
  let best = 0;
  let which = "";
  for (const n of names) {
    const s = nameScore(payee, n);
    if (s > best) {
      best = s;
      which = n ?? "";
    }
  }
  if (!best) return { score: 0 };
  return { score: best, why: best === 1 ? `名前が同じ (${which})` : best >= 0.85 ? `名前が一部同じ (${which})` : `名前の先頭が同じ (${which})` };
}

/* ---------------- 入金 ---------------- */

function invoiceRef(ctx: MatchContext, inv: Invoice, amount: number): BankRef {
  return { type: "invoice", id: inv.id, label: `${inv.number} ${ctx.customerName.get(inv.customerId) ?? ""} 様 (残り ${yen(inv.total - inv.paidAmount)})`, amount };
}

function customerCandidates(ctx: MatchContext, l: BankLine): Candidate[] {
  const payee = payeeOf(l);
  const key = nameKey(payee);
  const learnedId = key.length >= 2 ? ctx.payers.customers[key] : undefined;
  const out: Candidate[] = [];
  const amt = l.amount;
  for (const [customerId, invs] of ctx.openByCustomer) {
    const c = ctx.customerById.get(customerId);
    if (!c) continue;
    const names = [c.kana, c.name, c.representative, ...(c.contacts ?? []).flatMap((x) => [x.kana, x.name])];
    const nm = nameMatch(payee, names, learnedId === customerId);
    const rems = invs.map((i) => i.total - i.paidAmount);
    const total = rems.reduce((a, b) => a + b, 0);
    const dateOk = (list: Invoice[]) => list.every((i) => i.issueDate <= l.date) ? 0 : -6;
    const push = (kind: string, picked: number[], points: number, reasons: string[], opts: { partial?: boolean; rest?: number; deduct?: { collect_discount?: number; dues?: number } } = {}) => {
      const list = picked.map((i) => invs[i]);
      let left = amt - (opts.rest ?? 0);
      const filled = list.map((inv) => {
        const a = Math.min(inv.total - inv.paidAmount, left);
        left -= a;
        return { invoiceId: inv.id, amount: a, remaining: inv.total - inv.paidAmount };
      });
      const allocs = filled.filter((a) => a.amount > 0).map(({ invoiceId, amount }) => ({ invoiceId, amount }));
      // 振込のときに差し引かれた額 (回収値引 = 振込手数料・会費 = 安全協力会費など。お客様のご指示 2026-12-07)
      const deductions = opts.deduct ? assignDeductions(filled.map((f) => ({ invoiceId: f.invoiceId, remaining: f.remaining, alloc: f.amount })), opts.deduct) : undefined;
      if (opts.deduct && !deductions) return;
      const k = `pay:${customerId}:${list.map((i) => i.id).join("+")}:${kind}`;
      if (out.some((x) => x.key === k)) return;
      const dedText = (deductions ?? []).length ? `差し引かれた額は ${(["collect_discount", "dues"] as const).filter((kd) => opts.deduct?.[kd]).map((kd) => `${DEDUCTION_LABEL[kd]} ${yen(opts.deduct![kd]!)}`).join("・")} として消し込み (請求書の残りは 0 円)` : "";
      out.push({
        key: k,
        action: "payment",
        matchKind: "payment",
        title: `${c.name} 様の請求書 ${allocs.length} 件に入金を登録${deductions?.length ? ` (${deductions.map((d) => DEDUCTION_LABEL[d.kind]).filter((v, i, a) => a.indexOf(v) === i).join("・")}つき)` : ""}`,
        score: Math.round(nm.score * 60 + points + dateOk(list)),
        reasons: [...(nm.why ? [nm.why] : []), ...reasons, ...(dedText ? [dedText] : [])],
        ...(opts.rest ? { warn: `請求の残りより ${yen(opts.rest)} 多い入金です。残りは請求書のない入金として理由を残します`, rest: opts.rest } : {}),
        refs: allocs.map((a) => invoiceRef(ctx, ctx.invoiceById.get(a.invoiceId)!, a.amount)),
        allocs,
        ...(deductions?.length ? { deductions } : {}),
      });
    };
    const strong = nm.score >= 0.6;
    // 1 件の請求の残りと同じ (古いものを先に)
    const single = rems.findIndex((r) => r === amt);
    if (single >= 0) push("exact", [single], strong ? 40 : 22, [`請求の残り ${yen(amt)} と同じ金額`]);
    if (!strong) continue;
    // 古い順の合計・組み合わせ
    let run = 0;
    for (let i = 0; i < invs.length; i++) {
      run += rems[i];
      if (i > 0 && run === amt) push("sum", invs.slice(0, i + 1).map((_, k) => k), 36, [`古い請求書 ${i + 1} 件の残りの合計 ${yen(amt)} と同じ`]);
    }
    for (const set of combos(rems, amt)) if (set.length > 1) push("combo", set, 32, [`請求書 ${set.length} 件の残りの合計 ${yen(amt)} と同じ`]);
    // 振込手数料を差し引いた額 → 差額は「回収値引」(お客様のご指示 2026-12-07)
    for (const f of BANK_FEES) {
      const sets = combos(rems, amt + f, 3);
      for (const set of sets) push(`fee${f}`, set, 30, [`請求の残り ${yen(amt + f)} から ${yen(f)} 少ない (振込手数料の差し引き)`], { deduct: { collect_discount: f } });
      if (sets.length) break;
    }
    // 安全協力会費など (請求額の %。お客様の請求の条件 duesRate) と振込手数料を差し引いた額 → 「会費」+「回収値引」
    const rate = duesRateOf(c.billingTerms?.duesRate);
    if (rate) {
      // 請求書の組: 古い順の 1 件目から n 件目まで・1 件ずつ・2 件の組 (14 件まで)
      const n = Math.min(invs.length, 14);
      const seen = new Set<string>();
      const sets: number[][] = [];
      const add = (set: number[]) => {
        const key = set.join(",");
        if (seen.has(key)) return;
        seen.add(key);
        sets.push(set);
      };
      for (let i = 0; i < n; i++) add(Array.from({ length: i + 1 }, (_, k) => k));
      for (let i = 0; i < n; i++) add([i]);
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) add([i, j]);
      for (const set of sets) {
        const t = set.reduce((a, i) => a + rems[i], 0);
        const short = t - amt;
        if (short <= 0) continue;
        for (const dues of duesCandidates(t, rate)) {
          const fee = short - dues;
          if (fee !== 0 && !BANK_FEES.includes(fee)) continue;
          push(`dues${dues}`, set, 34, [`請求の残り ${yen(t)} から 会費 ${yen(dues)} (請求額の ${rate}%)${fee ? ` と振込手数料 ${yen(fee)}` : ""} を差し引いた額`], { deduct: { dues, ...(fee ? { collect_discount: fee } : {}) } });
          break;
        }
      }
    }
    // 一部の入金・多い入金
    if (amt < total && !out.some((x) => x.key.startsWith(`pay:${customerId}:`))) push("partial", invs.map((_, i) => i), 12, [`請求の残り (合計 ${yen(total)}) の一部の入金`], { partial: true });
    if (amt > total) push("over", invs.map((_, i) => i), 8, [`請求の残りの合計 ${yen(total)} より多い入金`], { rest: amt - total });
  }
  return out;
}

/** 現金の預け入れ (ATM など)。決済会社・商品券の発行元からの振込ではない */
const CASH_DEPOSIT = /ATM|現金|ゲンキン|預入|アズケイレ/;

function settlementCandidates(ctx: MatchContext, l: BankLine): Candidate[] {
  const text = textOf(l);
  if (CASH_DEPOSIT.test(text)) return [];
  const hinted = (Object.keys(HINT) as UncollectedKind[]).filter((k) => HINT[k].test(`${text} ${payeeOf(l).toUpperCase()}`));
  const amt = l.amount;
  // 入金待ち (このシステムの入金の記録) と以前の売上 (12/1 より前の決済) を日付の順に並べる
  type Item = { id: string; date: string; amount: number; payment?: Payment; legacy?: LegacyItem };
  const items: (Item & { kind: UncollectedKind; store: string; issuer: string })[] = [];
  for (const p of ctx.awaiting) {
    const kind = uncollectedKind(p);
    if (!kind) continue;
    items.push({ id: `p:${p.id}`, date: p.date, amount: uncollectedAmount(p), payment: p, kind, store: ctx.invoiceById.get(p.invoiceId)?.storeId ?? "", issuer: kind === "voucher" ? (p.voucher?.issuer ?? "") : "" });
  }
  for (const x of ctx.legacy) items.push({ id: `l:${x.txnId}`, date: x.date, amount: x.amount, legacy: x, kind: x.kind, store: x.storeId ?? "", issuer: "" });
  items.sort((a, b) => a.date.localeCompare(b.date));
  const groups = new Map<string, { kind: UncollectedKind; label: string; list: Item[] }>();
  for (const it of items) {
    if (it.date > l.date) continue;
    const { kind, store, issuer } = it;
    if (hinted.length && !hinted.includes(kind)) continue;
    for (const [gk, label] of [[`${kind}|${issuer}`, `${UNCOLLECTED_LABEL[kind]}${issuer ? ` (${issuer})` : ""}`], [`${kind}|${issuer}|${store}`, `${UNCOLLECTED_LABEL[kind]}${issuer ? ` (${issuer})` : ""}・${ctx.db.stores.find((s) => s.id === store)?.name ?? ""}`]] as const) {
      const g = groups.get(gk) ?? { kind, label, list: [] };
      g.list.push(it);
      groups.set(gk, g);
    }
  }
  const best: (Candidate & { sig: string })[] = [];
  const seen = new Set<string>();
  for (const g of groups.values()) {
    const list = g.list;
    const pre = [0];
    for (const p of list) pre.push(pre[pre.length - 1] + p.amount);
    // 続けて並んだ入金待ち (日付の順) の合計 − 通帳の入金額 = 手数料 が 0 円〜上限のもの。合計は i を戻すほど増えるので、上限を超えたら止める
    const cap = amt / (1 - Math.min(0.5, FEE_MAX_RATE[g.kind])) + 990;
    for (let j = list.length - 1; j >= 0; j--) {
      for (let i = j; i >= 0; i--) {
        const gross = pre[j + 1] - pre[i];
        if (gross > cap) break;
        const fee = gross - amt;
        if (fee < 0) continue;
        const rate = gross ? fee / gross : 0;
        const maxFee = Math.max(gross * FEE_MAX_RATE[g.kind], g.kind === "voucher" || g.kind === "premium" ? 990 : 0);
        if (fee > maxFee) continue;
        // 振込人の名前に決済会社・発行元の言葉がなければ、合計が近いだけの組み合わせ (お客様の振込と取り違えやすい) なので低くする
        let score = hinted.length ? 45 : 22;
        if (hinted.includes(g.kind)) score += 30;
        if (fee === 0) score += g.kind === "voucher" || g.kind === "premium" ? 20 : 6;
        else if (ctx.feeRate[g.kind] > 0) score += Math.max(0, 15 - Math.abs(rate - ctx.feeRate[g.kind]) * 400);
        if (i === 0) score += 5;
        const lastDate = list[j].date;
        score += dayDiff(lastDate, l.date) <= 45 ? 8 : -10;
        const run = list.slice(i, j + 1);
        const ids = run.flatMap((x) => (x.payment ? [x.payment.id] : []));
        const lg = run.flatMap((x) => (x.legacy ? [x.legacy.txnId] : []));
        const sig = run.map((x) => x.id).sort().join("+");
        if (seen.has(sig)) continue;
        seen.add(sig);
        best.push({
          sig,
          key: `stl:${sig.slice(0, 120)}:${run.length}`,
          action: "settle",
          matchKind: "settlement",
          title: `${g.label}の入金待ち ${run.length} 件${lg.length ? ` (うち以前の売上 ${lg.length} 件)` : ""}をまとめて消込`,
          score: Math.round(score),
          reasons: [`${list[i].date}〜${list[j].date} の入金待ち ${run.length} 件の合計 ${yen(gross)}`, ...(fee ? [`手数料 ${yen(fee)} (${(rate * 100).toFixed(2)}%)`] : ["手数料なし (対象額と同じ)"]), ...(hinted.includes(g.kind) ? ["摘要が決済の種類と合う"] : hinted.length ? [] : ["振込人の名前に決済会社・発行元の言葉がない (合計が近いだけ)"]), ...(lg.length ? ["12/1 より前の決済は以前のシステムで計上した売上の入金として記録"] : [])],
          refs: run.map((x) => (x.payment ? { type: "payment", id: x.payment.id, label: `${ctx.invoiceById.get(x.payment.invoiceId)?.number ?? ""} ${ctx.customerName.get(ctx.invoiceById.get(x.payment.invoiceId)?.customerId ?? "") ?? ""} 様 ${x.date}`, amount: x.amount } : { type: "cashless_txn", id: x.legacy!.txnId, label: x.legacy!.label, amount: x.amount })),
          paymentIds: ids,
          ...(lg.length ? { legacyTxnIds: lg } : {}),
        });
      }
    }
  }
  return best
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((c) => {
      const { sig, ...rest } = c;
      void sig;
      return rest;
    });
}

/**
 * 決済会社の入金 (振込) の明細 (PayPay・タイムズペイの明細の取込で作った記録) と同じ額の銀行の入金: 明細どおりの取引でまとめて消し込む。
 * 明細の振込日と通帳の日付が近く (前 2 日〜後 3 日)、明細の取引 (振込日の同じ取引) の合計 − 振込金額 = 手数料 が 0 円以上で、明細の手数料と同じか近いもの
 */
function payoutCandidates(ctx: MatchContext, l: BankLine): Candidate[] {
  const out: Candidate[] = [];
  const text = `${textOf(l)} ${payeeOf(l).toUpperCase()}`;
  for (const { payout, lines } of ctx.payouts) {
    if (payout.deposit !== l.amount || !within(l.date, payout.date, 2, 3) || !lines.length) continue;
    const gross = lines.reduce((a, x) => a + x.amount, 0);
    const fee = gross - payout.deposit;
    if (fee < 0) continue;
    const kind: UncollectedKind = payout.provider === "paypay" ? "paypay" : "card";
    const hinted = HINT[kind].test(text);
    // 明細に書かれた売上金額・手数料と合うか (合わなければ明細の取引が足りない・多い)
    const grossOk = payout.gross === undefined || payout.gross === gross;
    const feeOk = payout.fee === undefined || payout.fee + (payout.transferFee ?? 0) === fee;
    const legacy = lines.filter((x) => x.legacy);
    // 決済会社の明細に書かれた振込どおりなので、合計が近いだけの組み合わせ (settlementCandidates) より上にする
    let score = 96 + (hinted ? 6 : 0) - Math.abs(dayDiff(payout.date, l.date)) * 2;
    if (grossOk && feeOk) score += 8;
    else score -= 30;
    out.push({
      key: `pout:${payout.id}`,
      action: "settle",
      matchKind: "settlement",
      title: `${PROVIDER_LABEL[payout.provider]}の入金 (${payout.date}) を明細どおりに消込 (${lines.length} 件${legacy.length ? `・うち以前の売上 ${legacy.length} 件` : ""})`,
      score: Math.round(score),
      reasons: [
        `${PROVIDER_LABEL[payout.provider]}の入金の明細 ${payout.date} 振込金額 ${yen(payout.deposit)} と同じ`,
        `明細の取引 ${lines.length} 件の合計 ${yen(gross)}・手数料 ${yen(fee)}${gross ? ` (${((fee / gross) * 100).toFixed(2)}%)` : ""}`,
        ...(hinted ? ["摘要が決済会社と合う"] : ["振込人の名前に決済会社の言葉がない"]),
        ...(legacy.length ? ["12/1 より前の決済は以前のシステムで計上した売上の入金として記録"] : []),
      ],
      ...(!grossOk || !feeOk ? { warn: `明細の${!grossOk ? `売上金額 ${yen(payout.gross!)}` : ""}${!grossOk && !feeOk ? "・" : ""}${!feeOk ? `手数料 ${yen((payout.fee ?? 0) + (payout.transferFee ?? 0))}` : ""} と、取り込んだ取引の合計が合いません。PayPay・カードの照合の画面で取引を確かめてください` } : {}),
      refs: lines.map((x) => (x.payment ? { type: "payment", id: x.payment.id, label: `${x.invoice?.number ?? ""} ${ctx.customerName.get(x.invoice?.customerId ?? "") ?? ""} 様 ${x.txn.date}`, amount: x.amount } : { type: "cashless_txn", id: x.txn.id, label: `${x.txn.date}${x.txn.time ? ` ${x.txn.time}` : ""} · 以前の売上 (12/1 より前の決済)`, amount: x.amount })),
      paymentIds: lines.flatMap((x) => (x.payment ? [x.payment.id] : [])),
      ...(legacy.length ? { legacyTxnIds: legacy.map((x) => x.txn.id) } : {}),
      payoutId: payout.id,
    });
  }
  return out;
}

function depositLinks(ctx: MatchContext, l: BankLine): Candidate[] {
  const out: Candidate[] = [];
  const { db } = ctx;
  const amt = l.amount;
  const payee = payeeOf(l);
  // 決済会社などの入金を消込済み (1 回の振込の記録)
  for (const b of settlementsOf(db.settings)) {
    if (batchDeposit(b) !== amt || !within(l.date, b.date, 5, 5) || isLinked(ctx.linked, "settlement", b.id, l.id)) continue;
    out.push({ key: `link:stl:${b.id}`, action: "link", matchKind: "settlement", title: `消込済みの入金 (${b.date} · ${batchCount(b)} 件) に結び付け`, score: 92 - Math.abs(dayDiff(b.date, l.date)), reasons: [`通帳の入金額 ${yen(amt)} と同じ`, `消込の日 ${b.date}`], refs: [{ type: "settlement", id: b.id, label: `${b.kinds.map((k) => UNCOLLECTED_LABEL[k]).join("・")} ${b.date} 対象 ${yen(batchGrossAll(b))}・手数料 ${yen(b.fee)}`, amount: batchDeposit(b) }], links: [{ type: "settlement", id: b.id }] });
  }
  // 振込の入金をもう登録してある (請求書の画面の「入金を登録」)
  const transfers = db.payments.filter((p) => p.method === "transfer" && within(l.date, p.date, 7, 7) && !isLinked(ctx.linked, "payment", p.id, l.id));
  const byCustomer = new Map<string, Payment[]>();
  for (const p of transfers) {
    const cid = ctx.invoiceById.get(p.invoiceId)?.customerId ?? "";
    byCustomer.set(cid, [...(byCustomer.get(cid) ?? []), p]);
  }
  for (const [cid, list] of byCustomer) {
    const c = ctx.customerById.get(cid);
    const nm = nameMatch(payee, [c?.kana, c?.name, c?.representative], ctx.payers.customers[nameKey(payee)] === cid);
    for (const set of combos(list.map((p) => p.amount), amt, 3)) {
      const ps = set.map((i) => list[i]);
      out.push({ key: `link:pay:${ps.map((p) => p.id).join("+")}`, action: "link", matchKind: "payment", title: `登録済みの入金 (${c?.name ?? ""} 様) に結び付け`, score: Math.round(70 + nm.score * 25 - Math.abs(dayDiff(ps[0].date, l.date))), reasons: [...(nm.why ? [nm.why] : []), `登録済みの振込の入金 ${ps.length} 件の合計 ${yen(amt)} と同じ`], refs: ps.map((p) => ({ type: "payment", id: p.id, label: `${ctx.invoiceById.get(p.invoiceId)?.number ?? ""} ${c?.name ?? ""} 様 ${p.date}`, amount: p.amount })), links: ps.map((p) => ({ type: "payment", id: p.id })) });
    }
  }
  // 店舗の現金の預け入れ (現金出納帳の「銀行預入」)
  const text = textOf(l);
  for (const c of db.cashEntries) {
    if (c.direction !== "out" || c.account !== CASH_OUT_ACCOUNTS[0] || c.amount !== amt || !within(l.date, c.date, 1, 5) || isLinked(ctx.linked, "cash", c.id, l.id)) continue;
    const store = db.stores.find((s) => s.id === c.storeId);
    out.push({ key: `link:cash:${c.id}`, action: "link", matchKind: "cash", title: `${store?.name ?? ""}の現金の預け入れ (${c.number}) に結び付け`, score: 80 + (CASH_WORDS.test(text) ? 8 : 0) - Math.abs(dayDiff(c.date, l.date)), reasons: [`現金出納帳の銀行預入 ${yen(amt)} (${c.date}) と同じ`], refs: [{ type: "cash", id: c.id, label: `${store?.name ?? ""} ${c.number} ${c.date} 銀行預入`, amount: c.amount }], links: [{ type: "cash", id: c.id }] });
  }
  return out;
}

/* ---------------- 出金 ---------------- */

function purchaseRef(ctx: MatchContext, p: PurchaseInvoice): BankRef {
  return { type: "purchase", id: p.id, label: `${p.number} ${ctx.db.suppliers.find((s) => s.id === p.supplierId)?.name ?? ""} (支払予定日 ${payDateOf(p)})`, amount: p.amount };
}

function purchaseCandidates(ctx: MatchContext, l: BankLine): Candidate[] {
  const { db } = ctx;
  const payee = payeeOf(l);
  const key = nameKey(payee);
  const learnedId = key.length >= 2 ? ctx.payers.suppliers[key] : undefined;
  const amt = l.amount;
  const debit = DEBIT_WORDS.test(textOf(l));
  const out: Candidate[] = [];
  const months = [l.date.slice(0, 7), new Date(Date.UTC(Number(l.date.slice(0, 4)), Number(l.date.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7)];
  const plans = months.map((m) => ctx.planOf(m));
  for (const [supplierId, list] of ctx.approvedBySupplier) {
    const s = db.suppliers.find((x) => x.id === supplierId);
    if (!s) continue;
    const nm = nameMatch(payee, [s.kana, s.name, s.payProfile?.bank?.holder], learnedId === supplierId);
    const usual = purchaseMethodOf({ status: "approved" } as PurchaseInvoice, s);
    const method: PurchasePayMethod = usual && usual !== "bulk_transfer" && usual !== "cash" ? usual : debit ? "debit" : "transfer";
    const fee = Math.max(0, s.payProfile?.fee ?? 0);
    const theirs = s.payProfile?.feeBearer === "theirs";
    const push = (ps: PurchaseInvoice[], points: number, reasons: string[], diff = 0) => {
      const k = `pur:${ps.map((p) => p.id).join("+")}`;
      if (out.some((x) => x.key === k)) return;
      const near = ps.some((p) => Math.abs(dayDiff(payDateOf(p), l.date)) <= 10) ? 6 : 0;
      out.push({
        key: k,
        action: "pay_purchase",
        matchKind: "purchase",
        title: `${s.name} の仕入請求書 ${ps.length} 枚を支払完了`,
        score: Math.round(nm.score * 55 + points + near),
        reasons: [...(nm.why ? [nm.why] : []), ...reasons],
        ...(diff ? { warn: `請求額の合計との差額 ${yen(Math.abs(diff))} は${diff > 0 ? "当方負担の振込手数料 (引落に含まれている)" : "先方負担の振込手数料 (差し引いて振り込んだ)"}として扱います` } : {}),
        refs: ps.map((p) => purchaseRef(ctx, p)),
        purchaseIds: ps.map((p) => p.id),
        method,
        supplierId,
      });
    };
    const vals = list.map((p) => p.amount);
    const strong = nm.score >= 0.6;
    const single = list.findIndex((p) => p.amount === amt);
    if (single >= 0) push([list[single]], strong ? 40 : 20, [`請求額 ${yen(amt)} と同じ`]);
    if (strong) {
      for (const set of combos(vals, amt)) if (set.length > 1) push(set.map((i) => list[i]), 34, [`請求書 ${set.length} 枚の合計 ${yen(amt)} と同じ`]);
      const fees = [...new Set([fee, ...BANK_FEES].filter((f) => f > 0))];
      for (const f of fees) {
        // 当方負担: 請求額 + 手数料 が 1 行で引き落とされた
        for (const set of combos(vals, amt - f, 3)) push(set.map((i) => list[i]), 30, [`請求額 ${yen(amt - f)} + 手数料 ${yen(f)}`], f);
        // 先方負担: 請求額 − 手数料 を振り込んだ
        if (theirs || f === fee) for (const set of combos(vals, amt + f, 3)) push(set.map((i) => list[i]), theirs ? 32 : 24, [`請求額 ${yen(amt + f)} から先方負担の手数料 ${yen(f)} を差し引いた額`], -f);
      }
    }
    // 支払予定表の振込額 (相殺・調整・手数料のあとの額)
    for (const plan of plans) {
      for (const g of plan.groups) {
        for (const r of g.rows) {
          if (r.supplierId !== supplierId || !(r.transfer === amt || r.outflow === amt)) continue;
          const ps = r.purchases.filter((p) => list.some((x) => x.id === p.id));
          if (!ps.length) continue;
          const sum = ps.reduce((a, p) => a + p.amount, 0);
          push(ps, 34, [`支払予定表 (${plan.month}) の${r.transfer === amt ? "振込額" : "口座から出る額"} ${yen(amt)} と同じ${r.offset ? ` (相殺 ${yen(r.offset)})` : ""}`], amt - sum);
        }
      }
    }
    // 名前は合うが金額が合わない: 支払予定日の古い順に払い、払いきれない請求書を一部支払に / 全部払って多い分を前払金に (どちらも参考)
    if (strong && !out.some((c) => c.supplierId === supplierId)) {
      const total = vals.reduce((a, b) => a + b, 0);
      const base = { action: "pay_purchase" as const, matchKind: "purchase" as const, supplierId, method };
      if (amt < total - FEE_SLACK) {
        const take: PurchaseInvoice[] = [];
        let left = amt;
        for (const p of list) {
          if (left <= 0) break;
          take.push(p);
          left -= Math.min(left, p.amount);
        }
        const last = take.at(-1)!;
        const paid = amt - take.slice(0, -1).reduce((a, p) => a + p.amount, 0);
        if (paid > 0 && paid < last.amount) {
          out.push({ ...base, key: `pur:${take.map((p) => p.id).join("+")}:part`, mode: "partial", title: `${s.name} の仕入請求書を一部支払 (${last.number} は ${yen(paid)} を支払い、残り ${yen(last.amount - paid)} は支払待ち)`, score: Math.round(nm.score * 55 + 4), reasons: [...(nm.why ? [nm.why] : []), `支払待ちの請求額の合計 ${yen(total)} より ${yen(total - amt)} 少ない`], warn: "一部支払: 請求書を「支払った分」と「残り」に分けます (残りは支払待ちのまま)。訂正の請求書が届く・請求額の誤りのときは、先に仕入請求書の「金額・内容の訂正」で直してください", refs: take.map((p) => purchaseRef(ctx, p)), purchaseIds: take.map((p) => p.id) });
        }
      } else if (amt > total + FEE_SLACK) {
        out.push({ ...base, key: `pur:${list.map((p) => p.id).join("+")}:over`, mode: "over", title: `${s.name} の仕入請求書 ${list.length} 枚を支払完了し、多い ${yen(amt - total)} を前払金に`, score: Math.round(nm.score * 55 + 2), reasons: [...(nm.why ? [nm.why] : []), `支払待ちの請求額の合計 ${yen(total)} より ${yen(amt - total)} 多い`], warn: `多い分 ${yen(amt - total)} は前払金 (仕入先への過払い) として残し、あとで届いた請求書に充当します。振込手数料・相殺のときは「支払の管理」の支払予定表で相殺・調整を入れてください`, refs: list.map((p) => purchaseRef(ctx, p)), purchaseIds: list.map((p) => p.id) });
      }
    }
  }
  return out;
}

/** 請求書のない仕入先への出金 → 前払金として記録 (名前が合い、支払待ちの請求書で照合の候補がない仕入先。参考) */
function prepaidCandidates(ctx: MatchContext, l: BankLine, taken: Set<string>): Candidate[] {
  const { db } = ctx;
  const payee = payeeOf(l);
  const key = nameKey(payee);
  if (key.length < 2) return [];
  const learnedId = ctx.payers.suppliers[key];
  const debit = DEBIT_WORDS.test(textOf(l));
  const out: Candidate[] = [];
  for (const s of db.suppliers) {
    if (s.active === false || taken.has(s.id)) continue;
    const nm = nameMatch(payee, [s.kana, s.name, s.payProfile?.bank?.holder], learnedId === s.id);
    if (nm.score < 0.6) continue;
    const usual = s.payMethod;
    const method: PurchasePayMethod = usual && usual !== "bulk_transfer" && usual !== "cash" ? usual : debit ? "debit" : "transfer";
    const last = db.purchases.filter((p) => p.supplierId === s.id).sort((a, b) => b.invoiceDate.localeCompare(a.invoiceDate))[0];
    const storeId = last?.storeId ?? db.stores.find((x) => x.kind === "hq")?.id ?? "hq";
    out.push({ key: `pre:${s.id}`, action: "prepay", matchKind: "prepaid", title: `${s.name} への前払金として記録`, score: Math.round(nm.score * 55), reasons: [...(nm.why ? [nm.why] : []), ctx.approvedBySupplier.has(s.id) ? "支払待ちの請求書に金額の合うものがない" : "支払待ちの請求書がない"], warn: "請求書が届く前に払ったお金として記録します。請求書が届いたら、仕入先の画面の「前払金」で請求書に充当します", refs: [{ type: "supplier", id: s.id, label: s.name, amount: l.amount }], supplierId: s.id, storeId, method });
  }
  return out;
}

function transferCandidates(ctx: MatchContext, l: BankLine): Candidate[] {
  const out: Candidate[] = [];
  for (const b of transferBatches(ctx.db.settings)) {
    if (b.cancelled) continue;
    const ours = b.rows.reduce((a, r) => a + (r.feeBearer === "ours" ? r.fee : 0), 0);
    const diff = l.amount - b.total;
    const ok = diff === 0 || diff === ours || (diff > 0 && diff <= b.count * 880);
    if (!ok || !within(l.date, b.date, 5, 7)) continue;
    if (isLiveBatch(b)) {
      out.push({ key: `bt:${b.id}`, action: "pay_transfer", matchKind: "transfer_batch", title: `総合振込 ${b.no} を支払完了 (${b.count} 件)`, score: 90 - Math.abs(dayDiff(b.date, l.date)), reasons: [`総合振込 ${b.no} (振込指定日 ${b.date}) の合計 ${yen(b.total)}${diff ? ` + 手数料 ${yen(diff)}` : " と同じ"}`], ...(diff && diff !== ours ? { warn: `差額 ${yen(diff)} は振込手数料として扱います` } : {}), refs: [{ type: "transfer_batch", id: b.id, label: `総合振込 ${b.no} ${b.date} ${b.count} 件`, amount: b.total }], batchId: b.id });
    } else if (b.paid && !isLinked(ctx.linked, "transfer_batch", b.id, l.id)) {
      out.push({ key: `link:bt:${b.id}`, action: "link", matchKind: "transfer_batch", title: `支払完了の総合振込 ${b.no} に結び付け`, score: 88 - Math.abs(dayDiff(b.paid.date, l.date)), reasons: [`総合振込 ${b.no} の合計 ${yen(b.total)}${diff ? ` + 手数料 ${yen(diff)}` : " と同じ"}`], refs: [{ type: "transfer_batch", id: b.id, label: `総合振込 ${b.no} ${b.paid.date} 支払完了`, amount: b.total }], links: [{ type: "transfer_batch", id: b.id }] });
    }
  }
  out.push(...transferFeeCandidates(ctx, l));
  return out;
}

/**
 * 総合振込の手数料が振込とは別の行で引かれたとき (銀行の明細の「手数料」の行 = 振込先ごとの手数料の合計) の分類の候補。
 * 先方負担の分は請求額 (消込額) から差し引いて払っているので、支払手数料になるのは当方負担の分だけ
 */
function transferFeeCandidates(ctx: MatchContext, l: BankLine): Candidate[] {
  const out: Candidate[] = [];
  for (const b of transferBatches(ctx.db.settings)) {
    if (b.cancelled) continue;
    const ours = b.rows.reduce((a, r) => a + (r.feeBearer === "ours" ? r.fee : 0), 0);
    const all = b.rows.reduce((a, r) => a + r.fee, 0);
    if (!all || (l.amount !== all && l.amount !== ours) || l.amount === b.total) continue;
    if (!within(l.date, b.paid?.date ?? b.date, 3, 3)) continue;
    const theirs = l.amount === all ? all - ours : 0;
    const split = theirs ? `当方負担 ${yen(ours)}・先方負担 ${yen(theirs)} (先方負担の分は請求額から差し引いて払った分)` : `当方負担 ${yen(ours)}`;
    out.push({ key: `btfee:${b.id}`, action: "classify", matchKind: "manual", title: `総合振込 ${b.no} の振込手数料として「${MANUAL_CATEGORY_LABEL.fee}」に分類`, score: 86 - Math.abs(dayDiff(b.paid?.date ?? b.date, l.date)), reasons: [`総合振込 ${b.no} (振込指定日 ${b.date}・${b.count} 件) の手数料の合計 ${yen(l.amount)} と同じ`, split], refs: [], category: "fee", note: `総合振込 ${b.no} の振込手数料 (${split})`.slice(0, 200) });
  }
  return out;
}

function recurringCandidates(ctx: MatchContext, l: BankLine): Candidate[] {
  const { db } = ctx;
  const out: Candidate[] = [];
  const payee = payeeOf(l);
  const m = l.date.slice(0, 7);
  const prev = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
  const next = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1)).toISOString().slice(0, 7);
  const book = recurringOf(db.settings);
  for (const r of recurringRows(db, prev, next)) {
    if (r.purchase) continue;
    const s = r.item.supplierId ? db.suppliers.find((x) => x.id === r.item.supplierId) : undefined;
    const nm = nameMatch(payee, [r.item.name, s?.kana, s?.name], Boolean(s && ctx.payers.suppliers[nameKey(payee)] === s.id));
    const near = Math.abs(dayDiff(r.date, l.date));
    if (r.status === "paid") {
      if (r.amount === l.amount && near <= 4 && !isLinked(ctx.linked, "recurring", r.key, l.id)) out.push({ key: `link:rec:${r.key}`, action: "link", matchKind: "recurring", title: `支払済みの定期の支払 (${r.item.name} ${r.month}) に結び付け`, score: 82 + Math.round(nm.score * 10) - near, reasons: [`記録した金額 ${yen(r.amount)}・日付 ${r.date}`], refs: [{ type: "recurring", id: r.key, label: `${r.item.name} ${r.month}`, amount: r.amount }], links: [{ type: "recurring", id: r.key }] });
      continue;
    }
    if (r.status !== "planned" || near > 10) continue;
    const sameAmount = r.item.amount > 0 && r.item.amount === l.amount;
    if (!sameAmount && nm.score < 0.6) continue;
    if (book.done[r.key]) continue;
    out.push({ key: `rec:${r.key}`, action: "pay_recurring", matchKind: "recurring", title: `定期の支払 (${r.item.name} ${r.month}) を支払済みに`, score: Math.round((sameAmount ? 45 : 20) + nm.score * 40 - near), reasons: [...(nm.why ? [nm.why] : []), sameAmount ? `いつもの金額 ${yen(l.amount)} と同じ` : `いつもの金額 ${r.item.amount ? yen(r.item.amount) : "未定"} (通帳の金額で記録します)`, `予定日 ${r.date}`], refs: [{ type: "recurring", id: r.key, label: `${r.item.name} ${r.month}`, amount: l.amount }], recurringKey: r.key });
  }
  return out;
}

function expenseCandidates(ctx: MatchContext, l: BankLine): Candidate[] {
  const { db } = ctx;
  const out: Candidate[] = [];
  const payee = payeeOf(l);
  const byUser = new Map<string, typeof db.expenses>();
  for (const e of db.expenses) {
    if (e.status !== "approved" || e.paymentMethod !== "transfer") continue;
    byUser.set(e.submittedBy, [...(byUser.get(e.submittedBy) ?? []), e]);
  }
  for (const [uid, list] of byUser) {
    const u = db.users.find((x) => x.id === uid);
    const nm = nameMatch(payee, [u?.kana, u?.name], false);
    list.sort((a, b) => a.date.localeCompare(b.date));
    const vals = list.map((e) => e.amount);
    const sets = [...combos(vals, l.amount), ...(nm.score >= 0.6 ? BANK_FEES.flatMap((f) => combos(vals, l.amount - f, 3).map((s) => [...s, -f])) : [])];
    for (const raw of sets) {
      const fee = raw[raw.length - 1] < 0 ? -raw[raw.length - 1] : 0;
      const set = fee ? raw.slice(0, -1) : raw;
      const es = set.map((i) => list[i]);
      if (nm.score < 0.6 && es.length > 1) continue;
      const k = `exp:${es.map((e) => e.id).join("+")}`;
      if (out.some((x) => x.key === k)) continue;
      out.push({ key: k, action: "pay_expense", matchKind: "expense", title: `${u?.name ?? ""} さんの経費 ${es.length} 件を精算済みに`, score: Math.round(nm.score * 50 + (fee ? 25 : 35)), reasons: [...(nm.why ? [nm.why] : []), `振込で精算する経費の合計 ${yen(l.amount - fee)}${fee ? ` + 手数料 ${yen(fee)}` : " と同じ"}`], ...(fee ? { warn: `差額 ${yen(fee)} は振込手数料として扱います` } : {}), refs: es.map((e) => ({ type: "expense", id: e.id, label: `${e.number} ${e.vendor} ${e.date}`, amount: e.amount })), expenseIds: es.map((e) => e.id) });
    }
  }
  return out;
}

function withdrawalLinks(ctx: MatchContext, l: BankLine): Candidate[] {
  const { db } = ctx;
  const out: Candidate[] = [];
  const payee = payeeOf(l);
  // 支払完了にしてある仕入 (同じ仕入先・同じ支払日の合計 + 手数料まで)
  // 前払金の充当で支払完了にした請求書は、お金が出たのは前払金の日なので結び付けない
  const paid = db.purchases.filter((p) => p.status === "paid" && p.payMethod !== "cash" && p.payMethod !== "bulk_transfer" && p.paidAt && within(l.date, p.paidAt, 5, 5) && !isLinked(ctx.linked, "purchase", p.id, l.id) && !ctx.prepaidPaid.has(p.id));
  const groups = new Map<string, PurchaseInvoice[]>();
  for (const p of paid) groups.set(`${p.supplierId}|${p.paidAt}`, [...(groups.get(`${p.supplierId}|${p.paidAt}`) ?? []), p]);
  for (const ps of groups.values()) {
    const sum = ps.reduce((a, p) => a + p.amount, 0);
    const diff = l.amount - sum;
    if (!(diff === 0 || (Math.abs(diff) <= FEE_SLACK && BANK_FEES.includes(Math.abs(diff))))) continue;
    const s = db.suppliers.find((x) => x.id === ps[0].supplierId);
    const nm = nameMatch(payee, [s?.kana, s?.name, s?.payProfile?.bank?.holder], ctx.payers.suppliers[nameKey(payee)] === s?.id);
    out.push({ key: `link:pur:${ps.map((p) => p.id).join("+")}`, action: "link", matchKind: "purchase", title: `支払完了の仕入 (${s?.name ?? ""} ${ps[0].paidAt}) に結び付け`, score: Math.round(70 + nm.score * 25 - Math.abs(dayDiff(ps[0].paidAt!, l.date))), reasons: [...(nm.why ? [nm.why] : []), `支払完了にした請求書 ${ps.length} 枚の合計 ${yen(sum)}${diff ? ` (差額 ${yen(diff)})` : " と同じ"}`], refs: ps.map((p) => purchaseRef(ctx, p)), links: ps.map((p) => ({ type: "purchase", id: p.id })) });
  }
  // 精算済みの経費 (振込)
  for (const e of db.expenses) {
    if (e.status !== "paid" || e.paymentMethod !== "transfer" || e.amount !== l.amount || !e.paidAt || !within(l.date, e.paidAt, 5, 5) || isLinked(ctx.linked, "expense", e.id, l.id)) continue;
    out.push({ key: `link:exp:${e.id}`, action: "link", matchKind: "expense", title: `精算済みの経費 (${e.number}) に結び付け`, score: 78 - Math.abs(dayDiff(e.paidAt, l.date)), reasons: [`精算額 ${yen(e.amount)}・精算日 ${e.paidAt}`], refs: [{ type: "expense", id: e.id, label: `${e.number} ${e.vendor}`, amount: e.amount }], links: [{ type: "expense", id: e.id }] });
  }
  // 店舗の現金の引き出し (現金出納帳の「銀行引出」)
  const text = textOf(l);
  for (const c of db.cashEntries) {
    if (c.direction !== "in" || c.account !== CASH_IN_ACCOUNTS[2] || c.amount !== l.amount || !within(l.date, c.date, 5, 1) || isLinked(ctx.linked, "cash", c.id, l.id)) continue;
    const store = db.stores.find((s) => s.id === c.storeId);
    out.push({ key: `link:cash:${c.id}`, action: "link", matchKind: "cash", title: `${store?.name ?? ""}の現金の引き出し (${c.number}) に結び付け`, score: 80 + (CASH_WORDS.test(text) ? 8 : 0) - Math.abs(dayDiff(c.date, l.date)), reasons: [`現金出納帳の銀行引出 ${yen(l.amount)} (${c.date}) と同じ`], refs: [{ type: "cash", id: c.id, label: `${store?.name ?? ""} ${c.number} ${c.date} 銀行引出`, amount: c.amount }], links: [{ type: "cash", id: c.id }] });
  }
  return out;
}

/** 資金移動の相手が自社か (yes = 自社の名前 / no = ほかの会社・人 / unknown = 相手の名前がない・自社の名前が登録されていない) */
export function movePartyOf(ownNames: string[], l: Pick<BankLine, "payer" | "description">): "yes" | "no" | "unknown" {
  // 相手の名前 (摘要の「ＩＢ資金移動」などの言葉は名前にしない)
  const payee = payeeOf({ payer: l.payer, description: l.payer ? "" : l.description.normalize("NFKC").replace(/(?:IB)?\s*(?:資金移動|シキンイドウ)/gi, "") });
  if (!payee || nameKey(payee).length < 2) return "unknown";
  if (ownNames.some((n) => nameScore(payee, n) >= 0.85)) return "yes";
  return ownNames.length ? "no" : "unknown";
}

function classifySuggestions(ctx: Pick<MatchContext, "ownNames">, l: BankLine): Candidate[] {
  const text = textOf(l);
  const make = (category: ManualCategory, score: number, why: string): Candidate => ({ key: `cls:${category}`, action: "classify", matchKind: "manual", title: `「${MANUAL_CATEGORY_LABEL[category]}」に分類`, score, reasons: [why], refs: [], category });
  const out: Candidate[] = [];
  if (INTERNAL_WORDS.test(text)) {
    // 「資金移動」だけの行は、相手が自社のときだけ口座の間の振替 (ほかの相手への振込は仕入・経費の支払。口座の間の振替にすると支払が漏れる)
    const party = MOVE_WORDS.test(text) && !/預金振替|ヨキンフリカエ|定期預金|テイキヨキン|積立|ツミタテ/.test(text) ? movePartyOf(ctx.ownNames, l) : "yes";
    const named = MOVE_WORDS.test(text) && Boolean(l.payer?.trim());
    if (party === "yes") out.push(make("internal", named ? 80 : 60, named ? "自社の口座への資金移動" : "摘要が口座の間の資金移動・定期預金・積立らしい"));
    else if (party === "unknown") out.push(make("internal", 45, "摘要が資金移動 (相手が自社の口座か確かめてください。ほかの相手への振込なら、仕入・経費の支払です)"));
  }
  if (LOAN_WORDS.test(text)) out.push(make("loan", 60, "摘要が借入・返済らしい"));
  if (l.dir === "in") {
    if (INTEREST_WORDS.test(text)) out.push(make("interest", 70, "摘要に「利息」"));
    return out;
  }
  if (FEE_WORDS.test(text) && l.amount <= 3300) out.push(make("fee", 75, "摘要に「手数料」"));
  if (TAX_WORDS.test(text)) out.push(make("tax", 50, "摘要が税金・社会保険らしい"));
  if (SALARY_WORDS.test(text)) out.push(make("salary", 50, "摘要が給与らしい"));
  if (UTILITY_WORDS.test(text) && !TAX_WORDS.test(text)) out.push(make("other", 40, "摘要が公共料金・通信・保険・リースらしい (経費の記録があれば、そちらを選んでください)"));
  return out;
}

/** 1 行の照合の候補 (点数の高い順。max 件まで) */
export function lineCandidates(ctx: MatchContext, l: BankLine, max = 6): Candidate[] {
  let list: Candidate[];
  if (l.dir === "in") {
    const payouts = payoutCandidates(ctx, l);
    // 明細どおりの消込と同じ取引の組み合わせは、合計からの推測の候補 (stl:) として重ねて出さない
    const same = new Set(payouts.map((c) => [...(c.paymentIds ?? []).map((id) => `p:${id}`), ...(c.legacyTxnIds ?? []).map((id) => `l:${id}`)].sort().join("+")));
    const settles = settlementCandidates(ctx, l).filter((c) => !same.has([...(c.paymentIds ?? []).map((id) => `p:${id}`), ...(c.legacyTxnIds ?? []).map((id) => `l:${id}`)].sort().join("+")));
    list = [...depositLinks(ctx, l), ...payouts, ...settles, ...customerCandidates(ctx, l), ...classifySuggestions(ctx, l)];
  }
  else {
    const purchases = purchaseCandidates(ctx, l);
    const taken = new Set(purchases.map((c) => c.supplierId).filter((x): x is string => Boolean(x)));
    list = [...withdrawalLinks(ctx, l), ...transferCandidates(ctx, l), ...purchases, ...prepaidCandidates(ctx, l, taken), ...recurringCandidates(ctx, l), ...expenseCandidates(ctx, l), ...classifySuggestions(ctx, l)];
  }
  return list.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).slice(0, max);
}

/** 候補の確からしさの言葉 */
export const confidenceOf = (score: number): { label: string; tone: "good" | "info" | "warn" } => (score >= 85 ? { label: "確か", tone: "good" } : score >= 60 ? { label: "有力", tone: "info" } : { label: "参考", tone: "warn" });

/** まとめて照合できる候補の基準: 「確か」(85 点以上) で、2 番目の候補と BULK_GAP 点以上離れている */
export const BULK_MIN_SCORE = 85;
export const BULK_GAP = 15;
/** 1 回にまとめて照合する行の上限 */
export const BULK_MAX = 100;

/** 候補が使う記録 (同じ記録を 2 つの行の候補が使うときは、どちらもまとめて照合しない) */
function targetKeys(c: Candidate): string[] {
  return [
    ...(c.allocs ?? []).map((a) => `inv:${a.invoiceId}`),
    ...(c.deductions ?? []).map((a) => `inv:${a.invoiceId}`),
    ...(c.payoutId ? [`payout:${c.payoutId}`] : []),
    ...(c.paymentIds ?? []).map((id) => `pay:${id}`),
    ...(c.legacyTxnIds ?? []).map((id) => `lgc:${id}`),
    ...(c.links ?? []).map((x) => `${x.type}:${x.id}`),
    ...(c.purchaseIds ?? []).map((id) => `pur:${id}`),
    ...(c.batchId ? [`batch:${c.batchId}`] : []),
    ...(c.recurringKey ? [`rec:${c.recurringKey}`] : []),
    ...(c.expenseIds ?? []).map((id) => `exp:${id}`),
  ];
}

export interface BulkPick {
  line: BankLine;
  cand: Candidate;
  /** 2 番目の候補の点 (なければ undefined) */
  second?: number;
}

/**
 * まとめて照合できる行 (照合していない行のうち、一番の候補が確かなもの): 「確か」(85 点以上)・注意 (差額など) がない・請求書のない残りがない・分類でない・
 * 2 番目の候補と 15 点以上離れている・今日までの日付・ほかの行の候補と同じ記録を使わない。決めるのは人 (画面で印を外せる)。
 * サーバーは記録の前にもう一度この関数で確かめる (開いているあいだに変わった行は記録しない)
 */
export function bulkCandidates(ctx: MatchContext, lines: BankLine[], today: string): BulkPick[] {
  const picks: BulkPick[] = [];
  for (const l of lines) {
    if (l.match || l.date > today) continue;
    const [top, next] = lineCandidates(ctx, l, 2);
    // 差し引かれた額 (回収値引・会費) のある候補は売上値引・会費の仕訳になるので、人が 1 件ずつ確かめる
    if (!top || top.score < BULK_MIN_SCORE || top.warn || top.rest || top.deductions?.length || top.action === "classify") continue;
    if (next && next.score > top.score - BULK_GAP) continue;
    if (!targetKeys(top).length) continue;
    picks.push({ line: l, cand: top, ...(next ? { second: next.score } : {}) });
  }
  const uses = new Map<string, number>();
  for (const p of picks) for (const k of new Set(targetKeys(p.cand))) uses.set(k, (uses.get(k) ?? 0) + 1);
  return picks.filter((p) => targetKeys(p.cand).every((k) => uses.get(k) === 1));
}

/** 手で選ぶための一覧 (照合の詳しい画面): 未入金の請求書・入金待ち・支払承認済みの仕入・精算待ちの経費 */
export function manualChoices(ctx: MatchContext, opts: { storeOf?: (id: StoreId) => string } = {}) {
  const { db } = ctx;
  const storeName = opts.storeOf ?? ((id: StoreId) => db.stores.find((s) => s.id === id)?.name ?? "");
  const invoices = [...ctx.openByCustomer.values()]
    .flat()
    .map((inv) => ({ id: inv.id, label: `${ctx.customerName.get(inv.customerId) ?? ""} 様 · ${inv.number} · 残り ${yen(inv.total - inv.paidAmount)} · ${inv.issueDate} · ${storeName(inv.storeId)}`, remaining: inv.total - inv.paidAmount, kana: ctx.customerById.get(inv.customerId)?.kana ?? "" }))
    .sort((a, b) => a.kana.localeCompare(b.kana, "ja") || a.label.localeCompare(b.label, "ja"));
  const awaiting = ctx.awaiting.map((p) => {
    const inv = ctx.invoiceById.get(p.invoiceId);
    const k = uncollectedKind(p);
    return { id: p.id, label: `${p.date} · ${k ? UNCOLLECTED_LABEL[k] : ""} · ${inv?.number ?? ""} ${ctx.customerName.get(inv?.customerId ?? "") ?? ""} 様 · ${yen(uncollectedAmount(p))}`, amount: uncollectedAmount(p) };
  });
  const purchases = [...ctx.approvedBySupplier.values()].flat().map((p) => ({ id: p.id, label: `${db.suppliers.find((s) => s.id === p.supplierId)?.name ?? ""} · ${p.number} · ${yen(p.amount)} · 支払予定日 ${payDateOf(p)}`, amount: p.amount }));
  const expenses = db.expenses.filter((e) => e.status === "approved" && e.paymentMethod === "transfer").map((e) => ({ id: e.id, label: `${db.users.find((u) => u.id === e.submittedBy)?.name ?? ""} · ${e.number} ${e.vendor} · ${yen(e.amount)}`, amount: e.amount }));
  // 以前の売上 (12/1 より前の決済) も同じ欄で選べる (項目名 lgc)
  const legacy = ctx.legacy.map((x) => ({ id: x.txnId, label: `${x.label} · ${yen(x.amount)}`, amount: x.amount }));
  return { invoices, awaiting, legacy, purchases, expenses };
}
