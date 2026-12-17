"use server";

import { createHash } from "node:crypto";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { buildCaseMap, caseHref } from "@/lib/case-group";
import { caseCommAnchor } from "@/lib/case-comms";
import { mailAccess } from "@/lib/inbound/mail-access";
import { loadMailMessage } from "@/lib/inbound/mail-view";
import { MAX_ATTACHMENT_BYTES, detectType, discardStored, resolveParent, storeFile } from "@/lib/attachments";
import type { Attachment } from "@/lib/db/types";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 届いたメールを案件に登録する (お客様のご要望 2026-12-17「■6」)。
 * メールの本文は案件のやりとり (メール・受信) に、添付ファイルは案件の資料 (種類「資料」) に入れる。
 * 付ける先は案件の画面の「やりとり」と同じ (進行中の受注 → 受注になっていない最新の見積 → … = case-comms.ts の caseCommAnchor)。
 * 同じメールを同じ記録に 2 回登録しない (やりとりの ID はメールと記録から決める・同じ名前と大きさの資料は足さない)
 */
export async function registerMailToCase(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "id");
  const self = `/notices/inbound/mail/${encodeURIComponent(id)}`;
  const back = safeReturn(str(formData, "returnTo"), self);
  const caseIn = str(formData, "caseId").trim();
  if (!caseIn) fail(back, "登録する案件を選んでください。");
  const db = getDb();
  const acc = mailAccess(db, user, id);
  if (!acc) fail(back, "このメールは表示できません (表示の期間が過ぎたか、見る権限がありません)。");
  const map = buildCaseMap(db);
  const num = caseIn.toUpperCase();
  const byNumber = [...db.orders, ...db.quotes, ...db.inquiries].find((r) => !r.deleted && r.number?.toUpperCase() === num);
  const caseId = map.caseOf(caseIn) ?? map.caseOf(byNumber?.id);
  if (!caseId) fail(back, `案件「${caseIn}」が見つかりません (受注・見積・問い合わせの番号を入れてください)。`);
  const anchor = caseCommAnchor(db, caseId);
  if (!anchor) fail(back, "案件が見つかりません。");
  if (!canEditCaseStore(user, anchor.rec.storeId)) fail(back, "この案件に登録する権限がありません。");
  const parent = resolveParent(db, anchor.type, anchor.rec.id);
  if (!parent) fail(back, "案件が見つかりません。");

  const got = await loadMailMessage(id, { fromAddress: acc.fromAddress, at: acc.at });
  if (!got.ok) fail(back, got.error);
  const mail = got.mail;
  const subject = (mail.subject || acc.subject || "(件名なし)").slice(0, 120);

  // 添付ファイル (登録できる種類・4 MB まで。同じ名前と大きさの資料がもうあれば足さない)
  const existing = db.attachments.filter((a) => a.parentType === parent.type && a.parentId === parent.id);
  const stored: Attachment[] = [];
  const skipped: string[] = [];
  for (const f of mail.files) {
    if (existing.some((a) => a.fileName === f.name.slice(0, 200) && a.size === f.bytes.length)) continue;
    if (!detectType(f.name, f.type)) {
      skipped.push(`${f.name} (登録できない種類)`);
      continue;
    }
    if (f.bytes.length > MAX_ATTACHMENT_BYTES) {
      skipped.push(`${f.name} (4 MB より大きい)`);
      continue;
    }
    try {
      stored.push(await storeFile({ user, parent, file: { name: f.name, type: f.type, bytes: f.bytes }, category: "doc", caption: `メール「${subject.slice(0, 60)}」の添付` }));
    } catch (err) {
      skipped.push(`${f.name} (${(err as Error).message.slice(0, 60)})`);
    }
  }

  const logId = `cl_mail_${createHash("sha256").update(`${id}|${anchor.rec.id}`).digest("hex").slice(0, 16)}`;
  let logged = false;
  let label = "";
  try {
    await mutate((d) => {
      const a = caseCommAnchor(d, caseId);
      if (!a || a.rec.id !== anchor.rec.id) fail(back, "案件が変わりました。もう一度選んでください。");
      label = a.rec.number;
      const customerId = a.rec.customerId || undefined;
      if (!d.commLogs.some((c) => c.id === logId)) {
        const body = [
          `件名: ${subject}`,
          `差出人: ${mail.fromName ? `${mail.fromName} <${mail.fromAddress ?? ""}>` : (mail.fromAddress ?? acc.from)}`,
          mail.files.length ? `添付: ${mail.files.map((f) => f.name).join("、")}` : "",
          "",
          (mail.text || "").slice(0, 6000),
        ]
          .filter((x, i) => x !== "" || i === 3)
          .join("\n");
        d.commLogs.push({
          id: logId,
          customerId,
          storeId: a.rec.storeId,
          channel: "email",
          direction: "inbound",
          subject: subject.slice(0, 40),
          body,
          at: Number.isNaN(Date.parse(acc.at)) ? nowIso() : new Date(acc.at).toISOString(),
          userId: user.id,
          relatedType: a.type,
          relatedId: a.rec.id,
          contactName: (mail.fromName || acc.from || "").slice(0, 60) || undefined,
        });
        logged = true;
      }
      d.attachments.push(...stored);
      const customer = customerId ? d.customers.find((c) => c.id === customerId) : undefined;
      if (customer) customer.updatedAt = nowIso();
      addAudit(d, {
        userId: user.id,
        action: "create",
        entity: "comm",
        entityId: a.rec.id,
        entityLabel: `${a.rec.number}${customer ? ` ${customer.name}` : ""}`,
        summary: `届いたメールを案件に登録 (「${subject.slice(0, 40)}」${stored.length ? ` · 添付 ${stored.length} 件` : ""})`,
        storeId: a.rec.storeId,
      });
    });
  } catch (err) {
    for (const a of stored) await discardStored(a).catch(() => undefined);
    throw err;
  }
  revalidatePath(caseHref(caseId));
  const parts = [
    logged ? "メールの本文を案件のやりとりに記録しました" : "メールの本文は登録済みです",
    stored.length ? `添付ファイル ${stored.length} 件を案件の資料に登録しました` : "",
    skipped.length ? `登録しなかったファイル: ${skipped.join("、")}` : "",
  ].filter(Boolean);
  redirect(withMsg(back, `${label}: ${parts.join("。")}。`, { href: caseHref(caseId), label: "案件を開く" }));
}
