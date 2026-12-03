"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import type { Database, PaymentMethod, StoreId } from "@/lib/db/types";
import { canExportAccounting, canManageFinance, canViewReceivables } from "@/lib/auth/permissions";
import { decodeCsv, parseCsv } from "@/lib/csv";
import { toDateKey, yen } from "@/lib/format";
import { ACCOUNTANT_FILES_PREFIX, ACCOUNTANT_FILE_EXT, ACCOUNTANT_FILE_KINDS, ACCOUNTANT_FILE_MAX, PAYROLL_REFUSAL, accountantFiles, isPayrollLedger, type AccountantFile } from "@/lib/accountant/files";
import { MONTH_CLOSE_PREFIX, closeMarks } from "@/lib/accountant/month-close";
import { AR_OPENING_ID, arOpeningOf, isWaitingKind, openingBalance, openingLabel, parseCompassAr, type ArOpening, type ArOpeningRow } from "@/lib/ar-opening";
import { UNCOLLECTED_LABEL } from "@/lib/payment-status";
import { SUMMARY_PRIOR_ID, priorMonths } from "@/lib/sales-summary";
import { putObject, removeObjects } from "@/lib/storage";
import { UNMATCHED, customerOfCompass } from "@/lib/ar-opening-match";
import { fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";

/** 月末の確認・税理士への一括出力・以前の売掛残高 (経理の第 1 段階 2026-12-03) */

const isMonth = (v: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

function saveSetting(db: Database, id: string, value: unknown, userId: string) {
  const now = nowIso();
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id, value: value as Record<string, unknown>, updatedBy: userId, updatedAt: now });
}

/** 月末の確認: 項目を「確認済み」にする / 外す */
export async function markClose(formData: FormData) {
  const user = await requireActionUser();
  const month = str(formData, "month");
  const back = safeReturn(str(formData, "returnTo"), `/finance/month?month=${month}`);
  if (!canManageFinance(user)) fail(back, "月末の確認は本部スタッフ・管理者が行います。");
  if (!isMonth(month)) fail(back, "月が正しくありません。");
  const id = str(formData, "id").slice(0, 40);
  const off = str(formData, "off") === "1";
  await mutate((db) => {
    const checks = { ...closeMarks(db.settings, month) };
    if (off) delete checks[id];
    else checks[id] = { by: user.id, at: nowIso(), note: str(formData, "note").slice(0, 200) || undefined };
    saveSetting(db, `${MONTH_CLOSE_PREFIX}${month}`, { checks }, user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "accounting", entityId: `${MONTH_CLOSE_PREFIX}${month}`, entityLabel: `月末の確認 ${month}`, summary: `月末の確認 (${month}): ${str(formData, "label").slice(0, 80)} を${off ? "確認前に戻した" : "確認済みにした"}` });
  });
  revalidatePath("/finance/month");
  redirect(withMsg(back, off ? "確認前に戻しました。" : "確認済みにしました。"));
}

/** 税理士へ渡す添付の資料 (銀行の明細など) を置く */
export async function addAccountantFile(formData: FormData) {
  const user = await requireActionUser();
  const month = str(formData, "month");
  const back = safeReturn(str(formData, "returnTo"), `/finance/month?month=${month}`);
  if (!canExportAccounting(user)) fail(back, "資料の登録は本部スタッフ・管理者が行います。");
  if (!isMonth(month)) fail(back, "月が正しくありません。");
  const kind = (ACCOUNTANT_FILE_KINDS as readonly string[]).includes(str(formData, "kind")) ? str(formData, "kind") : "その他";
  const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) fail(back, "ファイルを選んでください。");
  for (const f of files) {
    if (isPayrollLedger({ kind: str(formData, "kind"), name: f.name })) fail(back, PAYROLL_REFUSAL);
    if (f.size > ACCOUNTANT_FILE_MAX) fail(back, `「${f.name}」は大きすぎます (1 回 4 MB まで)。`);
    if (!ACCOUNTANT_FILE_EXT.test(f.name)) fail(back, `「${f.name}」は登録できない種類です (PDF・Excel・CSV・写真・ZIP・Word)。`);
  }
  const added: AccountantFile[] = [];
  for (const f of files) {
    const id = newId("acf");
    const ext = f.name.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase() ?? "";
    const key = `accountant/${month}/${id}${ext}`;
    await putObject(key, Buffer.from(await f.arrayBuffer()));
    added.push({ id, name: f.name.slice(0, 120), kind, size: f.size, key, by: user.id, at: nowIso() });
  }
  try {
    await mutate((db) => {
      saveSetting(db, `${ACCOUNTANT_FILES_PREFIX}${month}`, { files: [...accountantFiles(db.settings, month), ...added] }, user.id);
      addAudit(db, { userId: user.id, action: "create", entity: "accounting", entityId: `${ACCOUNTANT_FILES_PREFIX}${month}`, entityLabel: `税理士への資料 ${month}`, summary: `税理士へ渡す資料を登録 (${month}: ${added.map((a) => `${a.kind} ${a.name}`).join("・").slice(0, 200)})` });
    });
  } catch (err) {
    await removeObjects(added.map((a) => a.key));
    throw err;
  }
  revalidatePath("/finance/month");
  redirect(withMsg(back, `${added.length} 件の資料を登録しました。一式の出力に入ります。`));
}

