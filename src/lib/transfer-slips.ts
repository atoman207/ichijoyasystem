import type { Database, Invoice, PaymentMethod, StoreId } from "@/lib/db/types";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { SLIP_KIND_LABEL, accountingSettings, buildJournal, invoiceSaleDates, isAdvancePayment, isSlip, type JournalRow, type SlipKind } from "@/lib/accounting";
import { pendingReceiptVoucher } from "@/lib/receipts";
import { uncollectedAsOf } from "@/lib/settlements";
import { openAdvanceHolds } from "@/lib/advance-holds";
import type { XCell, XSheet } from "@/lib/xlsx-write";

/**
 * 振替伝票 (お客様のご質問・ご要望 2026-12-03「畳プレミアム商品券の使用時・前受金の充当の振替伝票は自動で作成されるのでしょうか。
 * 手動で作成する必要がなく、税理士への月次提出資料にも自動で反映される仕組みが理想」)
 * ------------------------------------------------------------
 * 振替伝票 = 現金出納帳にも預金通帳にも出ない仕訳 (社内総合マニュアル【事務】11「振替伝票」)。会計データの仕訳 (accounting.ts の buildJournal) のうち
 * slip の付いた行がそのまま振替伝票になる (別に計算しない = 仕訳の CSV と必ず同じ)。人が書く・保存する記録はない:
 * - voucher 商品券の使用: 借方 商品券 (額面) / 貸方 売掛金 (月をまたぐ前受なら 前受金)。販売の代金は現金出納帳 (現金 / 商品券)、
 *   プレミアム分・換金の入金は通帳 (普通預金 / 商品券) に出るので振替伝票にしない
 * - advance 前受金の充当: 売上計上日に 借方 前受金 / 貸方 売掛金。前受金を受け取ったときは現金出納帳・通帳に出るので振替伝票にしない。
 *   同じ月のうちに売上になった入金は、はじめから売掛金の回収 (設定 advanceAcrossMonths。マニュアル「月内に処理が終わるものは振替伝票を発行せずに売掛金として処理する」)
 * - card カード・電子決済: 借方 未収入金 / 貸方 売掛金 (税理士事務所の確認 2026-12-02。設定 slipCards で外せる)
 *
 * 売上日・入金を直すと振替伝票も変わる。提出用に出力したときの内容を settings の id = "transfer_slip_exports" に月ごとに残し、
 * 出力のあとに変わった伝票を知らせる (税理士に提出したあとの直し忘れを防ぐ)
 */

export interface SlipQuery {
  from: string;
  to: string;
  storeId?: StoreId;
}

export interface TransferSlip {
  /** 期間の中の通し番号 (日付順) */
  no: number;
  /** 元の記録 (入金の ID など)。伝票を見分ける */
  key: string;
  kind: SlipKind;
  date: string;
  debit: string;
  credit: string;
  amount: number;
  memo: string;
  /** 店舗 (部門) */
  dept?: string;
  /** 元の請求書 */
  ref: string;
  invoiceId?: string;
  partner?: string;
}

/** 月 (YYYY-MM) の始めと終わり */
export function slipMonth(month: string): { from: string; to: string } {
  const [y, m] = month.split("-").map(Number);
  return { from: `${month}-01`, to: `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}` };
}

/** 期間の振替伝票 (日付順) */
export function transferSlips(db: Database, q: SlipQuery): TransferSlip[] {
  const s = accountingSettings(db);
  return buildJournal(db, { ...q, kinds: ["receipt", "transfer"] })
    .filter((r): r is JournalRow & { slip: SlipKind } => isSlip(r, s))
    .map((r, i) => ({ no: i + 1, key: r.key ?? `${r.ref}:${r.date}:${r.slip}`, kind: r.slip, date: r.date, debit: r.debit.account, credit: r.credit.account, amount: r.debit.amount, memo: r.memo, dept: r.debit.dept, ref: r.ref, invoiceId: r.invoiceId, partner: r.partner }));
}

export function slipTotals(slips: TransferSlip[]): { kind: SlipKind; label: string; count: number; amount: number }[] {
  return (Object.keys(SLIP_KIND_LABEL) as SlipKind[]).map((kind) => {
    const mine = slips.filter((x) => x.kind === kind);
    return { kind, label: SLIP_KIND_LABEL[kind], count: mine.length, amount: mine.reduce((a, x) => a + x.amount, 0) };
  });
}

/* ---------------- 前受金の残り (充当の漏れの確認) ---------------- */

