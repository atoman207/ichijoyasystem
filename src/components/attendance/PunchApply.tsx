"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarClock, CalendarDays, Check, ClipboardEdit, Ellipsis, KeyRound, RefreshCw, Sun, TriangleAlert, X } from "lucide-react";
import { openPunchApply, punchApplyDay, submitPunchApply, type ApplyRequestRow, type PunchApplyDay, type PunchApplyInfo, type PunchApplyInput, type PunchApplyResult } from "@/lib/actions/punch-apply";
import { Avatar, buttonClass } from "@/components/ui";
import { PasswordInput } from "@/components/ui/PasswordInput";
import { shiftEndDate } from "@/lib/hr/date-range";

/**
 * システムの更新 (デプロイ) のあとに、開いたままの画面から送った操作は「見つからない」と断られる (Next.js の UnrecognizedActionError)。
 * 何度押しても同じなので、知らせて画面を読み込み直す (お客様のご要望 2026-12-11「■4」。打刻は /api/punch で更新の影響を受けない)
 */
function reloadIfStale(e: unknown, setError: (m: string) => void): boolean {
  if (!(e instanceof Error) || e.name !== "UnrecognizedActionError") return false;
  setError("システムが新しくなったため、画面を読み込み直します。お手数ですが、もう一度操作してください。");
  window.setTimeout(() => window.location.reload(), 1500);
  return true;
}

/**
 * 打刻端末の画面からの申請 (お客様のご要望 2026-12-10「■7」)。名前を押す →「申請する」→ パスワード → 有給休暇・振替休日・打刻修正・休日出勤・その他 (特別休暇)。
 * 「その他」は頻度の少ない申請 (いまは特別休暇) をまとめる (お客様のご要望 2026-12-11「■6」: 申請項目を増やしすぎない)。
 * 休日出勤の「振休を取る日」は、取る日の決まっていない振休が上限 (3 日) を超えるときだけ必須 (2026-12-11「■7」。判定は自動)。
 * 共用の端末なので、さわらないまま 3 分たつと閉じる (残日数などを出したままにしない)。処理はサーバーの src/lib/actions/punch-apply.ts
 */

type Kind = PunchApplyInput["kind"];
type Slot = "day" | "am" | "pm";

const KINDS: { id: Kind; label: string; icon: typeof Sun }[] = [
  { id: "paid", label: "有給休暇", icon: Sun },
  { id: "comp", label: "振替休日", icon: CalendarDays },
  { id: "correction", label: "打刻修正", icon: ClipboardEdit },
  { id: "holiday_work", label: "休日出勤", icon: CalendarClock },
];
/** 「その他」の中の申請 (頻度の少ないもの) */
const OTHER_KINDS: { id: Kind; label: string; note: string }[] = [{ id: "special", label: "特別休暇", note: "慶弔など。有給・振休の残日数からは引きません" }];
const kindLabel = (k: Kind) => KINDS.find((x) => x.id === k)?.label ?? OTHER_KINDS.find((x) => x.id === k)?.label ?? "";
const SLOTS: { id: Slot; label: string }[] = [
  { id: "day", label: "終日" },
  { id: "am", label: "午前" },
  { id: "pm", label: "午後" },
];
const IDLE_MS = 3 * 60_000;

const addDays = (d: string, n: number) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const days = (n: number) => `${n % 1 ? n.toFixed(1) : n} 日`;

interface Props {
  person: { userId: string; name: string; avatar?: string };
  onClose: () => void;
}

