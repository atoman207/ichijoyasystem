import type { CapturedDocument, Database, PurchaseInvoice, PurchasePayMethod, Supplier } from "@/lib/db/types";
import { billCloseDate, billDueDate, payDateOf, supplierTermsOrDefault, termsLabel } from "@/lib/suppliers";
import { bankDayOnOrBefore, liveTransferOf, transferBatches } from "@/lib/payables/transfer";
import { payMonthSettings } from "@/lib/payables/schedule";
import { bankLabel, bankProblems } from "@/lib/payables/zengin";
import { bankLines } from "@/lib/bank/lines";
import { billFields, billMeta, billNotices } from "@/lib/bills/inbox";
import { sameBillNo } from "@/lib/bills/bill-no";
import { billMonth } from "@/lib/payables/arrival";
import { storeOfAddressee } from "@/lib/bills/learn";
import { carryIncluded, carryoverCheck, carrySettledText, closeOnOrBefore, isCarryPurchase, type CarryCheck } from "@/lib/payables/carryover";
import { OPENING_PURCHASE_PREFIX } from "@/lib/payables/opening";
import { fixedRows } from "@/lib/payables/fixed-lines";

/**
 * 今月末の支払一覧 (お客様のご連絡 2026-12-19「今月末の支払いを漏れなく、二重払いもなく確実に」)
 * ------------------------------------------------------------
 * 支払と仕訳 (店舗・科目の振り分け) を切り分け、「いくらを・どこへ・いつ払うか」だけを、取り込んだ請求書すべてから仕入先ごとに出す。何も書かない。
 * 材料:
 *   - 登録済みの仕入請求書 (支払完了・却下を除く) … 支払予定日 (なければ支払期限)。月末締めの仕入先が月の初め (1〜10 日) に発行した請求書を
 *     発行日から計算して 1 か月遅い支払期限で登録していれば、前の月の締めの支払日に直して数える (dueFix。billDueDate)
 *   - 請求書の受信箱の、まだ登録していない請求書 … 仕入先の支払サイト (締め日・翌月末・翌々月末) で支払日を決める。
 *     前回の繰越を含む請求書は 当月分 + 繰越のうち未払いの残り (src/lib/payables/carryover.ts の照合: 繰越 − システムの未払い − 締め日のあとの支払 (12/1 の総合振込など))
 * 除くもの (理由つきで下に出す): 口座振替・カード・現金の仕入先 / 支払日が来月以降 / 支払済み (12/1 の総合振込で払った繰越・請求書) / 同じ請求書の二重の取り込み
 * 一覧と合計は総合振込 (と支払方法がまだ決まっていない仕入先)。都度振込は合計に入れず、別の一覧に出す (お客様のご連絡 2026-12-23)
 * 仕入先マスタにない請求書も、請求書から読んだ支払先・金額・振込先で出す (unregistered。お客様のご連絡 2026-12-24「わからないものはそのままで、支払えるように一覧に出力」)。
 * 支払日が来月以降の請求書は「今月末に支払う」で今月に変えられる (pickPayThisMonth。受信箱 = _inbox.payDate・登録済み = 支払予定日)
 * 確かめること (problems): 仕入先・金額・請求日の分からない請求書、照会中、繰越が合わない、口座がない、手数料の負担が銀行の登録と違う など。block = 支払額が決まらない
 * 振込手数料: 先方負担は「支払金額 − 手数料」を振り込む (12/1 の総合振込の明細と同じ。インターネットバンキングで受取人マスタから入れるときは支払金額を入れれば銀行が差し引く)
 * 栄工業団地など: 届いた請求書と、請求書のない毎月定額 (一般賦課金・固定資産税) を同じ仕入先の支払金額に合算する
 */

export type MonthEndItemKind = "purchase" | "bill" | "carry" | "fixed";

export interface MonthEndItem {
  key: string;
  kind: MonthEndItemKind;
  label: string;
  invoiceDate?: string;
  dueDate: string;
  amount: number;
  purchaseId?: string;
  purchaseNo?: string;
  status?: PurchaseInvoice["status"];
  documentId?: string;
  href: string;
  notes: string[];
  /** 登録済みの支払期限が 1 か月遅い (前の月の締めの請求書)。支払の準備で支払予定日を直す */
  dueFix?: string;
  /** 作成中の総合振込の番号 */
  batchNo?: string;
  /** 毎月定額の支払 (請求書なし) の月 */
  fixedMonth?: string;
  /** 「今月末に支払う」を取り消せる (人が今月に変えた請求書)。値 = もともとの支払日 */
  pickedFrom?: string;
}

/** 仕入先マスタにない請求書 (支払先・振込先は請求書から) */
export interface MonthEndUnregistered {
  key: string;
  documentId: string;
  name: string;
  label: string;
  amount: number;
  invoiceDate?: string;
  dueDate: string;
  bankText?: string;
  notes: string[];
  href: string;
  pickedFrom?: string;
}