export async function removeAccountantFile(formData: FormData) {
  const user = await requireActionUser();
  const month = str(formData, "month");
  const back = safeReturn(str(formData, "returnTo"), `/finance/month?month=${month}`);
  if (!canExportAccounting(user)) fail(back, "資料の削除は本部スタッフ・管理者が行います。");
  const id = str(formData, "id");
  let key = "";
  await mutate((db) => {
    const list = accountantFiles(db.settings, month);
    const f = list.find((x) => x.id === id);
    if (!f) fail(back, "資料が見つかりません。");
    key = f.key;
    saveSetting(db, `${ACCOUNTANT_FILES_PREFIX}${month}`, { files: list.filter((x) => x.id !== id) }, user.id);
    addAudit(db, { userId: user.id, action: "delete", entity: "accounting", entityId: `${ACCOUNTANT_FILES_PREFIX}${month}`, entityLabel: `税理士への資料 ${month}`, summary: `税理士へ渡す資料を削除 (${f.kind} ${f.name})` });
  });
  if (key) await removeObjects([key]);
  revalidatePath("/finance/month");
  redirect(withMsg(back, "資料を削除しました。"));
}

/** このシステムより前の月の売上集計 (年度の表に入れる数字。税別) */
export async function savePriorSummary(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/finance/month?view=sales");
  if (!canManageFinance(user)) fail(back, "以前の月の数字の登録は本部スタッフ・管理者が行います。");
  const month = str(formData, "priorMonth");
  if (!isMonth(month)) fail(back, "月を選んでください。");
  const clear = str(formData, "intent") === "clear";
  await mutate((db) => {
    const months = { ...priorMonths(db.settings) };
    if (clear) delete months[month];
    else months[month] = { tatami: Math.round(numField(formData, "tatami")), fusuma: Math.round(numField(formData, "fusuma")), other: Math.round(numField(formData, "other")) };
    saveSetting(db, SUMMARY_PRIOR_ID, { months }, user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "accounting", entityId: SUMMARY_PRIOR_ID, entityLabel: "月別売上集計表", summary: `月別売上集計表の年度の表の ${month} の数字を${clear ? "消した (システムの集計に戻す)" : "登録"}` });
  });
  revalidatePath("/finance/month");
  redirect(withMsg(back, clear ? "システムの集計に戻しました。" : "以前の月の数字を登録しました。"));
}

