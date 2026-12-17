"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import { canManageCashless, canManageFinance, canRecordCardSlip } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { parseDate, parseYen } from "@/lib/statements/read";
import { monthOf } from "@/lib/evidence/evidence";
import { putEvidenceFiles } from "@/lib/evidence/store";
import { AiError, aiEnabled } from "@/lib/ai/provider";
import { readCardSlip, type CardSlipRead } from "@/lib/ai/card-slip";
import { importCashlessFiles } from "@/lib/cashless/import";
import { cashlessMatch, HOLDABLE_ORDER, payoutLines, payoutSettled } from "@/lib/cashless/match";
import { applyAutoLinks, autoSummary, autoTotal, cancelPayoutSettle, cancelSlipHold, findPayout, findTxn, holdCardSlip, holdTxn, ignoreTxn, linkTxnPayment, markTxnLegacy, recordCardSlip, recordTxnPayment, releaseHold, restoreTxn, settlePayout, txnLabel, unlinkTxn, unmarkTxnLegacy } from "@/lib/cashless/ops";
import { cashlessSettings, cashlessSlipHolds, PROVIDER_LABEL, removePayout, saveCashlessSettings, txnStore, upsertPayouts, type CashlessProvider } from "@/lib/cashless/model";
import { isSlipId, readSlipDraft, readSlipPhoto, removeSlipDraft, saveSlipDraft } from "@/lib/cashless/slip-store";
import { liveInvoicesOfOrder } from "@/lib/billing";
import { slipLessCardPayments } from "@/lib/cashless/slip-link";
import type { Database, Invoice, Order } from "@/lib/db/types";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * PayPay・カードの決済の取込と照合 (経理の第 2 段階。画面 /finance/cashless・/finance/card-slip)
 * 取込・照合・記録は canManageCashless (店長は自店舗の請求書だけ)、入金 (振込) の手入力・店舗の対応・手数料率は本部スタッフ・管理者
 */

const BASE = "/finance/cashless";
const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

function back(fd: FormData, tab: string): string {
  return safeReturn(str(fd, "returnTo"), `${BASE}?tab=${tab}`);
}

function revalidate() {
  revalidatePath(BASE);
  revalidatePath("/finance");
  revalidatePath("/invoices");
  revalidatePath("/schedule");
}

const PROVIDERS: CashlessProvider[] = ["paypay", "card"];

/* ---------------- 取込 ---------------- */