export type MonthEndMethod = "bulk_transfer" | "transfer" | "unset";

export interface MonthEndSupplier {
  supplierId: string;
  name: string;
  method: MonthEndMethod;
  terms: string;
  feeBearer: "ours" | "theirs";
  /** 銀行の受取人マスタの手数料区分 (仕入先の設定と違えば注意) */
  bankFeeBearer?: "ours" | "theirs";
  fee: number;
  hasBank: boolean;
  /** 振込先 (総合振込の口座 → 仕入先の「振込先 (メモ)」) */
  bankText?: string;
  items: MonthEndItem[];
  /** 請求の額の合計 (買掛金などを消し込む額) */
  invoiced: number;
  offset: number;
  add: number;
  /** 支払金額 (請求 − 相殺 + 調整。インターネットバンキングの「支払金額」) */
  payAmount: number;
  /** 振込額 (先方負担は手数料を引いた額 = 総合振込のファイルの金額) */
  transfer: number;
  /** 口座から出る額 (振込額 + 当方負担の手数料) */
  outflow: number;
  /** すべて支払承認済みの仕入請求書 (総合振込のファイルを作れる) */
  ready: boolean;
  notes: string[];
}

export type MonthEndExcludedReason = "debit" | "later" | "paid" | "duplicate";

export interface MonthEndExcluded {
  reason: MonthEndExcludedReason;
  supplierId?: string;
  name: string;
  label: string;
  amount?: number;
  date?: string;
  text: string;
  href: string;
  /** 支払済み (12/1 の総合振込など) の登録済みの仕入請求書: 支払完了にできる */
  paidBy?: { batchId: string; batchNo: string; date: string; purchaseId: string };
  /** 繰越だけの請求書を登録した仕入請求書: 取り下げる */
  withdraw?: string;
  /** 「今月末に支払う」にできる請求書 (d:<取込書類> / p:<仕入請求書>) */
  pickKey?: string;
}

export interface MonthEndProblem {
  level: "block" | "check";
  supplierId?: string;
  name: string;
  text: string;
  amount?: number;
  href: string;
}

export interface MonthEndPlan {
  month: string;
  /** 月末の日 (銀行の休業日なら前の営業日。12/31 は銀行が休み) */
  payDate: string;
  monthEndDate: string;
  /** 総合振込の対象 (支払方法がまだ決まっていない仕入先も含む) */
  suppliers: MonthEndSupplier[];
  /** 都度振込 (総合振込の合計には入れない) */
  spot: MonthEndSupplier[];
  /** 仕入先マスタにない請求書 (総合振込の合計には入れない) */
  unregistered: MonthEndUnregistered[];
  /** 今月末に支払うものすべて (総合振込 + 都度振込 + 仕入先が未登録の請求書) */
  all: { count: number; payAmount: number };
  excluded: MonthEndExcluded[];
  problems: MonthEndProblem[];
  /** 取り込んだ銀行の明細の最後の日 */
  bankUntil?: string;
  totals: { suppliers: number; invoiced: number; payAmount: number; transfer: number; fee: number; outflow: number; unready: number; blockedAmount: number };
}

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const normNo = (v: string | undefined) => (v ?? "").normalize("NFKC").replace(/^\s*No\.?/i, "").replace(/[\s*#\-‐ー－]/g, "").toUpperCase();
const nameKey = (v: string | undefined) => (v ?? "").normalize("NFKC").replace(/\s|株式会社|有限会社|\(株\)|\(有\)|㈱|㈲/g, "");
const fileStem = (n: string) => n.replace(/\s*\(\d+-\d+\)(?=\.[a-z]+$)/i, "").toLowerCase();
const dayDiff = (a: string, b: string) => Math.abs(Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000));
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function addMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

function lastDayOf(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

export const methodOfSupplier = (s: Pick<Supplier, "payMethod"> | undefined): PurchasePayMethod | undefined => s?.payMethod;
const NO_TRANSFER: PurchasePayMethod[] = ["debit", "card", "cash", "other"];
export const PAY_METHOD_TEXT: Record<string, string> = { debit: "口座振替", card: "カード", cash: "現金", other: "その他", transfer: "都度振込", bulk_transfer: "総合振込", unset: "支払方法未設定" };

const isOpening = (p: Pick<PurchaseInvoice, "id">) => p.id.startsWith(OPENING_PURCHASE_PREFIX);

/** 受信箱でまだ登録していない請求書 (読み取り待ち・読み取り済み・読み取れなかった) */
export function unregisteredBills(db: Pick<Database, "documents">): CapturedDocument[] {
  return db.documents.filter((d) => d.kind === "supplier_invoice" && ["uploaded", "extracted", "failed"].includes(d.status) && !d.linkedId).sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt) || a.id.localeCompare(b.id));
}

/**
 * 締め日のあとの総合振込で払ったのに、仕入請求書に結び付いていない登録済みの請求書 (12/1 に 11/30 の支払をしたときなど)。
 * 支払期限がその振込の日 (+5 日) までで、請求日が振込より前の請求書を、古い順に、結び付いていない支払金額の中に収まる分だけ
 */
