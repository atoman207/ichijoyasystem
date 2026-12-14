import type { CapturedDocument, Database, PurchaseInvoice, Supplier } from "@/lib/db/types";
import { OPENING_PURCHASE_PREFIX } from "@/lib/payables/opening";
import { bankLines, type BankLine } from "@/lib/bank/lines";
import { nameScore } from "@/lib/statements/read";
import { transferBatches } from "@/lib/payables/transfer";
import { prepaidList, prepaidOpen } from "@/lib/payables/prepaid";
import { dueDateFor, supplierTermsOrDefault } from "@/lib/suppliers";
import { billFields, billMeta, matchSupplier } from "@/lib/bills/inbox";

/**
 * 前回の繰越額を含む請求書 (お客様のご要望 2026-12-13「■2」)
 * ------------------------------------------------------------
 * 仕入先の請求書の「今回御請求額」は、前回までの未払い (繰越) + 当月の御買上 (+ 消費税)。
 * システムには当月の仕入 (当月分) だけを仕入請求書にし、繰越は
 *   繰越 − 締め日の時点でシステムにある未払いの仕入請求書 − 締め日のあとの実際の支払 (総合振込の明細の行・個別の振込・前払金)
 * の残りだけを「前月までの繰越 (未払い分)」として支払予定に入れる (= 以前の買掛残高と同じ扱い。仕入の計上には数えない)。
 * 締め日のあとに払った分 (例: 11/30 に払うはずを 12/1 に払った) は、仕入先の請求書には繰越として残るため、ここで差し引いて二重に払わない。
 * 繰越の残りの支払日 = 繰越に入っている一番新しい月 (前回の締め) の支払サイトどおりの日。過ぎていれば締め日の翌月の支払日。
 * 当月の仕入の支払日は、これまでどおり仕入先の支払サイト (dueDateFor) で決まる。
 * 店舗ごとに請求書が分かれる仕入先 (お客様のご連絡 2026-12-14「■1」): 支払 (総合振込) は仕入先ごとに 1 回なので、同じ仕入先・同じ締めの請求書の繰越を合計して照合する
 */

export const CARRY_PURCHASE_PREFIX = `${OPENING_PURCHASE_PREFIX}cf_`;
export const isCarryPurchase = (p: Pick<PurchaseInvoice, "id">): boolean => p.id.startsWith(CARRY_PURCHASE_PREFIX);
/** 仕入先 × 締め日の月ごとに 1 つ (同じ請求書を 2 回登録しても 2 つにならない) */
export const carryPurchaseId = (supplierId: string, closeDate: string): string => `${CARRY_PURCHASE_PREFIX}${supplierId}_${closeDate.slice(0, 7).replace("-", "")}`;

export { billCarry, isCarryLine, type BillCarry } from "./bill-carry";

export interface CarryPayment {
  date: string;
  amount: number;
  label: string;
  source: "transfer" | "bank" | "prepaid";
  /** 銀行の明細の行で、まだ照合していない (仕入先の名前で見つけた) */
  unmatched?: boolean;
}

export interface CarryCheck {
  supplierId: string;
  closeDate: string;
  /** 照合した繰越 (この請求書 + 同じ仕入先・同じ締めのほかの請求書) */
  carryover: number;
  /** この請求書の繰越 */
  own: number;
  /** 同じ仕入先・同じ締めのほかの請求書 (店舗ごとに分かれた請求書) の繰越 */
  siblings: CarrySibling[];
  /** 締め日の時点でシステムにある未払いの仕入請求書 (前回の締めまでの請求) */
  openAtClose: { id: string; number: string; amount: number; paidAt?: string }[];
  openTotal: number;
  /** 締め日のあとの支払 (システムの仕入請求書に結び付いていない分) */
  paidAfter: CarryPayment[];
  paidAfterTotal: number;
  /** 繰越のうち、システムに記録がなく、まだ払っていない額 (= 支払予定に入れる額。0 以下なら入れない) */
  unregistered: number;
  status: "paid" | "system" | "open" | "unknown" | "over" | "registered";
  /** 繰越の残りの支払日 */
  dueDate: string;
  /** 締め日のあとの総合振込の出金で、仕入先ごとの内訳が分からないもの (銀行の「総合振込送信データ一覧」を取り込んでいない) */
  unknownBulk: { date: string; amount: number }[];
  /** 登録済みの「前月までの繰越」 */
  existing?: PurchaseInvoice;
  /** 取り込んだ銀行の明細の最後の日 (古ければ、個別に振り込んだ分がまだ見えていないかもしれない) */
  bankUntil?: string;
  notes: string[];
}

