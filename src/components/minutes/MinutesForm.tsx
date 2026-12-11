"use client";

import { useEffect, useRef, useState } from "react";
import { FileAudio, Mic, Plus, Sparkles, Square, Trash2 } from "lucide-react";
import type { KnowledgeVisibility, MeetingKind, MeetingTask } from "@/lib/db/types";
import { MEETING_KINDS, MEETING_KIND_LABEL, meetingKindOf, type MinutesDraft } from "@/lib/minutes";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { toast } from "@/components/ui/toast";
import Link from "@/components/ui/Link";
import { Button, Card, CardHeader, Field, FormActions, Hint, Input, Select, Textarea } from "@/components/ui";

export interface MinutesFormValues {
  name: string;
  date: string;
  endDate: string;
  /** auto = 会議名から決める */
  kind: MeetingKind | "auto";
  place: string;
  attendees: string;
  agenda: string;
  decisions: string;
  tasks: MeetingTask[];
  text: string;
  visibility: KnowledgeVisibility;
}

const TEMPLATE = {
  agenda: "・\n・\n・",
  decisions: "・",
  text: "【1. 議題】\n・報告:\n・話し合ったこと:\n・結論:\n\n【2. 議題】\n・報告:\n・話し合ったこと:\n・結論:\n\n【その他・連絡事項】\n・",
};

/** 録音の上限 (送れる大きさ 9.5 MB に収まる長さ) */
const MAX_RECORD_SECONDS = 45 * 60;
const MAX_FILE_BYTES = 9.5 * 1024 * 1024;

type TaskRow = MeetingTask & { key: number };

function pickMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) if (MediaRecorder.isTypeSupported?.(t)) return t;
  return undefined;
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/**
 * 議事録の入力 (作成・修正で共通)。
 * 上の「メモ・録音から下書き」で、貼り付けたメモ・会議の録音から項目の下書きを作る (AI の設定がないときはメモを本文に入れる)
 */