export function coveredByPaidBatches(db: Pick<Database, "purchases" | "settings">, today: string): Map<string, { batchId: string; batchNo: string; date: string }> {
  const out = new Map<string, { batchId: string; batchNo: string; date: string }>();
  const amountOf = new Map(db.purchases.map((p) => [p.id, p.amount]));
  for (const b of transferBatches(db.settings)) {
    if (!b.paid || b.cancelled || b.date > today) continue;
    for (const r of b.rows) {
      if (!r.supplierId) continue;
      const pay = r.pay ?? r.invoiced - r.offset + r.add;
      let rest = pay - r.purchaseIds.reduce((a, id) => a + (amountOf.get(id) ?? 0), 0);
      if (rest <= 0) continue;
      const open = db.purchases
        .filter((p) => p.supplierId === r.supplierId && p.status !== "paid" && p.status !== "rejected" && !out.has(p.id) && p.invoiceDate < b.date && payDateOf(p) <= addDays(b.date, 5) && !isCarryPurchase(p))
        .sort((x, y) => x.invoiceDate.localeCompare(y.invoiceDate) || x.number.localeCompare(y.number));
      for (const p of open) {
        if (p.amount > rest) continue;
        out.set(p.id, { batchId: b.id, batchNo: b.no, date: b.date });
        rest -= p.amount;
      }
    }
  }
  return out;
}