export async function importCashless(formData: FormData) {
  const user = await requireActionUser();
  const to = `${BASE}?tab=import`;
  if (!canManageCashless(user)) fail(to, "決済会社の明細の取込は店長・本部スタッフ・管理者が行います。");
  const files: { name: string; bytes: Buffer }[] = [];
  let total = 0;
  for (const f of formData.getAll("files")) {
    if (typeof f !== "object" || !("arrayBuffer" in f) || (f as File).size === 0) continue;
    const file = f as File;
    if (!/\.(csv|txt|tsv|xlsx|xlsm)$/i.test(file.name)) fail(to, `${file.name}: CSV か Excel (.xlsx) のファイルを選んでください。`);
    total += file.size;
    files.push({ name: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
  }
  if (!files.length) fail(to, "取り込む明細のファイル (CSV・Excel) を選んでください。");
  if (total > 4.3 * 1024 * 1024) fail(to, "一度に送れるのは合わせて 4.3 MB までです。何回かに分けて取り込んでください。");
  const p = str(formData, "provider");
  const provider = (PROVIDERS as string[]).includes(p) ? (p as CashlessProvider) : undefined;
  const r = await importCashlessFiles(user.id, files, { provider, today: toDateKey(new Date()) });
  revalidate();
  redirect(withMsg(to, r.summary));
}

/* ---------------- 照合 ---------------- */

export async function runCashlessMatch(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  if (!canManageCashless(user)) fail(to, "照合は店長・本部スタッフ・管理者が行います。");
  const n = await mutate((db) => {
    const now = nowIso();
    const c = applyAutoLinks(db, user.id, now);
    if (autoTotal(c)) addAudit(db, { userId: user.id, action: "update", entity: "cashless", entityId: "match", entityLabel: "決済の照合", summary: `決済の照合: ${autoSummary(c)}` });
    return c;
  });
  revalidate();
  redirect(withMsg(to, autoTotal(n) ? `${autoSummary(n)} (合わせて ${autoTotal(n)} 件)。` : "新しく自動で処理できる取引はありませんでした。"));
}

/** 選んだ入金の記録とひも付ける */
export async function linkCashlessTxn(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  const txnId = str(formData, "txn");
  const paymentId = str(formData, "payment");
  await mutate((db) => {
    const p = db.payments.find((x) => x.id === paymentId);
    const inv = p ? db.invoices.find((i) => i.id === p.invoiceId) : undefined;
    if (!p || !inv) fail(to, "入金の記録が見つかりません。");
    if (!canManageCashless(user, inv.storeId)) fail(to, "この店舗の入金を照合する権限がありません。");
    const now = nowIso();
    const err = linkTxnPayment(db, user.id, txnId, paymentId, "manual", now);
    if (err) fail(to, err);
    const t = findTxn(db, txnId)!;
    addAudit(db, { userId: user.id, action: "update", entity: "payment", entityId: inv.id, entityLabel: inv.number, summary: `${txnLabel(t)} の決済を入金の記録 (${p.date} ${yen(p.amount)}) とひも付け`, storeId: inv.storeId });
  });
  revalidate();
  redirect(withMsg(to, "決済の取引と入金の記録をひも付けました。"));
}

export async function unlinkCashlessTxn(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  const txnId = str(formData, "txn");
  await mutate((db) => {
    const t = findTxn(db, txnId);
    const p = t?.paymentId ? db.payments.find((x) => x.id === t.paymentId) : undefined;
    const inv = p ? db.invoices.find((i) => i.id === p.invoiceId) : undefined;
    if (inv ? !canManageCashless(user, inv.storeId) : !canManageCashless(user)) fail(to, "この店舗の入金を照合する権限がありません。");
    const r = unlinkTxn(db, user.id, txnId, nowIso());
    if (r.error) fail(to, r.error);
    addAudit(db, { userId: user.id, action: "update", entity: "payment", entityId: inv?.id ?? txnId, entityLabel: inv?.number ?? "決済の取引", summary: `${txnLabel(r.txn!)} の決済と入金の記録のひも付けを外しました`, ...(inv ? { storeId: inv.storeId } : {}) });
  });
  revalidate();
  redirect(withMsg(to, "ひも付けを外しました (入金の記録はそのままです)。"));
}

/** この案件の入金として記録 (1 件) */
export async function recordCashlessTxn(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  const txnId = str(formData, "txn");
  const invoiceId = str(formData, "invoice");
  const number = await mutate((db) => {
    const inv = db.invoices.find((i) => i.id === invoiceId);
    if (!inv) fail(to, "請求書が見つかりません。");
    if (!canManageCashless(user, inv.storeId)) fail(to, "この店舗の入金を記録する権限がありません。");
    const t = findTxn(db, txnId);
    if (!t) fail(to, "取引が見つかりません。");
    const mapped = txnStore(cashlessSettings(db), t);
    if (mapped && mapped !== inv.storeId) fail(to, `決済の店舗と請求書の店舗が違います。店舗の対応が誤っていれば、設定のタブで直してください。`);
    const r = recordTxnPayment(db, user.id, txnId, invoiceId, nowIso());
    if (r.error) fail(to, r.error);
    return inv.number;
  });
  revalidate();
  redirect(withMsg(to, `${number} の入金として記録しました (決済会社からの入金待ち)。`));
}

/** 候補どおりにまとめて記録 (選んだ取引の「候補の請求書」に) */
export async function recordCashlessBulk(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  const picks = formData.getAll("pick").map(String).filter(Boolean);
  if (!picks.length) fail(to, "記録する取引を選んでください。");
  const res = await mutate((db) => {
    const now = nowIso();
    const views = new Map(cashlessMatch(db).views.map((v) => [v.txn.id, v]));
    let ok = 0;
    let amount = 0;
    const errors: string[] = [];
    for (const txnId of picks) {
      const want = str(formData, `inv_${txnId}`);
      const v = views.get(txnId);
      // 画面で見た候補と今の候補が同じときだけ (開いているあいだにほかの人が記録した・候補が変わったものは記録しない)
      if (!v?.best || v.best.invoiceId !== want) {
        errors.push(`${v ? txnLabel(v.txn) : txnId}: 候補が変わりました。画面を開き直してください`);
        continue;
      }
      if (!canManageCashless(user, v.best.storeId)) {
        errors.push(`${txnLabel(v.txn)}: この店舗の入金を記録する権限がありません`);
        continue;
      }
      const r = recordTxnPayment(db, user.id, txnId, want, now);
      if (r.error) errors.push(`${txnLabel(v.txn)}: ${r.error}`);
      else {
        ok += 1;
        amount += r.payment!.amount;
      }
    }
    return { ok, amount, errors };
  });
  revalidate();
  const msg = `${res.ok} 件 ${yen(res.amount)} を入金として記録しました (決済会社からの入金待ち)。${res.errors.length ? ` 記録しなかった取引: ${res.errors.slice(0, 5).join(" / ")}${res.errors.length > 5 ? ` ほか ${res.errors.length - 5} 件` : ""}` : ""}`;
  redirect(withMsg(to, msg));
}

/** 請求書のまだない受注の入金として予約する (請求書を発行したときに入金として記録) */
export async function holdCashlessTxn(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  const txnId = str(formData, "txn");
  const orderId = str(formData, "order");
  const number = await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail(to, "受注が見つかりません。");
    if (!canManageCashless(user, o.storeId)) fail(to, "この店舗の入金を記録する権限がありません。");
    const t = findTxn(db, txnId);
    if (!t) fail(to, "取引が見つかりません。");
    const mapped = txnStore(cashlessSettings(db), t);
    if (mapped && mapped !== o.storeId) fail(to, "決済の店舗と受注の店舗が違います。店舗の対応が誤っていれば、設定のタブで直してください。");
    const err = holdTxn(db, user.id, txnId, orderId, "manual", nowIso());
    if (err) fail(to, err);
    return o.number;
  });
  revalidate();
  redirect(withMsg(to, `${number} の入金として予約しました。請求書を発行したときに、入金 (決済会社からの入金待ち) として記録します。`));
}