export function MinutesForm({
  action,
  initial,
  visibilityOptions,
  staffNames,
  submitLabel,
  cancelHref,
  draft,
  dateRequired = true,
}: {
  action: (formData: FormData) => void | Promise<void>;
  initial: MinutesFormValues;
  visibilityOptions: { value: KnowledgeVisibility; label: string }[];
  staffNames: string[];
  submitLabel: string;
  cancelHref: string;
  /** メモ・録音から下書き (作れる人だけ)。ai = AI で項目に分けられる / voice = 録音を文字にできる */
  draft?: { ai: boolean; voice: boolean };
  /** 日付が必須か (以前の議事録で日付の分からないものは空のまま直せる) */
  dateRequired?: boolean;
}) {
  const [v, setV] = useState(initial);
  const seq = useRef(initial.tasks.length);
  const [tasks, setTasks] = useState<TaskRow[]>(() => (initial.tasks.length ? initial.tasks : [{ task: "" }]).map((t, i) => ({ ...t, key: i })));
  const set = <K extends keyof MinutesFormValues>(k: K, value: MinutesFormValues[K]) => setV((x) => ({ ...x, [k]: value }));
  const autoKind = meetingKindOf(v.name);

  const setTask = (key: number, patch: Partial<MeetingTask>) => setTasks((list) => list.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  const addTask = () => setTasks((list) => [...list, { task: "", key: ++seq.current }]);
  const removeTask = (key: number) => setTasks((list) => (list.length > 1 ? list.filter((t) => t.key !== key) : [{ task: "", key: ++seq.current }]));

  const useTemplate = () => {
    setV((x) => ({ ...x, agenda: x.agenda.trim() ? x.agenda : TEMPLATE.agenda, decisions: x.decisions.trim() ? x.decisions : TEMPLATE.decisions, text: x.text.trim() ? x.text : TEMPLATE.text }));
    toast.info("空いている欄に、議題・決定事項・内容のひな形を入れました。");
  };

  /** 下書きを入れる (入っている欄は置き換える) */
  const applyDraft = (d: MinutesDraft) => {
    setV((x) => ({
      ...x,
      name: d.name || x.name,
      date: d.date || x.date,
      attendees: d.attendees || x.attendees,
      agenda: d.agenda || x.agenda,
      decisions: d.decisions || x.decisions,
      text: d.text || x.text,
    }));
    if (d.tasks.length) setTasks(d.tasks.map((t) => ({ ...t, key: ++seq.current })));
  };

  return (
    <div className="space-y-4">
      {draft && <DraftPanel draft={draft} filled={Boolean(v.agenda.trim() || v.decisions.trim() || v.text.trim())} onDraft={applyDraft} />}

      <form action={action} className="space-y-4" data-testid="minutes-form">
        <NoEnterSubmit />
        <Card>
          <CardHeader title="会議" action={<Button type="button" size="sm" variant="secondary" onClick={useTemplate}>ひな形を入れる</Button>} />
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
            <Field label="会議名" required className="@xl:col-span-2">
              <Input name="name" value={v.name} onChange={(e) => set("name", e.target.value)} placeholder="例) 全体会議 / 店長会議 / 合志店 店舗会議" required maxLength={120} />
            </Field>
            <Field label="日付" required={dateRequired}>
              <Input type="date" name="date" value={v.date} onChange={(e) => set("date", e.target.value)} required={dateRequired} />
            </Field>
            <Field label="終わりの日 (2 日以上の会議・研修)" hint="1 日だけの会議は空のまま">
              <Input type="date" name="endDate" value={v.endDate} onChange={(e) => set("endDate", e.target.value)} min={v.date || undefined} />
            </Field>
            <Field label="種類">
              <Select name="kind" value={v.kind} onChange={(e) => set("kind", e.target.value as MinutesFormValues["kind"])}>
                <option value="auto">会議名から決める ({MEETING_KIND_LABEL[autoKind]})</option>
                {MEETING_KINDS.map((k) => (
                  <option key={k} value={k}>{MEETING_KIND_LABEL[k]}</option>
                ))}
              </Select>
            </Field>
            <Field label="場所">
              <Input name="place" value={v.place} onChange={(e) => set("place", e.target.value)} placeholder="例) 本部・ショールーム / オンライン (Zoom)" maxLength={120} />
            </Field>
            <Field label="参加者" className="@xl:col-span-2" hint="読点 (、) で区切って入力">
              <Input name="attendees" value={v.attendees} onChange={(e) => set("attendees", e.target.value)} list="minutes-staff" maxLength={600} />
            </Field>
            <Field label="見られる人" hint="議事録を見られる社員の範囲 (AI アシスタントの回答も同じ範囲)">
              <Select name="visibility" value={v.visibility} onChange={(e) => set("visibility", e.target.value as KnowledgeVisibility)}>
                {visibilityOptions.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </Select>
            </Field>
          </div>
          <datalist id="minutes-staff">
            {staffNames.map((n) => (
              <option key={n} value={n} />
            ))}
          </datalist>
        </Card>

        <Card>
          <CardHeader title="議題・決定事項" />
          <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2">
            <Field label="議題" hint="1 行に 1 つ">
              <Textarea name="agenda" rows={6} value={v.agenda} onChange={(e) => set("agenda", e.target.value)} maxLength={4000} />
            </Field>
            <Field label="決定事項" hint="決まったことだけを 1 行に 1 つ">
              <Textarea name="decisions" rows={6} value={v.decisions} onChange={(e) => set("decisions", e.target.value)} maxLength={8000} />
            </Field>
          </div>
        </Card>

        <Card>
          <CardHeader title="宿題 (担当・期限)" description="会議で決まった、誰が・いつまでに・何をするか" action={<Button type="button" size="sm" variant="secondary" onClick={addTask}><Plus className="h-3.5 w-3.5" /> 行を足す</Button>} />
          <ul className="space-y-2" data-testid="minutes-tasks">
            {tasks.map((t) => (
              <li key={t.key} className="grid grid-cols-1 gap-2 rounded-lg border border-line p-2 @xl:grid-cols-[1fr_10rem_10rem_auto] @xl:items-end @xl:border-0 @xl:p-0">
                <Field label="内容">
                  <Input name="taskText" value={t.task} onChange={(e) => setTask(t.key, { task: e.target.value })} maxLength={300} />
                </Field>
                <Field label="担当">
                  <Input name="taskOwner" value={t.owner ?? ""} onChange={(e) => setTask(t.key, { owner: e.target.value })} list="minutes-staff" maxLength={60} />
                </Field>
                <Field label="期限">
                  <Input name="taskDue" value={t.due ?? ""} onChange={(e) => setTask(t.key, { due: e.target.value })} placeholder="例) 2026-12-25 / 次回の会議" maxLength={60} />
                </Field>
                <button type="button" onClick={() => removeTask(t.key)} className="inline-flex h-9 items-center justify-center gap-1 rounded-lg px-2 text-xs text-critical hover:bg-critical-soft" aria-label="この宿題を消す">
                  <Trash2 className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        </Card>

        <Card>
          <CardHeader title="内容" description="話し合った内容・報告・連絡事項。長い議事録は自動で分けて保存し、つないで表示します" />
          <Textarea name="text" rows={16} value={v.text} onChange={(e) => set("text", e.target.value)} maxLength={60000} />
          <Hint>{v.text.length.toLocaleString()} 文字</Hint>
        </Card>

        <FormActions>
          <Link href={cancelHref} className="text-sm text-ink-3 hover:text-ink">やめる</Link>
          <Button type="submit">{submitLabel}</Button>
        </FormActions>
      </form>
    </div>
  );
}

/** メモ・録音から下書き */
function DraftPanel({ draft, filled, onDraft }: { draft: { ai: boolean; voice: boolean }; filled: boolean; onDraft: (d: MinutesDraft) => void }) {
  const [notes, setNotes] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const recRef = useRef<{ rec: MediaRecorder; stream: MediaStream; timer: number; chunks: Blob[] } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(
    () => () => {
      const r = recRef.current;
      if (r) {
        window.clearInterval(r.timer);
        r.stream.getTracks().forEach((t) => t.stop());
      }
    },
    [],
  );

  const stopRecording = () => {
    const r = recRef.current;
    if (r && r.rec.state !== "inactive") r.rec.stop();
  };

  const startRecording = async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      toast.error("このブラウザーでは録音できません。録音のファイルを選んでください。");
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch {
      toast.error("マイクを使えませんでした。アドレス欄の左のアイコン (鍵など) からマイクを「許可」にして、もう一度お試しください。");
      return;
    }
    const mime = pickMime();
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 24000 });
    } catch {
      stream.getTracks().forEach((t) => t.stop());
      toast.error("このブラウザーでは録音できません。録音のファイルを選んでください。");
      return;
    }
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    rec.onstop = () => {
      const r = recRef.current;
      if (r) window.clearInterval(r.timer);
      stream.getTracks().forEach((t) => t.stop());
      recRef.current = null;
      setRecording(false);
      const type = rec.mimeType || mime || "audio/webm";
      const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
      const blob = new Blob(chunks, { type });
      if (!blob.size) return;
      setFile(new File([blob], `meeting.${ext}`, { type }));
      toast.info("録音を止めました。「下書きを作る」を押すと文字にして項目に分けます。");
    };
    setSeconds(0);
    const timer = window.setInterval(() => {
      setSeconds((s) => {
        if (s + 1 >= MAX_RECORD_SECONDS) stopRecording();
        return s + 1;
      });
    }, 1000);
    recRef.current = { rec, stream, timer, chunks };
    rec.start(10_000);
    setRecording(true);
    setFile(null);
  };

  const run = async () => {
    if (!notes.trim() && !file) {
      toast.error("メモを貼り付けるか、録音のファイルを選んでください。");
      return;
    }
    if (file && file.size > MAX_FILE_BYTES) {
      toast.error("録音のファイルが大きすぎます。9.5 MB 以下にしてください。");
      return;
    }
    if (filled && !window.confirm("入力済みの欄を、下書きの内容で置き換えます。よろしいですか？")) return;
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("notes", notes);
      if (file) fd.set("file", file, file.name);
      const res = await fetch("/api/minutes/draft", { method: "POST", body: fd });
      const j = (await res.json().catch(() => ({}))) as { draft?: MinutesDraft; ai?: boolean; transcript?: string; note?: string; error?: string };
      if (!res.ok || !j.draft) {
        toast.error(j.error ?? "下書きを作れませんでした。");
        return;
      }
      onDraft(j.draft);
      if (j.transcript) setNotes((n) => [n.trim(), j.transcript].filter(Boolean).join("\n"));
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      if (j.ai) toast.success("下書きを入れました。内容を確かめて、直してから保存してください。");
      else toast.info(j.note ?? "メモを「内容」に入れました。項目に分けて保存してください。");
    } catch {
      toast.error("下書きを作れませんでした。通信の状態を確かめて、もう一度お試しください。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="メモ・録音から下書き"
        description={
          draft.ai
            ? "会議のメモを貼り付けるか、会議を録音すると、会議名・参加者・議題・決定事項・宿題・内容の下書きを作ります。保存する前に必ず確かめてください"
            : "AI の設定がまだないため、貼り付けたメモをそのまま「内容」に入れます (項目は手で分けてください)"
        }
      />
      <div className="space-y-3" data-testid="minutes-draft">
        <Field label="会議のメモ (手書きのメモを打ち込んだもの・チャットの記録など)">
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={6} maxLength={30000} placeholder="例) 12/11 店長会議 参加: … ／ 年末の配達は 28 日まで ／ 中央店: チラシ 2,000 部 来週配布 …" />
        </Field>
        {draft.voice ? (
          <div className="flex flex-wrap items-center gap-2">
            {recording ? (
              <Button type="button" size="sm" variant="secondary" onClick={stopRecording}>
                <Square className="h-3.5 w-3.5 text-critical" /> 録音を止める ({mmss(seconds)})
              </Button>
            ) : (
              <Button type="button" size="sm" variant="secondary" onClick={startRecording} disabled={busy}>
                <Mic className="h-3.5 w-3.5" /> 会議を録音する
              </Button>
            )}
            <label className="inline-flex cursor-pointer items-center gap-1 text-sm text-accent hover:underline">
              <FileAudio className="h-4 w-4" /> 録音のファイルを選ぶ
              <input
                ref={fileInput}
                type="file"
                accept="audio/*,.m4a,.mp3,.wav,.webm,.ogg"
                className="sr-only"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                disabled={recording || busy}
              />
            </label>
            {file && <span className="text-xs text-ink-2">{file.name} ({(file.size / 1048576).toFixed(1)} MB)</span>}
            <Hint>録音は {MAX_RECORD_SECONDS / 60} 分まで・ファイルは 9.5 MB まで。録音の本体は保存しません</Hint>
          </div>
        ) : (
          <Hint>録音を文字にする機能は、AI の音声の設定 (設定 → 外部連携・AI) が済むと使えます。</Hint>
        )}
        <div>
          <Button type="button" size="sm" onClick={run} disabled={busy || recording}>
            <Sparkles className="h-3.5 w-3.5" /> {busy ? "作っています…" : "下書きを作る"}
          </Button>
        </div>
      </div>
    </Card>
  );
}
