"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { mutate } from "@/lib/db/store";
import { canEditSuppliers, canPay, canTakeOverPayables } from "@/lib/auth/permissions";
import { toDateKey, yen } from "@/lib/format";
import { parseExcludes } from "@/lib/payables/purchase-import";
import { applyPurchaseImport, undoPurchaseImport } from "@/lib/payables/purchase-import-apply";
import { readPurchaseFiles, readPurchaseImport, readStatementFileOf, readStatementImport, removeImport, savePurchaseImport, saveStatementImport } from "@/lib/payables/import-store";
import { applyStatement, undoStatementBatch } from "@/lib/payables/transfer-statement-apply";
import { fail, requireActionUser, str, withMsg } from "./guards";

/**
 * 11 月の買掛金の締め: 月の仕入の一括登録 (管理者) と、銀行の総合振込の明細からの記録 (本部スタッフ・管理者)。
 * どちらも 読み込む (何も登録しない) → 確かめる → 登録する / 取り消す
 */

const BACK = "/payables/takeover";
const isMonth = (v: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

async function filesOf(formData: FormData, back: string, exts: RegExp, label: string): Promise<{ name: string; bytes: Uint8Array }[]> {
  const out: { name: string; bytes: Uint8Array }[] = [];
  for (const f of formData.getAll("files")) {
    if (typeof f !== "object" || !("arrayBuffer" in f) || (f as File).size === 0) continue;
    const file = f as File;
    if (file.size > 4.2 * 1024 * 1024) fail(back, `${file.name}: ファイルは 4.2 MB までにしてください。`);
    if (!exts.test(file.name)) fail(back, `${file.name}: ${label}を選んでください。`);
    out.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  }
  if (!out.length) fail(back, `${label}を選んでください。`);
  if (out.reduce((a, f) => a + f.bytes.length, 0) > 4.3 * 1024 * 1024) fail(back, "一度に送れるのは合わせて 4.3 MB までです。");
  return out;
}

/* ---------------- 月の仕入の一括登録 ---------------- */

export async function readPurchaseList(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BACK}#purchases`;
  if (!canTakeOverPayables(user)) fail(back, "月の仕入の一括登録は管理者が行います。");
  const month = str(formData, "month");
  if (month && !isMonth(month)) fail(back, "仕入の月を選んでください。");
  const { exclude, errors } = parseExcludes(String(formData.get("exclude") ?? ""));
  if (errors.length) fail(back, `外す行: ${errors.join(" / ")}`);
  const files = await filesOf(formData, back, /\.(csv|tsv|txt|xlsx)$/i, "仕入の一覧 (CSV・Excel)");
  let read: ReturnType<typeof readPurchaseFiles>;
  try {
    read = readPurchaseFiles(files, toDateKey(new Date()));
  } catch {
    fail(back, "ファイルを読めませんでした。CSV か Excel (.xlsx) で保存し直して、もう一度選んでください。");
  }
  if (!read.rows.length) fail(back, read.problems[0] ?? "仕入の行が見つかりません。");
  const id = await savePurchaseImport({ by: user.id, at: new Date().toISOString(), files: files.map((f) => f.name), rows: read.rows, problems: read.problems, ...(month ? { month } : {}), ...(exclude.length ? { exclude } : {}) });
  redirect(withMsg(`${BACK}?pi=${id}#purchases`, `${files.map((f) => f.name).join("・")} を読み込みました (${read.rows.length} 行)。内容を確かめてから登録してください。`));
}

/** 月・外す行を直す (読み込んだ一覧はそのまま) */
export async function updatePurchaseList(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "pi");
  const back = `${BACK}?pi=${id}#purchases`;
  if (!canTakeOverPayables(user)) fail(back, "月の仕入の一括登録は管理者が行います。");
  const batch = await readPurchaseImport(id);
  if (!batch) fail(`${BACK}#purchases`, "読み込んだ一覧が見つかりません。もう一度ファイルを選んでください。");
  const month = str(formData, "month");
  if (month && !isMonth(month)) fail(back, "仕入の月を選んでください。");
  const { exclude, errors } = parseExcludes(String(formData.get("exclude") ?? ""));
  if (errors.length) fail(back, `外す行: ${errors.join(" / ")}`);
  const next = await savePurchaseImport({ ...batch, month: month || undefined, exclude });
  redirect(withMsg(`${BACK}?pi=${next}#purchases`, "月と外す行を直しました。下の一覧で確かめてください (まだ登録していません)。"));
}