export interface OpenAdvance {
  invoiceId: string;
  number: string;
  customer: string;
  storeId: StoreId;
  date: string;
  method: PaymentMethod;
  amount: number;
  /** 売上計上日 (基準日より後に決まっているとき) */
  saleDate?: string;
  /** 案件の前受金 (請求書の発行前。src/lib/advance-holds.ts): 案件の記録の ID (invoiceId は空・number は案件の番号) */
  caseRecordId?: string;
}

/** 基準日の前受金 (基準日までに受け取り、まだ売上になっていない入金。仕訳の 前受金 の残高と同じ) */
export function openAdvances(db: Database, asOf: string, storeId?: StoreId): OpenAdvance[] {
  const s = accountingSettings(db);
  const saleDateOf = invoiceSaleDates(db);
  const invs = new Map(db.invoices.map((i) => [i.id, i]));
  const names = new Map(db.customers.map((c) => [c.id, c.name]));
  const out: OpenAdvance[] = [];
  for (const p of db.payments) {
    const inv = invs.get(p.invoiceId);
    if (!inv || p.date > asOf || (storeId && inv.storeId !== storeId)) continue;
    const saleDate = saleDateOf(inv);
    if (!isAdvancePayment(p.date, saleDate, s) || (saleDate && saleDate <= asOf)) continue;
    out.push({ invoiceId: inv.id, number: inv.number, customer: names.get(inv.customerId) ?? "", storeId: inv.storeId, date: p.date, method: p.method, amount: p.amount, saleDate });
  }
  // 請求書の発行前の前受金 (仕訳の 普通預金 / 前受金 と同じ。入金として記録したら上の入金で数える)
  for (const h of openAdvanceHolds(db.settings, { asOf, storeId })) out.push({ invoiceId: "", number: `案件 ${h.caseNumber}`, customer: h.customerName, storeId: h.storeId, date: h.date, method: h.method, amount: h.amount, caseRecordId: h.recordId });
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
}

/* ---------------- 勘定の動き (振替伝票・現金出納帳・通帳を合わせた残高) ---------------- */

export interface AccountMove {
  account: string;
  opening: number;
  debit: number;
  credit: number;
  closing: number;
  /** 一覧の残高 (商品券 = まだ銀行に入っていないプレミアム分・換金待ち / 前受金 = まだ売上になっていない入金 / 未収入金 = カード・電子決済の入金待ち) */
  list: number;
  listLabel: string;
  diff: number;
}

/** 商品券・前受金・未収入金 の 前月末残 + 当月の借方 − 貸方 = 月末残 と、一覧の残高の照合 (前受金は貸方の残高) */
export function accountMoves(db: Database, q: SlipQuery): AccountMove[] {
  const s = accountingSettings(db);
  const rows = buildJournal(db, { from: "2000-01-01", to: q.to, storeId: q.storeId });
  const scope = (id: StoreId) => !q.storeId || id === q.storeId;
  const uc = uncollectedAsOf(db, q.to, scope).byKind;
  const advances = openAdvances(db, q.to, q.storeId).reduce((a, x) => a + x.amount, 0);
  const list = new Map<string, { amount: number; labels: string[]; credit: boolean }>();
  const add = (account: string, amount: number, label: string, credit = false) => {
    const r = list.get(account) ?? { amount: 0, labels: [], credit };
    // 前受金は貸方の残高。同じ科目に借方の残高もあるとき (設定で科目を同じにしたとき) は差し引く
    r.amount += r.credit === credit ? amount : -amount;
    if (label && !r.labels.includes(label)) r.labels.push(label);
    list.set(account, r);
  };
  add(s.advance, advances, "まだ売上になっていない入金", true);
  add(s.voucherOwn, 0, "");
  add(s.voucherReceivable, uc.premium.amount + uc.voucher.amount, "まだ銀行に入っていないプレミアム分・換金待ち");
  add(s.cardReceivable, uc.card.amount + uc.paypay.amount, "カード・電子決済の入金待ち");
  const out: AccountMove[] = [];
  for (const [account, x] of list) {
    let opening = 0;
    let debit = 0;
    let credit = 0;
    for (const r of rows) {
      // 手で登録した振替伝票 (以前のシステムで入金処理した分) は、販売・換金の記録がこのシステムにないので残高の確認に入れない
      if (r.manual) continue;
      const d = r.debit.account === account ? r.debit.amount : 0;
      const c = r.credit.account === account ? r.credit.amount : 0;
      if (r.date < q.from) opening += d - c;
      else {
        debit += d;
        credit += c;
      }
    }
    const sign = x.credit ? -1 : 1;
    const closing = opening + debit - credit;
    out.push({ account, opening: opening * sign || 0, debit, credit, closing: closing * sign || 0, list: x.amount, listLabel: x.labels.join("・"), diff: closing * sign - x.amount || 0 });
  }
  return out;
}

