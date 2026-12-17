"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { CommLog } from "@/lib/db/types";
import { canLinkSupplierLine, canSeeAllStores, canUseSupplierTalk } from "@/lib/auth/permissions";
import { isEmail, isLineTarget } from "@/lib/notify/channels";
import { lineGroupName, lineGroups } from "@/lib/line-groups";
import { sendAndRecord } from "@/lib/notify/send";
import { issueLinkCode, revokeLinkCode } from "@/lib/supplier-talk";
import { fail, requireActionUser, str, withMsg } from "./guards";
import { supplierFormalName } from "@/lib/supplier-name";

/**
 * 発注のトーク (仕入先・協力業者とのやりとり。お客様のご要望 2026-12-09「■1」)
 * - 連携番号の発行・取り消し、LINE の登録を外す (店長・本部・管理者 = canLinkSupplierLine)
 * - 仕入先様へのメッセージ (LINE の 1 対 1・仕入先のグループ・メール。全社員 = canUseSupplierTalk)。送ったメッセージは発注のトークに残り、全社員が見られる
 */

const talkPath = (supplierId: string) => `/purchase-orders/talk/${supplierId}`;

/** 連携番号を発行する (仕入先様に公式アカウントへ送っていただく番号。14 日・1 回だけ) */
export async function issueSupplierLinkCode(supplierId: string) {
  const user = await requireActionUser();
  const back = talkPath(supplierId);
  if (!canLinkSupplierLine(user)) fail(back, "連携番号を発行できるのは店長・本部・管理者です。");
  const s0 = getDb().suppliers.find((s) => s.id === supplierId);
  if (!s0) fail("/purchase-orders/talk", "仕入先が見つかりません。");
  const code = await mutate((db) => {
    const c = issueLinkCode(db, supplierId, user.id);
    addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: supplierId, entityLabel: s0.name, summary: "LINE の連携番号を発行 (仕入先様が公式アカウントに送ると、その LINE をこの仕入先に登録します)", storeId: "hq" });
    return c;
  });
  revalidatePath(back);
  redirect(withMsg(`${back}#line-link`, `連携番号 ${code} を発行しました。仕入先様に、公式アカウントを友だち追加して番号だけを送っていただいてください`));
}

export async function revokeSupplierLinkCode(supplierId: string) {
  const user = await requireActionUser();
  const back = talkPath(supplierId);
  if (!canLinkSupplierLine(user)) fail(back, "連携番号を取り消せるのは店長・本部・管理者です。");
  const s0 = getDb().suppliers.find((s) => s.id === supplierId);
  if (!s0) fail("/purchase-orders/talk", "仕入先が見つかりません。");
  await mutate((db) => {
    if (revokeLinkCode(db, supplierId, user.id)) addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: supplierId, entityLabel: s0.name, summary: "LINE の連携番号を取り消し", storeId: "hq" });
  });
  revalidatePath(back);
  redirect(withMsg(`${back}#line-link`, "連携番号を取り消しました"));
}

/** 仕入先の LINE の登録を外す (別の方の LINE を登録した・担当の方が変わったとき) */
export async function unlinkSupplierLine(supplierId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = talkPath(supplierId);
  if (!canLinkSupplierLine(user)) fail(back, "LINE の登録を外せるのは店長・本部・管理者です。");
  if (formData.get("confirm") !== "on") fail(`${back}#line-link`, "確認のチェックを入れてから外してください。");
  await mutate((db) => {
    const s = db.suppliers.find((x) => x.id === supplierId);
    if (!s) fail("/purchase-orders/talk", "仕入先が見つかりません。");
    if (!s.lineId) fail(back, "LINE は登録されていません。");
    s.lineId = undefined;
    s.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: "仕入先の LINE の登録を外しました", storeId: "hq", changes: [{ field: "lineId", before: "登録あり", after: "" }] });
  });
  revalidatePath(back);
  redirect(withMsg(`${back}#line-link`, "LINE の登録を外しました"));
}