export async function discardPurchaseList(formData: FormData) {
  const user = await requireActionUser();
  if (!canTakeOverPayables(user)) fail(BACK, "月の仕入の一括登録は管理者が行います。");
  await removeImport("purchases", str(formData, "pi"));
  redirect(withMsg(`${BACK}#purchases`, "読み込んだ仕入の一覧を消しました。"));
}

export async function applyPurchaseList(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "pi");
  const back = `${BACK}?pi=${id}#purchases`;
  if (!canTakeOverPayables(user)) fail(back, "月の仕入の一括登録は管理者が行います。");
  if (formData.get("confirm") !== "on") fail(back, "「内容を確かめました」に印を付けてください。");
  const batch = await readPurchaseImport(id);
  if (!batch) fail(`${BACK}#purchases`, "読み込んだ一覧が見つかりません。もう一度ファイルを選んでください。");
  const today = toDateKey(new Date());
  const res = await mutate((db) => {
    const r = applyPurchaseImport(db, { rows: batch.rows, month: batch.month, exclude: batch.exclude }, user.id, today, batch.files.join("・"));
    if (r.error) fail(back, r.error);
    return { count: r.created.length, amount: r.created.reduce((a, p) => a + p.amount, 0), excluded: r.plan.excluded.length };
  });
  await removeImport("purchases", id);
  revalidatePath("/payables");
  revalidatePath("/purchases");
  redirect(withMsg(`${BACK}#purchases`, `仕入請求書 ${res.count} 枚 (${yen(res.amount)}) を支払承認済みで登録しました${res.excluded ? ` (外した行 ${res.excluded} 件)` : ""}。`));
}

export async function undoPurchaseList(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BACK}#purchases`;
  if (!canTakeOverPayables(user)) fail(back, "一括登録の取り消しは管理者が行います。");
  const month = str(formData, "month");
  if (!isMonth(month)) fail(back, "取り消す月を選んでください。");
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "取り消す理由を入れてください。");
  if (formData.get("confirm") !== "on") fail(back, "「取り消します」に印を付けてください。");
  const r = await mutate((db) => undoPurchaseImport(db, user.id, month, reason));
  revalidatePath("/payables");
  revalidatePath("/purchases");
  redirect(withMsg(back, `一括登録した ${month} の仕入請求書 ${r.removed} 枚 (${yen(r.amount)}) を取り消しました${r.kept ? ` (支払済み・総合振込に入れた ${r.kept} 枚は残しています)` : ""}。`));
}

/* ---------------- 銀行の総合振込の明細 ---------------- */

const canStatement = (u: Parameters<typeof canPay>[0]) => canPay(u) && canEditSuppliers(u);

export async function readTransferStatement(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BACK}#statement`;
  if (!canStatement(user)) fail(back, "総合振込の明細の記録は本部スタッフ・管理者が行います。");
  const [file] = await filesOf(formData, back, /\.(pdf|csv|tsv|txt|xlsx)$/i, "銀行の総合振込の明細 (PDF・CSV・Excel)");
  const r = await readStatementFileOf(file.name, file.bytes, toDateKey(new Date()));
  if (!r.statement) fail(back, r.error ?? "明細を読めませんでした。");
  const id = await saveStatementImport({ by: user.id, at: new Date().toISOString(), file: file.name, statement: r.statement });
  redirect(withMsg(`${BACK}?st=${id}#statement`, `${file.name} を読み込みました (振込指定日 ${r.statement.date}・${r.statement.rows.length} 件)。内容を確かめてから記録してください。`));
}