/* ---------------- 確かめること ---------------- */

export interface SlipCheck {
  text: string;
  href?: string;
}

/** 振替伝票の漏れ・内容の確かめが要るもの */
export function slipChecks(db: Database, q: SlipQuery): SlipCheck[] {
  const out: SlipCheck[] = [];
  const invs = new Map(db.invoices.map((i) => [i.id, i]));
  const names = new Map(db.customers.map((c) => [c.id, c.name]));
  const ok = (id: StoreId) => !q.storeId || id === q.storeId;
  const within = (d: string) => d >= q.from && d <= q.to;
  const who = (inv: Invoice) => `${inv.number} ${names.get(inv.customerId) ?? ""} 様`;
  const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
  for (const p of db.payments) {
    const inv = invs.get(p.invoiceId);
    if (!inv || !ok(inv.storeId) || !within(p.date)) continue;
    if (p.method === "voucher" && p.voucher?.kind === "own" && p.voucher.bookAmount === undefined) out.push({ text: `${who(inv)}: 自社の商品券 ${yen(p.amount)} の販売した額・プレミアム分が登録されていません (商品券の残高が合いません)。入金を取り消して、現金出納帳の「現金の入金予定」から記帳し直してください。`, href: `/invoices/${inv.id}` });
    if (p.method === "other") out.push({ text: `${who(inv)}: 支払方法が「その他」の入金 ${yen(p.amount)} (${p.date}) は、現金出納帳にも通帳にも出ません。内容を確かめて、正しい支払方法で登録し直してください。`, href: `/invoices/${inv.id}` });
  }
  // 領収書に商品券があるのに、まだ現金出納帳で記帳していない (= 振替伝票もまだできていない)
  for (const inv of db.invoices) {
    if (inv.status === "void" || !ok(inv.storeId) || !(inv.paidAmount < inv.total)) continue;
    const amount = pendingReceiptVoucher(db, inv);
    if (!(amount > 0)) continue;
    const date = (db.receipts ?? []).filter((r) => r.invoiceId === inv.id && r.status !== "void" && r.parts.some((x) => x.method === "voucher")).map((r) => r.issueDate).sort()[0];
    if (date && date <= q.to) out.push({ text: `${who(inv)}: 領収書の商品券 ${yen(amount)} がまだ記帳されていません。現金出納帳の「現金の入金予定」で記帳すると、振替伝票もできます。`, href: `/cashbook?store=${inv.storeId}#cash-expected` });
  }
  // 現金出納帳に手で記帳した商品券らしい行 (請求書とつながっていないので振替伝票にならない)
  const voucherAccount = accountingSettings(db).voucherOwn;
  for (const c of db.cashEntries) {
    if (c.source !== "manual" || c.direction !== "in" || !ok(c.storeId) || !within(c.date) || c.account === voucherAccount) continue;
    if (/商品券|金券/.test(`${c.account} ${c.description} ${c.counterparty ?? ""}`)) out.push({ text: `${c.number} (${c.date}) ${yen(c.amount)}「${c.account} ${c.description}」は手で記帳した商品券の行のようです。請求書とつながっていないため、振替伝票ができません。「現金の入金予定」から記帳し直してください。`, href: `/cashbook?store=${c.storeId}&month=${c.date.slice(0, 7)}` });
  }
  return out;
}

/* ---------------- 提出用に出力したときの控え (出力のあとに変わった伝票を知らせる) ---------------- */

export const SLIP_EXPORTS_ID = "transfer_slip_exports";

export interface SlipSnapRow {
  key: string;
  date: string;
  debit: string;
  credit: string;
  amount: number;
  memo: string;
}

export interface SlipExport {
  at: string;
  by: string;
  rows: SlipSnapRow[];
}

const snap = (x: TransferSlip): SlipSnapRow => ({ key: x.key, date: x.date, debit: x.debit, credit: x.credit, amount: x.amount, memo: x.memo });

export function slipExports(settings: Database["settings"] | undefined): Record<string, SlipExport> {
  const v = (settings ?? []).find((x) => x.id === SLIP_EXPORTS_ID)?.value as { months?: Record<string, SlipExport> } | undefined;
  return v?.months && typeof v.months === "object" ? v.months : {};
}

