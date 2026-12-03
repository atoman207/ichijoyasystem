"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import type { Database } from "@/lib/db/types";
import { canPay } from "@/lib/auth/permissions";
import { toDateKey, yen } from "@/lib/format";
import { bankClosed, buildTransferRows, isLiveBatch, nextTransferNo, TRANSFER_PREFIX, TRANSFER_SENDER_ID, transferBatches, transferDrift, transferSender, type TransferBatch } from "@/lib/payables/transfer";
import { cleanBank, senderProblems, toZenginText, type TransferSender } from "@/lib/payables/zengin";
import { fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";

/** 総合振込 (全銀協の形式のファイル): 振込元の設定・振込の作成・支払完了・取り消し。本部スタッフ・管理者 */

const isMonth = (v: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const isDate = (v: string) => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

function saveSetting(db: Database, id: string, value: unknown, userId: string) {
  const now = nowIso();
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id, value: value as Record<string, unknown>, updatedBy: userId, updatedAt: now });
}

/** 振込元の設定 (会社コード・会社名・口座・ファイルの書き方) */
export async function saveTransferSender(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/payables?tab=transfer");
  if (!canPay(user)) fail(back, "総合振込の設定は本部スタッフ・管理者が行います。");
  const b = cleanBank({ bankCode: str(formData, "bankCode"), bankName: str(formData, "bankName"), branchCode: str(formData, "branchCode"), branchName: str(formData, "branchName"), number: str(formData, "number") });
  const name = toZenginText(str(formData, "clientName"));
  const type = str(formData, "type");
  const next: TransferSender = {
    clientCode: str(formData, "clientCode").normalize("NFKC").replace(/[\s-]/g, ""),
    clientName: name.bad.length ? str(formData, "clientName") : name.text,
    bankCode: b?.bankCode ?? "",
    bankName: b?.bankName,
    branchCode: b?.branchCode ?? "",
    branchName: b?.branchName,
    type: b?.number && (type === "1" || type === "2" || type === "9") ? type : "",
    number: b?.number || undefined,
    codeKind: str(formData, "codeKind") === "1" ? "1" : "0",
    newline: str(formData, "newline") === "none" ? "none" : "crlf",
  };
  if (/^\d{1,9}$/.test(next.clientCode)) next.clientCode = next.clientCode.padStart(10, "0");
  const problems = senderProblems(next);
  if (problems.length) fail(back, `振込元の設定を確かめてください (${problems.join("・")})。`);
  await mutate((db) => {
    const before = transferSender(db.settings);
    saveSetting(db, TRANSFER_SENDER_ID, JSON.parse(JSON.stringify(next)), user.id);
    const label = (s: TransferSender | undefined) => (s ? `会社コード ${s.clientCode} / ${s.clientName} / ${s.bankCode}-${s.branchCode} ${s.number ?? ""} / コード区分 ${s.codeKind} / 改行 ${s.newline === "crlf" ? "あり" : "なし"}` : "(未登録)");
    addAudit(db, { userId: user.id, action: "update", entity: "accounting", entityId: TRANSFER_SENDER_ID, entityLabel: "総合振込の振込元", summary: "総合振込の振込元の設定を変更", changes: [{ field: "sender", before: label(before), after: label(next) }], storeId: "hq" });
  });
  revalidatePath("/payables");
  redirect(withMsg(back, "総合振込の振込元の設定を保存しました。"));
}

/** 総合振込を作る (選んだ請求書を仕入先ごとにまとめる) */
export async function createTransfer(formData: FormData) {
  const user = await requireActionUser();
  const month = str(formData, "month");
  const back = `/payables?tab=transfer${isMonth(month) ? `&month=${month}` : ""}`;
  if (!canPay(user)) fail(back, "総合振込の作成は本部スタッフ・管理者が行います。");
  if (!isMonth(month)) fail(back, "月が正しくありません。");
  const date = str(formData, "date");
  if (!isDate(date)) fail(back, "振込指定日を正しく入力してください。");
  if (date <= toDateKey(new Date())) fail(back, "振込指定日は明日以降の日付にしてください (銀行への送信は振込指定日の前営業日まで)。");
  const ids = [...new Set(formData.getAll("purchaseId").map(String))];
  const expected = Math.round(numField(formData, "expected"));
  let msg = "";
  await mutate((db) => {
    if (bankClosed(db)(date)) fail(back, `${date} は銀行の休業日です。営業日を選んでください。`);
    const r = buildTransferRows(db, month, ids);
    if (r.error) fail(back, r.error);
    if (r.total !== expected) fail(back, `画面の合計 (${yen(expected)}) と今の合計 (${yen(r.total)}) が違います。相殺・手数料・請求書が変わっています。内容を確かめて、もう一度作成してください。`);
    const id = newId("bt");
    const batch: TransferBatch = { id, no: nextTransferNo(db.settings, date), month, date, rows: r.rows, count: r.rows.length, total: r.total, by: user.id, at: nowIso(), outputs: [] };
    saveSetting(db, `${TRANSFER_PREFIX}${id}`, JSON.parse(JSON.stringify(batch)), user.id);
    addAudit(db, { userId: user.id, action: "create", entity: "accounting", entityId: id, entityLabel: `総合振込 ${batch.no}`, summary: `総合振込を作成 (${batch.no} / 振込指定日 ${date} / ${batch.count} 件 ${yen(batch.total)} / 請求書 ${r.rows.flatMap((x) => x.purchaseIds).length} 枚)`, storeId: "hq" });
    msg = `総合振込 ${batch.no} を作成しました (${batch.count} 件 · ${yen(batch.total)})。「ファイルを出力」から銀行に取り込むファイルを保存してください。`;
  });
  revalidatePath("/payables");
  redirect(withMsg(`${back}#batches`, msg));
}