export function monthEndPlan(db: Database, month: string, today: string): MonthEndPlan {
  const monthEndDate = lastDayOf(month);
  const payDate = bankDayOnOrBefore(db, monthEndDate);
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const rows = new Map<string, MonthEndSupplier>();
  const excluded: MonthEndExcluded[] = [];
  const problems: MonthEndProblem[] = [];
  const unregistered: MonthEndUnregistered[] = [];
  const live = liveTransferOf(db.settings);
  const covered = coveredByPaidBatches(db, today);
  const st = payMonthSettings(db.settings, month);

  const rowOf = (s: Supplier, method: MonthEndMethod): MonthEndSupplier => {
    let r = rows.get(s.id);
    if (!r) {
      const bank = s.payProfile?.bank;
      const bfb = s.payProfile?.bankFeeBearer;
      rows.set(s.id, (r = { supplierId: s.id, name: s.name, method, terms: termsLabel(s), feeBearer: s.payProfile?.feeBearer === "theirs" ? "theirs" : "ours", ...(bfb === "ours" || bfb === "theirs" ? { bankFeeBearer: bfb } : {}), fee: 0, hasBank: Boolean(bank) && !bankProblems(bank).length, ...(bank && !bankProblems(bank).length ? { bankText: bankLabel(bank) } : s.bankInfo ? { bankText: s.bankInfo } : {}), items: [], invoiced: 0, offset: 0, add: 0, payAmount: 0, transfer: 0, outflow: 0, ready: true, notes: [] }));
    }
    return r;
  };
  const pickable = (item: MonthEndItem) => (item.kind === "purchase" && !item.batchNo) || (item.kind === "bill" && Boolean(billMeta(db.documents.find((d) => d.id === item.documentId)!)));
  /** 支払日が月末までなら一覧に、来月以降なら除く。支払方法が振込でない仕入先は除く */
  const place = (s: Supplier, item: MonthEndItem) => {
    const method = methodOfSupplier(s);
    if (method && NO_TRANSFER.includes(method)) {
      excluded.push({ reason: "debit", supplierId: s.id, name: s.name, label: item.label, amount: item.amount, date: item.dueDate, text: `${PAY_METHOD_TEXT[method]}の仕入先です (振込はしません)`, href: item.href });
      return;
    }
    if (item.dueDate > monthEndDate) {
      excluded.push({ reason: "later", supplierId: s.id, name: s.name, label: item.label, amount: item.amount, date: item.dueDate, text: `支払日 ${item.dueDate} (${s.payMonthOffset === 2 ? "翌々月末払い" : termsLabel(s)})`, href: item.href, ...(pickable(item) ? { pickKey: item.key } : {}) });
      return;
    }
    if (item.dueDate < `${month}-01`) item.notes.push(`支払日 (${item.dueDate}) を過ぎています`);
    else if (item.dueDate < payDate) item.notes.push(`支払期限 ${item.dueDate} は、月末の振込指定日 ${payDate} より前です`);
    rowOf(s, method === "bulk_transfer" || method === "transfer" ? method : "unset").items.push(item);
  };

  // 1. 登録済みの仕入請求書
  for (const p of db.purchases) {
    if (p.status === "paid" || p.status === "rejected") continue;
    const s = suppliers.get(p.supplierId);
    const href = `/purchases/${p.id}`;
    if (!s) {
      problems.push({ level: "block", name: "(仕入先不明)", text: `${p.number} の仕入先が見つかりません`, amount: p.amount, href });
      continue;
    }
    const inc = carryIncluded(db, p);
    if (inc && inc.current === 0) {
      excluded.push({ reason: "paid", supplierId: s.id, name: s.name, label: p.number, amount: p.amount, date: p.invoiceDate, text: "前回の繰越だけの請求書を仕入請求書として登録しています。繰越は前回までの請求の未払いで、締め日のあとの支払 (12/1 の総合振込など) で払っているため、支払うと二重払いになります。取り下げてください", href, withdraw: p.id });
      continue;
    }
    const cov = covered.get(p.id);
    if (cov) {
      excluded.push({ reason: "paid", supplierId: s.id, name: s.name, label: p.number, amount: p.amount, date: p.invoiceDate, text: `${cov.date} の総合振込 ${cov.batchNo} で、${s.name} へ支払期限 ${payDateOf(p)} の分を支払っています (仕入請求書に結び付いていません)。支払うと二重払いになります`, href, paidBy: { ...cov, purchaseId: p.id } });
      continue;
    }
    if (p.status === "disputed") {
      problems.push({ level: "check", supplierId: s.id, name: s.name, text: `${p.number} は照会中 (差戻し) です。内容が決まるまで一覧に入れていません`, amount: p.amount, href });
      continue;
    }
    let due = payDateOf(p);
    let dueFix: string | undefined;
    if (!p.scheduledPayDate && !isCarryPurchase(p) && !isOpening(p)) {
      const fixed = billDueDate(p.invoiceDate, supplierTermsOrDefault(s));
      if (fixed < due) {
        dueFix = fixed;
        due = fixed;
      }
    }
    const notes: string[] = [];
    if (dueFix) notes.push(`請求日 ${p.invoiceDate} は前の月の締めの請求書のため、支払期限 ${p.dueDate} を ${dueFix} として数えています`);
    if (inc) notes.push(`前回の繰越を含む今回御請求額 ${yen(inc.total)} のまま登録されています。当月分は ${yen(inc.current)} です`);
    if (p.status === "received") notes.push("支払依頼の前 (受領)");
    if (p.status === "pending_approval") notes.push("支払の承認待ち");
    // 人が今月に変えた請求書 (もともとの支払期限は来月以降)
    const pickedFrom = p.scheduledPayDate && p.dueDate > monthEndDate && p.scheduledPayDate <= monthEndDate ? p.dueDate : undefined;
    if (pickedFrom) notes.push(`支払期限は ${pickedFrom} ですが、今月末に支払います`);
    const item: MonthEndItem = { ...(pickedFrom ? { pickedFrom } : {}), key: `p:${p.id}`, kind: "purchase", label: isCarryPurchase(p) ? `${p.number} 前月までの繰越` : `${p.number}${p.supplierInvoiceNo ? ` (請求書 ${p.supplierInvoiceNo})` : ""}`, invoiceDate: p.invoiceDate, dueDate: due, amount: p.amount, purchaseId: p.id, purchaseNo: p.number, status: p.status, ...(p.documentId ? { documentId: p.documentId } : {}), href, notes, ...(dueFix ? { dueFix } : {}), ...(live.get(p.id) ? { batchNo: live.get(p.id)!.no } : {}) };
    if (inc) problems.push({ level: "block", supplierId: s.id, name: s.name, text: `${p.number} は繰越を含む額 (${yen(inc.total)}) のまま登録されています。当月分 ${yen(inc.current)} に直してください`, amount: p.amount, href });
    place(s, item);
  }

  // 2. 受信箱の、まだ登録していない請求書
  const kept: { d: CapturedDocument; sup: string; f: ReturnType<typeof billFields> }[] = [];
  const carryDone = new Set<string>();
  for (const d of unregisteredBills(db)) {
    const meta = billMeta(d);
    const f = billFields(d);
    const s = meta?.supplierId ? suppliers.get(meta.supplierId) : undefined;
    const href = `/payables/inbox?doc=${d.id}`;
    const name = s?.name ?? f.supplierName ?? d.fileName;
    const addrStore = storeOfAddressee(db.stores, f.addressee);
    const storeName = addrStore ? db.stores.find((x) => x.id === addrStore)?.name : undefined;
    const label = [f.invoiceNo ? `請求書 ${f.invoiceNo}` : f.invoiceDate ? `${Number(f.invoiceDate.slice(5, 7))}/${Number(f.invoiceDate.slice(8, 10))} の請求書` : "請求書", storeName ? `(${storeName}宛て)` : ""].filter(Boolean).join(" ") || d.fileName;
    const total = f.carry ? f.carry.total : f.amount;
    const supKey = s?.id ?? `n:${nameKey(f.supplierName)}`;
    // 二重の取り込み (登録済み・ほかの受信箱の請求書と同じ請求書)
    const no = normNo(f.invoiceNo);
    const regSame = s && no ? db.purchases.find((p) => p.supplierId === s.id && p.status !== "rejected" && sameBillNo(no, normNo(p.supplierInvoiceNo), [total, f.carry?.current], [p.amount])) : undefined;
    const regNear = s && !no && total !== undefined && f.invoiceDate ? db.purchases.find((p) => p.supplierId === s.id && p.status !== "rejected" && !isCarryPurchase(p) && (p.amount === total || p.amount === f.carry?.current) && dayDiff(p.invoiceDate, f.invoiceDate!) <= 3) : undefined;
    const twin = kept.find((k) => k.sup === supKey && (sameBillNo(no, normNo(k.f.invoiceNo), [total], [k.f.carry ? k.f.carry.total : k.f.amount]) || (!no && total !== undefined && (k.f.carry ? k.f.carry.total : k.f.amount) === total && k.f.invoiceDate === f.invoiceDate && (k.f.addressee ?? "") === (f.addressee ?? ""))));
    const page = total === undefined && kept.find((k) => k.sup === supKey && fileStem(k.d.fileName) === fileStem(d.fileName) && k.d.fileName !== d.fileName && (!f.invoiceDate || k.f.invoiceDate === f.invoiceDate));
    const dupText = regSame ? `登録済みの ${regSame.number} と同じ請求書番号です` : regNear ? `登録済みの ${regNear.number} (${regNear.invoiceDate} ${yen(regNear.amount)}) と同じ金額・同じころの請求書です` : twin ? `受信箱の「${twin.d.fileName}」と同じ請求書です (2 回取り込まれています)` : page ? `受信箱の「${page.d.fileName}」の続きのページです` : "";
    if (dupText) {
      excluded.push({ reason: "duplicate", supplierId: s?.id, name, label, amount: total, date: f.invoiceDate, text: `${dupText}。受信箱で破棄してください`, href });
      continue;
    }
    kept.push({ d, sup: supKey, f });
    if (d.status === "uploaded") {
      problems.push({ level: "block", supplierId: s?.id, name, text: `まだ読み取りが終わっていません (${d.fileName})`, href });
      continue;
    }
    if (!s && total !== undefined && total > 0 && d.status === "extracted") {
      const base = f.dueDate ?? (f.invoiceDate ? billDueDate(f.invoiceDate, supplierTermsOrDefault(undefined)) : monthEndDate);
      const due = meta?.payDate ?? base;
      const key = `d:${d.id}`;
      const notes = ["仕入先マスタに未登録です。支払先・振込先は請求書から読み取ったものなので、請求書と見比べてください"];
      if (f.carry) notes.push(`前回の繰越 ${yen(f.carry.carryover)} を含む額です。支払済みの分が入っていないか確かめてください`);
      if (!f.dueDate) notes.push("請求書に支払期限がないため、請求日の翌月末を支払日にしています");
      if (due > monthEndDate) {
        excluded.push({ reason: "later", name, label, amount: total, date: due, text: `仕入先は未登録です。支払日 ${due}${f.dueDate ? " (請求書の支払期限)" : ""}`, href, ...(meta ? { pickKey: key } : {}) });
        continue;
      }
      const pickedFrom = meta?.payDate && base > monthEndDate ? base : undefined;
      if (pickedFrom) notes.push(`支払期限は ${pickedFrom} ですが、今月末に支払います`);
      else if (due < payDate) notes.push(due < `${month}-01` ? `支払日 (${due}) を過ぎています` : `支払期限 ${due} は、月末の振込指定日 ${payDate} より前です`);
      const ex = d.extracted as Record<string, unknown>;
      const bankText = ["bankName", "bankBranch", "bankAccountType", "bankAccountNumber", "bankAccountHolder"].map((k) => (typeof ex[k] === "string" || typeof ex[k] === "number" ? String(ex[k]).trim() : "")).filter(Boolean).join(" ");
      unregistered.push({ key, documentId: d.id, name, label, amount: total, ...(f.invoiceDate ? { invoiceDate: f.invoiceDate } : {}), dueDate: due, ...(bankText ? { bankText } : {}), notes, href, ...(pickedFrom ? { pickedFrom } : {}) });
      continue;
    }
    if (!s) {
      problems.push({ level: "block", name, text: `仕入先が決まっていません (発行元「${f.supplierName ?? "読み取れず"}」${f.invoiceDate ? ` / 請求日 ${f.invoiceDate}` : ""})。受信箱で仕入先を選ぶか、仕入先マスタに登録してください (口座振替の支払先も登録すると、振込から外れます)`, amount: total, href });
      continue;
    }
    if (d.status === "failed" || total === undefined) {
      const other = unregisteredBills(db).some((x) => x.id !== d.id && billMeta(x)?.supplierId === s.id && x.status === "extracted" && billFields(x).amount !== undefined);
      const slips = !f.invoiceDate && f.items.length > 0;
      problems.push(other && slips
        ? { level: "check", supplierId: s.id, name, text: `請求金額と請求日が書かれていない書類です (${d.fileName})。納品書などで、請求書はほかに取り込んでいれば、受信箱で破棄してください`, href }
        : { level: "block", supplierId: s.id, name, text: `請求金額を読み取れていません (${d.fileName})。受信箱で請求書を開いて金額を入れてください`, href });
      continue;
    }
    if (!f.invoiceDate) {
      problems.push({ level: "block", supplierId: s.id, name, text: `請求日を読み取れていません (${yen(total)})。受信箱で請求日を入れてください`, amount: total, href });
      continue;
    }
    const terms = supplierTermsOrDefault(s);
    const current = f.carry ? f.carry.current : total;
    const notes: string[] = [];
    if (f.dueDate && f.dueDate < billDueDate(f.invoiceDate, terms)) notes.push(`請求書の支払期限は ${f.dueDate} です`);
    if (billCloseDate(f.invoiceDate, terms) !== f.invoiceDate) notes.push(`請求日が月の初め (${f.invoiceDate}) のため、前の月の締めの請求書として支払日を決めています`);
    if (current > 0) {
      const base = billDueDate(f.invoiceDate, terms);
      const due = meta?.payDate ?? base;
      const pickedFrom = meta?.payDate && base > monthEndDate ? base : undefined;
      if (pickedFrom) notes.push(`支払日は ${pickedFrom} ですが、今月末に支払います`);
      place(s, { ...(pickedFrom ? { pickedFrom } : {}), key: `d:${d.id}`, kind: "bill", label: f.carry ? `${label} の当月分 (今回御請求額 ${yen(f.carry.total)} − 繰越 ${yen(f.carry.carryover)})` : label, invoiceDate: f.invoiceDate, dueDate: due, amount: current, documentId: d.id, href, notes: [...notes, "未登録 (受信箱)"] });
    }
    if (f.carry && f.carry.carryover > 0) {
      const close = closeOnOrBefore(f.invoiceDate, terms.closingDay);
      const ck = `${s.id}|${close}`;
      if (carryDone.has(ck)) continue;
      carryDone.add(ck);
      const c: CarryCheck = carryoverCheck(db, { supplierId: s.id, closeDate: f.invoiceDate, carryover: f.carry.carryover, today, documentId: d.id });
      if (c.existing) continue;
      if (c.status === "paid" || c.status === "system") {
        excluded.push({ reason: "paid", supplierId: s.id, name: s.name, label: `繰越 ${yen(c.carryover)} (${close.slice(0, 7)} 締めの請求書)`, amount: c.carryover, date: close, text: carrySettledText(c), href });
        continue;
      }
      if (c.status === "over") {
        problems.push({ level: "block", supplierId: s.id, name: s.name, text: `繰越が合いません: ${c.notes[0] ?? ""}`, amount: c.carryover, href });
        continue;
      }
      const paid = c.paidAfter.length ? ` − 締め日のあとの支払 ${c.paidAfter.map((x) => `${x.label} ${yen(x.amount)}`).join("・")}` : "";
      const sys = c.openTotal ? ` − システムの未払い ${yen(c.openTotal)}` : "";
      const item: MonthEndItem = { key: `c:${d.id}`, kind: "carry", label: `前月までの繰越の未払い分 (繰越 ${yen(c.carryover)}${c.siblings.length ? ` = この請求書 ${yen(c.own)} + 同じ締めのほか ${c.siblings.length} 通` : ""}${sys}${paid})`, invoiceDate: close, dueDate: c.dueDate, amount: c.unregistered, documentId: d.id, href, notes: ["未登録 (受信箱)", ...c.notes] };
      if (c.status === "unknown") problems.push({ level: "check", supplierId: s.id, name: s.name, text: c.notes.find((n) => n.includes("総合振込")) ?? "繰越の照合: 内訳の分からない総合振込の出金があります", amount: c.unregistered, href });
      place(s, item);
    }
  }

  // 2b. 毎月定額で請求書のない支払 (栄工業団地の一般賦課金・固定資産税など。src/lib/payables/fixed-lines.ts)。支払日がこの月になる月の分で、まだ登録していないもの
  for (let back = 1; back <= 3; back++) {
    const fm = addMonth(month, -back);
    for (const fr of fixedRows(db, fm)) {
      if (fr.purchase) continue;
      const s = fr.supplier;
      const due = billDueDate(lastDayOf(fm), supplierTermsOrDefault(s));
      if (due.slice(0, 7) !== month) continue;
      const [fy, fmo] = fm.split("-").map(Number);
      place(s, { key: `f:${s.id}:${fm}`, kind: "fixed", label: `${fy}年${fmo}月分の毎月定額 (請求書なし: ${(s.payProfile?.fixedLines ?? []).map((l) => l.label).join("・")})`, invoiceDate: lastDayOf(fm), dueDate: due, amount: fr.total, href: `/purchases/new?fixed=${s.id}&month=${fm}`, notes: ["未登録 (毎月定額)"], fixedMonth: fm });
    }
  }

  // 2c. 取り込み漏れの心配: 前の月までに振込で払っていた仕入先で、前の月の分の請求書 (登録済み・受信箱) がまだないもの / 取得が必要な Web の請求書のお知らせ
  const billingMonth = addMonth(month, -1);
  const recentPaid = new Map<string, { date: string; amount: number }>();
  for (const b of transferBatches(db.settings)) {
    if (!b.paid || b.cancelled || b.date < `${addMonth(month, -2)}-01`) continue;
    for (const r of b.rows) if (r.supplierId && !recentPaid.has(r.supplierId)) recentPaid.set(r.supplierId, { date: b.date, amount: r.pay ?? r.invoiced });
  }
  for (const p of db.purchases) {
    if (p.status !== "paid" || !p.paidAt || p.paidAt < `${addMonth(month, -2)}-01` || recentPaid.has(p.supplierId)) continue;
    const s = suppliers.get(p.supplierId);
    if (s && (s.payMethod === "bulk_transfer" || s.payMethod === "transfer")) recentPaid.set(p.supplierId, { date: p.paidAt, amount: p.amount });
  }
  const docMonths = new Map<string, Set<string>>();
  for (const d of db.documents) {
    if (d.kind !== "supplier_invoice" || d.status === "discarded") continue;
    const sid = billMeta(d)?.supplierId ?? (d.linkedId ? db.purchases.find((p) => p.id === d.linkedId)?.supplierId : undefined);
    const date = billFields(d).invoiceDate;
    if (!sid || !date) continue;
    (docMonths.get(sid) ?? docMonths.set(sid, new Set()).get(sid)!).add(billMonth({ invoiceDate: date }));
  }
  for (const [sid, last] of recentPaid) {
    const s = suppliers.get(sid);
    if (!s || s.active === false) continue;
    const has = db.purchases.some((p) => p.supplierId === sid && p.status !== "rejected" && billMonth(p) === billingMonth) || docMonths.get(sid)?.has(billingMonth);
    if (has) continue;
    const [by, bm] = billingMonth.split("-").map(Number);
    problems.push({ level: "check", supplierId: sid, name: s.name, text: `${by}年${bm}月分の請求書がまだ取り込まれていません (${last.date} に ${yen(last.amount)} を振り込んだ仕入先です)。${bm}月の取引がなかったか、請求書が届いていないか (メール・Web の請求書を含む) を確かめてください`, href: `/suppliers/${sid}` });
  }
  const openNotices = billNotices(db).filter((n) => n.status === "open");
  if (openNotices.length) {
    const names = [...new Set(openNotices.map((n) => (n.supplierId ? suppliers.get(n.supplierId)?.name : undefined) ?? n.fromName ?? n.fromAddress ?? "差出人不明"))];
    problems.push({ level: "check", name: "Web の請求書", text: `取得が必要な請求書のお知らせが ${openNotices.length} 件あります (${names.slice(0, 8).join("・")}${names.length > 8 ? " ほか" : ""})。請求書のサイトから PDF を取得して受信箱に入れるか、関係のないお知らせは「対応不要」にしてください`, href: "/payables/inbox" });
  }

  // 3. 仕入先ごとの合計・手数料・注意
  const list = [...rows.values()].filter((r) => r.items.length);
  const batch1201 = transferBatches(db.settings).filter((b) => b.paid && !b.cancelled).sort((a, b) => b.date.localeCompare(a.date));
  for (const r of list) {
    const s = suppliers.get(r.supplierId)!;
    r.items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || (a.invoiceDate ?? "").localeCompare(b.invoiceDate ?? ""));
    r.invoiced = r.items.reduce((a, i) => a + i.amount, 0);
    const adj = st.adjusts.filter((a) => a.supplierId === r.supplierId && a.method === (r.method === "unset" ? "bulk_transfer" : r.method));
    r.offset = adj.filter((a) => a.kind === "offset").reduce((t, a) => t + a.amount, 0);
    r.add = adj.filter((a) => a.kind === "add").reduce((t, a) => t + a.amount, 0);
    r.payAmount = r.invoiced - r.offset + r.add;
    r.fee = r.payAmount > 0 ? Math.max(0, st.fees[r.supplierId] ?? s.payProfile?.fee ?? 0) : 0;
    r.transfer = Math.max(0, r.feeBearer === "theirs" ? r.payAmount - r.fee : r.payAmount);
    r.outflow = r.payAmount > 0 ? r.transfer + (r.feeBearer === "ours" ? r.fee : 0) : 0;
    r.ready = r.method === "bulk_transfer" && r.items.every((i) => i.kind === "purchase" && i.status === "approved" && !i.dueFix);
    if (r.offset || r.add) r.notes.push(`支払予定表の相殺 ${yen(r.offset)}・調整 ${yen(r.add)} を入れています`);
    if (!r.hasBank && !(r.method === "transfer" && r.bankText)) problems.push({ level: "check", supplierId: r.supplierId, name: r.name, text: r.method === "transfer" ? "振込先の口座が登録されていません。インターネットバンキングで手入力してください" : "振込先の口座が登録されていません。総合振込のファイルに入らないため、インターネットバンキングで手入力してください (仕入先の画面で口座を登録するとファイルに入ります)", amount: r.payAmount, href: `/suppliers/${r.supplierId}` });
    if (r.method === "transfer") r.notes.push("都度振込の仕入先です。総合振込の一覧と合計には入れていません (インターネットバンキングで手入力)");
    if (r.items.some((i) => i.kind === "fixed") && r.items.some((i) => i.kind !== "fixed")) r.notes.push("届いた請求書と、請求書のない毎月定額を合算した金額が支払依頼額です");
    else if (r.items.some((i) => i.kind === "fixed")) r.notes.push("請求書のない毎月定額の支払です");
    if (r.method === "unset") problems.push({ level: "check", supplierId: r.supplierId, name: r.name, text: "支払方法が登録されていません (総合振込・都度振込・口座振替のどれか)。仕入先の画面で選んでください", amount: r.payAmount, href: `/suppliers/${r.supplierId}` });
    if (r.bankFeeBearer && r.bankFeeBearer !== r.feeBearer) {
      const last = batch1201.flatMap((b) => b.rows.filter((x) => x.supplierId === r.supplierId).map((x) => ({ date: b.date, theirs: (x.pay ?? x.invoiced) > x.amount })))[0];
      problems.push({ level: "check", supplierId: r.supplierId, name: r.name, text: `振込手数料の負担: 仕入先の設定は${r.feeBearer === "theirs" ? "先方" : "当方"}負担、銀行の受取人マスタは${r.bankFeeBearer === "theirs" ? "先方" : "当方"}負担です${last ? ` (${last.date} の振込は${last.theirs ? "先方" : "当方"}負担で振り込まれています)` : ""}。正しいほうにそろえてください`, href: `/suppliers/${r.supplierId}` });
    }
  }
  const order: Record<MonthEndMethod, number> = { bulk_transfer: 0, transfer: 1, unset: 2 };
  list.sort((a, b) => order[a.method] - order[b.method] || a.name.localeCompare(b.name, "ja"));
  const suppliersList = list.filter((r) => r.method !== "transfer");
  const spot = list.filter((r) => r.method === "transfer");
  excluded.sort((a, b) => a.reason.localeCompare(b.reason) || a.name.localeCompare(b.name, "ja") || (a.date ?? "").localeCompare(b.date ?? ""));
  problems.sort((a, b) => Number(a.level === "check") - Number(b.level === "check") || a.name.localeCompare(b.name, "ja"));
  const sum = (f: (r: MonthEndSupplier) => number) => suppliersList.reduce((a, r) => a + f(r), 0);
  const bankUntil = bankLines(db.settings).filter((l) => l.date <= today).reduce((m, l) => (l.date > m ? l.date : m), "") || undefined;
  return {
    month,
    payDate,
    monthEndDate,
    suppliers: suppliersList,
    spot,
    unregistered,
    all: { count: suppliersList.length + spot.length + unregistered.length, payAmount: [...suppliersList, ...spot].reduce((a, r) => a + r.payAmount, 0) + unregistered.reduce((a, r) => a + r.amount, 0) },
    excluded,
    problems,
    ...(bankUntil ? { bankUntil } : {}),
    totals: { suppliers: suppliersList.length, invoiced: sum((r) => r.invoiced), payAmount: sum((r) => r.payAmount), transfer: sum((r) => r.transfer), fee: sum((r) => (r.feeBearer === "ours" ? r.fee : 0)), outflow: sum((r) => r.outflow), unready: suppliersList.filter((r) => !r.ready).length, blockedAmount: problems.filter((p) => p.level === "block").reduce((a, p) => a + (p.amount ?? 0), 0) },
  };
}

/** 支払の準備 (未登録の請求書の登録・繰越の登録・支払依頼と承認・支払予定日の手直し) をする対象 */
export function prepareTargets(plan: MonthEndPlan): { bills: string[]; carries: string[]; fixed: { supplierId: string; month: string }[]; approve: string[]; dueFix: { purchaseId: string; date: string }[] } {
  const items = plan.suppliers.filter((r) => r.method !== "unset").flatMap((r) => r.items);
  return {
    bills: items.filter((i) => i.kind === "bill").map((i) => i.documentId!),
    carries: items.filter((i) => i.kind === "carry").map((i) => i.documentId!),
    fixed: plan.suppliers.filter((r) => r.method !== "unset").flatMap((r) => r.items.filter((i) => i.kind === "fixed").map((i) => ({ supplierId: r.supplierId, month: i.fixedMonth! }))),
    approve: items.filter((i) => i.kind === "purchase" && (i.status === "received" || i.status === "pending_approval")).map((i) => i.purchaseId!),
    dueFix: items.filter((i) => i.kind === "purchase" && i.dueFix).map((i) => ({ purchaseId: i.purchaseId!, date: plan.payDate })),
  };
}
