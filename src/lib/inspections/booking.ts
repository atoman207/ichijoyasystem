import type { Database, InspectionCall, ScheduleEvent, User } from "@/lib/db/types";
import { addAudit, newId } from "@/lib/db/store";
import { canRecordInspectionCall } from "@/lib/auth/permissions";
import { refreshCallState, jstDay, INSPECTION_RESULT } from "./model";

/**
 * 点検電話の行から点検の予定を入れる (予定の登録 = actions/schedule.ts の createScheduleEvent と同じ処理)
 * ------------------------------------------------------------
 * フォームの inspectionCall (点検電話の行の ID) があるときだけ使う。種類は点検・点検の電話をした人を入れる・繰り返しはしない。
 * 予定を登録したら同じ書き込みの中で行に予定を結び付け、結果を「点検につながった」にする
 */

export interface InspectionBookingCheck {
  call?: InspectionCall;
  error?: string;
}

/** フォームの点検電話の行を確かめる (見つからない・権限がない・種類が点検でない・予定がもうある) */
export function inspectionBookingOf(db: Pick<Database, "inspectionCalls" | "schedule" | "users">, user: User, fd: FormData): InspectionBookingCheck {
  const id = String(fd.get("inspectionCall") ?? "").trim();
  if (!id) return {};
  const call = (db.inspectionCalls ?? []).find((c) => c.id === id);
  if (!call) return { error: "点検電話の行が見つかりません。画面を読み込み直してください。" };
  if (!canRecordInspectionCall(user, call)) return { error: "この店舗の点検電話を記録する権限がありません。" };
  if (String(fd.get("kind") ?? "") !== "inspection") return { error: "点検の予定として登録してください。" };
  if (call.eventId && db.schedule.some((e) => e.id === call.eventId)) return { error: "このお客様の点検の予定はすでに入っています。日時を変えるときは予定表から直してください。" };
  const by = String(fd.get("inspectionBy") ?? "");
  if (!by || !db.users.some((u) => u.id === by && u.active)) return { error: "点検の電話をした人を選んでください。" };
  const cust = String(fd.get("customerId") ?? "");
  if ((call.customerId ?? "") !== cust) return { error: "お客様が点検電話の行と違います。画面を読み込み直してください。" };
  return { call };
}

/**
 * 登録した点検の予定を点検電話の行に結び付ける (mutate の中で呼ぶ)。
 * 電話の結果がまだ「点検につながった」でなければ、同じ日・同じ人の話せた電話を点検に直すか、点検の電話を 1 回足す
 */
export function linkInspectionBooking(db: Database, user: User, callId: string, ev: Pick<ScheduleEvent, "id" | "date" | "inspectionBy" | "title">, at: string): void {
  const call = db.inspectionCalls.find((c) => c.id === callId);
  if (!call) return;
  const before = { eventId: call.eventId ?? null, status: call.status, lastResult: call.lastResult ?? null };
  call.eventId = ev.id;
  call.visit = undefined;
  const by = ev.inspectionBy ?? user.id;
  let attemptNote = "";
  if (!call.attempts.some((a) => a.result === "inspection")) {
    const last = [...call.attempts].sort((a, b) => a.at.localeCompare(b.at)).pop();
    if (last && last.by === by && jstDay(last.at) === jstDay(at) && (last.result === "connected" || last.result === "none")) {
      attemptNote = `${INSPECTION_RESULT[last.result].label} → ${INSPECTION_RESULT.inspection.label}`;
      last.result = "inspection";
      last.recordedBy = user.id;
    } else {
      call.attempts.push({ id: newId("ia"), at, by, result: "inspection", note: "点検の予定を登録", ...(by !== user.id ? { recordedBy: user.id } : {}) });
      attemptNote = `${INSPECTION_RESULT.inspection.label} を記録`;
    }
  }
  if (call.status === "excluded") call.status = "done";
  refreshCallState(call);
  call.updatedBy = user.id;
  call.updatedAt = at;
  addAudit(db, {
    userId: user.id,
    action: "update",
    entity: "inspection_call",
    entityId: call.id,
    entityLabel: call.name,
    summary: `点検の予定を登録 (${ev.date.replaceAll("-", "/")}「${ev.title}」)${attemptNote ? ` / ${attemptNote}` : ""}`,
    storeId: call.storeId,
    changes: [
      { field: "eventId", before: before.eventId, after: ev.id },
      { field: "status", before: before.status, after: call.status },
      { field: "lastResult", before: before.lastResult, after: call.lastResult ?? null },
    ],
  });
}