/** 受注の入金としての予約を外す */
export async function releaseCashlessHold(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  const txnId = str(formData, "txn");
  await mutate((db) => {
    const t = findTxn(db, txnId);
    if (!t?.holdOrderId) fail(to, "この取引は予約していません。");
    const o = db.orders.find((x) => x.id === t.holdOrderId);
    if (o ? !canManageCashless(user, o.storeId) : !canManageCashless(user)) fail(to, "この店舗の入金を照合する権限がありません。");
    const r = releaseHold(db, user.id, txnId, nowIso());
    if (r.error) fail(to, r.error);
    addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: r.orderId!, entityLabel: o?.number ?? r.orderId!, summary: `${txnLabel(r.txn!)} の決済の、受注の入金としての予約を外しました`, ...(o ? { storeId: o.storeId } : {}) });
  });
  revalidate();
  redirect(withMsg(to, "予約を外しました。照合の一覧から、入金として記録する請求書・受注を選び直してください。"));
}

export async function ignoreCashlessTxn(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "issues");
  const txnId = str(formData, "txn");
  const reason = str(formData, "reason");
  await mutate((db) => {
    const t = findTxn(db, txnId);
    if (!t) fail(to, "取引が見つかりません。");
    const sid = txnStore(cashlessSettings(db), t);
    if (!(sid ? canManageCashless(user, sid) : canManageFinance(user))) fail(to, "この取引を操作する権限がありません。");
    const err = ignoreTxn(db, user.id, txnId, reason, nowIso());
    if (err) fail(to, err);
    addAudit(db, { userId: user.id, action: "update", entity: "cashless", entityId: txnId, entityLabel: "決済の取引", summary: `${txnLabel(t)} を対応不要にしました (理由: ${reason})`, ...(sid ? { storeId: sid } : {}) });
  });
  revalidate();
  redirect(withMsg(to, "対応不要にしました。"));
}