/**
 * 仕入先様にメッセージを送る (to = "line" (1 対 1) / "group:<グループ ID>" / "email" / "memo" (送らずに記録だけ = 電話で話した内容など))
 */
export async function sendSupplierTalk(supplierId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = talkPath(supplierId);
  if (!canUseSupplierTalk(user)) fail(back, "この画面は使えません。");
  const body = str(formData, "body").slice(0, 4000);
  if (!body) fail(back, "メッセージを入力してください。");
  const to = str(formData, "to");
  const db0 = getDb();
  const s = db0.suppliers.find((x) => x.id === supplierId);
  if (!s) fail("/purchase-orders/talk", "仕入先が見つかりません。");
  const po = str(formData, "po") ? db0.purchaseOrders.find((p) => p.id === str(formData, "po") && p.supplierId === supplierId) : undefined;
  const subject = (po ? `${po.number} について` : str(formData, "subject").slice(0, 80)) || body.split(/\r?\n/)[0].slice(0, 30);
  const storeId = canSeeAllStores(user) ? "hq" : user.storeId;
  let channel: CommLog["channel"] = "phone";
  let deliveryId: string | undefined;
  let label = "記録";
  if (to !== "memo") {
    let dest: { channel: "line" | "email"; to: string; label: string } | undefined;
    if (to === "line" && isLineTarget(s.lineId)) dest = { channel: "line", to: s.lineId, label: `${s.name} (LINE)` };
    else if (to.startsWith("group:")) {
      const g = lineGroups(db0).find((x) => x.id === to.slice(6) && x.status === "joined" && x.supplierId === supplierId);
      if (g && isLineTarget(g.id)) dest = { channel: "line", to: g.id, label: `LINE グループ「${lineGroupName(g)}」` };
    } else if (to === "email" && isEmail(s.email)) dest = { channel: "email", to: s.email, label: `${s.name} (メール)` };
    if (!dest) fail(back, "送り先を選んでください (LINE・メールの登録がない仕入先には送れません。電話で話した内容は「記録だけ残す」)。");
    const store = db0.stores.find((x) => x.id === user.storeId);
    const sign = `株式会社一畳屋 ${store?.kind === "hq" ? "" : (store?.name ?? "")} ${user.name}`.replace(/\s+/g, " ").trim();
    const text = dest.channel === "line" ? `${po ? `【${po.number}】\n` : ""}${body}\n\n${sign}` : `${supplierFormalName(s)} 御中\n\n${body}\n\n${sign}`;
    const [d] = await sendAndRecord([{ channel: dest.channel, to: dest.to, toLabel: dest.label, subject: dest.channel === "email" ? `${subject} (株式会社一畳屋)` : undefined, body: text, purpose: "message", relatedType: "supplier", relatedId: supplierId }], user.id);
    if (!d || d.status === "failed") fail(back, `送れませんでした: ${d?.error ?? "原因不明"}`);
    if (d.status === "skipped") fail(back, `${dest.channel === "line" ? "LINE" : "メール"}の送信の設定がないため送れませんでした。`);
    channel = dest.channel;
    deliveryId = d.id;
    label = dest.label;
  }
  await mutate((db) => {
    const log: CommLog = { id: newId("cl"), supplierId, storeId, channel, direction: "outbound", subject: po ? `${po.number} について` : subject, body, at: nowIso(), userId: user.id, relatedType: "supplier", relatedId: supplierId, deliveryId };
    db.commLogs.push(log);
    addAudit(db, { userId: user.id, action: to === "memo" ? "create" : "send", entity: "comm", entityId: log.id, entityLabel: s.name, summary: to === "memo" ? `仕入先とのやりとりを記録 (${s.name})` : `仕入先にメッセージを送信 (${label})`, storeId });
  });
  revalidatePath(back);
  redirect(withMsg(back, to === "memo" ? "記録しました" : `送信しました (${label})`));
}
