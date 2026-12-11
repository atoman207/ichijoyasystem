import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canCreateMinutes } from "@/lib/auth/permissions";
import { aiEnabled, voiceEnabled } from "@/lib/ai/provider";
import { toDateKey } from "@/lib/format";
import { createMinutes } from "@/lib/actions/minutes";
import { MinutesForm } from "@/components/minutes/MinutesForm";
import { EmptyState, Flash, PageHeader } from "@/components/ui";
import { minutesFormOptions } from "../form-data";

/** 議事録を作る (メモ・録音から下書きも) */
export default async function NewMinutesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  if (!canCreateMinutes(user)) {
    return (
      <div>
        <PageHeader title="議事録を作る" back={{ href: "/minutes", label: "議事録" }} />
        <EmptyState title="議事録を作る権限がありません" description="議事録は店長・本部スタッフ・管理者が作ります。" />
      </div>
    );
  }
  const { visibilityOptions, staffNames } = minutesFormOptions(db, user);
  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="議事録を作る" back={{ href: "/minutes", label: "議事録" }} description="1 回の会議を 1 件として、議題・決定事項・宿題 (担当・期限)・内容を残します" />
      <MinutesForm
        action={createMinutes}
        initial={{ name: "", date: toDateKey(new Date()), endDate: "", kind: "auto", place: "", attendees: "", agenda: "", decisions: "", tasks: [], text: "", visibility: "all" }}
        visibilityOptions={visibilityOptions}
        staffNames={staffNames}
        submitLabel="議事録を登録する"
        cancelHref="/minutes"
        draft={{ ai: aiEnabled(), voice: voiceEnabled() }}
      />
    </div>
  );
}
