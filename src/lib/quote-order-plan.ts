import "server-only";
import type { Database, HandoverItem, OrderHandover, Quote, ScheduleEvent, User } from "@/lib/db/types";
import type { PlanEvent, QuoteOrderPlan } from "@/components/schedule/quick-types";
import { skipsApproval } from "@/lib/auth/permissions";
import { HANDOVER_ITEM, HANDOVER_WORK_KEY, cleanHandovers, isInstall, parseScheduleText, suggestHandovers, toFormRows } from "@/lib/handover";
import { quoteHandoverLines } from "@/lib/handover-save";
import { formStores, formUsers } from "@/components/schedule/form-data";
import { SCHEDULE_KIND } from "@/lib/constants";
import { addDays, toDateKey } from "@/lib/format";
import { caseScheduleEvents, itemsOnEvent } from "@/lib/db/handover-events";
import { VISIT_KINDS } from "@/lib/visit-adopt";
import { buildCaseMap } from "@/lib/case-group";
import type { WorkKey } from "@/lib/work-summary";
import { registeredSiteOf } from "@/lib/maps/case-site";

/**
 * 見積を受注にするときの日程の案 (予定表の小さな画面の「受注にする」と見積の画面の「受注登録」で共通)
 * ------------------------------------------------------------
 * お客様のご要望 2026-11-26「③ 受注登録時の日程設定」: 見積から受注へ進んだ同じ画面で、引き取り日と納品日をセットで登録する。
 * 日程の案は 手書きの見積書の「引取日時」「納品日時」 → 同じ案件の登録済みの引き取り・納品の予定 (引き継ぐ) → 訪問 (見積・現調・現見) の日。
 * どれもなければ「未定」(空) のまま。登録済みの予定は受注の予定として紐付ける (src/lib/handover-match.ts・src/lib/db/handover-events.ts。二重にしない)。
 * 引き継ぎは品目ごと (お客様のご要望 2026-12-03): 予定の件名・メモ・作業内容に品目 (畳・襖…) が書いてあればその品目の予定の日程。
 * 畳の表替えの「引取当日に納品」の初期値より、登録済みの納品の予定を優先する。受注のまだない案件は、過ぎた予定 (31 日以内) の日程も引き継ぐ
 * (作業の翌日に受注を登録すると、同じ予定がもう 1 件できていた)
 */

const timeText = (e: Pick<ScheduleEvent, "startTime" | "slot">) => e.startTime ?? (e.slot === "am" ? "午前" : e.slot === "pm" ? "午後" : "");
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

const timeOf = (e: ScheduleEvent) => e.startTime ?? (e.slot === "am" ? "09:00" : e.slot === "pm" ? "13:00" : "");
const planEvent = (x: { e: ScheduleEvent; m: PlanEvent | Omit<PlanEvent, "label" | "time"> }): PlanEvent => ({ ...x.m, label: SCHEDULE_KIND[x.e.kind].label, time: timeText(x.e) });

/** 予定の時間を日程の行に入れる (行に時間がなければ。引き取りより前の納品など、日程として成り立たないときは入れない) */
function inheritTime(r: OrderHandover, side: "pickup" | "delivery", e: ScheduleEvent): void {
  if (side === "pickup" ? r.pickupStart || r.pickupSlot : r.deliveryStart || r.deliverySlot) return;
  const start = e.startTime;
  const end = start ? e.endTime : undefined;
  const slot = start ? undefined : e.slot;
  if (!start && !slot) return;
  const next: OrderHandover = side === "pickup" ? { ...r, pickupStart: start, pickupEnd: end, pickupSlot: slot } : { ...r, deliveryStart: start, deliveryEnd: end, deliverySlot: slot };
  if (!cleanHandovers([next]).error) Object.assign(r, next);
}

/** 品目の行に合う予定: その品目が書いてある予定 → 品目の書いていない予定 → rest (なければ undefined) */
function eventForItem(item: HandoverItem, list: { e: ScheduleEvent; keys: Set<WorkKey> }[], rest?: { e: ScheduleEvent }): ScheduleEvent | undefined {
  const key = HANDOVER_WORK_KEY[item];
  if (!key) return (list[0] ?? rest)?.e;
  return (list.find((x) => x.keys.has(key)) ?? list.find((x) => !x.keys.size) ?? rest)?.e;
}

