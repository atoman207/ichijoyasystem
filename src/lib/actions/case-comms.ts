"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import { CHANNEL_LABEL } from "@/lib/constants";
import { canDeleteCommLog, canEditCaseStore } from "@/lib/auth/permissions";
import { caseHref } from "@/lib/case-group";
import { CASE_COMM_CHANNELS, caseCommAnchor, commAtOf, isHandWrittenComm } from "@/lib/case-comms";
import { choice, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 案件の「やりとり」に自由に書いて残す (お客様のご要望 2026-12-13「■2」。src/lib/case-comms.ts)。
 * 誰でも (案件を変更できる社員 = 有効な社員) 書ける。変更履歴にも残す
 */
export async function addCaseCommLog(recordId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), caseHref(recordId));
  const body = str(formData, "body").slice(0, 2000);
  if (!body) fail(back, "やりとりの内容を入力してください。");
  const at = commAtOf(str(formData, "date"), str(formData, "time"));
  if (!at) fail(back, "日付・時刻を確かめてください (今日より先の日付は選べません)。");
  const channel = choice(formData, "channel", CASE_COMM_CHANNELS, "phone");
  const direction = str(formData, "direction") === "inbound" ? "inbound" : "outbound";
  const contactName = str(formData, "contactName").slice(0, 60) || undefined;
  let label = "";
  await mutate((db) => {
    const a = caseCommAnchor(db, recordId);
    if (!a) fail(back, "案件が見つかりません。");
    if (!canEditCaseStore(user, a.rec.storeId)) fail(back, "この案件にやりとりを記録する権限がありません。");
    const customerId = a.rec.customerId || undefined;
    label = a.rec.number;
    db.commLogs.push({
      id: newId("cl"),
      customerId,
      storeId: a.rec.storeId,
      channel,
      direction,
      subject: body.split("\n")[0].slice(0, 40),
      body,
      at,
      userId: user.id,
      relatedType: a.type,
      relatedId: a.rec.id,
      contactName,
    });
    const customer = customerId ? db.customers.find((c) => c.id === customerId) : undefined;
    if (customer) customer.updatedAt = nowIso();
    addAudit(db, {
      userId: user.id,
      action: "create",
      entity: "comm",
      entityId: a.rec.id,
      entityLabel: `${a.rec.number}${customer ? ` ${customer.name}` : ""}`,
      summary: `案件のやりとりを記録 (${at.slice(0, 10)} ${CHANNEL_LABEL[channel]} / ${body.slice(0, 40)})`,
      storeId: a.rec.storeId,
    });
  });
  revalidatePath(caseHref(recordId));
  redirect(withMsg(back, `${label}: やりとりを記録しました。`));
}

/** やりとりの記録を消す (書いた本人・その店舗の店長・管理者。メール・LINE の送信の記録とシステムが残した記録は消さない) */
export async function deleteCaseCommLog(logId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/cases");
  await mutate((db) => {
    const log = db.commLogs.find((c) => c.id === logId);
    if (!log) fail(back, "やりとりの記録が見つかりません (すでに削除された可能性があります)。");
    if (!isHandWrittenComm(log)) fail(back, "送信の記録 (メール・LINE など) は削除できません。");
    if (!canDeleteCommLog(user, log)) fail(back, "この記録を削除できるのは、書いた本人・その店舗の店長・管理者です。");
    db.commLogs = db.commLogs.filter((c) => c.id !== logId);
    addAudit(db, {
      userId: user.id,
      action: "delete",
      entity: "comm",
      entityId: log.relatedId ?? log.customerId ?? log.id,
      entityLabel: log.subject,
      summary: `やりとりの記録を削除 (${log.at.slice(0, 10)} ${CHANNEL_LABEL[log.channel] ?? log.channel} / ${log.body.slice(0, 40)})`,
      storeId: log.storeId,
      changes: [{ field: "deletedRecord", before: { at: log.at, channel: log.channel, direction: log.direction, body: log.body, contactName: log.contactName ?? null, userId: log.userId }, after: null }],
    });
  });
  revalidatePath(back.split(/[?#]/)[0]);
  redirect(withMsg(back, "やりとりの記録を削除しました (変更履歴に残っています)。"));
}