export async function restoreCashlessTxn(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "issues");
  const txnId = str(formData, "txn");
  await mutate((db) => {
    const t = findTxn(db, txnId);
    if (!t) fail(to, "取引が見つかりません。");
    const sid = txnStore(cashlessSettings(db), t);
    if (!(sid ? canManageCashless(user, sid) : canManageFinance(user))) fail(to, "この取引を操作する権限がありません。");
    const err = restoreTxn(db, user.id, txnId, nowIso());
    if (err) fail(to, err);
    addAudit(db, { userId: user.id, action: "update", entity: "cashless", entityId: txnId, entityLabel: "決済の取引", summary: `${txnLabel(t)} を照合の対象に戻しました`, ...(sid ? { storeId: sid } : {}) });
  });
  revalidate();
  redirect(withMsg(to, "照合の対象に戻しました。"));
}

/** 12/1 より前の決済を「以前の売上」にする (同じ額の請求書・受注の候補があっても別の売上のとき。理由が必要) */
export async function markCashlessLegacy(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  const txnId = str(formData, "txn");
  const reason = str(formData, "reason");
  await mutate((db) => {
    const t = findTxn(db, txnId);
    if (!t) fail(to, "取引が見つかりません。");
    const sid = txnStore(cashlessSettings(db), t);
    if (!(sid ? canManageCashless(user, sid) : canManageFinance(user))) fail(to, "この取引を操作する権限がありません。");
    const err = markTxnLegacy(db, user.id, txnId, reason, nowIso());
    if (err) fail(to, err);
    addAudit(db, { userId: user.id, action: "update", entity: "cashless", entityId: txnId, entityLabel: "決済の取引", summary: `${txnLabel(t)} を以前の売上 (12/1 より前に計上済み) にしました (理由: ${reason})`, ...(sid ? { storeId: sid } : {}) });
  });
  revalidate();
  redirect(withMsg(to, "以前の売上にしました。入金 (振込) の消込のときに、以前の売上としてまとめて消し込めます。"));
}

export async function unmarkCashlessLegacy(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "match");
  const txnId = str(formData, "txn");
  await mutate((db) => {
    const t = findTxn(db, txnId);
    if (!t) fail(to, "取引が見つかりません。");
    const sid = txnStore(cashlessSettings(db), t);
    if (!(sid ? canManageCashless(user, sid) : canManageFinance(user))) fail(to, "この取引を操作する権限がありません。");
    const err = unmarkTxnLegacy(db, user.id, txnId, nowIso());
    if (err) fail(to, err);
    addAudit(db, { userId: user.id, action: "update", entity: "cashless", entityId: txnId, entityLabel: "決済の取引", summary: `${txnLabel(t)} を以前の売上から照合の対象に戻しました`, ...(sid ? { storeId: sid } : {}) });
  });
  revalidate();
  redirect(withMsg(to, "照合の対象に戻しました。"));
}

/* ---------------- 入金 (振込) と手数料 ---------------- */

export async function addCashlessPayout(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "payouts");
  if (!canManageFinance(user)) fail(to, "入金 (振込) の登録は本部スタッフ・管理者が行います。");
  const provider = str(formData, "provider") as CashlessProvider;
  if (!PROVIDERS.includes(provider)) fail(to, "決済会社を選んでください。");
  const date = parseDate(str(formData, "date"));
  if (!date) fail(to, "銀行口座に入った日を入れてください。");
  const deposit = parseYen(str(formData, "deposit"));
  if (deposit === undefined || deposit <= 0) fail(to, "通帳に入った金額を入れてください。");
  const gross = parseYen(str(formData, "gross"));
  const from = parseDate(str(formData, "periodFrom"));
  const until = parseDate(str(formData, "periodTo"));
  const note = str(formData, "note").slice(0, 200);
  const id = await mutate((db) => {
    const now = nowIso();
    const r = upsertPayouts(db, [{ provider, date, deposit, ...(gross !== undefined && gross > 0 ? { gross } : {}), ...(from ? { periodFrom: from } : {}), ...(until ? { periodTo: until } : {}), source: "manual", key: `${provider}:manual:${newId("k")}`, ...(note ? { note } : {}) }], user.id, now);
    const p = r.added[0];
    if (!p) fail(to, "入金を登録できませんでした。");
    addAudit(db, { userId: user.id, action: "create", entity: "cashless", entityId: p.id, entityLabel: `${PROVIDER_LABEL[provider]}の入金`, summary: `${PROVIDER_LABEL[provider]}からの入金を登録 (${date} ${yen(deposit)})` });
    return p.id;
  });
  revalidate();
  redirect(withMsg(`${BASE}?tab=payouts&payout=${id}`, "入金を登録しました。まとめる取引を選んで消し込んでください。"));
}