/**
 * 見積を受注にする画面の材料。受注にできない見積は { blocked } (理由)、受注にしない見積 (失注・受注済み) は undefined
 * @param opts.fallbackDate 予定表の小さな画面から開いたときの予定の日 (訪問の日。その場で作業するときの初期値)
 */
export function quoteOrderPlan(db: Database, user: User, q: Quote, opts: { fallbackDate?: string; workerIds?: string[]; inquiryId?: string } = {}): QuoteOrderPlan | { blocked: string } | undefined {
  if (q.orderId || ["rejected", "expired"].includes(q.status)) return undefined;
  if (q.pendingChange) return { blocked: "見積の変更が承認待ちです。承認・差戻しのあとに受注にできます。" };
  if (!["draft", "pending_approval", "approved", "sent"].includes(q.status)) return { blocked: "この状態の見積は受注にできません。" };
  const today = toDateKey(new Date());
  const onsite = q.status === "draft" || q.status === "pending_approval";
  const own = skipsApproval(user, "order");
  const customer = db.customers.find((c) => c.id === q.customerId);
  const inquiryId = q.inquiryId ?? opts.inquiryId;
  const found = caseScheduleEvents(db, { quoteId: q.id, orderId: q.orderId, inquiryId, customerId: q.customerId }, q.id).sort((a, b) => a.e.date.localeCompare(b.e.date) || timeOf(a.e).localeCompare(timeOf(b.e)));
  const visitsAll = found.filter((x) => VISIT_KINDS.includes(x.e.kind));
  const recent = addDays(today, -31);
  // 案件の引き取り・納品・施工の予定 (過ぎた予定は 31 日以内)
  const existing = found.filter((x) => !VISIT_KINDS.includes(x.e.kind) && x.e.date >= recent);
  // 日程を引き継ぐ予定: 案件にひも付いたもの。過ぎた予定は、まだ受注のない案件だけ (受注のある案件の追加の見積は、前の作業の予定かもしれない)
  const map = buildCaseMap(db);
  const ordered = (map.members(map.caseOf(q.id) ?? "")?.orders ?? []).some((o) => o.status !== "cancelled");
  const from = ordered ? today : recent;
  const inheritable = (kind: ScheduleEvent["kind"]) => existing.filter((x) => x.m.linked && x.e.kind === kind && x.e.date >= from).map((x) => ({ e: x.e, keys: new Set(itemsOnEvent(x.e)) }));
  // 引き取りは これからの予定 (早い順) → 過ぎた予定 (新しい順)
  const pickups = inheritable("pickup").sort((a, b) => Number(a.e.date < today) - Number(b.e.date < today) || (a.e.date < today ? b.e.date.localeCompare(a.e.date) : 0));
  const deliveries = inheritable("delivery");
  // これからの訪問。なければ (まだ受注のない案件は) 済んだ現見 = その場で作業した日 (31 日以内)
  const upcomingVisit = visitsAll.find((v) => v.e.date >= today)?.e ?? (ordered ? undefined : visitsAll.filter((v) => v.e.kind === "onsite_quote" && v.e.date >= recent).at(-1)?.e);
  const pickupEv = pickups[0]?.e;
  // 引取日の初期値: 登録済みの引き取りの予定 → 開いた予定の日 (訪問) → これからの訪問の日。なければ未定
  const fallback = pickupEv?.date ?? opts.fallbackDate ?? upcomingVisit?.date;
  let rows: OrderHandover[] = suggestHandovers({ lines: quoteHandoverLines(db, q.items), category: q.category, pickupText: q.siteInfo?.pickupAt, deliveryText: q.siteInfo?.deliveryAt, fallbackPickup: fallback, ref: today });
  // 畳・襖・障子・網戸のない見積 (リフォームなど) は施工日の行
  if (!rows.length) rows = [{ id: `hv_${Date.now().toString(36)}`, item: "reform", label: HANDOVER_ITEM.reform.label, ...(fallback ? { pickupDate: fallback } : {}) }];
  // 登録済みの予定の日程を品目ごとに引き継ぐ (手書きの見積書に日付が読めた側は手書きを優先。時間の空いているところだけ予定の時間を入れる)
  const pickupWritten = parseScheduleText(q.siteInfo?.pickupAt, today).some((c) => c.date);
  const deliveryWritten = parseScheduleText(q.siteInfo?.deliveryAt, today).some((c) => c.date || c.sameDay || c.nextDay);
  const inherited = new Set<string>();
  let deliveryEv: ScheduleEvent | undefined;
  for (const r of rows) {
    if (isInstall(r)) {
      const ev = existing.find((x) => x.m.linked && x.e.date >= from && (x.e.kind === "install" || x.e.kind === "reform"))?.e;
      if (ev && !pickupWritten && !pickupEv) {
        r.pickupDate = ev.date;
        if (ev.endDate && ev.endDate > ev.date) r.deliveryDate = ev.endDate;
      }
      if (ev && r.pickupDate === ev.date) {
        inheritTime(r, "pickup", ev);
        inherited.add(`施工 ${md(ev.date)}${timeText(ev) ? ` ${timeText(ev)}` : ""}`);
      }
      continue;
    }
    const p = eventForItem(r.item, pickups, pickups[0]);
    if (p && !pickupWritten && r.pickupDate !== p.date) {
      // 引取当日の納品の初期値は、引取日と一緒に動かす
      if (!deliveryWritten && r.deliveryDate && r.deliveryDate === r.pickupDate) r.deliveryDate = p.date;
      r.pickupDate = p.date;
    }
    if (p && r.pickupDate === p.date) {
      inheritTime(r, "pickup", p);
      inherited.add(`引取 ${md(p.date)}${timeText(p) ? ` ${timeText(p)}` : ""}`);
    }
    const list = deliveries.filter((x) => !r.pickupDate || x.e.date >= r.pickupDate);
    const d = eventForItem(r.item, list, r.deliveryDate ? undefined : list[0]);
    if (d && !r.deliveryDate) r.deliveryDate = d.date;
    else if (d && !deliveryWritten) r.deliveryDate = d.date;
    if (d && r.deliveryDate === d.date) {
      inheritTime(r, "delivery", d);
      deliveryEv ??= d;
      inherited.add(`納品 ${md(d.date)}${timeText(d) ? ` ${timeText(d)}` : ""}`);
    }
  }
  const sourceText = [q.siteInfo?.pickupAt && `引取: ${q.siteInfo.pickupAt}`, q.siteInfo?.deliveryAt && `納品: ${q.siteInfo.deliveryAt}`].filter(Boolean).join(" / ") || undefined;
  return {
    quoteId: q.id,
    quoteNumber: q.number,
    total: q.total,
    onsite,
    own,
    approvalNote: own
      ? "受注の登録は承認不要です。その場で受注 (契約) を確定します (登録の内容は変更履歴に残ります)。"
      : onsite
        ? "見積の承認と受注 (契約) の承認をあわせて申請します (受注を承認すると見積も承認済み)。承認の前でも日程は予定表に載ります。"
        : "受注 (契約) の承認を申請します。承認の前でも日程は予定表に載ります。",
    initial: toFormRows(rows),
    sourceText,
    inheritedText: inherited.size ? `登録済みの予定 (${[...inherited].join("・")})` : undefined,
    workerIds: opts.workerIds?.length ? opts.workerIds : (pickupEv?.assigneeIds ?? deliveryEv?.assigneeIds ?? upcomingVisit?.assigneeIds ?? []),
    // 現場住所 (見積 → 問い合わせ・案件)。登録がなければ顧客住所 (お客様のご要望 2026-12-01「■1」)
    siteAddress: q.siteAddress || registeredSiteOf(db, { quote: q, inquiry: db.inquiries.find((i) => i.id === q.inquiryId) }, customer?.address) || customer?.address || "",
    storeId: q.storeId,
    users: formUsers(db),
    stores: formStores(db),
    currentUserId: user.id,
    visits: visitsAll.map(planEvent),
    existing: existing.map(planEvent),
    today,
  };
}
