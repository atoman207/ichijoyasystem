import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { CalendarPlus } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import type { ScheduleKind, StoreId } from "@/lib/db/types";
import { canAccessStore, canEditCaseStore, canManageCompanyEvents, canSeeAllStores } from "@/lib/auth/permissions";
import { createCaseResolver, type CaseRef } from "@/lib/db/schedule";
import { createScheduleEvent } from "@/lib/actions/schedule";
import { fromMinutes, isDateKey, normTime, toMinutes } from "@/lib/calendar";
import { toDateKey } from "@/lib/format";
import { SCHEDULE_KIND, SCHEDULE_KINDS } from "@/lib/constants";
import { Flash, PageHeader } from "@/components/ui";
import { EventForm } from "@/components/schedule/EventForm";
import { formCases, formCustomers, formStores, formUsers, toFormCase } from "@/components/schedule/form-data";
import { isSitePath } from "@/lib/site-path";
import { defaultEventAssignees } from "@/lib/schedule-default";
import { NearbyDays } from "@/components/schedule/NearbyDays";
import { CaseInquiryPhotos } from "@/components/attachments/CaseInquiryPhotos";

export const metadata: Metadata = { title: "予定を追加" };

type SP = Record<string, string | undefined>;

function safePath(p?: string): string | undefined {
  return isSitePath(p) ? p : undefined;
}

export default async function NewEventPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const today = toDateKey(new Date());
  const returnTo = safePath(sp.returnTo);

  // 案件の画面から: 案件 (受注 / 見積 / 問い合わせ) に紐づけて登録する
  const resolver = createCaseResolver(db);
  let fixed: CaseRef | undefined;
  if (sp.orderId || sp.quoteId || sp.inquiryId) {
    fixed = sp.orderId ? resolver.resolve("order", sp.orderId) : sp.quoteId ? resolver.resolve("quote", sp.quoteId) : resolver.resolve("inquiry", sp.inquiryId!);
    if (!fixed) redirect(`/schedule?err=${encodeURIComponent("案件が見つかりません。")}`);
    if (!canEditCaseStore(user, fixed.storeId)) redirect(`/schedule?err=${encodeURIComponent("この案件の予定を登録する権限がありません。")}`);
  }

  const kind: ScheduleKind = SCHEDULE_KINDS.includes(sp.kind as ScheduleKind) ? (sp.kind as ScheduleKind) : fixed ? (fixed.type === "inquiry" ? "survey" : "visit") : "meeting";
  const date = isDateKey(sp.date) ? sp.date : today;
  const minutes = SCHEDULE_KIND[kind].minutes;
  const start = normTime(sp.start) ?? (minutes === 0 ? "" : "10:00");
  const requested = (sp.user ?? "").split(",").filter((id) => db.users.some((u) => u.id === id && u.active));
  const storeId: StoreId = fixed?.storeId ?? (sp.store && db.stores.some((s) => s.id === sp.store) && canAccessStore(user, sp.store as StoreId) ? (sp.store as StoreId) : user.storeId);
  // 担当者の初期値は「未定」(お客様のご要望 2026-12-17「■5」。登録した人を自動で入れない)。URL で指定した担当者・自分を初期値にする社員の所属店舗の予定だけ入れる
  const assigneeIds = requested.length ? requested : kind === "leave" ? [] : defaultEventAssignees(db, user, storeId);
  const customer = sp.customerId ? db.customers.find((c) => c.id === sp.customerId && canAccessStore(user, c.storeId)) : undefined;

  const query = new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== "err" && k !== "msg") as [string, string][]);
  const back = `/schedule/new${query.size ? `?${query.toString()}` : ""}`;
  const fixedCase = fixed ? toFormCase(db, fixed) : undefined;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="予定を追加"
        icon={<CalendarPlus />}
        description={fixed ? `${fixed.stage} ${fixed.number} の予定として登録します` : undefined}
        back={{ href: returnTo ?? "/schedule", label: returnTo?.startsWith("/schedule") || !returnTo ? "予定表" : "元の画面" }}
      />
      {/* 案件の予定: 近くに予定のある日 (お客様のご要望 2026-12-04「■2」。日付を押すとその日の予定表) */}
      {fixed?.location && (
        <div className="mb-4">
          <NearbyDays db={db} address={fixed.location} storeId={fixed.storeId} today={today} />
        </div>
      )}
      <EventForm
        mode="create"
        action={createScheduleEvent}
        initial={{
          title: "",
          kind,
          date,
          endDate: "",
          allDay: !start,
          slot: "",
          startTime: start,
          endTime: start ? fromMinutes(toMinutes(start) + (minutes || 60)) : "",
          storeId,
          companyWide: false,
          assigneeIds,
          caseValue: fixedCase?.value ?? "",
          customerId: fixed?.customerId ?? customer?.id ?? "",
          // 候補日の検索から来たときは、その場所 (?location=。お客様のご要望 2026-11-25「③ 候補日からの予定登録」)
          location: fixed?.location ?? customer?.address ?? (sp.location ?? "").slice(0, 200),
          locationMode: !fixed && !customer && sp.location ? "custom" : "follow",
          memo: "",
        }}
        users={formUsers(db)}
        stores={formStores(db)}
        cases={fixed ? [] : formCases(db, user)}
        customers={fixed ? [] : formCustomers(db, user)}
        fixedCase={fixedCase}
        storeLocked={!canSeeAllStores(user)}
        canCompanyWide={canManageCompanyEvents(user)}
        currentUserId={user.id}
        back={back}
        returnTo={returnTo}
        cancelHref={returnTo ?? "/schedule"}
      />
      {/* 問い合わせで登録した写真・資料 (お客様のご要望 2026-12-04「■3」) */}
      {fixed && <div className="mt-4"><CaseInquiryPhotos db={db} user={user} recordId={fixed.id} returnTo={back} /></div>}
    </div>
  );
}
