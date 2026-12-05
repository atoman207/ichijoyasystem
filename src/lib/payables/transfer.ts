import type { BookAs, Database, PurchaseInvoice, Supplier } from "@/lib/db/types";
import { purchaseMethodOf } from "@/lib/ar-ap";
import { bookAsOf } from "@/lib/payables/book";
import { payMonthSettings } from "@/lib/payables/schedule";
import { payDateOf } from "@/lib/suppliers";
import { holidayResolver } from "@/lib/holiday-calendar";
import { dayOfWeek } from "@/lib/calendar";
import { bankProblems, holderTruncated, sameBank, senderProblems, transferAmount, zenginBytes, zenginRecords, type PayeeBank, type TransferSender } from "@/lib/payables/zengin";

/**
 * 総合振込 (全銀協の形式のファイル。お客様のご要望 2026-12-03)
 * ------------------------------------------------------------
 * 支払の承認が済んだ総合振込の仕入請求書を選んで 1 回分の振込 (batch) を作り、肥後銀行のインターネットバンキングに取り込むファイルを出力する。
 * - 仕入先ごとに 1 件: 振込額 = 請求額 − 相殺 + 調整 − 先方負担の手数料 (支払予定表 schedule.ts と同じ。取り込みではファイルの金額がそのまま振り込まれる)
 * - 記録は settings の行 (1 回分 = bulk_transfer:<ID>、振込元 = bulk_transfer_sender)。表は増やさない
 * - 作成 → ファイルを出力 → 銀行で承認 → 支払完了 (まとめて) / 取り消し。作成中・出力済みの請求書は、ほかの方法で支払済みにできない (二重払いを防ぐ)
 * - 振込先の口座は作ったときの写し。あとで仕入先の口座を変えたら出力を断る (作り直す)
 * 支払の承認の決まり・仕訳 (買掛金・未払金 / 普通預金) は変えない
 */

export const TRANSFER_SENDER_ID = "bulk_transfer_sender";
export const TRANSFER_PREFIX = "bulk_transfer:";

export interface TransferRow {
  supplierId: string;
  name: string;
  purchaseIds: string[];
  invoiced: number;
  offset: number;
  add: number;
  adjustIds: string[];
  fee: number;
  feeBearer: "ours" | "theirs";
  /** 振込額 (ファイルの金額) */
  amount: number;
  bank: PayeeBank;
  books: BookAs[];
  /** 銀行の明細から記録した行: 明細の No. と支払金額 (買掛金の消込額)。仕入先の決まらない行は supplierId = "" (transfer-statement.ts) */
  no?: number;
  pay?: number;
}

export interface TransferBatch {
  id: string;
  no: string;
  month: string;
  /** 振込指定日 */
  date: string;
  rows: TransferRow[];
  count: number;
  total: number;
  by: string;
  at: string;
  outputs: { by: string; at: string }[];
  paid?: { date: string; by: string; at: string };
  cancelled?: { by: string; at: string; reason: string };
  /** 銀行の「総合振込送信データ一覧」から記録した振込 (ファイルは出力していない。src/lib/payables/transfer-statement.ts) */
  statement?: { file: string; pay: number; feeOurs: number; feeTheirs: number; recordedBy: string; recordedAt: string; updatedAt?: string };
}

export function transferSender(settings: Database["settings"] | undefined): TransferSender | undefined {
  const v = (settings ?? []).find((s) => s.id === TRANSFER_SENDER_ID)?.value as Partial<TransferSender> | undefined;
  if (!v || typeof v.clientCode !== "string") return undefined;
  return { clientCode: v.clientCode, clientName: v.clientName ?? "", bankCode: v.bankCode ?? "", bankName: v.bankName, branchCode: v.branchCode ?? "", branchName: v.branchName, type: v.type ?? "", number: v.number, codeKind: v.codeKind === "1" ? "1" : "0", newline: v.newline === "none" ? "none" : "crlf" };
}