/** 仕入先の決まらない行・2 社以上に当たる行の仕入先を選ぶ (項目名 sup_<No.>) */
export async function assignStatementSuppliers(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "st");
  const back = `${BACK}?st=${id}#statement`;
  if (!canStatement(user)) fail(back, "総合振込の明細の記録は本部スタッフ・管理者が行います。");
  const batch = await readStatementImport(id);
  if (!batch) fail(`${BACK}#statement`, "読み込んだ明細が見つかりません。もう一度ファイルを選んでください。");
  const assign: Record<string, string> = { ...(batch.assign ?? {}) };
  for (const [k, v] of formData.entries()) {
    const m = k.match(/^sup_(\d+)$/);
    if (!m || typeof v !== "string") continue;
    if (v) assign[m[1]] = v;
    else delete assign[m[1]];
  }
  const next = await saveStatementImport({ ...batch, assign });
  redirect(withMsg(`${BACK}?st=${next}#statement`, "選んだ仕入先で照らし合わせ直しました (まだ記録していません)。"));
}

export async function discardTransferStatement(formData: FormData) {
  const user = await requireActionUser();
  if (!canStatement(user)) fail(BACK, "総合振込の明細の記録は本部スタッフ・管理者が行います。");
  await removeImport("statement", str(formData, "st"));
  redirect(withMsg(`${BACK}#statement`, "読み込んだ明細を消しました。"));
}

/** what = banks (仕入先の空の口座・手数料だけ) / all (口座と、振込の記録・請求書の支払完了) */
export async function applyTransferStatement(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "st");
  const back = `${BACK}?st=${id}#statement`;
  if (!canStatement(user)) fail(back, "総合振込の明細の記録は本部スタッフ・管理者が行います。");
  if (formData.get("confirm") !== "on") fail(back, "「内容を確かめました」に印を付けてください。");
  const batch = await readStatementImport(id);
  if (!batch) fail(`${BACK}#statement`, "読み込んだ明細が見つかりません。もう一度ファイルを選んでください。");
  const all = str(formData, "what") === "all";
  const res = await mutate((db) => {
    const r = applyStatement(db, batch.statement, user.id, { file: batch.file, assign: batch.assign, banks: true, batch: all });
    if (r.error) fail(back, r.error);
    return { filled: r.filled, conflicts: r.conflicts, paid: r.paid, no: r.no, open: r.plan.rows.filter((x) => x.state !== "matched" && x.state !== "recorded").length };
  });
  revalidatePath("/payables");
  revalidatePath("/purchases");
  revalidatePath("/suppliers");
  if (all) await removeImport("statement", id);
  const text = all
    ? `総合振込 ${res.no} として記録し、請求書 ${res.paid} 枚を支払完了にしました。仕入先 ${res.filled} 社に口座・手数料を入れました${res.open ? `。請求書・仕入先の決まらない行が ${res.open} 件あります (請求書を登録してから、もう一度明細を読み込んで記録すると支払完了にできます)` : ""}${res.conflicts ? `。登録済みの口座と違う行が ${res.conflicts} 件あります (変えていません)` : ""}。`
    : `仕入先 ${res.filled} 社に口座・手数料を入れました${res.conflicts ? ` (登録済みの口座と違う行 ${res.conflicts} 件は変えていません)` : ""}。`;
  redirect(withMsg(all ? `${BACK}#statement` : back, text));
}

export async function undoTransferStatement(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BACK}#statement`;
  if (!canStatement(user)) fail(back, "総合振込の明細の記録は本部スタッフ・管理者が行います。");
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "取り消す理由を入れてください。");
  if (formData.get("confirm") !== "on") fail(back, "「取り消します」に印を付けてください。");
  const r = await mutate((db) => {
    const u = undoStatementBatch(db, user.id, str(formData, "id"), reason);
    if (u.error) fail(back, u.error);
    return u;
  });
  revalidatePath("/payables");
  revalidatePath("/purchases");
  redirect(withMsg(back, `明細から記録した総合振込 ${r.no} を取り消し、請求書 ${r.count} 枚を支払待ちに戻しました。`));
}
