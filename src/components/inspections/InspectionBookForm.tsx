"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { TriangleAlert } from "lucide-react";
import type { StoreId } from "@/lib/db/types";
import type { ConflictReport } from "@/lib/calendar";
import { checkScheduleConflicts, createScheduleEvent } from "@/lib/actions/schedule";
import { Button } from "@/components/ui";
import { AssigneePicker, CaseDuplicateChoice, type FormStore, type FormUser } from "@/components/schedule/form-parts";

type TimeMode = "am" | "pm" | "time" | "allday";

/**
 * 点検電話の行から点検の予定を入れる。保存は予定表と同じ処理 (createScheduleEvent: 担当者の重複・同じお客様の同じ日の予定の確かめ・変更履歴)。
 * inspectionCall を付けて送るので、点検の電話をした人が入り、点検電話の行に結び付く (src/lib/inspections/booking.ts)
 */
export function InspectionBookForm(p: {
  callId: string;
  customerId?: string;
  storeId: StoreId;
  title: string;
  location?: string;
  memo?: string;
  users: FormUser[];
  stores: FormStore[];
  callers: { id: string; name: string }[];
  defaultCaller: string;
  currentUserId: string;
  returnTo: string;
}) {
  const [date, setDate] = useState("");
  const [mode, setMode] = useState<TimeMode>("am");
  const [start, setStart] = useState("10:00");
  const [end, setEnd] = useState("11:00");
  const [assignees, setAssignees] = useState<string[]>([]);
  const [report, setReport] = useState<ConflictReport | null>(null);

  useEffect(() => {
    if (!date) return;
    let alive = true;
    const t = setTimeout(() => {
      checkScheduleConflicts({ date, startTime: mode === "time" ? start : undefined, endTime: mode === "time" ? end : undefined, slot: mode === "am" || mode === "pm" ? mode : undefined, assigneeIds: assignees, kind: "inspection", storeId: p.storeId, customerId: p.customerId })
        .then((r) => alive && setReport(r))
        .catch(() => alive && setReport(null));
    }, 350);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [date, mode, start, end, assignees, p.storeId, p.customerId]);

  const conflicts = date && assignees.length ? (report?.conflicts ?? []) : [];
  return (
    <form action={createScheduleEvent} className="space-y-3" data-testid="inspection-book">
      <input type="hidden" name="inspectionCall" value={p.callId} />
      <input type="hidden" name="kind" value="inspection" />
      <input type="hidden" name="customerId" value={p.customerId ?? ""} />
      <input type="hidden" name="storeId" value={p.storeId} />
      <input type="hidden" name="locationMode" value={p.customerId ? "follow" : "custom"} />
      <input type="hidden" name="location" value={p.location ?? ""} />
      <input type="hidden" name="back" value={`${p.returnTo}#book`} />
      <input type="hidden" name="returnTo" value={p.returnTo} />
      {mode === "allday" && <input type="hidden" name="allDay" value="1" />}
      {(mode === "am" || mode === "pm") && <input type="hidden" name="slot" value={mode} />}

      <label className="block">
        <span className="label">件名</span>
        <input name="title" defaultValue={p.title} maxLength={120} required className="field" />
      </label>
      <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
        <label className="block">
          <span className="label">点検の日</span>
          <input type="date" name="date" value={date} onChange={(e) => setDate(e.target.value)} required className="field" />
        </label>
        <fieldset>
          <legend className="label">時間</legend>
          <div className="inline-flex flex-wrap gap-1 rounded-xl border border-line bg-subtle/70 p-1">
            {(
              [
                ["am", "午前"],
                ["pm", "午後"],
                ["time", "時刻"],
                ["allday", "終日"],
              ] as [TimeMode, string][]
            ).map(([m, l]) => (
              <button key={m} type="button" onClick={() => setMode(m)} aria-pressed={mode === m} className={clsx("rounded-lg px-3 py-1.5 text-sm", mode === m ? "bg-panel font-medium text-ink shadow-xs" : "text-ink-2 hover:text-ink")}>
                {l}
              </button>
            ))}
          </div>
        </fieldset>
      </div>
      {mode === "time" && (
        <div className="flex items-center gap-2">
          <input type="time" name="startTime" value={start} onChange={(e) => setStart(e.target.value)} required className="field w-auto" aria-label="開始時刻" />
          <span className="text-ink-3">〜</span>
          <input type="time" name="endTime" value={end} min={start} onChange={(e) => setEnd(e.target.value)} className="field w-auto" aria-label="終了時刻" />
        </div>
      )}

      <label className="block">
        <span className="label">点検の電話をした人 (点検のインセンティブの対象)</span>
        <select name="inspectionBy" defaultValue={p.defaultCaller} required className="field w-auto">
          {p.callers.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
        </select>
      </label>

      <AssigneePicker users={p.users} stores={p.stores} selected={assignees} onChange={setAssignees} busy={date ? report?.busy : undefined} currentUserId={p.currentUserId} storeId={p.storeId} hint="点検に伺う人。決まっていなければ「なし」" />

      <label className="block">
        <span className="label">メモ (お客様の気になる所など。予定表に出ます)</span>
        <textarea name="memo" defaultValue={p.memo ?? ""} maxLength={2000} rows={3} className="field" />
      </label>

      {date && report?.day === date && <CaseDuplicateChoice items={report.caseDuplicates} />}

      {conflicts.length > 0 && (
        <div className="rounded-lg border border-critical/30 bg-critical-soft/60 px-3 py-2 text-xs text-critical-ink" role="alert">
          <p className="flex items-center gap-1 font-semibold">
            <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
            担当者の予定が重なります
          </p>
          <ul className="mt-1 space-y-0.5">
            {conflicts.slice(0, 5).map((c) => (
              <li key={`${c.userId}-${c.eventId}`}>
                {c.userName} さん: {c.when}「{c.title}」
              </li>
            ))}
          </ul>
          <label className="mt-1.5 flex items-center gap-1.5 font-medium">
            <input type="checkbox" name="allowOverlap" value="1" required className="h-4 w-4" />
            重複を承知で登録する
          </label>
        </div>
      )}

      <Button type="submit" disabled={!date}>
        点検の予定を入れる
      </Button>
      <p className="text-[11px] text-ink-3">予定表に「点検」の予定として載り、この行の結果は「点検につながった」になります。</p>
    </form>
  );
}
