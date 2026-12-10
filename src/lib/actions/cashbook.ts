"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, diffChanges, getDb, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import type { CashEntry, StoreId } from "@/lib/db/types";
import { toDateKey } from "@/lib/format";
import { canEditCashEntry, canEditCashMarks, canManageCashAccounts, canViewCashbook } from "@/lib/auth/permissions";
import { fieldLabel } from "@/lib/field-labels";
import { fail, numField, requireActionUser, resolveStoreId, safeReturn, str, withMsg } from "./guards";
import { cashBalance } from "@/lib/cashbook";
import { cashMarksOf, isMarkAccount, isMarkEntry } from "@/lib/cash-marks";
import { applyPayment, linkCashEntry, voidPayment } from "@/lib/payments";
import { payPurchaseCash, unpayPurchase } from "@/lib/payables/pay-cash";
import { voidPrepaid } from "@/lib/payables/ap-ops";
import { AR_ACCOUNT, CASH_AR_CHECKED_ID, arCandidates, arCheckedIds } from "@/lib/cash-ar-match";
import type { Database } from "@/lib/db/types";
import { CASH_COUNT_ID, cashCountsOf, countTotal, parseCounts, withCount } from "@/lib/cash-count";
import { CASH_ACCOUNTS_ID, cashAccountsOf, cleanCashAccounts, describeMasterChange, isSelectableAccount, type CashAccountMaster } from "@/lib/cash-accounts";

/**
 * 科目の選択肢 (入金 / 出金)。勘定科目・摘要のマスター (src/lib/cash-accounts.ts。お客様のご要望 2026-12-01「■2」) の表示する科目。
 * 修正する行は今の科目のままでもよい (表示しない・消した科目の過去の行)
 */
function validAccount(master: CashAccountMaster, direction: "in" | "out", account: string, opening: boolean, current?: string): boolean {
  if (opening) return true;
  return isSelectableAccount(master, direction, account, current);
}