/** コンパスの売掛一覧 (CSV) から、以前の売掛残高を取り込む (取り込み直すと残高だけを置き換え、回収の記録は得意先コードごとに残す) */
export async function importArOpening(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/finance/month?view=opening");
  if (!canManageFinance(user)) fail(back, "以前の売掛残高の取込は本部スタッフ・管理者が行います。");
  const file = formData.get("file");
  if (!(file instanceof File) || !file.size) fail(back, "コンパスの売掛一覧の CSV を選んでください。");
  if (file.size > 4 * 1024 * 1024) fail(back, "ファイルが大きすぎます (4 MB まで)。");
  const { text } = decodeCsv(new Uint8Array(await file.arrayBuffer()));
  const parsed = parseCompassAr(parseCsv(text));
  if (parsed.error) fail(back, parsed.error);
  const month = isMonth(str(formData, "month")) ? str(formData, "month") : parsed.month;
  if (!month) fail(back, "残高の時点の月が読み取れません。月を選んでください。");
  if (!parsed.rows.length) fail(back, "残高のある得意先がありません。");
  let linked = 0;
  await mutate((db) => {
    const prev = arOpeningOf(db.settings);
    const keep = new Map((prev?.rows ?? []).filter((r) => r.receipts.length).map((r) => [r.code || r.name, r]));
    const waiting = new Map((prev?.rows ?? []).filter((r) => r.waiting).map((r) => [r.code || r.name, r.waiting]));
    const rows: ArOpeningRow[] = parsed.rows.map((r) => {
      const old = keep.get(r.code || r.name);
      const c = customerOfCompass(db, r);
      if (c !== UNMATCHED) linked += 1;
      return { id: old?.id ?? newId("aro"), code: r.code, name: r.name, kana: r.kana || undefined, segment: r.segment || undefined, customerId: old?.customerId ?? (c === UNMATCHED ? undefined : c.id), storeId: old?.storeId, amount: r.amount, waiting: waiting.get(r.code || r.name), receipts: old?.receipts ?? [] };
    });
    // 回収の記録があるのに新しいファイルにない得意先は残す (記録を消さない)
    for (const r of keep.values()) if (!rows.some((x) => x.id === r.id)) rows.push(r);
    const value: ArOpening = { month, rows, by: user.id, at: nowIso() };
    saveSetting(db, AR_OPENING_ID, value, user.id);
    addAudit(db, { userId: user.id, action: "import", entity: "accounting", entityId: AR_OPENING_ID, entityLabel: "以前の売掛残高", summary: `コンパスの売掛一覧から以前の売掛残高を取り込み (${month} 末 / ${parsed.rows.length} 件 / ${yen(parsed.total)} / お客様とつながった ${linked} 件)` });
  });
  revalidatePath("/finance/month");
  const warn = parsed.fileTotal !== undefined && parsed.fileTotal !== parsed.total ? ` ファイルの合計 ${yen(parsed.fileTotal)} と差があります。` : "";
  redirect(withMsg(back, `${month} 末の売掛残高を取り込みました (${parsed.rows.length} 件 · ${yen(parsed.total)} · お客様とつながった ${linked} 件)。${warn}`));
}

/** 以前の売掛残高の回収・訂正の記録 */
export async function recordArOpening(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/finance/month?view=opening");
  if (!canViewReceivables(user) || !canManageFinance(user)) fail(back, "以前の売掛残高の回収の記録は本部スタッフ・管理者が行います。");
  const id = str(formData, "id");
  const remove = str(formData, "remove");
  const date = str(formData, "date");
  const amount = Math.round(numField(formData, "amount"));
  const method = (["cash", "transfer", "card", "paypay", "voucher", "other", "writeoff"].includes(str(formData, "method")) ? str(formData, "method") : "transfer") as PaymentMethod | "writeoff";
  const storeRaw = str(formData, "storeId");
  if (!remove && !["store", "waiting"].includes(str(formData, "intent"))) {
    if (!isDate(date) || date > toDateKey(new Date())) fail(back, "入金日を今日までの日付で入力してください。");
    if (amount <= 0) fail(back, "金額を入力してください。");
  }
  let msg = "";
  await mutate((db) => {
    const cur = arOpeningOf(db.settings);
    const row = cur?.rows.find((r) => r.id === id);
    if (!cur || !row) fail(back, "以前の売掛残高が見つかりません。");
    if (str(formData, "intent") === "store") {
      row.storeId = db.stores.some((s) => s.id === storeRaw) ? (storeRaw as StoreId) : undefined;
      msg = "店舗を変更しました。";
    } else if (str(formData, "intent") === "waiting") {
      const kind = str(formData, "waiting");
      row.waiting = isWaitingKind(kind) ? kind : undefined;
      msg = row.waiting ? `銀行への入金待ち (${UNCOLLECTED_LABEL[row.waiting]}) = 未収入金にしました。` : "売掛金にしました。";
    } else if (remove) {
      const x = row.receipts.find((r) => r.id === remove);
      if (!x) fail(back, "記録が見つかりません。");
      row.receipts = row.receipts.filter((r) => r.id !== remove);
      msg = "回収の記録を取り消しました。";
    } else {
      if (date <= `${cur.month}-31`) fail(back, `残高の時点 (${cur.month} 末) より後の日付を入力してください。`);
      if (amount > openingBalance(row)) fail(back, `残り ${yen(openingBalance(row))} を超えています。`);
      row.receipts = [...row.receipts, { id: newId("arr"), date, amount, method, memo: str(formData, "memo").slice(0, 100) || undefined, by: user.id, at: nowIso() }];
      msg = `${openingLabel(row)} の回収 ${yen(amount)} を記録しました。残り ${yen(openingBalance(row))}。`;
    }
    saveSetting(db, AR_OPENING_ID, cur, user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "accounting", entityId: AR_OPENING_ID, entityLabel: `以前の売掛残高 ${openingLabel(row)}`, summary: `以前の売掛残高: ${msg}` });
  });
  revalidatePath("/finance/month");
  redirect(withMsg(back, msg));
}
