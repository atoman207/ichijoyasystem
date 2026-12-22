"use server";

import { redirect } from "next/navigation";
import { isAdoptedVisit } from "@/lib/visit-adopt";
import { revalidatePath } from "next/cache";
import { getDb, mutate } from "@/lib/db/store";
import { handoverDatesEditable, salesSettledOrder } from "@/lib/db/schedule";
import { caseSiteEvents, propagateOrderSite, refreshSiteEvents } from "@/lib/maps/store";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { AUTO_APPROVAL_NOTE } from "@/lib/approval-decide";
import { cleanHandovers } from "@/lib/handover";
import { planConflicts, savePlan } from "@/lib/handover-save";
import { assertCaseStore, fail, requireActionUser, str, withMsg } from "./guards";
import { scheduleCheckLink } from "@/lib/msg-link";
import { placeTextOrEmpty } from "@/lib/maps/address";

/**
 * 受注の画面の「引取・納品の日程」(品目ごとの引取日・納品日。src/lib/handover.ts)
 * - はじめて入れる日程はすぐに予定表へ反映、登録済みの日程の変更は承認の申請 (店長。店長の申請は管理者。管理者は承認を省略)
 * - 担当 (施工担当) と現場住所もここで変える (担当は承認なし)
 */
const md = (d?: string) => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : "未設定");

export async function saveOrderHandovers(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/orders/${id}`;
  let raw: unknown;
  try {
    raw = JSON.parse(str(formData, "handovers") || "[]");
  } catch {
    fail(back, "日程の形式が正しくありません。もう一度入力してください。");
  }
  const parsed = cleanHandovers(raw);
  if (parsed.error) fail(back, parsed.error);
  const workerIds = [...new Set(formData.getAll("workerIds").map(String).filter(Boolean))];
  const reason = str(formData, "reason").slice(0, 300);
  const siteAddress = placeTextOrEmpty(str(formData, "siteAddress"));

  const db0 = getDb();
  const o0 = db0.orders.find((x) => x.id === id);
  if (!o0) fail("/orders", "受注が見つかりません。");
  // 店長はほかの店舗の受注の日程も変更できる (permissions.ts の canEditCaseStore。変更の申請の承認は管理者)
  assertCaseStore(user, o0.storeId, back);
  // 売上確定・請求書の発行・入金のあとも、日程は全社員が変えられる (お客様のご要望 2026-12-17 夜「■4」。入金完了・全処理完了の案件の管理者だけの制限も日程には掛けない)
  if (!handoverDatesEditable(o0)) fail(back, "キャンセルした案件の日程は変更できません。");
  const validWorkers = workerIds.filter((w) => db0.users.some((u) => u.id === w));
  const hits = planConflicts(db0, o0, parsed.rows, validWorkers);
  if (hits.length && str(formData, "allowOverlap") !== "1") {
    fail(back, `担当者の予定が重複しています: ${hits.slice(0, 3).join("、")}${hits.length > 3 ? ` ほか ${hits.length - 3} 件` : ""}。日程・担当を見直すか「重複を承知で保存する」にチェックしてください。`);
  }

  let result: ReturnType<typeof savePlan> | undefined;
  let siteChanged = false;
  let switched: string[] = [];
  await mutate((db) => {
    const o = db.orders.find((x) => x.id === id);
    if (!o) fail("/orders", "受注が見つかりません。");
    if (siteAddress && siteAddress !== o.siteAddress) {
      const before = o.siteAddress;
      // 見積・問い合わせの予定のうち案件の場所に合わせているもの (受注の予定は propagateOrderSite・syncOrderEvent が直す)
      const siteEvents = caseSiteEvents(db, [o.quoteId, db.quotes.find((q) => q.id === o.quoteId)?.inquiryId]);
      o.siteAddress = siteAddress.slice(0, 200);
      propagateOrderSite(db, user, o, before);
      refreshSiteEvents(db, user, siteEvents);
      siteChanged = true;
    }
    const adoptedBefore = new Set(db.schedule.filter((e) => e.orderId === o.id && isAdoptedVisit(e)).map((e) => e.id));
    result = savePlan(db, user, o, parsed.rows, { back, reason, workerIds: validWorkers, via: "order", duplicateOk: str(formData, "duplicateDeliveryOk") === "1" });
    switched = db.schedule.filter((e) => e.orderId === o.id && isAdoptedVisit(e) && !adoptedBefore.has(e.id)).map((e) => `${Number(e.date.slice(5, 7))}/${Number(e.date.slice(8, 10))}`);
  });
  const r = result!;
  if (r.approval && !r.auto) await notifyNewApprovals([r.approval.id], user.id);
  revalidatePath(back);
  revalidatePath("/schedule");
  revalidatePath("/approvals");
  const who = r.approval?.requiredRole === "admin" ? "管理者" : "店長";
  const msg = [
    r.registered.length ? "引取・納品の日程を保存し、予定表に反映しました。" : r.applied || siteChanged ? "保存しました。" : "",
    r.approval ? (r.auto ? `${AUTO_APPROVAL_NOTE}し、日程の変更を予定表に反映しました。` : `日程の変更を${who}へ申請しました。承認されると予定表に反映されます (それまでは前の日程のままです)。`) : "",
    switched.length ? `${switched.join("・")} の訪問 (見積・現調) の予定を「現見」に切り替えました (同じ日の作業のため、新しい予定は足していません)。` : "",
    ...r.followUps,
    (r.registered.length || r.applied) && salesSettledOrder(o0) ? `売上確定・請求書の発行が済んだ案件のため、売上日 (${md(o0.salesDate)}) と請求書の内容は変わりません。売上日を変えるときは「売上確定・請求書発行」の画面で直してください。` : "",
  ]
    .filter(Boolean)
    .join("");
  // 保存した日程の週の予定表 (施工店舗・引き取りの日を基準。お客様のご要望 2026-11-26「■8」)
  const link = r.registered.length || r.applied ? scheduleCheckLink(parsed.rows.flatMap((h) => [{ date: h.pickupDate, pickup: true }, { date: h.deliveryDate }]), getDb().orders.find((x) => x.id === id)?.storeId) : undefined;
  redirect(withMsg(back, msg || "変更はありませんでした。", link));
}