/** 振込の一覧 (新しい順) */
export function transferBatches(settings: Database["settings"] | undefined): TransferBatch[] {
  return (settings ?? [])
    .filter((s) => s.id.startsWith(TRANSFER_PREFIX))
    .map((s) => s.value as unknown as TransferBatch)
    .filter((b) => b && Array.isArray(b.rows))
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** 支払完了でも取り消しでもない振込 */
export const isLiveBatch = (b: TransferBatch): boolean => !b.paid && !b.cancelled;

/** 作成中・出力済みの振込に入っている請求書 (請求書 ID → 振込) */
export function liveTransferOf(settings: Database["settings"] | undefined): Map<string, TransferBatch> {
  const out = new Map<string, TransferBatch>();
  for (const b of transferBatches(settings)) if (isLiveBatch(b)) for (const r of b.rows) for (const id of r.purchaseIds) out.set(id, b);
  return out;
}

/** 銀行の休業日 (土日・祝日・12/31〜1/3) */
export function bankClosed(db: Pick<Database, "settings">): (d: string) => boolean {
  const holiday = holidayResolver(db);
  return (d) => {
    const w = dayOfWeek(d);
    const md = d.slice(5);
    return w === 0 || w === 6 || md === "12-31" || md === "01-01" || md === "01-02" || md === "01-03" || Boolean(holiday(d));
  };
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/** 前の営業日 (その日が営業日ならその日) */
export function bankDayOnOrBefore(db: Pick<Database, "settings">, date: string): string {
  const closed = bankClosed(db);
  let d = date;
  for (let i = 0; i < 20 && closed(d); i++) d = addDays(d, -1);
  return d;
}

export interface TransferCandidateInvoice {
  id: string;
  number: string;
  invoiceDate: string;
  payDate: string;
  amount: number;
  status: PurchaseInvoice["status"];
  description: string;
  /** 支払予定日が前の月まで (初期値では選ばない) */
  late: boolean;
  /** 作成中・出力済みの振込の番号 */
  batchNo?: string;
  selectable: boolean;
}

export interface TransferCandidate {
  supplierId: string;
  name: string;
  books: BookAs[];
  bank?: PayeeBank;
  bankProblems: string[];
  /** 口座の注意 (前回から変わった・ほかの仕入先と同じ口座・名義が長い) */
  notes: string[];
  invoices: TransferCandidateInvoice[];
  offset: number;
  add: number;
  adjustIds: string[];
  fee: number;
  feeBearer: "ours" | "theirs";
}

/** 1 か月の総合振込の候補 (仕入先ごと)。前の月までの未払いも並べる (初期値では選ばない) */
export function transferCandidates(db: Pick<Database, "purchases" | "suppliers" | "settings">, month: string): TransferCandidate[] {
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const live = liveTransferOf(db.settings);
  const st = payMonthSettings(db.settings, month);
  const batches = transferBatches(db.settings).filter((b) => !b.cancelled);
  const usedAdjusts = new Set(batches.flatMap((b) => b.rows.flatMap((r) => r.adjustIds)));
  const out = new Map<string, TransferCandidate>();
  for (const p of db.purchases) {
    if (p.status === "paid" || p.status === "rejected") continue;
    const s = suppliers.get(p.supplierId);
    if (!s || purchaseMethodOf(p, s) !== "bulk_transfer") continue;
    const payDate = payDateOf(p);
    if (payDate.slice(0, 7) > month) continue;
    let c = out.get(s.id);
    if (!c) out.set(s.id, (c = candidateOf(db, s, st, usedAdjusts, batches)));
    const book = bookAsOf(p, s);
    if (!c.books.includes(book)) c.books.push(book);
    const batchNo = live.get(p.id)?.no;
    c.invoices.push({ id: p.id, number: p.number, invoiceDate: p.invoiceDate, payDate, amount: p.amount, status: p.status, description: p.description, late: payDate.slice(0, 7) < month, batchNo, selectable: p.status === "approved" && !batchNo });
  }
  for (const c of out.values()) c.invoices.sort((a, b) => a.payDate.localeCompare(b.payDate) || a.invoiceDate.localeCompare(b.invoiceDate));
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name, "ja"));
}

function candidateOf(db: Pick<Database, "suppliers">, s: Supplier, st: ReturnType<typeof payMonthSettings>, usedAdjusts: Set<string>, batches: TransferBatch[]): TransferCandidate {
  const bank = s.payProfile?.bank;
  const problems = bankProblems(bank);
  const notes: string[] = [];
  if (bank && !problems.length) {
    const last = batches.flatMap((b) => b.rows.filter((r) => r.supplierId === s.id).map((r) => r.bank))[0];
    if (last && !sameBank(last, bank)) notes.push("前回の振込から口座が変わっています");
    const twin = db.suppliers.find((x) => x.id !== s.id && x.payProfile?.bank && x.payProfile.bank.bankCode === bank.bankCode && x.payProfile.bank.branchCode === bank.branchCode && x.payProfile.bank.number === bank.number);
    if (twin) notes.push(`${twin.name} と同じ口座です`);
    if (holderTruncated(bank)) notes.push("口座名義は先頭の 30 文字を出力します");
  }
  const adjusts = st.adjusts.filter((a) => a.supplierId === s.id && a.method === "bulk_transfer" && !usedAdjusts.has(a.id));
  const sum = (kind: "offset" | "add") => adjusts.filter((a) => a.kind === kind).reduce((t, a) => t + a.amount, 0);
  return { supplierId: s.id, name: s.name, books: [], bank, bankProblems: problems, notes, invoices: [], offset: sum("offset"), add: sum("add"), adjustIds: adjusts.map((a) => a.id), fee: Math.max(0, st.fees[s.id] ?? s.payProfile?.fee ?? 0), feeBearer: s.payProfile?.feeBearer === "theirs" ? "theirs" : "ours" };
}

