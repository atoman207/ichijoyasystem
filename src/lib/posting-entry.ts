import type { Database, Order, OrderPosting, User } from "@/lib/db/types";
import type { StaffChoiceGroup } from "@/lib/staff-choices";
import { staffChoiceGroups } from "@/lib/staff-choices";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { postingDecided, postingLabel, postingNeeded } from "@/lib/sales-ready";
import { deliveryStaffOf, workStaffOf } from "@/lib/work-staff";
import { toDateKey } from "@/lib/format";

/**
 * ポスティングの枚数を現場の担当者が入れる欄の材料 (お客様のご要望 2026-12-01「■2 ポスティング枚数の入力動線」)。
 * 予定表の小さな画面 (/api/schedule/events/[id] の caseWork.posting) と案件の画面 (OrderPostingCard) で共通。
 * 保存は src/lib/actions/posting.ts の saveOrderPosting (受注の posting = 売上確定・請求書発行の画面の ④ にそのまま入る)
 */
export interface PostingEntry {
  orderId: string;
  orderNumber: string;
  /** 段階ごとの保存 (見積時・引取時・納品時。お客様のご要望 2026-12-22「■4」) */
  recordType?: "order" | "quote" | "inquiry";
  recordId?: string;
  stage?: "quote" | "pickup" | "delivery";
  stageLabel?: string;
  pickup?: { done: boolean; label: string };
  /** 入力済み (枚数か「配れてない」) */
  done: boolean;
  /** 「田中 50枚 (計 50枚)」/「配れてない」/「未登録」 */
  label: string;
  /** 入れた人・日時 */
  by?: string;
  at?: string;
  area?: string;
  date?: string;
  /** 入れられる (案件の記録を変えられる人。入金完了などで管理者だけが変えられる案件は除く) */
  canEdit: boolean;
  /** 入れられない理由 */
  reason?: string;
  value?: OrderPosting;
  groups: StaffChoiceGroup[];
  defaultDate: string;
  defaultUserIds: string[];
}

/**
 * 受注のポスティングの欄 (個人のお客様の進行中・完了の受注だけ。法人・キャンセル・削除した受注は undefined)。
 * date = 配った日の初期値の元 (予定の日。今日より先なら今日)、preferIds = 配った人の初期値 (予定の担当者。なければ受注の引取・納品・施工の担当)
 */
export function postingEntryOf(db: Database, user: User, o: Order, opts: { date?: string; preferIds?: string[] } = {}): PostingEntry | undefined {
  if (o.status === "cancelled" || o.deleted || !postingNeeded(db, o)) return undefined;
  const name = (id: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  const today = toDateKey(new Date());
  const active = new Set(db.users.filter((u) => u.active).map((u) => u.id));
  const editable = canEditCaseStore(user, o.storeId);
  const lock = completedCaseLock(db, user, o);
  let defaults: string[] = [];
  if (!o.posting) {
    const prefer = (opts.preferIds ?? []).filter((id) => active.has(id));
    defaults = (prefer.length ? prefer : deliveryStaffOf(workStaffOf(db, o)).filter((id) => active.has(id))).slice(0, 3);
    if (!defaults.length && active.has(user.id)) defaults = [user.id];
  }
  const keep = [...defaults, ...(o.posting?.entries.map((e) => e.userId) ?? [])];
  return {
    orderId: o.id,
    orderNumber: o.number,
    done: postingDecided(o.posting),
    label: postingLabel(o.posting, name),
    by: o.posting ? name(o.posting.updatedBy) : undefined,
    at: o.posting?.updatedAt,
    area: o.posting?.area,
    date: o.posting?.date,
    canEdit: editable && !lock.locked,
    reason: !editable ? "この案件のポスティングは入力できません。" : lock.locked ? completedLockMessage(lock.reason) : undefined,
    value: o.posting,
    groups: staffChoiceGroups(db, o.storeId, keep),
    defaultDate: o.posting?.date ?? (opts.date && opts.date <= today ? opts.date : today),
    defaultUserIds: defaults,
  };
}
