"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, nowIso } from "@/lib/db/store";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { postingFromForm, postingLabel, postingNeeded } from "@/lib/sales-ready";
import { applyPosting, staffIdsForOrder } from "@/lib/order-staff-save";
import { assertCaseStore, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { caseChainOf } from "@/lib/case-store";
import { aggregatePosting, postingStageTarget, type PostingStageKey } from "@/lib/posting-stages";
import type { CasePostingStages, Inquiry, Order, Quote } from "@/lib/db/types";

/**
 * ポスティングの枚数だけを保存する (お客様のご要望 2026-12-01「■2 ポスティング枚数の入力動線」)。
 * 実際に配った現場の担当者が、予定表の小さな画面 (この案件で) と案件の画面から入れる。保存先は受注の posting
 * (売上確定・請求書発行の画面の ④ ポスティング・受注の画面にそのまま出る = 二重に入れない)。
 * 売上登録の前に必要なこと (src/lib/sales-ready.ts) は変えない: 事前に入れていなければ売上登録のときに入れる。
 * 権限は案件の記録を変えられる人 (canEditCaseStore = 有効な社員)。入金完了などで管理者だけが変えられる案件・キャンセルの受注・法人の案件は断る
 */
export async function saveOrderPosting(orderId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `/orders/${orderId}#work-staff`);
  let label = "";
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === orderId);
    if (!o) fail(ret, "受注が見つかりません。");
    assertCaseStore(user, o.storeId, ret);
    if (o.status === "cancelled") fail(ret, "キャンセルした受注のポスティングは入力できません。");
    if (o.deleted) fail(ret, "削除した案件のポスティングは入力できません。");
    const lock = completedCaseLock(db, user, o);
    if (lock.locked) fail(ret, completedLockMessage(lock.reason));
    if (!postingNeeded(db, o)) fail(ret, "法人のお客様の案件はポスティングを入力しません。");
    const active = staffIdsForOrder(db, o);
    const pr = postingFromForm(formData, active, user.id, nowIso());
    if (pr.error) fail(ret, pr.error);
    if (!pr.posting) fail(ret, "ポスティングの枚数を入力するか「配れてない」を選んでください。");
    const strip = (p?: typeof o.posting) => (p ? JSON.stringify({ ...p, updatedAt: "", updatedBy: "" }) : "");
    const stage = (str(formData, "stage") || "delivery") as PostingStageKey;
    const prevStage = o.postingStages?.[stage] ?? (stage === "delivery" ? o.posting : undefined);
    if (strip(prevStage) === strip(pr.posting)) fail(ret, "変更はありませんでした。");
    const stages = { ...(o.postingStages ?? (!o.postingStages && o.posting && stage !== "delivery" ? { delivery: o.posting } : {})), ...(stage === "quote" || stage === "pickup" || stage === "delivery" ? { [stage]: pr.posting } : {}) };
    o.postingStages = stages;
    const agg = aggregatePosting(stages, pr.posting) ?? pr.posting;
    applyPosting(db, user, o, agg, `(${str(formData, "via") === "schedule" ? "予定表" : "案件の画面"}から)`);
    label = postingLabel(o.posting, (id) => db.users.find((u) => u.id === id)?.name ?? "-");
  });
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/cases");
  revalidatePath("/schedule");
  revalidatePath("/work-reports");
  redirect(withMsg(ret, `ポスティングを保存しました: ${label}。売上確定・請求書発行の画面にこの内容が入ります。`));
}

const STAGES: PostingStageKey[] = ["quote", "pickup", "delivery"];

/** 見積時・引取時・納品時のポスティング (受注の前でも。お客様のご要望 2026-12-22「■4」) */
export async function saveCasePosting(formData: FormData) {
  const user = await requireActionUser();
  const recordId = str(formData, "recordId");
  const ret = safeReturn(str(formData, "returnTo"), recordId ? `/cases/${recordId}` : "/schedule");
  const stageRaw = str(formData, "stage");
  const stage = STAGES.includes(stageRaw as PostingStageKey) ? (stageRaw as PostingStageKey) : undefined;
  if (!recordId || !stage) fail(ret, "ポスティングの登録先が分かりません。画面を開き直してください。");
  let label = "";
  await mutate((db) => {
    const chain = caseChainOf(db, recordId);
    const target = chain ? postingStageTarget(chain) : undefined;
    if (!target) fail(ret, "案件が見つかりません。");
    const rec = target.record as Order | Quote | Inquiry;
    assertCaseStore(user, rec.storeId, ret);
    if ("deleted" in rec && rec.deleted) fail(ret, "削除した案件のポスティングは入力できません。");
    if (target.type === "order") {
      const o = rec as Order;
      if (o.status === "cancelled") fail(ret, "キャンセルした受注のポスティングは入力できません。");
      if (!postingNeeded(db, o)) fail(ret, "法人のお客様の案件はポスティングを入力しません。");
      const lock = completedCaseLock(db, user, o);
      if (lock.locked) fail(ret, completedLockMessage(lock.reason));
    } else {
      const customerId = (rec as Quote | Inquiry).customerId;
      if (customerId && db.customers.find((c) => c.id === customerId)?.type === "corporate") fail(ret, "法人のお客様の案件はポスティングを入力しません。");
    }
    const active = new Set(db.users.filter((u) => u.active).map((u) => u.id));
    const pr = postingFromForm(formData, active, user.id, nowIso());
    if (pr.error) fail(ret, pr.error);
    if (!pr.posting) fail(ret, "ポスティングの枚数を入力するか「配れてない」を選んでください。");
    const stages: CasePostingStages = { ...(rec.postingStages ?? (target.type === "order" && (rec as Order).posting && stage !== "delivery" ? { delivery: (rec as Order).posting } : {})), [stage]: pr.posting };
    rec.postingStages = stages;
    rec.updatedAt = nowIso();
    if (target.type === "order") {
      const o = rec as Order;
      const agg = aggregatePosting(stages, o.posting);
      if (agg) applyPosting(db, user, o, agg, `(${str(formData, "via") === "schedule" ? "予定表" : "案件の画面"}・${stage === "quote" ? "見積時" : stage === "pickup" ? "引取時" : "納品時"})`);
    } else {
      addAudit(db, { userId: user.id, action: "update", entity: target.type, entityId: rec.id, entityLabel: rec.number, summary: `ポスティングを登録 (${stage === "quote" ? "見積時" : stage === "pickup" ? "引取時" : "納品時"}): ${postingLabel(pr.posting, (id) => db.users.find((u) => u.id === id)?.name ?? "-")}`, storeId: rec.storeId });
    }
    label = postingLabel(pr.posting, (id) => db.users.find((u) => u.id === id)?.name ?? "-");
  });
  revalidatePath("/cases");
  revalidatePath("/schedule");
  revalidatePath("/work-reports");
  redirect(withMsg(ret, `ポスティングを保存しました (${stage === "quote" ? "見積時" : stage === "pickup" ? "引取時" : "納品時"}): ${label}。`));
}