const BULK_WORDS = /総合振込|ソウゴウフリコミ|フリコミブン|振込分/;
const FEE_LINE = /手数料|テスウリヨウ|テスウリョウ/;

/** 請求日の時点の締め日 (請求日以前でいちばん近い締め日。発行日が締め日の翌日以降の請求書 (11/30 締め・12/1 発行) は 11/30) */
export function closeOnOrBefore(date: string, closingDay: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const close = Math.min(closingDay >= 28 ? last : closingDay, last);
  if (d >= close) return `${y}-${String(m).padStart(2, "0")}-${String(close).padStart(2, "0")}`;
  return prevCloseOf(date, closingDay);
}

/** 前回の締め日 (締め日の 1 か月前の同じ日。月末締めは前月末) */
export function prevCloseOf(closeDate: string, closingDay: number): string {
  const [y, m] = closeDate.split("-").map(Number);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  const d = Math.min(closingDay >= 28 ? last : closingDay, last);
  return `${py}-${String(pm).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const supplierNames = (s: Supplier | undefined): string[] => [s?.kana, s?.name, s?.payProfile?.bank?.holder].filter((x): x is string => Boolean(x));

/** 銀行の明細の行が、この仕入先への支払らしいか (名前が近い) */
export function lineLooksLike(l: Pick<BankLine, "payer" | "description">, s: Supplier | undefined): boolean {
  const payee = (l.payer || l.description || "").normalize("NFKC").replace(/^(?:IB資金移動|IB|振込|フリコミ|送金)[\s　:：]*/i, "").replace(/^IB(?=[ァ-ヺ(（])/, "");
  return supplierNames(s).some((n) => nameScore(payee, n) >= 0.6);
}

type CarryDb = Pick<Database, "purchases" | "suppliers" | "settings"> & Partial<Pick<Database, "documents">>;

export interface CarrySibling {
  documentId: string;
  label: string;
  invoiceNo?: string;
  carryover: number;
}

/** 取り込んだ仕入先の請求書の仕入先 (受信箱で決めた → 登録した仕入請求書 → 請求書の登録番号・名前) */
export function supplierOfBillDoc(db: CarryDb, d: Pick<CapturedDocument, "extracted" | "linkedId">): string | undefined {
  const linked = d.linkedId ? db.purchases.find((p) => p.id === d.linkedId) : undefined;
  const meta = billMeta(d);
  if (linked?.supplierId || meta?.supplierId) return linked?.supplierId || meta?.supplierId;
  const f = billFields(d);
  return matchSupplier(db, { registration: f.registration, supplierName: f.supplierName }).supplierId;
}

/**
 * 同じ仕入先・同じ締めの、ほかの請求書の繰越。同じ請求書 (番号が同じ・番号がなければ金額と宛名が同じ) を 2 回取り込んでいても 1 回だけ数える。
 * 破棄した請求書は、繰越だけの請求書 (支払済みとして処理したもの) だけを数える
 */
export function siblingCarries(db: CarryDb, input: { supplierId: string; close: string; closingDay: number; documentId?: string }): CarrySibling[] {
  const docs = db.documents ?? [];
  const keyOf = (f: ReturnType<typeof billFields>) => f.invoiceNo?.normalize("NFKC").replace(/\s/g, "") || `${f.addressee ?? ""}|${f.carry?.total}|${f.carry?.carryover}`;
  const self = input.documentId ? docs.find((d) => d.id === input.documentId) : undefined;
  const seen = new Set<string>(self ? [keyOf(billFields(self))] : []);
  const out: CarrySibling[] = [];
  const live = [...docs].filter((d) => d.kind === "supplier_invoice" && d.id !== input.documentId).sort((a, b) => Number(a.status === "discarded") - Number(b.status === "discarded") || a.uploadedAt.localeCompare(b.uploadedAt));
  for (const d of live) {
    const f = billFields(d);
    if (!f.carry || !f.invoiceDate || closeOnOrBefore(f.invoiceDate, input.closingDay) !== input.close) continue;
    if (d.status === "discarded" && f.carry.current > 0) continue;
    if (supplierOfBillDoc(db, d) !== input.supplierId) continue;
    const key = keyOf(f);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ documentId: d.id, label: f.addressee || f.invoiceNo || d.fileName, ...(f.invoiceNo ? { invoiceNo: f.invoiceNo } : {}), carryover: f.carry.carryover });
  }
  return out;
}

/**
 * 繰越の照合: 繰越 = 締め日の時点の未払い (システムの仕入請求書) + 締め日のあとの支払 + システムにない未払い (unregistered)
 */
export function carryoverCheck(db: CarryDb, input: { supplierId: string; closeDate: string; carryover: number; today: string; documentId?: string }): CarryCheck {
  const s = db.suppliers.find((x) => x.id === input.supplierId);
  const terms = supplierTermsOrDefault(s);
  // 締め日 = 請求日以前でいちばん近い締め日 (発行日が締め日より後の請求書でも、締め日のあとの支払を正しく数える)
  const close = closeOnOrBefore(input.closeDate, terms.closingDay);
  const prevClose = prevCloseOf(close, terms.closingDay);
  const notes: string[] = [];
  const siblings = siblingCarries(db, { supplierId: input.supplierId, close, closingDay: terms.closingDay, documentId: input.documentId });
  const total = input.carryover + siblings.reduce((a, x) => a + x.carryover, 0);
  const existing = db.purchases.find((p) => p.id === carryPurchaseId(input.supplierId, close) && p.status !== "rejected");

  // 締め日の時点でシステムにある未払い (前回の締めまでの請求。引き継いだ以前の買掛残高を含む)
  const openAtClose = db.purchases
    .filter((p) => p.supplierId === input.supplierId && p.status !== "rejected" && !(existing && p.id === existing.id) && p.invoiceDate <= prevClose && !(p.status === "paid" && p.paidAt && p.paidAt <= close))
    .map((p) => ({ id: p.id, number: p.number, amount: p.amount, ...(p.paidAt ? { paidAt: p.paidAt } : {}) }));
  const openTotal = openAtClose.reduce((a, p) => a + p.amount, 0);

  // 締め日のあとの支払で、システムの仕入請求書に結び付いていない分
  const paidAfter: CarryPayment[] = [];
  const amountOf = new Map(db.purchases.map((p) => [p.id, p.amount]));
  const batches = transferBatches(db.settings).filter((b) => b.paid && !b.cancelled && b.date > close && b.date <= input.today);
  for (const b of batches) {
    for (const r of b.rows) {
      if (r.supplierId !== input.supplierId) continue;
      const pay = r.pay ?? r.invoiced - r.offset + r.add;
      const linked = r.purchaseIds.reduce((a, id) => a + (amountOf.get(id) ?? 0), 0);
      if (pay - linked > 0) paidAfter.push({ date: b.date, amount: pay - linked, label: `総合振込 ${b.no} (${b.date}) の支払金額`, source: "transfer" });
    }
  }
  for (const pp of prepaidList(db.settings)) {
    if (pp.supplierId !== input.supplierId || pp.date <= close || pp.date > input.today) continue;
    const open = prepaidOpen(pp);
    if (open > 0) paidAfter.push({ date: pp.date, amount: open, label: `前払金 ${pp.number} (${pp.date}) の残り`, source: "prepaid" });
  }
  const lines = bankLines(db.settings, { from: addDay(close), to: input.today }).filter((l) => l.dir === "out");
  const unknownBulk: CarryCheck["unknownBulk"] = [];
  const allBatches = transferBatches(db.settings).filter((b) => b.paid && !b.cancelled);
  for (const l of lines) {
    const text = `${l.payer ?? ""} ${l.description}`.normalize("NFKC");
    if (BULK_WORDS.test(text)) {
      if (l.match) continue;
      const known = allBatches.some((b) => Math.abs(dayGap(b.date, l.date)) <= 3 && b.rows.reduce((a, r) => a + r.amount, 0) === l.amount);
      if (!known) unknownBulk.push({ date: l.date, amount: l.amount });
      continue;
    }
    if (l.match || FEE_LINE.test(text)) continue;
    if (lineLooksLike(l, s)) paidAfter.push({ date: l.date, amount: l.amount, label: `銀行の出金 ${l.date} 「${(l.payer || l.description).trim()}」 (未照合)`, source: "bank", unmatched: true });
  }
  const paidAfterTotal = paidAfter.reduce((a, p) => a + p.amount, 0);
  const bankUntil = bankLines(db.settings).filter((l) => l.date <= input.today).reduce((m, l) => (l.date > m ? l.date : m), "");

  const unregistered = total - openTotal - paidAfterTotal;
  // 繰越の残りの支払日: 前回の締めの請求の支払サイトどおり。締め日までに過ぎていれば、締め日の翌月の支払日
  let dueDate = dueDateFor(prevClose, terms);
  if (dueDate <= close) dueDate = dueDateFor(close, { ...terms, payMonthOffset: 1 });
  if ((terms.payMonthOffset ?? 1) >= 3) notes.push("支払サイトが 3 か月以上の仕入先です。繰越のうち古い月の分は、もっと早く支払日が来ることがあります。支払日を確かめてください");

  let status: CarryCheck["status"];
  if (existing) status = "registered";
  else if (unregistered < 0) status = "over";
  else if (unregistered === 0) status = paidAfterTotal > 0 ? "paid" : "system";
  else status = unknownBulk.length ? "unknown" : "open";
  if (status === "over") notes.push(`繰越${siblings.length ? "の合計" : ""} ¥${total.toLocaleString("ja-JP")} より、システムの未払い・締め日のあとの支払の合計 ¥${(openTotal + paidAfterTotal).toLocaleString("ja-JP")} のほうが多くなっています。店舗ごとに請求書が分かれる仕入先では、まだ取り込んでいない店舗の請求書がないか確かめてください。すべてそろっているのに多いときは、当月分も支払済みでないか (二重払いにならないか) を確かめてください`);
  if (unknownBulk.length) notes.push(`締め日のあとに、仕入先ごとの内訳が分からない総合振込の出金があります (${unknownBulk.map((b) => `${b.date} ¥${b.amount.toLocaleString("ja-JP")}`).join("・")})。銀行の「総合振込送信データ一覧」を取り込むと、仕入先ごとに照合できます`);
  if (paidAfter.some((p) => p.unmatched)) notes.push("銀行の明細の出金を仕入先の名前で見つけました。「銀行の明細」で照合しておいてください");
  if (bankUntil && dayGap(bankUntil, input.today) > 3) notes.push(`銀行の明細は ${bankUntil} までしか取り込まれていません。その後に個別に振り込んだ分は、まだ差し引かれていません`);
  return { supplierId: input.supplierId, closeDate: close, carryover: total, own: input.carryover, siblings, openAtClose, openTotal, paidAfter, paidAfterTotal, unregistered, status, dueDate, unknownBulk, ...(existing ? { existing } : {}), ...(bankUntil ? { bankUntil } : {}), notes };
}

function addDay(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}
function dayGap(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

export const CARRY_STATUS_LABEL: Record<CarryCheck["status"], string> = {
  paid: "締め日のあとの支払で支払済み",
  system: "システムの仕入請求書で管理しています",
  open: "未払いの繰越があります",
  unknown: "総合振込の内訳を確かめてください",
  over: "支払のほうが多くなっています",
  registered: "前月までの繰越を登録済み",
};

/**
 * 繰越を含む今回御請求額のまま登録した仕入請求書か (当月分で登録するべき請求書。二重払いの元になる)。
 * 繰越のうち未払いの分として登録した記録 (isCarryPurchase) は除く
 */
export function carryIncluded(db: Pick<Database, "documents">, p: Pick<PurchaseInvoice, "id" | "amount" | "documentId" | "status">): BillCarryInfo | undefined {
  if (!p.documentId || isCarryPurchase(p) || p.status === "rejected") return undefined;
  const d = db.documents.find((x) => x.id === p.documentId);
  const c = d && d.kind === "supplier_invoice" ? billFields(d).carry : undefined;
  return c && Math.abs(p.amount - c.total) <= 1 && c.current < c.total ? { total: c.total, carryover: c.carryover, current: c.current } : undefined;
}
export interface BillCarryInfo {
  total: number;
  carryover: number;
  current: number;
}

/** 繰越だけの請求書を処理したときの記録の文 (どの支払・どの記録で済んでいるか) */
export function carrySettledText(c: CarryCheck): string {
  const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
  const by = [...c.paidAfter.map((p) => `${p.label} ${yen(p.amount)}`), ...c.openAtClose.map((p) => `${p.number} ${yen(p.amount)}`), ...(c.existing ? [`${c.existing.number} ${yen(c.existing.amount)}`] : [])];
  const all = c.siblings.length ? `この請求書 ${yen(c.own)} + 同じ締めのほかの ${c.siblings.length} 通 ${yen(c.carryover - c.own)} = ${yen(c.carryover)}` : yen(c.carryover);
  return `繰越 (${all}) は ${by.join("・") || "支払の記録なし"} で処理済み`;
}