/** 全店舗の 1 か月分を提出用に出力したときの控え (mutate の中で呼ぶ。新しい 24 か月分) */
export function recordSlipExport(db: Database, month: string, userId: string, at: string): void {
  const rows = transferSlips(db, slipMonth(month)).map(snap);
  const months = { ...slipExports(db.settings), [month]: { at, by: userId, rows } };
  const keep = Object.fromEntries(Object.entries(months).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 24));
  const row = db.settings.find((x) => x.id === SLIP_EXPORTS_ID);
  if (row) Object.assign(row, { value: { months: keep }, updatedBy: userId, updatedAt: at });
  else db.settings.push({ id: SLIP_EXPORTS_ID, value: { months: keep }, updatedBy: userId, updatedAt: at });
}

export interface SlipChange {
  type: "added" | "removed" | "changed";
  before?: SlipSnapRow;
  after?: SlipSnapRow;
}

/** 前に出力したときから変わった伝票 (同じ月の全店舗) */
export function slipChanges(prev: SlipExport | undefined, now: TransferSlip[]): SlipChange[] {
  if (!prev) return [];
  const before = new Map(prev.rows.map((r) => [r.key, r]));
  const out: SlipChange[] = [];
  for (const x of now) {
    const b = before.get(x.key);
    before.delete(x.key);
    const a = snap(x);
    if (!b) out.push({ type: "added", after: a });
    else if (b.date !== a.date || b.debit !== a.debit || b.credit !== a.credit || b.amount !== a.amount) out.push({ type: "changed", before: b, after: a });
  }
  for (const b of before.values()) out.push({ type: "removed", before: b });
  return out;
}

/* ---------------- Excel ---------------- */

const label = (q: SlipQuery) => {
  const month = q.from.slice(0, 7);
  const m = slipMonth(month);
  const [y, mo] = month.split("-").map(Number);
  return m.from === q.from && m.to === q.to ? `${y}年${mo}月分` : `${q.from.replaceAll("-", "/")}〜${q.to.replaceAll("-", "/")}`;
};

const storeLabel = (db: Pick<Database, "stores">, q: SlipQuery) => (q.storeId ? (db.stores.find((x) => x.id === q.storeId)?.name ?? q.storeId) : "全店舗");

/** 様式の最後の行まで罫線を引く行数 (いまの表と同じく、少なくとも 1 枚分) */
const SLIP_FORM_ROWS = 40;

/** いまの「振替伝票」と同じ形のシート: 借方 (金額・日付・科目)・摘要・貸方 (科目・金額 = 借方の金額) */
export function slipFormSheet(db: Database, q: SlipQuery): XSheet {
  const slips = transferSlips(db, q);
  const c = (v: string | number | undefined, extra: object = {}): XCell => ({ v: v ?? "", border: true, ...extra });
  const line = (x: TransferSlip | undefined, r: number): XCell[] => [
    c(x?.amount, { num: true, align: "right" }),
    c(x ? Number(x.date.slice(8)) : undefined, { align: "center" }),
    c(x?.debit, { align: "center", shrink: true }),
    c(x?.memo, { shrink: true }),
    c(""),
    c(""),
    c(x?.credit, { align: "center", shrink: true }),
    x ? { v: x.amount, f: `A${r}`, border: true, num: true, align: "right" } : c(""),
  ];
  const n = Math.max(slips.length, SLIP_FORM_ROWS);
  const last = 3 + n;
  const total = slips.reduce((a, x) => a + x.amount, 0);
  const sum = (col: string): XCell => ({ v: total, f: `SUM(${col}4:${col}${last})`, border: true, num: true, align: "right", bold: true });
  return {
    name: "振替伝票",
    widths: [11, 6, 12, 12, 12, 12, 12, 11],
    heights: Array.from({ length: last + 1 }, () => 17.1),
    merges: Array.from({ length: n + 2 }, (_, i) => `D${3 + i}:F${3 + i}`),
    rows: [
      [{ v: `${label(q).replace("分", "")} 振替伝票${q.storeId ? ` (${storeLabel(db, q)})` : ""}`, size: 12 }],
      [c(""), c(""), c("借方", { align: "center" }), c(""), c(""), c(""), c("貸方", { align: "center" }), c("")],
      ["金額", "日付", "科目", "摘要", "", "", "科目", "金額"].map((v) => c(v, { align: "center" })),
      ...Array.from({ length: n }, (_, i) => line(slips[i], 4 + i)),
      [sum("A"), c(""), c("合計", { align: "center" }), c(`${slips.length} 件`), c(""), c(""), c(""), sum("H")],
    ],
    page: { paper: 9, orientation: "portrait", fitToWidth: true, margins: { left: 0.24, right: 0.24, top: 0.6, bottom: 0.4, header: 0.3, footer: 0.3 } },
  };
}