function readEntry(formData: FormData, back: string, opening: boolean, master: CashAccountMaster, current?: { direction: "in" | "out"; account: string }) {
  const direction: "in" | "out" = opening ? "in" : str(formData, "direction") === "out" ? "out" : "in";
  const date = str(formData, "date") || toDateKey(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(back, "日付を正しく入力してください。");
  const amount = Math.round(numField(formData, "amount"));
  // 繰越は 0 円でもよい (手元の現金がない日から帳簿を始める店舗)
  if (amount < 0 || (amount === 0 && !opening)) fail(back, "金額を入力してください。");
  const account = opening ? "前期繰越" : str(formData, direction === "in" ? "accountIn" : "accountOut") || str(formData, "account");
  if (!validAccount(master, direction, account, opening, current?.direction === direction ? current.account : undefined)) fail(back, "科目を選んでください。");
  return { opening, direction, date, amount, account, counterparty: str(formData, "counterparty").slice(0, 100) || undefined, description: str(formData, "description").slice(0, 200) };
}

/**
 * 出金の 店番・税率 8%・非インボイス (税理士に渡す現金出納帳の欄。src/lib/cash-marks.ts)。
 * 欄のある画面 (marksSent = 1) からだけ読む。経費でない科目 (銀行への預け入れ・小口現金) と入金には付けない
 */
function readMarks(db: Database, formData: FormData, direction: "in" | "out", account: string): Pick<CashEntry, "burdenStoreId" | "reducedTax" | "nonInvoice"> | undefined {
  if (str(formData, "marksSent") !== "1") return undefined;
  if (direction !== "out" || !isMarkAccount(account)) return { burdenStoreId: undefined, reducedTax: undefined, nonInvoice: undefined };
  const id = str(formData, "burdenStoreId");
  return { burdenStoreId: db.stores.some((s) => s.id === id) ? (id as StoreId) : undefined, reducedTax: str(formData, "reducedTax") === "1" || undefined, nonInvoice: str(formData, "nonInvoice") === "1" || undefined };
}

export async function createCashEntry(formData: FormData) {
  const user = await requireActionUser();
  const storeId = resolveStoreId(user, str(formData, "storeId"));
  const back = safeReturn(str(formData, "returnTo"), `/cashbook?store=${storeId}`);
  if (!canViewCashbook(user, storeId)) fail(back, "この店舗の現金出納帳に記帳する権限がありません。");
  const f = readEntry(formData, back, str(formData, "kind") === "opening", cashAccountsOf(getDb().settings));
  // 売掛金の回収 (お客様のご要望 2026-12-02「■3」): 請求書を選んだ入金は、入金の記録 + 現金出納帳の行を同時に作る (売掛金を消し込む)。
  // 科目が「売掛金回収」なのに請求書を選んでいない入金は断る (現金出納帳に入金があるのに売掛金が消えていない、を作らない)。
  // 請求書のない売掛金 (以前のシステムの分など) は arNone = 1 で手入力の行として記帳し、「請求書なし」の印を付ける
  const arInvoiceId = f.direction === "in" && !f.opening ? str(formData, "arInvoiceId") : "";
  const arNone = str(formData, "arNone") === "1";
  if (arInvoiceId) {
    let number = "";
    let paid = false;
    await mutate((db) => {
      const inv = db.invoices.find((i) => i.id === arInvoiceId);
      if (!inv || inv.storeId !== storeId) fail(back, "選んだ請求書が見つかりません (この店舗の請求書を選んでください)。");
      const err = applyPayment(db, user.id, inv, { date: f.date, amount: f.amount, method: "cash", memo: `現金出納帳で記帳${f.description ? ` (${f.description})` : ""}`.slice(0, 200) });
      if (err) fail(back, err);
      number = inv.number;
      paid = inv.status === "paid";
    });
    revalidatePath("/cashbook");
    revalidatePath("/invoices");
    redirect(withMsg(back, `記帳しました。${number} の入金として売掛金を消し込みました${paid ? " (入金済み)" : " (一部入金。残りは未入金のままです)"}。`));
  }
  // 店舗の現金での支払 (経理の第 1 段階 2026-12-03): 未払いの仕入請求書を選んだ出金は、請求書の支払完了 + 現金出納帳の行を同時に作る
  const payPurchaseId = f.direction === "out" && !f.opening ? str(formData, "payPurchaseId") : "";
  if (payPurchaseId) {
    let done = "";
    await mutate((db) => {
      const r = payPurchaseCash(db, user.id, payPurchaseId, { storeId: storeId as StoreId, date: f.date, amount: f.amount, description: f.description });
      if (r.error) fail(back, r.error);
      done = `${r.number} (${r.supplier ?? ""})`;
    });
    revalidatePath("/cashbook");
    revalidatePath("/purchases");
    revalidatePath("/payables");
    redirect(withMsg(back, `記帳しました。仕入請求書 ${done} を現金で支払済みにしました。`));
  }
  if (f.direction === "in" && !f.opening && f.account === AR_ACCOUNT && !arNone) {
    const found = arCandidates(getDb(), storeId as StoreId, { name: f.counterparty, amount: f.amount });
    fail(back, found.length ? `売掛金の回収は、消し込む請求書を選んで記帳してください (候補: ${found.slice(0, 3).map((c) => `${c.customer} 様 ${c.number} 残り ¥${c.remaining.toLocaleString("ja-JP")}`).join(" / ")})。請求書のない売掛金のときは「請求書のない売掛金の回収」を選びます。` : "売掛金の回収は、消し込む請求書を選んで記帳してください。相手先 (お客様のお名前) か金額を入れると候補が出ます。請求書のない売掛金のときは「請求書のない売掛金の回収」を選びます。");
  }
  await mutate((db) => {
    if (f.opening && db.cashEntries.some((c) => c.storeId === storeId && c.source === "opening")) fail(back, "この店舗の繰越 (残高の起点) はすでに登録されています。金額を直すときは、その行を修正してください。");
    const now = nowIso();
    const e: CashEntry = {
      id: newId("cash"),
      number: nextNumber(db, "CASH", db.cashEntries, f.date),
      storeId: storeId as StoreId,
      date: f.date,
      direction: f.direction,
      amount: f.amount,
      account: f.account,
      counterparty: f.counterparty,
      description: f.description,
      source: f.opening ? "opening" : "manual",
      ...(f.opening ? {} : readMarks(db, formData, f.direction, f.account)),
      recordedBy: user.id,
      createdAt: now,
      updatedAt: now,
    };
    db.cashEntries.push(e);
    if (arNone && e.account === AR_ACCOUNT) markArChecked(db, user.id, e.id);
    addAudit(db, { userId: user.id, action: "create", entity: "cash", entityId: e.id, entityLabel: e.number, summary: `現金出納を記帳 (${f.opening ? "繰越" : f.direction === "in" ? "入金" : "出金"} ¥${f.amount.toLocaleString("ja-JP")} / ${f.account}${f.description ? ` / ${f.description}` : ""}${arNone && e.account === AR_ACCOUNT ? " / 請求書のない売掛金の回収" : ""})`, storeId: e.storeId });
  });
  revalidatePath("/cashbook");
  redirect(withMsg(back, "記帳しました。"));
}

/** 「請求書なし」と確かめた印 (売掛金に反映されていない入金の一覧に出さない。mutate の中) */
function markArChecked(db: Database, userId: string, cashId: string) {
  const ids = [...arCheckedIds(db.settings), cashId].slice(-2000);
  const now = nowIso();
  const row = db.settings.find((s) => s.id === CASH_AR_CHECKED_ID);
  if (row) Object.assign(row, { value: { ids }, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: CASH_AR_CHECKED_ID, value: { ids }, updatedBy: userId, updatedAt: now });
}

/**
 * 売掛金に反映されていない入金 (手で記帳した「売掛金回収」の行) の消込 (お客様のご要望 2026-12-02「■3」)。
 * invoiceId = 請求書を選ぶ → その行を請求書の入金にする (行は増やさない) / none = 1 → 請求書のない売掛金の回収として確かめた印
 */
export async function reconcileCashEntry(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/cashbook");
  const invoiceId = str(formData, "invoiceId");
  const none = str(formData, "none") === "1";
  if (!invoiceId && !none) fail(back, "消し込む請求書を選んでください (請求書のない売掛金のときは「請求書なし」)。");
  let msg = "";
  await mutate((db) => {
    const e = db.cashEntries.find((x) => x.id === id);
    if (!e) fail(back, "記帳が見つかりません。");
    if (!canViewCashbook(user, e.storeId)) fail(back, "この店舗の現金出納帳は扱えません。");
    if (none) {
      markArChecked(db, user.id, e.id);
      addAudit(db, { userId: user.id, action: "update", entity: "cash", entityId: e.id, entityLabel: e.number, summary: `売掛金回収の記帳を「請求書のない売掛金の回収」と確認 (¥${e.amount.toLocaleString("ja-JP")} / ${e.date})`, storeId: e.storeId });
      msg = `${e.number} を「請求書のない売掛金の回収」として確かめました。`;
      return;
    }
    const r = linkCashEntry(db, user.id, e.id, invoiceId);
    if (r.error) fail(back, r.error);
    msg = `${e.number} (¥${e.amount.toLocaleString("ja-JP")}) を ${r.number} の入金として消し込みました。`;
  });
  revalidatePath("/cashbook");
  revalidatePath("/invoices");
  redirect(withMsg(back, msg));
}

export async function updateCashEntry(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/cashbook");
  await mutate((db) => {
    const e = db.cashEntries.find((x) => x.id === id);
    if (!e) fail(back, "記帳が見つかりません。");
    if (!canEditCashEntry(user, e) || (e.source !== "manual" && e.source !== "opening")) fail(back, "この記帳は修正できません (自動で記帳した行は、元の入金・経費・仕入の記録が正です)。");
    const f = readEntry(formData, back, e.source === "opening", cashAccountsOf(db.settings), { direction: e.direction, account: e.account });
    const before = { ...e };
    e.date = f.date;
    e.direction = e.source === "opening" ? "in" : f.direction;
    e.amount = f.amount;
    e.account = e.source === "opening" ? "前期繰越" : f.account;
    e.counterparty = f.counterparty;
    e.description = f.description;
    if (e.source === "manual") Object.assign(e, readMarks(db, formData, e.direction, e.account));
    const changes = diffChanges(before, e, ["date", "direction", "amount", "account", "counterparty", "description", "burdenStoreId", "reducedTax", "nonInvoice"]);
    if (!changes.length) fail(back, "変更はありませんでした。");
    e.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "cash", entityId: e.id, entityLabel: e.number, summary: `現金出納の記帳を修正 (${changes.map((c) => fieldLabel("cash", c.field)).join("・")})`, storeId: e.storeId, changes });
  });
  revalidatePath("/cashbook");
  redirect(withMsg(back, "記帳を修正しました。"));
}

