"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, diffChanges, mutate, nowIso } from "@/lib/db/store";
import { CATEGORY_LABEL } from "@/lib/constants";
import { addChangeNotice, caseTarget, noticeLines } from "@/lib/change-notices";
import { caseChainOf } from "@/lib/case-store";
import { completedCaseLock, completedLockMessage, inquiryAccessInfo } from "@/lib/case-access";
import { addressForSave, placeForSave } from "@/lib/address-save";
import { caseSiteEvents, refreshSiteEvents } from "@/lib/maps/store";
import { followTitle } from "@/lib/doc-title-sync";
import { syncHandoverMemo } from "@/lib/db/schedule";
import { titleFromItems } from "@/lib/doc-title";
import { newId } from "@/lib/db/store";
import { assertCaseStore, choice, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 問い合わせ・案件の内容の編集 (お客様のご要望 2026-12-01「■1 登録後も内容を編集できるように (チャットからの案件確認画面でも)」)
 * ------------------------------------------------------------
 * 手書きのメモの読み違いを登録のあとに直す。問い合わせの画面・案件の画面・依頼 (メンション) の画面 (/messages/<ID>) の
 * 「内容を編集」(components/features/CaseContentEditor.tsx) から。直した内容は変更履歴に残し、担当店舗・本部・管理者に変更のお知らせ。
 * 権限は問い合わせ・受注の変更と同じ (担当店舗の社員・店長・本部・管理者)。入金完了の案件は管理者だけ
 */

/** 問い合わせの内容 (要件・詳細・種別・施工現場・お客様が未登録のときのお名前・電話・住所) */
export async function saveInquiryContent(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "id");
  const back = safeReturn(str(formData, "returnTo"), `/inquiries/${id}`);
  const summary = str(formData, "summary").slice(0, 100);
  if (!summary) fail(back, "要件 (要約) を入力してください。");
  let changed = 0;
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq || inq.deleted) fail(back, "問い合わせが見つかりません (削除済みの問い合わせは直せません)。");
    assertCaseStore(user, inq.storeId, back);
    if (inquiryAccessInfo(db, user, inq).access !== "edit") fail(back, "この問い合わせを変更する権限がありません。");
    const order = caseChainOf(db, inq.id)?.order;
    const lock = order ? completedCaseLock(db, user, order) : undefined;
    if (lock?.locked) fail(back, completedLockMessage(lock.reason));
    const before = { ...inq, intake: inq.intake ? { ...inq.intake } : undefined };
    const siteEvents = caseSiteEvents(db, [inq.id]);
    inq.summary = summary;
    inq.detail = str(formData, "detail").slice(0, 8000);
    inq.category = choice(formData, "category", CATEGORY_LABEL, inq.category);
    if (formData.has("siteAddress")) {
      const typed = str(formData, "siteAddress");
      if (typed !== (inq.siteAddress ?? "")) inq.siteAddress = placeForSave(db, typed, { storeId: inq.storeId }) || undefined;
      if (before.siteAddress !== inq.siteAddress) refreshSiteEvents(db, user, siteEvents);
    }
    // お客様が未登録の問い合わせ: 聞いたお名前・電話・住所 (顧客に登録するときに使う)
    if (!inq.customerId) {
      if (formData.has("contactName")) inq.contactName = str(formData, "contactName").slice(0, 60) || inq.contactName;
      if (formData.has("contactPhone")) inq.contactPhone = str(formData, "contactPhone").slice(0, 40) || undefined;
      if (formData.has("contactAddress")) {
        const typed = str(formData, "contactAddress").slice(0, 200);
        if (typed !== (inq.intake?.address ?? "")) inq.intake = { ...(inq.intake ?? {}), address: addressForSave(db, typed, { storeId: inq.storeId }) || undefined };
      }
    }
    const changes = diffChanges(before, inq, ["summary", "detail", "category", "siteAddress", "contactName", "contactPhone"]);
    if ((before.intake?.address ?? "") !== (inq.intake?.address ?? "")) changes.push({ field: "address", before: before.intake?.address, after: inq.intake?.address });
    changed = changes.length;
    if (!changed) return;
    inq.updatedAt = nowIso();
    const noticeFields = changes.filter((c) => ["summary", "detail", "category", "siteAddress"].includes(c.field));
    if (noticeFields.length) addChangeNotice(db, user.id, caseTarget(db, inq.id), "問い合わせの内容の変更", noticeLines(db, "inquiry", noticeFields));
    addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: id, entityLabel: inq.number, summary: "問い合わせの内容を編集", storeId: inq.storeId, changes });
  });
  revalidatePath(`/inquiries/${id}`);
  revalidatePath("/inquiries");
  revalidatePath("/schedule");
  redirect(withMsg(back, changed ? "問い合わせの内容を直しました。" : "変更はありませんでした。"));
}

/** 受注の内容 (件名・施工内容)。受注の画面の「案件情報」と同じ決まり (同じ件名の請求書もそろえる・予定のメモにも反映) */
export async function saveOrderContent(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "id");
  const back = safeReturn(str(formData, "returnTo"), `/orders/${id}`);
  let changed = 0;
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o || o.deleted) fail(back, "受注が見つかりません。");
    assertCaseStore(user, o.storeId, back);
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(back, completedLockMessage(lock.reason));
    const before = { ...o };
    o.title = (str(formData, "title") || titleFromItems(db.quotes.find((q) => q.id === o.quoteId)?.items) || o.title).slice(0, 120);
    o.workDetails = str(formData, "workDetails").slice(0, 2000) || undefined;
    const changes = diffChanges(before, o, ["title", "workDetails"]);
    changed = changes.length;
    if (!changed) return;
    o.updatedAt = nowIso();
    if (before.title !== o.title) followTitle(db, { orderId: o.id }, before.title, o.title, o.updatedAt);
    if (changes.some((c) => c.field === "workDetails")) {
      syncHandoverMemo(db, o);
      o.progressNotes.push({ id: newId("pn"), at: o.updatedAt, userId: user.id, kind: "change", body: `施工内容を変更: ${o.workDetails ?? "(なし)"}` });
      addChangeNotice(db, user.id, caseTarget(db, o.id), "施工内容の変更", [{ label: "施工内容", before: before.workDetails || "(なし)", after: o.workDetails || "(なし)" }]);
    }
    addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: id, entityLabel: o.number, summary: "案件の内容 (件名・施工内容) を編集", storeId: o.storeId, changes });
  });
  revalidatePath(`/orders/${id}`);
  revalidatePath("/orders");
  revalidatePath("/schedule");
  redirect(withMsg(back, changed ? "案件の内容を直しました。予定表・関連する画面にも反映されます。" : "変更はありませんでした。"));
}
