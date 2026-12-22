import type { CasePostingStages, Database, Inquiry, Order, OrderPosting, Quote, ScheduleKind, StoreId, User } from "@/lib/db/types";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { postingDecided, postingLabel, postingNeeded } from "@/lib/sales-ready";
import { staffChoiceGroups } from "@/lib/staff-choices";
import { deliveryStaffOf, workStaffOf } from "@/lib/work-staff";
import { toDateKey } from "@/lib/format";
import type { StaffChoiceGroup } from "@/lib/staff-choices";

/**
 * 見積時・引取時・納品時のポスティング (お客様のご要望 2026-12-22「■4」)。
 * 受注の前でも案件の記録に残し、受注があるときは Order.posting にまとめて売上確定・KPI・作業日報に使う
 */

export type PostingStageKey = "quote" | "pickup" | "delivery";

export const POSTING_STAGE_LABEL: Record<PostingStageKey, string> = { quote: "見積時", pickup: "引取時", delivery: "納品時" };

const QUOTE_KINDS: ScheduleKind[] = ["survey", "site_survey", "onsite_quote", "measure", "visit", "inspection"];

export function postingStageOfKind(kind: ScheduleKind | undefined): PostingStageKey | undefined {
  if (!kind) return undefined;
  if (kind === "pickup") return "pickup";
  if (kind === "delivery") return "delivery";
  if (QUOTE_KINDS.includes(kind)) return "quote";
  return undefined;
}

export function postingStagesOf(r: { postingStages?: CasePostingStages } | undefined): CasePostingStages {
  return r?.postingStages ?? {};
}

/** 段階の実績を 1 つの Order.posting にまとめる (枚数は段階の合計。どれかが配れてないで、配った枚数がなければ配れてない) */
export function aggregatePosting(stages: CasePostingStages, fallback?: OrderPosting): OrderPosting | undefined {
  const parts = [stages.quote, stages.pickup, stages.delivery].filter((p): p is OrderPosting => Boolean(p));
  if (!parts.length) return fallback;
  const counts = new Map<string, number>();
  let anyDone = false;
  let anyNone = false;
  let date: string | undefined;
  let area: string | undefined;
  let updatedAt = "";
  let updatedBy = "";
  for (const p of parts) {
    if (p.status === "none") anyNone = true;
    if (p.status === "done") {
      anyDone = true;
      for (const e of p.entries) counts.set(e.userId, (counts.get(e.userId) ?? 0) + e.count);
    }
    if (p.date && (!date || p.date > date)) date = p.date;
    if (p.area) area = p.area;
    if (p.updatedAt >= updatedAt) {
      updatedAt = p.updatedAt;
      updatedBy = p.updatedBy;
    }
  }
  const entries = [...counts.entries()].filter(([, n]) => n > 0).map(([userId, count]) => ({ userId, count }));
  if (anyDone && entries.length) return { status: "done", entries, date, area, updatedAt, updatedBy };
  if (anyNone) return { status: "none", entries: [], date, area, updatedAt, updatedBy };
  return fallback;
}

export interface StagePostingEntry {
  recordType: "order" | "quote" | "inquiry";
  recordId: string;
  orderId?: string;
  stage: PostingStageKey;
  stageLabel: string;
  done: boolean;
  label: string;
  by?: string;
  at?: string;
  area?: string;
  date?: string;
  canEdit: boolean;
  reason?: string;
  value?: OrderPosting;
  groups: StaffChoiceGroup[];
  defaultDate: string;
  defaultUserIds: string[];
  /** 納品の予定で出す、引取時のポスティング */
  pickup?: { done: boolean; label: string };
}

function customerTypeOk(db: Pick<Database, "customers">, customerId: string | undefined): boolean {
  if (!customerId) return true;
  return db.customers.find((c) => c.id === customerId)?.type !== "corporate";
}

export function stagePostingEntry(
  db: Database,
  user: User,
  opts: {
    order?: Order;
    quote?: Quote;
    inquiry?: Inquiry;
    kind?: ScheduleKind;
    date?: string;
    preferIds?: string[];
  },
): StagePostingEntry | undefined {
  const stage = postingStageOfKind(opts.kind) ?? (opts.order ? "delivery" : opts.quote ? "quote" : "quote");
  const head = opts.order ?? opts.quote ?? opts.inquiry;
  if (!head) return undefined;
  const customerId = opts.order?.customerId ?? opts.quote?.customerId ?? opts.inquiry?.customerId;
  if (!customerTypeOk(db, customerId)) return undefined;
  if (opts.order && (opts.order.status === "cancelled" || opts.order.deleted || !postingNeeded(db, opts.order))) return undefined;
  const stages = postingStagesOf(opts.order ?? opts.quote ?? opts.inquiry);
  const value = stages[stage] ?? (stage === "delivery" || !opts.kind ? opts.order?.posting : undefined);
  const name = (id: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  const today = toDateKey(new Date());
  const storeId: StoreId = head.storeId;
  const editable = canEditCaseStore(user, storeId);
  const lock = opts.order ? completedCaseLock(db, user, opts.order) : { locked: false as const };
  const active = new Set(db.users.filter((u) => u.active).map((u) => u.id));
  let defaults: string[] = [];
  if (!value) {
    const prefer = (opts.preferIds ?? []).filter((id) => active.has(id));
    defaults = (prefer.length ? prefer : opts.order ? deliveryStaffOf(workStaffOf(db, opts.order)).filter((id) => active.has(id)) : []).slice(0, 3);
    if (!defaults.length && active.has(user.id)) defaults = [user.id];
  }
  const keep = [...defaults, ...(value?.entries.map((e) => e.userId) ?? [])];
  const pickup = stages.pickup;
  return {
    recordType: opts.order ? "order" : opts.quote ? "quote" : "inquiry",
    recordId: head.id,
    orderId: opts.order?.id,
    stage,
    stageLabel: POSTING_STAGE_LABEL[stage],
    done: postingDecided(value),
    label: postingLabel(value, name),
    by: value ? name(value.updatedBy) : undefined,
    at: value?.updatedAt,
    area: value?.area,
    date: value?.date,
    canEdit: editable && !lock.locked,
    reason: !editable ? "この案件のポスティングは入力できません。" : lock.locked ? completedLockMessage(lock.reason) : undefined,
    value,
    groups: staffChoiceGroups(db, storeId, keep),
    defaultDate: value?.date ?? (opts.date && opts.date <= today ? opts.date : today),
    defaultUserIds: defaults,
    pickup: stage === "delivery" ? { done: postingDecided(pickup), label: pickup ? postingLabel(pickup, name) : "未登録" } : undefined,
  };
}

/** 段階の保存先 (受注があれば受注、なければ見積、なければ問い合わせ) */
export function postingStageTarget(chain: { order?: Order; quote?: Quote; inquiry?: Inquiry }): { type: "order" | "quote" | "inquiry"; record: Order | Quote | Inquiry } | undefined {
  if (chain.order && chain.order.status !== "cancelled" && !chain.order.deleted) return { type: "order", record: chain.order };
  if (chain.quote && !chain.quote.deleted) return { type: "quote", record: chain.quote };
  if (chain.inquiry && !chain.inquiry.deleted) return { type: "inquiry", record: chain.inquiry };
  return undefined;
}