/**
 * 出金の行の 店番・税率・インボイスだけを直す (経費の精算・仕入の現金払いから自動で記帳した行と、手で記帳した行)。
 * 金額・科目・摘要・残高は変えない。直せる人は記帳を修正できる人 (自動で記帳した行は本部・管理者と、その店舗の店長)
 */
export async function updateCashMarks(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/cashbook");
  await mutate((db) => {
    const e = db.cashEntries.find((x) => x.id === id);
    if (!e) fail(back, "記帳が見つかりません。");
    if (!canEditCashMarks(user, e)) fail(back, "この記帳の店番・税率・インボイスを直す権限がありません。");
    if (!isMarkEntry(e)) fail(back, "この行には店番・税率・インボイスを書きません。");
    const marks = readMarks(db, formData, e.direction, e.account);
    if (!marks) fail(back, "入力を読み取れませんでした。画面を開き直してください。");
    const before = { ...e };
    const auto = cashMarksOf(db)({ ...e, burdenStoreId: undefined, reducedTax: undefined, nonInvoice: undefined });
    // 元の記録と同じ値は持たない (元の経費・仕入を直したときに付いていく)。違う値だけを行に残す
    const own = (v: boolean | undefined, d: boolean) => (Boolean(v) === d ? undefined : Boolean(v));
    e.burdenStoreId = marks.burdenStoreId && !(auto.burden.length === 1 && auto.burden[0] === marks.burdenStoreId) ? marks.burdenStoreId : undefined;
    e.reducedTax = own(marks.reducedTax, auto.reduced);
    e.nonInvoice = own(marks.nonInvoice, auto.nonInvoice);
    const changes = diffChanges(before, e, ["burdenStoreId", "reducedTax", "nonInvoice"]);
    if (!changes.length) fail(back, "変更はありませんでした。");
    e.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "cash", entityId: e.id, entityLabel: e.number, summary: `現金出納の記帳の店番・税率・インボイスを修正 (${changes.map((c) => fieldLabel("cash", c.field)).join("・")})`, storeId: e.storeId, changes });
  });
  revalidatePath("/cashbook");
  redirect(withMsg(back, "店番・税率・インボイスを直しました。"));
}