export async function deleteCashlessPayout(formData: FormData) {
  const user = await requireActionUser();
  const to = back(formData, "payouts");
  if (!canManageFinance(user)) fail(to, "入金 (振込) の削除は本部スタッフ・管理者が行います。");
  const id = str(formData, "payout");
  await mutate((db) => {
    const p = findPayout(db, id);
    if (!p) fail(to, "入金 (振込) の記録が見つかりません。");
    if (payoutSettled(db, p)) fail(to, "消し込んだ入金は削除できません。先に消込を取り消してください。");
    removePayout(db, id, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "delete", entity: "cashless", entityId: id, entityLabel: `${PROVIDER_LABEL[p.provider]}の入金`, summary: `${PROVIDER_LABEL[p.provider]}からの入金の記録を削除 (${p.date} ${yen(p.deposit)})`, changes: [{ field: "deletedRecord", before: { ...p }, after: null }] });
  });
  revalidate();
  redirect(withMsg(`${BASE}?tab=payouts`, "入金の記録を削除しました。"));
}

/** まとめて消込 */
export async function settleCashlessPayout(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "payout");
  const to = safeReturn(str(formData, "returnTo"), `${BASE}?tab=payouts&payout=${id}`);
  const txnIds = formData.getAll("txn").map(String).filter(Boolean);
  const r = await mutate((db) => {
    const p = findPayout(db, id);
    if (!p) fail(to, "入金 (振込) の記録が見つかりません。");
    const lines = payoutLines(db, p).filter((l) => txnIds.includes(l.txn.id));
    if (!lines.every((l) => canManageCashless(user, l.storeId ?? "hq"))) fail(to, "ほかの店舗の入金が入っています。本部スタッフ・管理者が消し込んでください。");
    const res = settlePayout(db, user.id, id, txnIds, nowIso());
    if (res.error) fail(to, res.error);
    addAudit(db, { userId: user.id, action: "update", entity: "cashless", entityId: id, entityLabel: `${PROVIDER_LABEL[p.provider]}の入金`, summary: `${PROVIDER_LABEL[p.provider]}からの入金 (${p.date} 通帳 ${yen(p.deposit)}) で ${res.count} 件 ${yen(res.amount ?? 0)} を消込 (手数料など ${yen(res.fee ?? 0)})` });
    return res;
  });
  revalidate();
  redirect(withMsg(to, `${r.count} 件 ${yen(r.amount ?? 0)} を消し込みました (手数料など ${yen(r.fee ?? 0)})。`));
}

export async function cancelCashlessPayout(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "payout");
  const to = safeReturn(str(formData, "returnTo"), `${BASE}?tab=payouts&payout=${id}`);
  const reason = str(formData, "reason");
  if (!canManageFinance(user)) fail(to, "消込の取消しは本部スタッフ・管理者が行います。");
  const r = await mutate((db) => {
    const p = findPayout(db, id);
    if (!p) fail(to, "入金 (振込) の記録が見つかりません。");
    const res = cancelPayoutSettle(db, user.id, id, reason, nowIso());
    if (res.error) fail(to, res.error);
    addAudit(db, { userId: user.id, action: "update", entity: "cashless", entityId: id, entityLabel: `${PROVIDER_LABEL[p.provider]}の入金`, summary: `${PROVIDER_LABEL[p.provider]}からの入金 (${p.date}) の消込を取消し (${res.count} 件 · 理由: ${reason})` });
    return res;
  });
  revalidate();
  redirect(withMsg(to, `消込を取り消しました (${r.count} 件を入金待ちに戻しました)。`));
}

/* ---------------- 設定 ---------------- */