/** 選んだ請求書から振込の行を作る。1 件でも不備があれば作らない */
export function buildTransferRows(db: Pick<Database, "purchases" | "suppliers" | "settings">, month: string, ids: string[]): { rows: TransferRow[]; total: number; error?: string } {
  const want = new Set(ids);
  const rows: TransferRow[] = [];
  for (const c of transferCandidates(db, month)) {
    const picked = c.invoices.filter((i) => want.has(i.id));
    if (!picked.length) continue;
    const bad = picked.find((i) => !i.selectable);
    if (bad) return { rows: [], total: 0, error: bad.batchNo ? `${bad.number} (${c.name}) は、すでに総合振込 ${bad.batchNo} に入っています。` : `${bad.number} (${c.name}) は、まだ支払の承認が済んでいません。` };
    if (c.bankProblems.length || !c.bank) return { rows: [], total: 0, error: `${c.name} の振込先の口座を、仕入先の画面で確かめてください (${c.bankProblems.join("・")})。` };
    const invoiced = picked.reduce((a, i) => a + i.amount, 0);
    const amount = transferAmount(c, invoiced);
    if (amount <= 0) return { rows: [], total: 0, error: `${c.name} の振込額が 0 円以下です (請求 ${invoiced.toLocaleString("ja-JP")} 円・相殺 ${c.offset.toLocaleString("ja-JP")} 円)。選択から外すか、支払予定表の相殺・手数料を確かめてください。` };
    rows.push({ supplierId: c.supplierId, name: c.name, purchaseIds: picked.map((i) => i.id), invoiced, offset: c.offset, add: c.add, adjustIds: c.adjustIds, fee: c.fee, feeBearer: c.feeBearer, amount, bank: c.bank, books: c.books });
    for (const i of picked) want.delete(i.id);
  }
  if (want.size) return { rows: [], total: 0, error: "選んだ請求書の中に、総合振込の支払予定にないものがあります。画面を開き直してください。" };
  if (!rows.length) return { rows: [], total: 0, error: "振り込む請求書を選んでください。" };
  return { rows, total: rows.reduce((a, r) => a + r.amount, 0) };
}

/** 振込の番号 (FB-YYYYMM-n) */
export function nextTransferNo(settings: Database["settings"] | undefined, date: string): string {
  const head = `FB-${date.slice(0, 4)}${date.slice(5, 7)}-`;
  const max = transferBatches(settings).reduce((m, b) => (b.no.startsWith(head) ? Math.max(m, Number(b.no.slice(head.length)) || 0) : m), 0);
  return `${head}${max + 1}`;
}

/** 作ったあとに請求書・口座が変わっていないか (変わっていれば出力・支払完了を断る) */
export function transferDrift(db: Pick<Database, "purchases" | "suppliers">, b: TransferBatch, opts: { bank: boolean }): string | undefined {
  const purchases = new Map(db.purchases.map((p) => [p.id, p]));
  for (const r of b.rows) {
    const list = r.purchaseIds.map((id) => purchases.get(id));
    if (list.some((p) => !p || p.status !== "approved")) return `${r.name} の請求書の状態が変わっています (支払済み・差戻しなど)。この振込を取り消して作り直してください。`;
    if (list.reduce((a, p) => a + p!.amount, 0) !== r.invoiced) return `${r.name} の請求書の金額が変わっています。この振込を取り消して作り直してください。`;
    if (opts.bank && !sameBank(db.suppliers.find((s) => s.id === r.supplierId)?.payProfile?.bank, r.bank)) return `${r.name} の振込先の口座が、この振込を作ったあとに変わっています。取り消して作り直してください。`;
  }
  return undefined;
}

/** 振込のファイル (全銀協の形式) */
export function transferFile(db: Pick<Database, "purchases" | "suppliers" | "settings">, b: TransferBatch): { bytes?: Uint8Array; fileName?: string; error?: string } {
  if (!isLiveBatch(b)) return { error: b.paid ? "支払完了にした振込のファイルは出力できません。" : "取り消した振込のファイルは出力できません。" };
  const sender = transferSender(db.settings);
  const sp = senderProblems(sender);
  if (!sender || sp.length) return { error: `振込元の設定を確かめてください (${sp.join("・")})。` };
  const drift = transferDrift(db, b, { bank: true });
  if (drift) return { error: drift };
  const r = zenginRecords(sender, b.date, b.rows.map((x) => ({ bank: x.bank, amount: x.amount })));
  if (!r.records) return { error: r.error };
  if (r.total !== b.total || b.rows.length !== b.count) return { error: "振込の合計が記録と合いません。取り消して作り直してください。" };
  return { bytes: zenginBytes(r.records, sender.newline), fileName: `sogofurikomi_${b.date.replace(/-/g, "")}_${b.no}.txt` };
}