export async function deleteCashEntry(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/cashbook");
  let unconfirmed = false;
  let unpaid: string | undefined;
  let voidedPp: string | undefined;
  let unsettled: string | undefined;
  await mutate((db) => {
    const idx = db.cashEntries.findIndex((x) => x.id === id);
    if (idx < 0) fail(back, "記帳が見つかりません。");
    const e = db.cashEntries[idx];
    if (!canEditCashEntry(user, e)) fail(back, "この記帳を削除する権限がありません。");
    db.cashEntries.splice(idx, 1);
    // 現場で受け取った現金の記帳 (店舗で確認したときの行) を消したら、その入金を「店舗での確認待ち」に戻す
    // (入金は確認済みのまま現金出納帳に行がない、という食い違いを残さない。もう一度「確認して記帳」できる)
    const held = e.source === "payment" ? db.payments.find((p) => p.id === e.sourceId && p.method === "cash" && p.heldBy && p.depositedAt) : undefined;
    if (held) {
      held.depositedAt = undefined;
      held.depositedBy = undefined;
    }
    // 現金の入金の記帳を消したら、その入金の確定も取り消す (お客様のご要望 2026-12-02「■2」: 現金出納帳への記帳 = 入金の確定。
    // 帳簿に行がないのに入金済みのまま、という食い違いを残さない)。請求書は未入金に戻り、「現金の入金予定」からもう一度記帳できる
    // その場で販売した商品券の現金の行 (source = payment・入金は商品券) も同じ: 行を消したら商品券の入金ごと取り消す
    const booked = !held && e.source === "payment" ? db.payments.find((p) => p.id === e.sourceId && (p.method === "cash" || (p.method === "voucher" && p.voucher?.soldCash))) : undefined;
    if (booked) {
      const v = voidPayment(db, user.id, booked.id, `現金出納帳の記帳 ${e.number} を削除`, toDateKey(new Date()));
      if (v.error) fail(back, v.error);
      unconfirmed = true;
    }
    // 仕入の支払の行を消したら、その請求書を支払待ちに戻す (帳簿に行がないのに支払済みのまま、を残さない)
    if (e.source === "purchase" && e.sourceId) unpaid = unpayPurchase(db, user.id, e.sourceId, `現金出納帳の記帳 ${e.number} を削除`);
    // 経費の精算の行を消したら、その経費を精算待ち (承認済み) に戻す = 精算の取り消し (帳簿に行がないのに精算済みのまま、を残さない。
    // 正しい日付・店舗でもう一度精算できる。お客様のご要望 2026-12-10「経費精算と現金出納帳の連携」)
    if (e.source === "expense" && e.sourceId) {
      const x = db.expenses.find((v) => v.id === e.sourceId && v.status === "paid");
      if (x) {
        const before = x.paidAt;
        x.status = "approved";
        x.paidAt = undefined;
        x.paidBy = undefined;
        x.updatedAt = nowIso();
        unsettled = x.number;
        addAudit(db, { userId: user.id, action: "status", entity: "expense", entityId: x.id, entityLabel: x.number, summary: `精算を取り消し、精算待ちに戻した (現金出納帳の記帳 ${e.number} を削除 / 精算日 ${before ?? "-"})`, storeId: x.storeId, changes: [{ field: "status", before: "精算済み", after: "承認済み" }] });
      }
    }
    // 仕入先への前払金を現金で払った行を消したら、その前払金の記録も取り消す (充当していれば断る)
    if (e.source === "purchase" && e.sourceId?.startsWith("pp_")) {
      const v = voidPrepaid(db, user.id, e.sourceId, `現金出納帳の記帳 ${e.number} を削除`, "cash");
      if (v.error) fail(back, v.error);
      if (v.pp) voidedPp = v.pp.number;
    }
    addAudit(db, { userId: user.id, action: "delete", entity: "cash", entityId: e.id, entityLabel: e.number, summary: `現金出納の記帳を削除 (${e.direction === "in" ? "入金" : "出金"} ¥${e.amount.toLocaleString("ja-JP")} / ${e.account} / ${e.date})${unsettled ? ` · 経費 ${unsettled} を精算待ちに戻しました` : ""}${held ? " · 現場で受け取った現金を「店舗での確認待ち」に戻しました" : ""}${booked ? " · 入金の確定を取り消し、入金予定に戻しました" : ""}${unpaid ? ` · 仕入請求書 ${unpaid} を支払待ちに戻しました` : ""}${voidedPp ? ` · 前払金 ${voidedPp} の記録を取り消しました` : ""}`, storeId: e.storeId });
  });
  revalidatePath("/cashbook");
  revalidatePath("/invoices");
  revalidatePath("/purchases");
  revalidatePath("/expenses");
  redirect(withMsg(back, unsettled ? `記帳を削除しました。経費 ${unsettled} を精算待ちに戻しました (「現金で精算する経費」からもう一度精算できます)。` : unconfirmed ? "記帳を削除しました。この現金の入金の確定も取り消し、請求書を未入金 (入金予定) に戻しました。" : unpaid ? `記帳を削除しました。仕入請求書 ${unpaid} を支払待ちに戻しました。` : voidedPp ? `記帳を削除しました。前払金 ${voidedPp} の記録も取り消しました。` : "記帳を削除しました。"));
}

