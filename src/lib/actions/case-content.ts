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
import { requestWho, syncInquiryRequests } from "@/lib/inquiry-request-sync";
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
  // 長さの上限は新しく入れた値だけに当てる (触っていない欄を保存のたびに切らない。手入力の問い合わせ・予定表からの新しい案件は 100 文字を超える要件がある)
  const summaryTyped = str(formData, "summary");
  if (!summaryTyped) fail(back, "要件 (要約) を入力してください。");
  let changed = 0;
  let requestsSynced = 0;
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq || inq.deleted) fail(back, "問い合わせが見つかりません (削除済みの問い合わせは直せません)。");
    assertCaseStore(user, inq.storeId, back);
    if (inquiryAccessInfo(db, user, inq).access !== "edit") fail(back, "この問い合わせを変更する権限がありません。");
    const order = caseChainOf(db, inq.id)?.order;
    const lock = order ? completedCaseLock(db, user, order) : undefined;
    if (lock?.locked) fail(back, completedLockMessage(lock.reason));
    const before = { ...inq, intake: inq.intake ? { ...inq.intake } : undefined };
    const beforeWho = requestWho(db, inq);
    const siteEvents = caseSiteEvents(db, [inq.id]);
    if (summaryTyped !== inq.summary) inq.summary = summaryTyped.slice(0, 200);
    const detailTyped = str(formData, "detail");
    if (detailTyped !== (inq.detail ?? "")) inq.detail = detailTyped.slice(0, 8000);
    inq.category = choice(formData, "category", CATEGORY_LABEL, inq.category);
    if (formData.has("siteAddress")) {
      const typed = str(formData, "siteAddress");
      // 見積・受注のある案件は受注・見積の施工場所が現場 (問い合わせの欄だけ直しても画面・地図・帳票は変わらない) → 「現場住所」で直す
      const chain = caseChainOf(db, inq.id);
      if ((chain?.quote || chain?.order) && typed !== (inq.siteAddress ?? "")) fail(back, "見積・受注のある案件の施工現場の住所は、画面の上の「現場住所を登録」「現場住所を変更」のボタンで直してください (見積・受注・予定表の場所もそろいます)。");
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
    // この問い合わせの依頼 (チャットの「要対応」・依頼の画面の件名と内容) も直した内容に (お客様のご要望 2026-12-07「■1」)
    requestsSynced = syncInquiryRequests(db, inq, { summary: before.summary, detail: before.detail, who: beforeWho }, user.id, inq.updatedAt);
    const noticeFields = changes.filter((c) => ["summary", "detail", "category", "siteAddress"].includes(c.field));
    if (noticeFields.length) addChangeNotice(db, user.id, caseTarget(db, inq.id), "問い合わせの内容の変更", noticeLines(db, "inquiry", noticeFields));
    addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: id, entityLabel: inq.number, summary: "問い合わせの内容を編集", storeId: inq.storeId, changes });
  });
  revalidatePath(`/inquiries/${id}`);
  revalidatePath("/inquiries");
  revalidatePath("/schedule");
  if (requestsSynced) revalidatePath("/messages");
  redirect(withMsg(back, changed ? `問い合わせの内容を直しました。${requestsSynced ? "チャット・依頼の画面の依頼の内容も直しました。" : ""}` : "変更はありませんでした。"));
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
    const titleTyped = str(formData, "title");
    if (titleTyped !== o.title) o.title = (titleTyped || titleFromItems(db.quotes.find((q) => q.id === o.quoteId)?.items) || o.title).slice(0, 120);
    const workTyped = str(formData, "workDetails");
    if (workTyped !== (o.workDetails ?? "")) o.workDetails = workTyped.slice(0, 8000) || undefined;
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