export function PunchApply({ person, onClose }: Props) {
  const [token, setToken] = useState<string | null>(null);
  const [info, setInfo] = useState<PunchApplyInfo | null>(null);
  const [day, setDay] = useState<PunchApplyDay | null>(null);
  const [password, setPassword] = useState("");
  const [kind, setKind] = useState<Kind>("paid");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  // 入力の値
  const [date, setDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [endTouched, setEndTouched] = useState(false);
  const [slot, setSlot] = useState<Slot>("day");
  const [reason, setReason] = useState("");
  const [workId, setWorkId] = useState("");
  const [clockIn, setClockIn] = useState("");
  const [clockOut, setClockOut] = useState("");
  const [changeBreaks, setChangeBreaks] = useState(false);
  const [skip, setSkip] = useState<number[]>([]);
  const [compDate, setCompDate] = useState("");
  const [compSlot, setCompSlot] = useState<Slot>("day");
  /** 上限以内でも振休を取る日を決める (前取りなど) */
  const [compOpen, setCompOpen] = useState(false);
  /** 日付を変える申請 (お客様のご要望 2026-12-11「■5」) */
  const [changing, setChanging] = useState<ApplyRequestRow | null>(null);
  const idle = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 振休の上限: この休日出勤を足した、取る日の決まっていない振休 (振休を取る日を決めた分は引く。サーバーの assertCompLimit と同じ判定)
  const compAfter = info ? (changing?.change?.untaken ?? info.comp.untaken) + (slot === "day" ? 1 : 0.5) : 0;
  const compOver = Boolean(info) && compAfter > (info?.comp.limit ?? 0);

  // さわらないまま 3 分で閉じる
  const poke = useCallback(() => {
    if (idle.current) clearTimeout(idle.current);
    idle.current = setTimeout(onClose, IDLE_MS);
  }, [onClose]);
  useEffect(() => {
    poke();
    return () => {
      if (idle.current) clearTimeout(idle.current);
    };
  }, [poke]);

  const resetFields = (k: Kind, today: string, paidAdvance: boolean, d?: PunchApplyDay | null) => {
    setError("");
    setEndDate("");
    setSlot("day");
    setReason("");
    setWorkId("");
    setCompDate("");
    setCompSlot("day");
    setCompOpen(false);
    setChanging(null);
    setChangeBreaks(false);
    if (k === "correction") {
      setDate(d?.date ?? today);
      setClockIn(d?.clockIn ?? "");
      setClockOut(d?.clockOut ?? "");
      setSkip(d?.skipped ?? []);
    } else {
      setDate(k === "paid" && paidAdvance ? addDays(today, 1) : today);
      setClockIn("");
      setClockOut("");
      setSkip([]);
    }
  };

  const expired = (r: PunchApplyResult) => {
    if (!r.expired) return false;
    setToken(null);
    setInfo(null);
    setPassword("");
    setError(r.message);
    return true;
  };

  const open = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const r = await openPunchApply(person.userId, password);
      setPassword("");
      if (!r.ok || !r.token || !r.info) {
        setError(r.message);
        return;
      }
      setToken(r.token);
      setInfo(r.info);
      setDay(r.day ?? null);
      setKind("paid");
      resetFields("paid", r.info.today, r.info.paidNeedsAdvance, r.day);
    } catch (e) {
      if (reloadIfStale(e, setError)) return;
      setError("通信できませんでした。電波・Wi-Fi を確かめて、もう一度押してください。");
    } finally {
      setBusy(false);
    }
  };

  const pickKind = (k: Kind) => {
    if (!info) return;
    setKind(k);
    setDone("");
    resetFields(k, info.today, info.paidNeedsAdvance, k === "correction" && day?.date === info.today ? day : null);
    if (k === "correction" && day?.date !== info.today) void loadDay(info.today);
  };

  /** 「日付を変更」: 今の申請の値を欄に入れる */
  const startChange = (r: ApplyRequestRow) => {
    if (!info || !r.change) return;
    const c = r.change;
    setKind(c.kind);
    setDone("");
    resetFields(c.kind, info.today, info.paidNeedsAdvance, null);
    setChanging(r);
    setDate(c.date);
    setEndDate(c.endDate ?? "");
    setEndTouched(false);
    setSlot(c.slot);
    setReason(c.reason ?? "");
    if (c.kind === "holiday_work") {
      setClockIn(c.clockIn ?? "");
      setClockOut(c.clockOut ?? "");
      if (c.compDate) {
        setCompDate(c.compDate);
        setCompSlot(c.compSlot ?? c.slot);
        setCompOpen(true);
      }
    }
    if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const loadDay = async (d: string) => {
    if (!token || !d) return;
    try {
      const r = await punchApplyDay(token, d);
      if (expired(r)) return;
      if (r.day) {
        setDay(r.day);
        setClockIn(r.day.clockIn ?? "");
        setClockOut(r.day.clockOut ?? "");
        setSkip(r.day.skipped);
        setChangeBreaks(false);
      }
    } catch (e) {
      if (reloadIfStale(e, setError)) return;
      setError("通信できませんでした。");
    }
  };

  const submit = async () => {
    if (!token || !info || busy) return;
    setBusy(true);
    setError("");
    setDone("");
    try {
      const input: PunchApplyInput = { kind, date, endDate: endDate || undefined, slot, reason, holidayWorkId: workId || undefined, clockIn, clockOut, changeBreaks, skipBreaks: skip, compDate: (kind === "holiday_work" && (compOver || compOpen) && compDate) || undefined, compSlot, replacesId: changing?.id };
      const r = await submitPunchApply(token, input);
      if (expired(r)) return;
      if (!r.ok) {
        setError(r.message);
        return;
      }
      setDone(r.message);
      if (r.info) setInfo(r.info);
      resetFields(kind, info.today, info.paidNeedsAdvance, null);
      if (kind === "correction") void loadDay(date);
    } catch (e) {
      if (reloadIfStale(e, setError)) return;
      setError("通信できませんでした。申請は送られていません。電波・Wi-Fi を確かめて、もう一度押してください。");
    } finally {
      setBusy(false);
    }
  };

  const head = (
    <div className="flex items-center gap-4">
      <Avatar name={person.name} id={person.userId} size={56} src={person.avatar} />
      <div className="min-w-0 flex-1">
        <div className="text-xl font-semibold text-ink">{person.name} さんの申請</div>
        <div className="text-sm text-ink-2">有給休暇・振替休日・打刻修正・休日出勤・その他 (特別休暇)</div>
      </div>
      <button type="button" onClick={onClose} className="inline-flex min-h-12 items-center gap-1 rounded-xl border border-line px-4 text-base text-ink-2 hover:bg-subtle" data-testid="punch-apply-close">
        <X className="h-5 w-5" aria-hidden /> 閉じる
      </button>
    </div>
  );

  const alert = error ? (
    <p className="mt-3 flex items-start gap-2 rounded-xl border border-critical/40 bg-critical-soft/60 px-3 py-2.5 text-base text-critical-ink" role="alert" data-testid="punch-apply-error">
      <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0" aria-hidden /> {error}
    </p>
  ) : null;

  if (!token || !info) {
    return (
      <section className="@container rounded-2xl border border-line bg-panel p-5 shadow-card" onPointerDown={poke} onKeyDown={poke} data-testid="punch-apply">
        {head}
        <form
          className="mt-5 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void open();
          }}
        >
          <label className="block">
            <span className="label flex items-center gap-1.5">
              <KeyRound className="h-4 w-4" aria-hidden /> 本人の確認のため、ログインのパスワードを入れてください
            </span>
            <PasswordInput name="punch-apply-pw" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" autoFocus required className="h-14 text-lg" data-testid="punch-apply-password" />
          </label>
          {alert}
          <button type="submit" disabled={busy || !password} className={buttonClass("primary", "lg", "h-14 w-full text-lg")} data-testid="punch-apply-open">
            {busy ? <RefreshCw className="h-5 w-5 animate-spin" aria-hidden /> : null} 申請の画面を開く
          </button>
          <p className="text-xs text-ink-3">共用の端末のため、さわらないまま 3 分たつと閉じます。パスワードは画面に残りません。</p>
        </form>
      </section>
    );
  }

  const comp = kind === "comp";
  const paid = kind === "paid";
  const special = kind === "special";
  const leave = paid || comp || special;
  const minDate = paid && info.paidNeedsAdvance ? addDays(info.today, 1) : undefined;
  const otherKind = OTHER_KINDS.find((k) => k.id === kind);

  return (
    <section className="@container rounded-2xl border border-line bg-panel p-5 shadow-card" onPointerDown={poke} onKeyDown={poke} data-testid="punch-apply">
      {head}
      <div className="mt-4 grid grid-cols-2 gap-2 rounded-xl bg-subtle/60 p-3 text-base @xl:grid-cols-4">
        <div>
          <div className="text-xs text-ink-3">有給の残</div>
          <div className="font-semibold tabular-nums text-ink" data-testid="punch-apply-paid">{days(info.paid.remaining)}</div>
          {info.paid.pending > 0 && <div className="text-xs text-ink-3">申請中 {days(info.paid.pending)}</div>}
        </div>
        <div>
          <div className="text-xs text-ink-3">振休の残</div>
          <div className="font-semibold tabular-nums text-ink" data-testid="punch-apply-comp">{days(info.comp.remaining)}</div>
          {info.comp.pending > 0 && <div className="text-xs text-ink-3">申請中 {days(info.comp.pending)}</div>}
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 @xl:grid-cols-4" role="tablist" aria-label="申請の種類">
        {KINDS.map((k) => (
          <button key={k.id} type="button" role="tab" aria-selected={kind === k.id} onClick={() => pickKind(k.id)} className={`inline-flex min-h-14 items-center justify-center gap-2 rounded-xl border text-base font-semibold ${kind === k.id ? "border-accent bg-accent text-white" : "border-line bg-panel text-ink-2 hover:bg-subtle"}`} data-testid={`punch-apply-kind-${k.id}`}>
            <k.icon className="h-5 w-5" aria-hidden /> {k.label}
          </button>
        ))}
        <button type="button" role="tab" aria-selected={Boolean(otherKind)} onClick={() => pickKind("special")} className={`col-span-2 inline-flex min-h-12 items-center justify-center gap-2 rounded-xl border text-base font-semibold @xl:col-span-4 ${otherKind ? "border-accent bg-accent text-white" : "border-line bg-panel text-ink-2 hover:bg-subtle"}`} data-testid="punch-apply-kind-other">
          <Ellipsis className="h-5 w-5" aria-hidden /> その他 (特別休暇など)
        </button>
      </div>

      {otherKind && (
        <fieldset className="mt-3">
          <legend className="label">その他の申請</legend>
          <div className="flex flex-wrap gap-2">
            {OTHER_KINDS.map((k) => (
              <button key={k.id} type="button" onClick={() => pickKind(k.id)} aria-pressed={kind === k.id} className={`min-h-12 rounded-xl border px-4 text-base font-medium ${kind === k.id ? "border-accent bg-accent-soft text-accent-ink" : "border-line bg-panel text-ink-2"}`} data-testid={`punch-apply-kind-${k.id}`}>
                {k.label}
              </button>
            ))}
          </div>
          <p className="mt-1 text-sm text-ink-3">{otherKind.note}</p>
        </fieldset>
      )}

      {done && (
        <p className="mt-4 flex items-start gap-2 rounded-xl border border-good/50 bg-good-soft px-3 py-3 text-base font-medium text-good-ink" role="status" data-testid="punch-apply-done">
          <Check className="mt-0.5 h-5 w-5 shrink-0" aria-hidden /> {done}
        </p>
      )}

      <form
        className="mt-4 space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {changing && (
          <p className="flex flex-wrap items-center gap-2 rounded-xl border border-accent/40 bg-accent-soft px-3 py-2 text-base text-accent-ink" data-testid="punch-apply-changing">
            {changing.number} ({changing.label}・{changing.when}) の日付を変更します。{changing.change?.approved ? "承認されるまでは今の日付のままです (店長・本部・管理者の変更はそのまま反映)。" : "新しい日付で申請し直します。"}
            <button type="button" onClick={() => pickKind(kind)} className="ml-auto rounded-lg border border-line bg-panel px-3 py-1 text-sm text-ink-2">
              やめる
            </button>
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
          <label className="block">
            <span className="label">{changing ? "新しい日付" : kind === "correction" ? "直す日" : kind === "holiday_work" ? "休日出勤の日" : "休む日"}</span>
            <input
              type="date"
              value={date}
              min={minDate}
              max={kind === "correction" ? info.today : undefined}
              onChange={(e) => {
                // 複数日の休暇の日付の変更: 終わりの日も同じ日数だけ動かす (手で直すまで。日数が変わらないように)
                if (changing?.change?.endDate && !endTouched) setEndDate(shiftEndDate(changing.change.date, changing.change.endDate, e.target.value) ?? "");
                setDate(e.target.value);
                if (kind === "correction") void loadDay(e.target.value);
              }}
              required
              className="field h-14 text-lg"
              data-testid="punch-apply-date"
            />
          </label>
          {leave && slot === "day" && (
            <label className="block">
              <span className="label">終わりの日 (2 日以上のとき)</span>
              <input type="date" value={endDate} min={date || undefined} onChange={(e) => { setEndTouched(true); setEndDate(e.target.value); }} className="field h-14 text-lg" data-testid="punch-apply-end" />
            </label>
          )}
        </div>
        {paid && info.paidNeedsAdvance && <p className="text-sm text-ink-3">有給は前日までに申請します (当日・過ぎた日の有給は申請できません。振休の残があれば振替休日で申請できます)。</p>}

        {(leave || kind === "holiday_work") && (
          <fieldset>
            <legend className="label">時間</legend>
            <div className="grid grid-cols-3 gap-2">
              {SLOTS.map((s) => (
                <button key={s.id} type="button" onClick={() => setSlot(s.id)} aria-pressed={slot === s.id} className={`min-h-12 rounded-xl border text-base font-medium ${slot === s.id ? "border-accent bg-accent-soft text-accent-ink" : "border-line bg-panel text-ink-2"}`}>
                  {s.label}
                </button>
              ))}
            </div>
          </fieldset>
        )}

        {comp && info.comp.open.length > 0 && (
          <label className="block">
            <span className="label">充てる休日出勤</span>
            <select value={workId} onChange={(e) => setWorkId(e.target.value)} className="field h-14 text-lg">
              <option value="">古いものから自動で充てる</option>
              {info.comp.open.map((w) => (
                <option key={w.id} value={w.id}>
                  {md(w.date)} の休日出勤 (残 {days(w.remaining)})
                </option>
              ))}
            </select>
          </label>
        )}

        {kind === "correction" && day && (
          <div className="space-y-3 rounded-xl border border-line p-3">
            <p className="text-sm text-ink-2" data-testid="punch-apply-current">
              {md(day.date)} ({day.dayType}) の今の打刻: 出勤 {day.clockIn ?? "なし"}・退勤 {day.clockOut ?? "なし"}
            </p>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="label">出勤</span>
                <input value={clockIn} onChange={(e) => setClockIn(e.target.value)} inputMode="numeric" placeholder="8:00" className="field h-14 text-center text-xl tabular-nums" data-testid="punch-apply-in" />
              </label>
              <label className="block">
                <span className="label">退勤</span>
                <input value={clockOut} onChange={(e) => setClockOut(e.target.value)} inputMode="numeric" placeholder="17:20" className="field h-14 text-center text-xl tabular-nums" data-testid="punch-apply-out" />
              </label>
            </div>
            <p className="text-xs text-ink-3">直さない時刻はそのままにします。翌日の朝の退勤は 25:30 のように入れます。</p>
            {day.breaks.length > 0 && (
              <div>
                <label className="flex min-h-11 items-center gap-2 text-base text-ink">
                  <input type="checkbox" checked={changeBreaks} onChange={(e) => setChangeBreaks(e.target.checked)} className="h-5 w-5" /> 休憩を直す (とらなかった休憩がある)
                </label>
                {changeBreaks && (
                  <div className="mt-1 flex flex-wrap gap-2">
                    {day.breaks.map((b, i) => (
                      <label key={i} className="flex min-h-11 items-center gap-2 rounded-xl border border-line px-3 text-base">
                        <input type="checkbox" checked={skip.includes(i)} onChange={(e) => setSkip((xs) => (e.target.checked ? [...xs, i] : xs.filter((x) => x !== i)))} className="h-5 w-5" />
                        {b.start}〜{b.end} をとらなかった
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {kind === "holiday_work" && (
          <p className={`rounded-xl px-3 py-2 text-base ${compOver ? (info.comp.require ? "border border-warn/50 bg-warn-soft text-warn-ink" : "bg-subtle text-ink-2") : "text-ink-3"}`} data-testid={compOver ? "punch-apply-comp-over" : "punch-apply-comp-ok"}>
            {compOver
              ? `この休日出勤で、取る日の決まっていない振休が ${days(compAfter)} になり、上限 ${days(info.comp.limit)} を超えます。${info.comp.require ? "振休を取る日を入れてください (入れないと申請できません)。" : "振休を取る日を決めておくことをおすすめします。"}`
              : `取る日の決まっていない振休は、この休日出勤を足して ${days(compAfter)} (上限 ${days(info.comp.limit)} 以内) なので、振休を取る日の入力はいりません。`}
            {!compOver && !compOpen && (
              <>
                {" "}
                <button type="button" onClick={() => setCompOpen(true)} className="text-accent underline" data-testid="punch-apply-comp-open">
                  振休を取る日を決める (前取りなど)
                </button>
              </>
            )}
          </p>
        )}

        {kind === "holiday_work" && (compOver || compOpen) && (
          <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
            <label className="block">
              <span className="label">
                振休を取る日{compOver && info.comp.require ? <span className="ml-1 text-critical">* 必須</span> : " (任意)"}
              </span>
              <input type="date" value={compDate} onChange={(e) => setCompDate(e.target.value)} required={compOver && info.comp.require} className="field h-14 text-lg" data-testid="punch-apply-comp-date" />
            </label>
            {compDate && (
              <fieldset>
                <legend className="label">振休の時間</legend>
                <div className="grid grid-cols-3 gap-2">
                  {SLOTS.map((s) => (
                    <button key={s.id} type="button" onClick={() => setCompSlot(s.id)} aria-pressed={compSlot === s.id} className={`min-h-12 rounded-xl border text-base font-medium ${compSlot === s.id ? "border-accent bg-accent-soft text-accent-ink" : "border-line bg-panel text-ink-2"}`}>
                      {s.label}
                    </button>
                  ))}
                </div>
              </fieldset>
            )}
          </div>
        )}

        <label className="block">
          <span className="label">{leave && !special ? "理由 (任意)" : "理由 (必須)"}</span>
          <input value={reason} onChange={(e) => setReason(e.target.value)} required={!leave || special} maxLength={300} placeholder={kind === "correction" ? "例: 出勤の打刻を忘れた" : kind === "holiday_work" ? "例: 〇〇様邸の納品" : special ? "例: 慶弔 (祖母の葬儀)" : "例: 私用"} className="field h-14 text-lg" data-testid="punch-apply-reason" />
        </label>

        {alert}
        <button type="submit" disabled={busy} className={buttonClass("primary", "lg", "h-16 w-full text-xl")} data-testid="punch-apply-submit">
          {busy ? <RefreshCw className="h-6 w-6 animate-spin" aria-hidden /> : <Check className="h-6 w-6" aria-hidden />} {changing ? `${kindLabel(kind)}の日付の変更を申請する` : `${kindLabel(kind)}を申請する`}
        </button>
        <p className="text-xs text-ink-3">申請は店長などの承認のあと、{kind === "correction" ? "勤務表に反映されます" : kind === "holiday_work" ? "予定表に「休日出勤」が入り、振休が付きます" : "予定表に「休暇」として入ります"}。店長・本部・管理者の申請はそのまま登録されます。</p>
      </form>

      {info.requests.length > 0 && (
        <div className="mt-5">
          <h3 className="mb-2 text-sm font-semibold text-ink-2">最近の申請</h3>
          <ul className="divide-y divide-line rounded-xl border border-line" data-testid="punch-apply-requests">
            {info.requests.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                <span className="font-medium text-ink">{r.label}</span>
                <span className="text-ink-2">{r.when}</span>
                <span className="text-ink-3">{r.number}</span>
                <span className={`ml-auto rounded-md px-2 py-0.5 text-xs font-medium ${r.status === "approved" ? "bg-good-soft text-good-ink" : r.status === "pending" ? "bg-warn-soft text-warn-ink" : "bg-subtle text-ink-3"}`}>{r.statusLabel}</span>
                {r.change && (
                  <button type="button" onClick={() => startChange(r)} className="inline-flex min-h-10 items-center rounded-lg border border-line px-3 text-sm text-accent hover:bg-subtle" data-testid="punch-apply-change">
                    日付を変更
                  </button>
                )}
                {r.note && <span className="basis-full text-xs text-ink-3">{r.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