/**
 * 金種表の保存 (お客様のご要望 2026-11-29「■1 金種管理」)。店舗の手元の現金を金種ごとに数えた記録を、その日の帳簿の残高と並べて残す。
 * 帳簿 (現金出納帳) は変えない。差があれば理由を確かめて出納帳を直す (settings の id = cash_counts。src/lib/cash-count.ts)
 */
export async function saveCashCount(formData: FormData) {
  const user = await requireActionUser();
  const storeId = str(formData, "storeId") as StoreId;
  const back = safeReturn(str(formData, "returnTo"), `/cashbook?store=${storeId}`);
  if (!canViewCashbook(user, storeId)) fail(back, "この店舗の現金出納帳は扱えません。");
  const date = str(formData, "date") || toDateKey(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(back, "数えた日を正しく入力してください。");
  const counts = parseCounts((k) => str(formData, k));
  const total = countTotal(counts);
  let diff = 0;
  await mutate((db) => {
    if (!db.stores.some((s) => s.id === storeId)) fail(back, "店舗が見つかりません。");
    const book = cashBalance(db.cashEntries, storeId, date);
    diff = total - book;
    const now = nowIso();
    const value = withCount(cashCountsOf(db.settings), storeId, { date, counts, total, book, note: str(formData, "note").slice(0, 200) || undefined, by: user.id, at: now }, toDateKey(new Date()));
    const row = db.settings.find((s) => s.id === CASH_COUNT_ID);
    if (row) Object.assign(row, { value, updatedBy: user.id, updatedAt: now });
    else db.settings.push({ id: CASH_COUNT_ID, value: value as Record<string, unknown>, updatedBy: user.id, updatedAt: now });
    addAudit(db, { userId: user.id, action: "update", entity: "cashbook", entityId: `${storeId}:${date}`, entityLabel: `金種表 ${date}`, summary: `金種表を記録 (数えた現金 ¥${total.toLocaleString("ja-JP")} / 帳簿 ¥${book.toLocaleString("ja-JP")} / 差 ${diff >= 0 ? "+" : "−"}¥${Math.abs(diff).toLocaleString("ja-JP")})`, storeId });
  });
  revalidatePath("/cashbook");
  redirect(withMsg(back, diff === 0 ? `金種表を記録しました。数えた現金 ¥${total.toLocaleString("ja-JP")} は帳簿の残高と一致しています。` : `金種表を記録しました。数えた現金 ¥${total.toLocaleString("ja-JP")} と帳簿の残高に ${diff > 0 ? "+" : "−"}¥${Math.abs(diff).toLocaleString("ja-JP")} の差があります (記帳漏れ・店舗での確認待ちの現金がないか確かめてください)。`));
}

/**
 * 勘定科目・摘要のマスターの保存 (お客様のご要望 2026-12-01「■2」: 勘定科目を選ぶと摘要が候補に出る。マスターの登録・追加・変更)。
 * 画面 (/cashbook/accounts) から JSON (入金・出金の科目と摘要の並び) を受け取る。既定の科目は名前を変えず・消さない。
 * 記帳済みの行の科目は書き換えない
 */
export async function saveCashAccounts(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/cashbook/accounts");
  if (!canManageCashAccounts(user)) fail(back, "勘定科目・摘要の登録・変更は、店長・本部スタッフ・管理者が行います。");
  let input: unknown;
  try {
    input = JSON.parse(str(formData, "master") || "{}");
  } catch {
    fail(back, "入力を読み取れませんでした。画面を開き直してください。");
  }
  let lines: string[] = [];
  await mutate((db) => {
    const before = cashAccountsOf(db.settings);
    const { master, errors } = cleanCashAccounts(input, { prev: before, newId: () => newId("acc") });
    if (errors.length) fail(back, errors.slice(0, 3).join(" "));
    lines = describeMasterChange(before, master);
    if (!lines.length) fail(back, "変更はありませんでした。");
    const now = nowIso();
    const value = master as unknown as Record<string, unknown>;
    const row = db.settings.find((s) => s.id === CASH_ACCOUNTS_ID);
    if (row) Object.assign(row, { value, updatedBy: user.id, updatedAt: now });
    else db.settings.push({ id: CASH_ACCOUNTS_ID, value, updatedBy: user.id, updatedAt: now });
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "settings",
      entityId: CASH_ACCOUNTS_ID,
      entityLabel: "現金出納帳の勘定科目・摘要",
      summary: `現金出納帳の勘定科目・摘要を変更 (${lines.slice(0, 6).join("・")}${lines.length > 6 ? ` ほか ${lines.length - 6} 件` : ""})`,
      changes: [{ field: "accounts", before: `入金 ${before.in.length}・出金 ${before.out.length}`, after: `入金 ${master.in.length}・出金 ${master.out.length}` }],
    });
  });
  revalidatePath("/cashbook");
  revalidatePath("/cashbook/accounts");
  redirect(withMsg(back, `勘定科目・摘要を保存しました (${lines.length} 件の変更)。`));
}