/** 振替伝票のシート (税理士に渡す一式にも入れる) */
export function transferSlipSheet(db: Database, q: SlipQuery): XSheet {
  const slips = transferSlips(db, q);
  const head = (v: string): XCell => ({ v, bold: true, border: true, align: "center", fill: "E8EEF7" });
  const cell = (v: string | number | undefined, extra: object = {}): XCell => ({ v: v ?? "", border: true, ...extra });
  const total = slips.reduce((a, x) => a + x.amount, 0);
  return {
    name: "振替伝票 (明細)",
    widths: [6, 12, 16, 13, 16, 13, 58, 12, 18, 16],
    rows: [
      [{ v: `振替伝票 ${label(q)} (${storeLabel(db, q)})`, bold: true, size: 14 }],
      [],
      ["No.", "日付", "借方科目", "借方金額", "貸方科目", "貸方金額", "摘要", "店舗", "区分", "請求書"].map(head),
      ...slips.map((x) => [cell(x.no, { align: "center" }), cell(x.date.replaceAll("-", "/"), { align: "center" }), cell(x.debit), cell(x.amount, { num: true, align: "right" }), cell(x.credit), cell(x.amount, { num: true, align: "right" }), cell(x.memo, { wrap: true }), cell(x.dept), cell(SLIP_KIND_LABEL[x.kind]), cell(x.ref)]),
      [cell(""), cell(""), cell("合計", { bold: true }), cell(total, { num: true, align: "right", bold: true }), cell(""), cell(total, { num: true, align: "right", bold: true }), cell(`${slips.length} 件`), cell(""), cell(""), cell("")],
      [],
      ["現金出納帳・預金通帳に出る取引 (前受金の受け取り・商品券の販売の代金・プレミアム分や換金の入金・カードの振込) は、ここには入れていません。"],
    ],
    page: { paper: 9, orientation: "landscape", fitToPage: true },
  };
}

/** 商品券・前受金・未収入金の残高の照合と、前受金の明細のシート */
export function slipBalanceSheet(db: Database, q: SlipQuery): XSheet {
  const head = (v: string): XCell => ({ v, bold: true, border: true, align: "center", fill: "E8EEF7" });
  const cell = (v: string | number | undefined, extra: object = {}): XCell => ({ v: v ?? "", border: true, ...extra });
  const money = (v: number) => cell(v, { num: true, align: "right" });
  const storeName = (id: StoreId) => db.stores.find((x) => x.id === id)?.name ?? id;
  const adv = openAdvances(db, q.to, q.storeId);
  return {
    name: "前受金・商品券の残高",
    widths: [18, 16, 16, 16, 16, 40, 14],
    rows: [
      [{ v: `前受金・商品券・未収入金の残高 ${label(q)} (${storeLabel(db, q)})`, bold: true, size: 14 }],
      [],
      ["勘定科目", "前月末残高", "当月 借方", "当月 貸方", "当月末残高", "残高の内容", "照合の差"].map(head),
      ...accountMoves(db, q).map((m) => [cell(m.account), money(m.opening), money(m.debit), money(m.credit), money(m.closing), cell(m.listLabel, { wrap: true }), money(m.diff)]),
      [],
      [{ v: `前受金の明細 (${q.to.replaceAll("-", "/")} の時点で、まだ売上になっていない入金)`, bold: true }],
      ["受け取った日", "請求書", "お客様", "金額", "支払方法", "店舗", ""].map(head),
      ...adv.map((a) => [cell(a.date.replaceAll("-", "/")), cell(a.number), cell(a.customer), money(a.amount), cell(PAYMENT_METHOD_LABEL[a.method]), cell(storeName(a.storeId)), cell("")]),
      [cell("合計", { bold: true }), cell(""), cell(`${adv.length} 件`), money(adv.reduce((x, a) => x + a.amount, 0)), cell(""), cell(""), cell("")],
      [],
      ["この業務システムに記録した入金だけの残高です (以前のシステムの前受金・商品券の残高は含みません)。"],
    ],
    page: { paper: 9, orientation: "landscape", fitToPage: true },
  };
}