export async function saveCashlessSetup(formData: FormData) {
  const user = await requireActionUser();
  const to = `${BASE}?tab=settings`;
  if (!canManageFinance(user)) fail(to, "店舗の対応・手数料率は本部スタッフ・管理者が決めます。");
  const db0 = getDb();
  const storeIds = new Set(db0.stores.map((s) => s.id));
  const rate = (v: string) => {
    if (!v) return undefined;
    const n = Number(v.normalize("NFKC").replace(/[%％\s]/g, ""));
    return Number.isFinite(n) && n >= 0 && n < 20 ? Math.round(n * 1000) / 1000 : NaN;
  };
  const paypay = rate(str(formData, "paypayRate"));
  const card = rate(str(formData, "cardRate"));
  if (Number.isNaN(paypay) || Number.isNaN(card)) fail(to, "手数料率は 0〜20 (%) の数で入れてください。");
  await mutate((db) => {
    const cur = cashlessSettings(db);
    const stores: Record<string, string> = { ...cur.stores };
    for (const [k, v] of formData.entries()) {
      if (!k.startsWith("store:")) continue;
      const key = k.slice(6);
      const val = String(v);
      if (!val) delete stores[key];
      else if (storeIds.has(val)) stores[key] = val;
    }
    // 手数料に消費税を足すか (欄のある画面から送ったときだけ変える)
    const taxSent = str(formData, "taxFields") === "1";
    const next = { stores, paypayRate: paypay ?? cur.paypayRate, ...(card !== undefined ? { cardRate: card } : {}), paypayTax: taxSent ? formData.get("paypayTax") === "on" : cur.paypayTax, cardTax: taxSent ? formData.get("cardTax") === "on" : cur.cardTax };
    const now = nowIso();
    saveCashlessSettings(db, next, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: "cashless_settings", entityLabel: "決済会社の店舗の対応・手数料率", summary: "決済会社の店舗の対応・手数料率を保存", changes: [{ field: "cashless_settings", before: cur, after: next }] });
    applyAutoLinks(db, user.id, now);
  });
  revalidate();
  redirect(withMsg(to, "保存しました。"));
}

/* ---------------- カードの加盟店控え ---------------- */

const SLIP = "/finance/card-slip";

function slipBack(fd: FormData): string {
  const q = new URLSearchParams();
  for (const k of ["invoice", "order", "returnTo"]) if (str(fd, k)) q.set(k, str(fd, k));
  return `${SLIP}${q.size ? `?${q}` : ""}`;
}

/**
 * 請求書・受注から、控えを記録する先を決める: 請求書 (受注は入金前の請求書が 1 枚のとき) か、請求書のまだない受注 (請求書を発行したときに記録する)
 */
function slipTarget(db: Database, invoiceId: string | undefined, orderId: string | undefined): { inv?: Invoice; order?: Order } {
  if (invoiceId) return { inv: db.invoices.find((i) => i.id === invoiceId) };
  if (!orderId) return {};
  const o = db.orders.find((x) => x.id === orderId);
  if (!o || o.deleted) return {};
  const live = liveInvoicesOfOrder(db.invoices, o);
  const open = live.filter((i) => i.status !== "draft" && i.total > i.paidAmount);
  if (open.length === 1) return { inv: open[0] };
  if (!open.length) {
    // 入金済みの請求書: 控えの写真のないカードの入金があれば、その請求書に控えを付ける (「■7」)
    const withCard = live.filter((i) => slipLessCardPayments(db, [i.id]).length);
    if (withCard.length === 1) return { inv: withCard[0] };
  }
  if (!live.length && HOLDABLE_ORDER.has(o.status)) return { order: o };
  return {};
}

