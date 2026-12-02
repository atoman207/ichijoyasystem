import "server-only";
import type { Approval, Database, Order, User } from "@/lib/db/types";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import { isDateKey } from "@/lib/calendar";
import { closedReason } from "@/lib/mgmt/close";
import { fail } from "@/lib/actions/guards";

/**
 * 売上日 (売上計上日 = Order.salesDate) を売上確定のあとに直す
 * (お客様のご要望 2026-12-02「売上確定後についても、必要に応じて売上日を修正できるように」→ 2026-12-02 夜のご指示で承認なしに)。
 * 画面は「売上・請求書の修正」(/orders/<ID>/sales)。mutate の中で呼ぶ
 * ------------------------------------------------------------
 * お客様のご指示 (2026-12-02 夜):「管理者・店長・一般社員ともに承認不要とし、入金済みの案件も含め、その場で修正内容が反映されるように。
 * 修正時には、変更前・変更後の日付、変更者、変更日時を履歴に残すだけの仕組みで (通知なし)。月次確定済みの期間は現在の修正制限のまま」
 * - 承認の申請は作らず、その場で反映する (誰でも = この案件の売上確定ができる人。入金済み・全処理完了の案件も。呼び出し側は completedCaseLock を通さない)
 * - 残すのは変更履歴 (変更前・変更後の日付・変更した人・日時) と受注の経過メモだけ。変更のお知らせ・メンション・承認の通知は出さない
 * - 施工完了日が売上日と同じ日のままの受注は、施工完了日も一緒に動かす (別の日にしてある受注は売上日だけ)
 * - 月次確定した月 (変える前の月・変えたあとの月) は断る (これまでどおり)。請求書の発行日は変えない
 * - 売上の集計 (経営ダッシュボード・管理会計・会計データ・売掛・KPI・AI) はどれも salesDate を読むので、反映と同時に新しい日付で数える
 * 受注の画面の「契約内容の変更」は施工完了日だけを直す (承認の決まりは今までどおり)。売上日はこの画面で直す
 */

export type SalesDateResult = { state: "same" } | { state: "applied"; before?: string; after: string };

/** 承認待ちの契約内容の変更。施工完了日・売上日を含むあいだは売上日を直せない (承認のときに「申請のあとに変わっている」と断られないように) */
export function pendingOrderChange(db: Pick<Database, "approvals">, orderId: string): Approval | undefined {
  return db.approvals.find((a) => a.targetId === orderId && a.type === "order_change" && a.status === "pending");
}
export function pendingDateChange(db: Pick<Database, "approvals">, orderId: string): Approval | undefined {
  const a = pendingOrderChange(db, orderId);
  return a && (a.changes ?? []).some((c) => c.field === "completedAt" || c.field === "salesDate") ? a : undefined;
}

const ymd = (d?: string) => (d ? d.replaceAll("-", "/") : "未登録");

export function changeSalesDate(db: Database, user: User, o: Order, next: string, reason: string, back: string): SalesDateResult {
  if (!isDateKey(next)) fail(back, "売上日を正しく入れてください。");
  if (next === o.salesDate) return { state: "same" };
  if (pendingDateChange(db, o.id)) fail(back, "承認待ちの施工完了日の変更があります。承認・差戻しのあとに売上日を直してください。");
  for (const d of [o.salesDate, next]) {
    const closed = closedReason(db, d, "売上日の変更");
    if (closed) fail(back, closed);
  }
  const before = o.salesDate;
  const changes: { field: string; before: unknown; after: unknown }[] = [];
  if (!o.completedAt || o.completedAt === before) {
    changes.push({ field: "completedAt", before: o.completedAt ?? null, after: next });
    o.completedAt = next;
  }
  changes.push({ field: "salesDate", before: before ?? null, after: next });
  o.salesDate = next;
  const now = nowIso();
  o.updatedAt = now;
  const why = reason ? ` / 理由: ${reason}` : "";
  o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "change", body: `売上日を変更 (${ymd(before)} → ${ymd(next)}${why})` });
  addAudit(db, { userId: user.id, action: "update", entity: "order", entityId: o.id, entityLabel: o.number, summary: `売上日 (売上計上日) を変更 (${ymd(before)} → ${ymd(next)}${why}。売上・請求書の修正の画面)`, storeId: o.storeId, changes });
  return { state: "applied", before, after: next };
}

/** 結果の文 */
export function salesDateMessage(r: SalesDateResult): string {
  if (r.state === "same") return "";
  return `売上日を直しました (${ymd(r.before)} → ${ymd(r.after)})。売上の集計・月次の集計もこの日付で数えます。`;
}
