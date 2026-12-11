import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditMinutes, canViewMinutes } from "@/lib/auth/permissions";
import { aiEnabled, voiceEnabled } from "@/lib/ai/provider";
import { meetingKindOf, meetingsOf } from "@/lib/minutes";
import { updateMinutes } from "@/lib/actions/minutes";
import { MinutesForm } from "@/components/minutes/MinutesForm";
import { Flash, Note, PageHeader } from "@/components/ui";
import { minutesFormOptions } from "../../form-data";

/** 議事録を直す (直す前の内容は社内資料の版の履歴に残る) */
export default async function EditMinutesPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const k = db.knowledge.find((x) => x.id === id);
  if (!k?.meeting?.key) notFound();
  const m = meetingsOf(db.knowledge.filter((x) => x.meeting?.key === k.meeting!.key))[0];
  if (!m || !canViewMinutes(user, { visibility: m.visibility })) redirect("/minutes?err=" + encodeURIComponent("この議事録を見る権限がありません。"));
  if (!canEditMinutes(user, { visibility: m.visibility, createdBy: m.createdBy })) redirect(`/minutes/${m.id}?err=` + encodeURIComponent("この議事録を直す権限がありません。"));
  const { visibilityOptions, staffNames } = minutesFormOptions(db, user);
  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="議事録を直す" back={{ href: `/minutes/${m.id}`, label: m.name }} />
      {m.fromMaterials && (
        <div className="mb-4">
          <Note>データ台帳の資料から取り込んだ議事録です。ここで直すと、資料を読み直しても上書きしません (直す前の内容は版の履歴に残ります)。</Note>
        </div>
      )}
      <MinutesForm
        action={updateMinutes.bind(null, m.id)}
        initial={{
          name: m.name,
          date: m.date ?? "",
          endDate: m.endDate ?? "",
          kind: m.kind === meetingKindOf(m.name) ? "auto" : m.kind,
          place: m.place ?? "",
          attendees: m.attendees ?? "",
          agenda: m.agenda ?? "",
          decisions: m.decisions ?? "",
          tasks: m.tasks,
          text: m.text,
          visibility: m.visibility,
        }}
        visibilityOptions={visibilityOptions}
        staffNames={staffNames}
        submitLabel="保存する"
        cancelHref={`/minutes/${m.id}`}
        draft={{ ai: aiEnabled(), voice: voiceEnabled() }}
        dateRequired={Boolean(m.date)}
      />
    </div>
  );
}