/** 撮影した控えを読み取る (AI がなければ読み取らずに確認の画面へ) */
export async function readCardSlipPhoto(formData: FormData) {
  const user = await requireActionUser();
  const to = slipBack(formData);
  const { inv, order } = slipTarget(getDb(), str(formData, "invoice"), str(formData, "order"));
  if (!inv && !order) fail(to, "入金を記録する請求書・受注が決まっていません。請求書・受注の画面から開いてください。");
  if (!canRecordCardSlip(user, (inv ?? order)!.storeId)) fail(to, "この店舗の入金を記録する権限がありません。");
  const f = formData.get("photo");
  if (!f || typeof f !== "object" || !("arrayBuffer" in f) || (f as File).size === 0) fail(to, "控えの写真を選んでください。");
  const file = f as File;
  if (!/^image\//.test(file.type || "image/jpeg") && !/\.(jpe?g|png|webp|heic)$/i.test(file.name)) fail(to, "写真 (JPEG・PNG) を選んでください。");
  if (file.size > 4.3 * 1024 * 1024) fail(to, "写真が大きすぎます (4.3 MB まで)。");
  const bytes = Buffer.from(await file.arrayBuffer());
  const mime = file.type || "image/jpeg";
  let read: CardSlipRead | undefined;
  let readError: string | undefined;
  if (!aiEnabled()) readError = "AI の読み取りが設定されていないため、控えを見ながら入力してください。";
  else {
    try {
      read = await readCardSlip({ userId: user.id, mimeType: mime, base64: bytes.toString("base64") });
    } catch (e) {
      readError = e instanceof AiError ? e.message : "控えを読み取れませんでした。控えを見ながら入力してください。";
    }
  }
  const orderId = order?.id ?? (str(formData, "order") || undefined);
  const id = await saveSlipDraft({ by: user.id, ...(inv ? { invoiceId: inv.id } : {}), ...(orderId ? { orderId } : {}), ...(str(formData, "returnTo") ? { returnTo: safeReturn(str(formData, "returnTo"), "") || undefined } : {}), fileName: file.name || "slip.jpg", mime, ...(read ? { read } : {}), ...(readError ? { readError } : {}) }, bytes);
  const q = new URLSearchParams(inv ? { slip: id, invoice: inv.id } : { slip: id, order: order!.id });
  if (str(formData, "returnTo")) q.set("returnTo", str(formData, "returnTo"));
  redirect(`${SLIP}?${q}`);
}

/** 確かめた内容で入金を記録する (取消の控えは控えの保存だけ) */
export async function recordCardSlipAction(formData: FormData) {
  const user = await requireActionUser();
  const slipId = str(formData, "slip");
  const draft = await readSlipDraft(slipId);
  const to = draft ? `${SLIP}?slip=${slipId}${draft.invoiceId ? `&invoice=${draft.invoiceId}` : draft.orderId ? `&order=${draft.orderId}` : ""}${draft.returnTo ? `&returnTo=${encodeURIComponent(draft.returnTo)}` : ""}` : SLIP;
  if (!draft || !isSlipId(slipId)) fail(SLIP, "撮影した控えが見つかりません。もう一度撮影してください。");
  // 撮影のあとに請求書が発行されていれば、その請求書に記録する
  const { inv, order } = slipTarget(getDb(), draft.invoiceId, draft.orderId);
  if (!inv && !order) fail(to, draft.invoiceId ? "請求書が見つかりません。" : "入金を記録する請求書・受注が決まりません (請求書が何枚もある・入金済み・取消など)。受注の画面から開き直してください。");
  if (!canRecordCardSlip(user, (inv ?? order)!.storeId)) fail(to, "この店舗の入金を記録する権限がありません。");
  const date = parseDate(str(formData, "date"));
  if (!date) fail(to, "決済の日付を入れてください。");
  const amount = parseYen(str(formData, "amount"));
  if (amount === undefined || amount <= 0) fail(to, "金額を入れてください。");
  const tm = /^(\d{1,2}):(\d{2})$/.exec(str(formData, "time").normalize("NFKC"));
  const time = tm && +tm[1] < 24 && +tm[2] < 60 ? `${tm[1].padStart(2, "0")}:${tm[2]}` : undefined;
  const approvalNo = str(formData, "approvalNo").normalize("NFKC").replace(/[^0-9A-Za-z]/g, "").slice(0, 12) || undefined;
  const last4 = str(formData, "cardLast4").normalize("NFKC").replace(/\D/g, "");
  if (last4 && last4.length !== 4) fail(to, "カード番号の下 4 桁は 4 桁の数字で入れてください。");
  const cancel = formData.get("cancel") === "on";
  const attachRaw = str(formData, "attach");
  const attachPaymentId = !cancel && attachRaw && attachRaw !== "new" ? attachRaw : undefined;
  if (formData.get("confirm") !== "on") fail(to, "「控えと見比べて確かめました」に印を付けてください。");
  const photo = await readSlipPhoto(slipId);
  if (!photo) fail(SLIP, "撮影した控えの写真が見つかりません。もう一度撮影してください。");
  const evId = newId("evd");
  const month = monthOf(nowIso());
  const ext = /png/.test(draft.mime) ? "png" : /webp/.test(draft.mime) ? "webp" : "jpg";
  const stored = await putEvidenceFiles(evId, month, [{ name: `card-slip.${ext}`, bytes: photo }]);
  if (!stored.files.length) fail(to, `控えの写真を保存できませんでした (${stored.skipped.join(" / ")})。`);
  const detail = { date, ...(time ? { time } : {}), amount, ...(approvalNo ? { approvalNo } : {}), ...(last4 ? { cardLast4: last4 } : {}), ...(str(formData, "brand") ? { brand: str(formData, "brand").slice(0, 30) } : {}), ...(str(formData, "terminal") ? { terminal: str(formData, "terminal").slice(0, 30) } : {}), ...(str(formData, "merchant") ? { merchant: str(formData, "merchant").slice(0, 60) } : {}), cancel, evidence: { id: evId, month, files: stored.files } };
  if (!inv) {
    // 請求書のまだない受注: 控えを保存して予約 (請求書を発行したときにカードの入金として記録)
    const o = order!;
    await mutate((db) => {
      const res = holdCardSlip(db, user.id, { orderId: o.id, ...detail }, nowIso());
      if (res.error) fail(to, res.error);
    });
    await removeSlipDraft(slipId);
    revalidate();
    revalidatePath(`/orders/${o.id}`);
    const dest = draft.returnTo ? safeReturn(draft.returnTo, `/orders/${o.id}`) : `/orders/${o.id}`;
    redirect(withMsg(dest, cancel ? "取消の控えを保存しました (入金は記録していません)。" : `カードの控え ${yen(amount)} を保存しました。${o.number} の請求書を発行したときに、カードの入金 (決済会社からの入金待ち) として記録します。`));
  }
  const r = await mutate((db) => {
    const res = recordCardSlip(db, user.id, { invoiceId: inv.id, ...detail, ...(attachPaymentId ? { attachPaymentId } : {}) }, nowIso());
    if (res.error) fail(to, res.error);
    return res;
  });
  await removeSlipDraft(slipId);
  revalidate();
  revalidatePath(`/invoices/${inv.id}`);
  const dest = draft.returnTo ? safeReturn(draft.returnTo, `/invoices/${inv.id}#payment`) : `/invoices/${inv.id}#payment`;
  if (attachPaymentId && !cancel) redirect(withMsg(dest, `${inv.number} の記録済みのカードの入金 ${yen(amount)} に、加盟店控えの写真を付けました (入金は増やしていません)。`));
  redirect(withMsg(dest, cancel ? "取消の控えを保存しました (入金は記録していません)。" : `${inv.number} にカードの入金 ${yen(amount)} を記録しました (決済会社からの入金待ち)。${r.payment ? " 控えの写真は証憑として保存しました。" : ""}`));
}

export async function discardCardSlip(formData: FormData) {
  const user = await requireActionUser();
  const slipId = str(formData, "slip");
  const draft = await readSlipDraft(slipId);
  if (draft && draft.by !== user.id && !canManageFinance(user)) fail(SLIP, "ほかの人が撮影した控えは消せません。");
  await removeSlipDraft(slipId);
  const q = new URLSearchParams();
  if (draft?.invoiceId) q.set("invoice", draft.invoiceId);
  else if (draft?.orderId) q.set("order", draft.orderId);
  if (draft?.returnTo) q.set("returnTo", draft.returnTo);
  redirect(withMsg(`${SLIP}${q.size ? `?${q}` : ""}`, "撮影した控えを消しました。もう一度撮影してください。"));
}

/** 請求書の発行の前に撮影したカードの控えの記録をやめる (控えの写真は証憑に残す) */
export async function cancelCardSlipHold(formData: FormData) {
  const user = await requireActionUser();
  const holdId = str(formData, "hold");
  const reason = str(formData, "reason");
  const to = safeReturn(str(formData, "returnTo"), SLIP);
  await mutate((db) => {
    const h = cashlessSlipHolds(db).find((x) => x.id === holdId);
    if (!h) fail(to, "撮影した控えが見つかりません。");
    if (!canRecordCardSlip(user, h.storeId) && !canManageCashless(user, h.storeId)) fail(to, "この店舗の入金を記録する権限がありません。");
    const r = cancelSlipHold(db, user.id, holdId, reason, nowIso());
    if (r.error) fail(to, r.error);
  });
  revalidate();
  redirect(withMsg(to, "撮影した控えの記録をやめました (控えの写真は証憑に残しています)。"));
}