/** 銀行での振込が済んだら、入っている請求書をまとめて支払完了 (総合振込) にする */
export async function markTransferPaid(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/payables?tab=transfer");
  if (!canPay(user)) fail(back, "支払の処理は本部・管理者が行います。");
  const id = str(formData, "id");
  const date = str(formData, "paidAt");
  if (!isDate(date)) fail(back, "支払日を正しく入力してください。");
  if (date > toDateKey(new Date())) fail(back, "支払日は今日までの日付にしてください (振込が済んでから登録します)。");
  let msg = "";
  await mutate((db) => {
    const row = db.settings.find((s) => s.id === `${TRANSFER_PREFIX}${id}`);
    const b = row && transferBatches([row])[0];
    if (!row || !b) fail(back, "総合振込が見つかりません。");
    if (!isLiveBatch(b)) fail(back, b.paid ? "この振込はすでに支払完了です。" : "取り消した振込です。");
    const drift = transferDrift(db, b, { bank: false });
    if (drift) fail(back, drift);
    const now = nowIso();
    const ids = new Set(b.rows.flatMap((r) => r.purchaseIds));
    for (const p of db.purchases) {
      if (!ids.has(p.id)) continue;
      p.status = "paid";
      p.paidAt = date;
      p.payMethod = "bulk_transfer";
      p.payReference = `総合振込 ${b.no}`;
      p.paidBy = user.id;
      p.updatedAt = now;
      addAudit(db, { userId: user.id, action: "status", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `支払完了 (${yen(p.amount)} / ${date} / 総合振込 ${b.no})`, storeId: p.storeId });
    }
    saveSetting(db, row.id, { ...b, paid: { date, by: user.id, at: now } }, user.id);
    addAudit(db, { userId: user.id, action: "status", entity: "accounting", entityId: b.id, entityLabel: `総合振込 ${b.no}`, summary: `総合振込を支払完了 (${b.no} / ${date} / ${b.count} 件 ${yen(b.total)} / 請求書 ${ids.size} 枚)`, storeId: "hq" });
    msg = `総合振込 ${b.no} の請求書 ${ids.size} 枚を支払完了にしました (${date})。`;
  });
  revalidatePath("/payables");
  revalidatePath("/purchases");
  revalidatePath("/finance");
  redirect(withMsg(back, msg));
}

/** 作った総合振込を取り消す (請求書は支払待ちのまま。作り直せる) */
export async function cancelTransfer(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/payables?tab=transfer");
  if (!canPay(user)) fail(back, "総合振込の取り消しは本部スタッフ・管理者が行います。");
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "取り消す理由を入力してください。");
  let no = "";
  await mutate((db) => {
    const row = db.settings.find((s) => s.id === `${TRANSFER_PREFIX}${str(formData, "id")}`);
    const b = row && transferBatches([row])[0];
    if (!row || !b) fail(back, "総合振込が見つかりません。");
    if (!isLiveBatch(b)) fail(back, b.paid ? "支払完了にした振込は取り消せません。" : "すでに取り消した振込です。");
    saveSetting(db, row.id, { ...b, cancelled: { by: user.id, at: nowIso(), reason } }, user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "accounting", entityId: b.id, entityLabel: `総合振込 ${b.no}`, summary: `総合振込を取り消し (${b.no} / ${b.count} 件 ${yen(b.total)} / 理由: ${reason})`, storeId: "hq" });
    no = b.no;
  });
  revalidatePath("/payables");
  redirect(withMsg(back, `総合振込 ${no} を取り消しました。請求書は支払待ちのままです。銀行に送信済みのときは、銀行の画面でも取り消してください。`));
}
