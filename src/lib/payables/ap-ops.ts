import "server-only";
import type { Database, PurchaseAccountSplit, PurchaseInvoice, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import { apportion } from "@/lib/mgmt/decimal";
import { postCash } from "@/lib/cashbook";
import { PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { liveTransferOf } from "@/lib/payables/transfer";
import { unpayPurchase } from "@/lib/payables/pay";
import { AP_PARTIALS_ID, partialIndex, partialsOf, remainderIds, type ApPartial, type PartialSource } from "@/lib/payables/partial";
import { AP_PREPAID_ID, PREPAID_KIND_LABEL, nextPrepaidNumber, prepaidAll, prepaidOpen, type ApPrepaid, type PrepaidKind, type PrepaidUse } from "@/lib/payables/prepaid";

/**
 * 一部支払 (請求書を分ける・元に戻す) と前払金 (記録・取り消し・充当・充当の取り消し) の書き込み。mutate の中で呼ぶ。
 * 問題があれば error に理由の文を返す (呼ぶ側は error のときに mutate を止める = 途中まで書いたものも戻る)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function saveRow(db: Pick<Database, "settings">, id: string, value: Record<string, unknown>, userId: string, now: string) {
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id, value, updatedBy: userId, updatedAt: now });
}
const savePartials = (db: Database, list: ApPartial[], userId: string, now: string) => saveRow(db, AP_PARTIALS_ID, { list }, userId, now);
const savePrepaids = (db: Database, list: ApPrepaid[], userId: string, now: string) => saveRow(db, AP_PREPAID_ID, { list }, userId, now);
const supplierName = (db: Database, id: string) => db.suppliers.find((s) => s.id === id)?.name ?? "";

/** 内訳を金額の割合で分ける (part 側。合計は part と必ず一致) */
function splitRows(splits: PurchaseAccountSplit[] | undefined, amount: number, part: number): { part?: PurchaseAccountSplit[]; rest?: PurchaseAccountSplit[]; error?: string } {
  if (!splits?.length || splits.reduce((a, s) => a + s.amount, 0) !== amount) return {};
  if (splits.some((s) => s.amount <= 0)) return { error: "店舗・科目の内訳にマイナス・0 円の行がある請求書は、一部支払に分けられません。先に内訳を直してください。" };
  const parts = apportion(part, splits.map((s) => s.amount));
  return {
    part: splits.map((s, i) => ({ ...s, amount: parts[i] })).filter((s) => s.amount !== 0),
    rest: splits.map((s, i) => ({ ...s, amount: s.amount - parts[i] })).filter((s) => s.amount !== 0),
  };
}

function mergeRows(a: PurchaseAccountSplit[], b: PurchaseAccountSplit[]): PurchaseAccountSplit[] {
  const m = new Map<string, PurchaseAccountSplit>();
  for (const s of [...a, ...b]) {
    const k = `${s.storeId}|${s.account}`;
    const x = m.get(k);
    if (x) x.amount += s.amount;
    else m.set(k, { ...s });
  }
  return [...m.values()].filter((s) => s.amount !== 0);
}

/**
 * 承認済みの請求書を「支払う分 (part)」と「残り」に分ける (支払はしない。呼ぶ側が元の請求書を支払完了にする)。
 * 元の請求書の ID・番号・明細はそのまま、金額・消費税・内訳を支払う分にし、残りを新しい承認済みの請求書にする
 */
export function splitPurchase(db: Database, userId: string, id: string, part: number, o: { reason: string; source: PartialSource; sourceRef?: string }): { error?: string; link?: ApPartial; remainder?: PurchaseInvoice } {
  const p = db.purchases.find((x) => x.id === id);
  if (!p) return { error: "仕入請求書が見つかりません。" };
  if (p.status !== "approved") return { error: `${p.number} は支払承認済み (支払待ち) ではないため、一部支払にできません。` };
  const bt = liveTransferOf(db.settings).get(p.id);
  if (bt) return { error: `${p.number} は総合振込 ${bt.no} に入っています。先にその振込から外すか、振込を取り消してください。` };
  if (!Number.isInteger(part) || part <= 0) return { error: "支払う額 (円) を入れてください。" };
  if (part >= p.amount) return { error: `支払う額 (${yen(part)}) が請求額 (${yen(p.amount)}) 以上です。一部支払は請求額より少ないときだけです。` };
  const reason = o.reason.trim().slice(0, 200);
  if (!reason) return { error: "一部支払の理由を入れてください。" };
  const rest = p.amount - part;
  const tax = Math.max(0, Math.round(p.taxAmount || 0));
  const [taxPart, taxRest] = tax > 0 ? apportion(tax, [part, rest]) : [0, 0];
  const sp = splitRows(p.splits, p.amount, part);
  if (sp.error) return { error: sp.error };
  const ix = partialIndex(db.settings);
  const ids = remainderIds(db, ix, p);
  const now = nowIso();
  const before = { amount: p.amount, taxAmount: p.taxAmount, ...(p.splits?.length ? { splits: p.splits.map((s) => ({ ...s })) } : {}) };
  const remainder: PurchaseInvoice = {
    id: ids.id,
    number: ids.number,
    supplierId: p.supplierId,
    storeId: p.storeId,
    invoiceDate: p.invoiceDate,
    dueDate: p.dueDate,
    amount: rest,
    taxAmount: taxRest,
    description: p.description,
    status: "approved",
    source: p.source,
    registeredBy: p.registeredBy,
    ...(p.approvedBy ? { approvedBy: p.approvedBy } : {}),
    createdAt: now,
    updatedAt: now,
    ...(p.account ? { account: p.account } : {}),
    ...(p.orderId ? { orderId: p.orderId } : {}),
    ...(p.scheduledPayDate ? { scheduledPayDate: p.scheduledPayDate } : {}),
    ...(p.payMethod ? { payMethod: p.payMethod } : {}),
    ...(p.bookAs ? { bookAs: p.bookAs } : {}),
    ...(sp.rest ? { splits: sp.rest } : {}),
  };
  p.amount = part;
  p.taxAmount = taxPart;
  if (sp.part) p.splits = sp.part;
  p.updatedAt = now;
  db.purchases.push(remainder);
  const link: ApPartial = { id: newId("apl"), purchaseId: p.id, remainderId: remainder.id, remainderNumber: remainder.number, before, paid: part, reason, source: o.source, ...(o.sourceRef ? { sourceRef: o.sourceRef } : {}), by: userId, at: now };
  savePartials(db, [...partialsOf(db.settings), link], userId, now);
  addAudit(db, { userId, action: "update", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `一部支払のため請求書を分けた: この請求書 ${yen(part)} を支払う分に、残り ${yen(rest)} は ${remainder.number} (支払待ち) · 理由: ${reason}`, storeId: p.storeId, changes: [{ field: "amount", before: before.amount, after: part }, { field: "taxAmount", before: before.taxAmount, after: taxPart }] });
  addAudit(db, { userId, action: "create", entity: "purchase", entityId: remainder.id, entityLabel: remainder.number, summary: `${p.number} の一部支払の残りとして作成 (${yen(rest)} · 支払待ち · 理由: ${reason})`, storeId: remainder.storeId });
  return { link, remainder };
}

/** 分けた 2 枚を元に戻せない理由 (戻せるときは undefined) */
export function mergeBlocker(db: Database, link: ApPartial): string | undefined {
  if (link.merged) return "もう元に戻してあります。";
  const o = db.purchases.find((x) => x.id === link.purchaseId);
  const r = db.purchases.find((x) => x.id === link.remainderId);
  if (!o || !r) return "分けた請求書が見つかりません。";
  const live = liveTransferOf(db.settings);
  const ix = partialIndex(db.settings);
  if (r.status !== "approved") return `残りの請求書 ${r.number} は${r.status === "paid" ? "支払済み" : "支払待ちではない"}ため、分けたままにします (それぞれ 1 枚の請求書として正しく残ります)。`;
  if (o.status !== "approved") return `${o.number} がまだ支払完了のため、元に戻せません。先に支払完了を取り消してください。`;
  if (live.get(r.id) || live.get(o.id)) return `${live.get(r.id) ? r.number : o.number} が総合振込に入っているため、分けたままにします。`;
  if (ix.splitOf.has(r.id)) return `残りの請求書 ${r.number} をさらに分けているため、先にそちらを元に戻してください。`;
  return undefined;
}

/** 分けた 2 枚を 1 枚に戻す (2 枚とも支払待ちのときだけ。残りの請求書は消し、元の請求書の金額・消費税・内訳を合計に戻す) */
export function mergePartial(db: Database, userId: string, linkId: string, why: string): { error?: string; number?: string } {
  const list = partialsOf(db.settings);
  const link = list.find((x) => x.id === linkId);
  if (!link) return { error: "一部支払の記録が見つかりません。" };
  const block = mergeBlocker(db, link);
  if (block) return { error: block };
  const o = db.purchases.find((x) => x.id === link.purchaseId)!;
  const r = db.purchases.find((x) => x.id === link.remainderId)!;
  const now = nowIso();
  const before = o.amount;
  o.amount += r.amount;
  o.taxAmount += r.taxAmount;
  if (o.splits?.length || r.splits?.length) {
    const own = o.splits?.length ? o.splits : [{ storeId: o.storeId, account: o.account ?? "仕入高", amount: before }];
    const theirs = r.splits?.length ? r.splits : [{ storeId: r.storeId, account: r.account ?? "仕入高", amount: r.amount }];
    const merged = mergeRows(own, theirs);
    o.splits = merged.length > 1 || merged[0]?.storeId !== o.storeId || merged[0]?.account !== (o.account ?? "仕入高") ? merged : undefined;
    if (!o.splits) delete o.splits;
  }
  o.updatedAt = now;
  db.purchases.splice(db.purchases.indexOf(r), 1);
  const reason = why.slice(0, 200);
  savePartials(db, list.map((x) => (x.id === link.id ? { ...x, merged: { by: userId, at: now, reason } } : x)), userId, now);
  addAudit(db, { userId, action: "update", entity: "purchase", entityId: o.id, entityLabel: o.number, summary: `一部支払で分けた ${r.number} をまとめて元に戻した (${yen(o.amount)} · 理由: ${reason})`, storeId: o.storeId, changes: [{ field: "amount", before, after: o.amount }] });
  addAudit(db, { userId, action: "delete", entity: "purchase", entityId: r.id, entityLabel: r.number, summary: `${o.number} にまとめて元に戻したため削除 (${yen(r.amount)} · 理由: ${reason})`, storeId: r.storeId });
  return { number: o.number };
}

/**
 * 一部支払の取り消し: 支払った分の支払完了を取り消し、残りがまだ支払待ちなら 2 枚を元に戻す。
 * 残りを払ったあと・総合振込に入っているときは分けたまま (note に理由)
 */
export function undoPartialPay(db: Database, userId: string, purchaseId: string, why: string, reference?: string, linkId?: string): { error?: string; merged?: boolean; note?: string; number?: string } {
  const ix = partialIndex(db.settings);
  const link = (linkId ? ix.active.find((x) => x.id === linkId && x.purchaseId === purchaseId) : undefined) ?? ix.splitOf.get(purchaseId);
  if (!link) return { error: "この請求書は一部支払で分けていません。" };
  const o = db.purchases.find((x) => x.id === purchaseId);
  if (!o) return { error: "仕入請求書が見つかりません。" };
  if (o.status === "paid") {
    if (prepaidUseFor(db, o.id)) return { error: `${o.number} は前払金の充当で支払完了にしています。仕入先の画面の「前払金」で充当を取り消してください。` };
    const u = unpayPurchase(db, userId, o.id, why, reference);
    if (u.error) return { error: u.error };
  }
  const block = mergeBlocker(db, link);
  if (block) return { merged: false, note: block, number: o.number };
  const m = mergePartial(db, userId, link.id, why);
  if (m.error) return { error: m.error };
  return { merged: true, number: o.number };
}

function prepaidUseFor(db: Database, purchaseId: string): { pp: ApPrepaid; use: PrepaidUse } | undefined {
  for (const pp of prepaidAll(db.settings)) {
    if (pp.voided) continue;
    const use = pp.applied.find((u) => u.purchaseId === purchaseId);
    if (use) return { pp, use };
  }
  return undefined;
}

export interface PrepaidInput {
  supplierId: string;
  storeId: StoreId;
  date: string;
  amount: number;
  method: PurchasePayMethod;
  kind: PrepaidKind;
  memo: string;
  source: "form" | "bank";
  lineId?: string;
  purchaseIds?: string[];
}

/** 前払金を記録する。仕入先の画面から現金で払ったときは、店舗の現金出納帳に出金として記帳する */
export function recordPrepaid(db: Database, userId: string, x: PrepaidInput): { error?: string; pp?: ApPrepaid; cash?: boolean } {
  const s = db.suppliers.find((v) => v.id === x.supplierId);
  if (!s) return { error: "仕入先を選んでください。" };
  if (!db.stores.some((v) => v.id === x.storeId)) return { error: "店舗を選んでください。" };
  if (!DATE.test(x.date)) return { error: "払った日を正しく入れてください。" };
  if (!Number.isInteger(x.amount) || x.amount <= 0) return { error: "前払金の額 (円) を入れてください。" };
  if (!(x.method in PURCHASE_PAY_METHOD_LABEL)) return { error: "支払方法を選んでください。" };
  const memo = x.memo.trim().slice(0, 200);
  if (x.source === "form" && !memo) return { error: "前払金の内容 (何のための支払か) を入れてください。" };
  const now = nowIso();
  const list = prepaidAll(db.settings);
  const pp: ApPrepaid = { id: newId("pp"), number: nextPrepaidNumber(list, x.date), supplierId: s.id, storeId: x.storeId, date: x.date, amount: x.amount, method: x.method, kind: x.kind, memo, source: x.source, ...(x.lineId ? { lineId: x.lineId } : {}), ...(x.purchaseIds?.length ? { purchaseIds: x.purchaseIds } : {}), applied: [], by: userId, at: now };
  let cash = false;
  if (x.method === "cash" && x.source === "form") {
    const e = postCash(db, { storeId: x.storeId, date: x.date, direction: "out", amount: x.amount, account: "前払金", counterparty: s.name, description: `${pp.number} 前払金${memo ? ` (${memo})` : ""}`.slice(0, 200), source: "purchase", sourceId: pp.id, userId });
    if (e) {
      pp.cashEntryId = e.id;
      cash = true;
    }
  }
  savePrepaids(db, [...list, pp], userId, now);
  addAudit(db, { userId, action: "create", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `前払金を記録 (${pp.number} · ${PREPAID_KIND_LABEL[pp.kind]} · ${yen(pp.amount)} / ${pp.date} / ${PURCHASE_PAY_METHOD_LABEL[pp.method]}${memo ? ` · ${memo}` : ""}${cash ? " · 現金出納帳に記帳" : ""})`, storeId: pp.storeId });
  return { pp, cash };
}

/**
 * 前払金の記録を取り消す (充当した分があれば断る)。via = 呼んだところ:
 * form = 仕入先の画面 (銀行の照合・現金出納帳の行から作った記録は断る) / bank = 照合の取り消し / cash = 現金出納帳の行の削除
 */
export function voidPrepaid(db: Database, userId: string, ppId: string, why: string, via: "form" | "bank" | "cash"): { error?: string; pp?: ApPrepaid } {
  const list = prepaidAll(db.settings);
  const pp = list.find((x) => x.id === ppId);
  if (!pp) return { error: "前払金の記録が見つかりません。" };
  if (pp.voided) return { pp };
  if (pp.applied.length) return { error: `${pp.number} は請求書に充当しています (${pp.applied.length} 件)。先に充当を取り消してください。` };
  if (via === "form" && pp.lineId) return { error: `${pp.number} は銀行の明細の照合で記録しました。「銀行の明細」で照合を取り消してください。` };
  if (via !== "cash" && pp.cashEntryId && db.cashEntries.some((c) => c.id === pp.cashEntryId)) {
    const c = db.cashEntries.find((v) => v.id === pp.cashEntryId)!;
    return { error: `${pp.number} は現金で払い、現金出納帳 (${c.number}) に記帳しています。現金出納帳のその行を削除すると取り消せます。` };
  }
  const reason = why.trim().slice(0, 200);
  if (!reason) return { error: "取り消す理由を入れてください。" };
  const now = nowIso();
  savePrepaids(db, list.map((x) => (x.id === pp.id ? { ...x, voided: { by: userId, at: now, reason } } : x)), userId, now);
  addAudit(db, { userId, action: "delete", entity: "supplier", entityId: pp.supplierId, entityLabel: supplierName(db, pp.supplierId), summary: `前払金の記録を取り消し (${pp.number} · ${yen(pp.amount)} / ${pp.date} · 理由: ${reason})`, storeId: pp.storeId });
  return { pp };
}

/**
 * 前払金を仕入請求書に充当する (請求額まで。前払金の残りより請求額が多いときは、請求書を一部支払で分けて充当した分を支払完了にする)。
 * 充当した請求書: 支払完了・支払日 = 充当日・支払方法 = 前払金を払った方法・記録「前払金 PP-… を充当」
 */
export function applyPrepaid(db: Database, userId: string, ppId: string, purchaseId: string, o: { date: string; amount?: number }): { error?: string; use?: PrepaidUse; remainder?: PurchaseInvoice } {
  const list = prepaidAll(db.settings);
  const pp = list.find((x) => x.id === ppId && !x.voided);
  if (!pp) return { error: "前払金の記録が見つかりません。" };
  const p = db.purchases.find((x) => x.id === purchaseId);
  if (!p) return { error: "仕入請求書が見つかりません。" };
  if (p.supplierId !== pp.supplierId) return { error: "ほかの仕入先の請求書には充当できません。" };
  if (p.status !== "approved") return { error: `${p.number} は支払承認済み (支払待ち) ではないため、充当できません。` };
  const bt = liveTransferOf(db.settings).get(p.id);
  if (bt) return { error: `${p.number} は総合振込 ${bt.no} に入っています。先にその振込から外すか、振込を取り消してください。` };
  if (!DATE.test(o.date)) return { error: "充当日を正しく入れてください。" };
  if (o.date < pp.date) return { error: `前払金を払った日 (${pp.date}) より前には充当できません。` };
  if (o.date < p.invoiceDate) return { error: `請求日 (${p.invoiceDate}) より前には充当できません。` };
  const open = prepaidOpen(pp);
  if (open <= 0) return { error: `${pp.number} はもう全額を充当しています。` };
  const amt = o.amount ?? Math.min(open, p.amount);
  if (!Number.isInteger(amt) || amt <= 0) return { error: "充当する額 (円) を入れてください。" };
  if (amt > open) return { error: `充当する額 (${yen(amt)}) が前払金の残り (${yen(open)}) より多いです。` };
  if (amt > p.amount) return { error: `充当する額 (${yen(amt)}) が請求額 (${yen(p.amount)}) より多いです。` };
  let partialId: string | undefined;
  let remainder: PurchaseInvoice | undefined;
  if (amt < p.amount) {
    const sp = splitPurchase(db, userId, p.id, amt, { reason: `前払金 ${pp.number} を充当 (残りは支払待ち)`, source: "prepaid", sourceRef: pp.id });
    if (sp.error) return { error: sp.error };
    partialId = sp.link!.id;
    remainder = sp.remainder;
  }
  const now = nowIso();
  p.status = "paid";
  p.paidAt = o.date;
  p.payMethod = pp.method;
  p.payReference = `前払金 ${pp.number} を充当`;
  p.paidBy = userId;
  p.updatedAt = now;
  const use: PrepaidUse = { id: newId("ppu"), purchaseId: p.id, amount: amt, date: o.date, ...(partialId ? { partialId } : {}), by: userId, at: now };
  savePrepaids(db, prepaidAll(db.settings).map((x) => (x.id === pp.id ? { ...x, applied: [...x.applied, use] } : x)), userId, now);
  addAudit(db, { userId, action: "status", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `前払金 ${pp.number} を充当して支払完了 (${yen(amt)} / ${o.date}${remainder ? ` · 残り ${yen(remainder.amount)} は ${remainder.number} (支払待ち)` : ""})`, storeId: p.storeId });
  addAudit(db, { userId, action: "update", entity: "supplier", entityId: pp.supplierId, entityLabel: supplierName(db, pp.supplierId), summary: `前払金 ${pp.number} を ${p.number} に充当 (${yen(amt)} / ${o.date} · 前払金の残り ${yen(open - amt)})`, storeId: pp.storeId });
  return { use, remainder };
}

/** 充当を取り消す (請求書を支払待ちに戻し、一部を充当して分けた請求書は、残りがまだ支払待ちなら元に戻す) */
export function unapplyPrepaid(db: Database, userId: string, ppId: string, useId: string, why: string): { error?: string; merged?: boolean; note?: string } {
  const list = prepaidAll(db.settings);
  const pp = list.find((x) => x.id === ppId && !x.voided);
  const use = pp?.applied.find((u) => u.id === useId);
  if (!pp || !use) return { error: "充当の記録が見つかりません。" };
  const reason = why.trim().slice(0, 200);
  if (!reason) return { error: "取り消す理由を入れてください。" };
  const p = db.purchases.find((x) => x.id === use.purchaseId);
  const now = nowIso();
  if (p && p.status === "paid") {
    if (p.payReference !== `前払金 ${pp.number} を充当`) return { error: `${p.number} はあとで別の記録で支払完了にしています (${p.payReference ?? "記録なし"})。` };
    p.status = "approved";
    p.paidAt = undefined;
    p.payMethod = undefined;
    p.payReference = undefined;
    p.paidBy = undefined;
    p.updatedAt = now;
    addAudit(db, { userId, action: "status", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `前払金 ${pp.number} の充当を取り消し、支払待ちに戻した (${reason})`, storeId: p.storeId, changes: [{ field: "status", before: "支払完了", after: "支払待ち" }] });
  }
  savePrepaids(db, list.map((x) => (x.id === pp.id ? { ...x, applied: x.applied.filter((u) => u.id !== use.id) } : x)), userId, now);
  addAudit(db, { userId, action: "update", entity: "supplier", entityId: pp.supplierId, entityLabel: supplierName(db, pp.supplierId), summary: `前払金 ${pp.number} の充当を取り消し (${p?.number ?? use.purchaseId} · ${yen(use.amount)} / ${use.date} · 理由: ${reason})`, storeId: pp.storeId });
  if (!use.partialId) return { merged: false };
  const link = partialsOf(db.settings).find((x) => x.id === use.partialId);
  if (!link) return { merged: false };
  const block = mergeBlocker(db, link);
  if (block) return { merged: false, note: block };
  const m = mergePartial(db, userId, link.id, `前払金 ${pp.number} の充当を取り消し: ${reason}`);
  if (m.error) return { error: m.error };
  return { merged: true };
}
