"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, FilePenLine, Info, LogIn, LogOut, RefreshCw, TriangleAlert, Undo2, X } from "lucide-react";
import { punch, punchBoard, undoPunch, type PunchResult } from "@/lib/actions/punch";
import type { PunchRow } from "@/lib/hr/punch-board";
import { Avatar } from "@/components/ui";
import { LiveClock } from "./LiveClock";
import { PunchApply } from "./PunchApply";

/**
 * 店舗の打刻端末の画面 (お客様のご要望 2026-12-01「■5」)。名前を押す → 出勤 / 退勤 を押す、だけで打刻できる (ログインなし)。
 * 押したあとは数秒で一覧に戻り、押し間違いは「取り消す」(同じ端末・5 分以内)。20 秒ごとに全社員の出退勤を読み直す。
 * 名前を押したあとの「申請する」から 有給休暇・振替休日・打刻修正・休日出勤 を申請できる (パスワードで本人を確かめる。PunchApply.tsx。お客様のご要望 2026-12-10「■7」)
 */

const REFRESH_MS = 20_000;
const BACK_MS = 6_000;

interface Props {
  device: { name: string; storeId: string };
  stores: { id: string; name: string; color: string }[];
  initial: PunchRow[];
  initialNow: string;
  notice?: { tone: "ok" | "error"; text: string };
  /** 勤怠の運用の確認の期間 (この日までの打刻・申請は翌日 0:00 に消える。src/lib/hr/trial-reset.ts) */
  trial?: { until: string; startsOn: string };
}

const STATE: Record<PunchRow["state"], { label: string; className: string }> = {
  none: { label: "未出勤", className: "text-ink-3" },
  in: { label: "出勤中", className: "text-good-ink" },
  done: { label: "退勤済み", className: "text-accent-ink" },
  outOnly: { label: "退勤だけ", className: "text-critical-ink" },
};

export function PunchBoard({ device, stores, initial, notice, trial }: Props) {
  const [rows, setRows] = useState(initial);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [busy, setBusy] = useState<"in" | "out" | "undo" | null>(null);
  const [done, setDone] = useState<{ ok: boolean; message: string; userId?: string; kind?: "in" | "out" } | null>(notice ? { ok: notice.tone === "ok", message: notice.text } : null);
  const [offline, setOffline] = useState(false);
  const [storeId, setStoreId] = useState("all");
  const busyRef = useRef(false);
  const backTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const apply = useCallback((r: PunchResult) => {
    if (r.unregistered) {
      window.location.reload();
      return;
    }
    if (r.rows) setRows(r.rows);
  }, []);

  // 全社員の状況を読み直す (ほかの端末での打刻)。つながらないときは知らせる
  useEffect(() => {
    const load = () => {
      if (busyRef.current || document.visibilityState !== "visible") return;
      punchBoard()
        .then((r) => {
          setOffline(false);
          apply(r);
        })
        .catch(() => setOffline(true));
    };
    const t = setInterval(load, REFRESH_MS);
    const onShow = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [apply]);

  const backSoon = useCallback(() => {
    if (backTimer.current) clearTimeout(backTimer.current);
    backTimer.current = setTimeout(() => setDone(null), BACK_MS);
  }, []);
  useEffect(() => {
    if (done) backSoon();
    return () => {
      if (backTimer.current) clearTimeout(backTimer.current);
    };
  }, [done, backSoon]);

  // 名前を押したまま離れたとき (打刻しないまま 30 秒) は一覧に戻す
  useEffect(() => {
    if (!pickedId || applying) return;
    const t = setTimeout(() => setPickedId(null), 30_000);
    return () => clearTimeout(t);
  }, [pickedId, applying]);

  const order = useMemo(() => [...stores.filter((s) => s.id === device.storeId), ...stores.filter((s) => s.id !== device.storeId)], [stores, device.storeId]);
  const groups = order.map((s) => ({ store: s, rows: rows.filter((r) => r.storeId === s.id) })).filter((g) => g.rows.length && (storeId === "all" || g.store.id === storeId));
  const picked = rows.find((r) => r.userId === pickedId);

  const run = async (kind: "in" | "out", undo = false, userId = pickedId) => {
    if (!userId || busyRef.current) return;
    busyRef.current = true;
    setBusy(undo ? "undo" : kind);
    try {
      const r = undo ? await undoPunch(userId, kind) : await punch(userId, kind);
      setOffline(false);
      apply(r);
      setPickedId(null);
      setDone({ ok: r.ok, message: r.message, ...(r.ok && !undo ? { userId, kind } : {}) });
    } catch {
      setOffline(true);
      setDone({ ok: false, message: "通信できませんでした。打刻は記録されていません。電波・Wi-Fi を確かめて、もう一度押してください。" });
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  return (
    <main className="mx-auto w-full max-w-5xl px-4 pb-10 pt-4" data-testid="punch-board">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="text-sm text-ink-2">
          打刻端末 <span className="font-semibold text-ink">{device.name}</span>
        </div>
        {offline && (
          <span className="inline-flex items-center gap-1 rounded-lg bg-critical-soft px-2.5 py-1 text-sm font-medium text-critical-ink" role="alert">
            <TriangleAlert className="h-4 w-4" aria-hidden /> 通信できません
          </span>
        )}
      </div>
      <div className="my-3">
        <LiveClock />
      </div>
      {trial && (
        <p className="mb-3 flex items-start gap-2 rounded-xl border border-info/40 bg-info-soft px-3 py-2.5 text-sm text-info-ink" data-testid="punch-trial">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            {Number(trial.until.slice(5, 7))}月{Number(trial.until.slice(8))}日までの打刻・申請は、運用を確かめるための記録です。{Number(trial.startsOn.slice(5, 7))}月{Number(trial.startsOn.slice(8))}日 0:00 にすべて消え、{Number(trial.startsOn.slice(5, 7))}月{Number(trial.startsOn.slice(8))}日からの打刻・申請が正式な勤怠の記録になります (移行した有給・振休の残日数と設定は残ります)。
          </span>
        </p>
      )}

      {done && (
        <div className={`mb-4 flex flex-wrap items-center gap-3 rounded-2xl border-2 px-4 py-4 text-lg font-semibold ${done.ok ? "border-good/50 bg-good-soft text-good-ink" : "border-critical/50 bg-critical-soft text-critical-ink"}`} role="status" aria-live="assertive" data-testid="punch-done">
          {done.ok ? <Check className="h-7 w-7 shrink-0" aria-hidden /> : <TriangleAlert className="h-7 w-7 shrink-0" aria-hidden />}
          <span className="min-w-0 flex-1 whitespace-pre-wrap">{done.message}</span>
          {done.ok && done.userId && done.kind && (
            <button type="button" onClick={() => run(done.kind!, true, done.userId!)} disabled={Boolean(busy)} className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-line bg-panel px-4 text-sm font-medium text-ink disabled:opacity-50" data-testid="punch-undo">
              <Undo2 className="h-4 w-4" aria-hidden /> 押し間違いを取り消す
            </button>
          )}
          <button type="button" onClick={() => setDone(null)} className="inline-flex h-11 w-11 items-center justify-center rounded-xl text-ink-3 hover:bg-panel" aria-label="閉じる">
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>
      )}

      {picked && applying ? (
        <PunchApply
          person={{ userId: picked.userId, name: picked.name, avatar: picked.avatar }}
          onClose={() => {
            setApplying(false);
            setPickedId(null);
          }}
        />
      ) : picked ? (
        <section className="rounded-2xl border border-line bg-panel p-5 shadow-card" data-testid="punch-person">
          <div className="flex items-center gap-4">
            <Avatar name={picked.name} id={picked.userId} size={64} src={picked.avatar} />
            <div className="min-w-0 flex-1">
              <div className="text-2xl font-semibold text-ink">{picked.name}</div>
              <div className={`text-base ${STATE[picked.state].className}`}>
                {STATE[picked.state].label}
                {picked.clockIn ? ` ${picked.clockIn}` : ""}
                {picked.state === "in" ? "〜" : picked.clockOut ? `〜${picked.clockOut}` : ""}
              </div>
              {picked.special && <div className="text-sm text-ink-2">今日の勤務時間: {picked.special}</div>}
            </div>
            <button type="button" onClick={() => setPickedId(null)} className="inline-flex min-h-12 items-center gap-1 rounded-xl border border-line px-4 text-base text-ink-2 hover:bg-subtle">
              <X className="h-5 w-5" aria-hidden /> やめる
            </button>
          </div>
          <div className="mt-5 grid grid-cols-2 gap-4">
            <button type="button" onClick={() => run("in")} disabled={Boolean(busy) || Boolean(picked.clockIn)} className="inline-flex h-28 items-center justify-center gap-3 rounded-2xl bg-accent text-2xl font-semibold text-white shadow-card hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-30" data-testid="punch-in">
              {busy === "in" ? <RefreshCw className="h-8 w-8 animate-spin" aria-hidden /> : <LogIn className="h-8 w-8" aria-hidden />} 出勤
            </button>
            <button type="button" onClick={() => run("out")} disabled={Boolean(busy) || Boolean(picked.clockOut)} className="inline-flex h-28 items-center justify-center gap-3 rounded-2xl border-2 border-accent bg-panel text-2xl font-semibold text-accent-ink hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-30" data-testid="punch-out">
              {busy === "out" ? <RefreshCw className="h-8 w-8 animate-spin" aria-hidden /> : <LogOut className="h-8 w-8" aria-hidden />} 退勤
            </button>
          </div>
          <button type="button" onClick={() => setApplying(true)} disabled={Boolean(busy)} className="mt-4 inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl border border-line bg-subtle/60 text-lg font-medium text-ink hover:bg-subtle" data-testid="punch-apply-start">
            <FilePenLine className="h-6 w-6" aria-hidden /> 申請する (有給休暇・振替休日・打刻修正・休日出勤)
          </button>
          {(picked.clockIn || picked.clockOut) && <p className="mt-3 text-sm text-ink-3">打刻済みの時刻を直すときは「申請する」→「打刻修正」で申請します。</p>}
        </section>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap gap-2" role="tablist" aria-label="店舗">
            {[{ id: "all", name: "全員", color: "" }, ...order].filter((s) => s.id === "all" || rows.some((r) => r.storeId === s.id)).map((s) => (
              <button key={s.id} type="button" role="tab" aria-selected={storeId === s.id} onClick={() => setStoreId(s.id)} className={`min-h-11 rounded-xl border px-4 text-sm font-medium ${storeId === s.id ? "border-accent bg-accent text-white" : "border-line bg-panel text-ink-2 hover:bg-subtle"}`}>
                {s.name}
              </button>
            ))}
          </div>
          {groups.map((g) => (
            <section key={g.store.id} className="mb-5">
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold text-ink-2">
                <span className="inline-block h-3 w-3 rounded-full" style={{ background: g.store.color }} aria-hidden /> {g.store.name}
              </h2>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {g.rows.map((r) => (
                  <button key={r.userId} type="button" onClick={() => { setDone(null); setPickedId(r.userId); }} className="flex min-h-20 items-center gap-3 rounded-2xl border border-line bg-panel px-3 py-2.5 text-left shadow-card hover:border-accent/60 hover:bg-accent-soft/30" data-testid="punch-staff" data-user={r.userId}>
                    <Avatar name={r.name} id={r.userId} size={48} src={r.avatar} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-lg font-semibold text-ink">{r.name}</span>
                      <span className={`block text-sm ${STATE[r.state].className}`}>
                        {STATE[r.state].label}
                        {r.off && r.state === "none" ? ` (${r.off === "day" ? "休暇" : r.off === "am" ? "午前 休暇" : "午後 休暇"})` : ""}
                      </span>
                    </span>
                    <span className="shrink-0 text-right text-sm tabular-nums text-ink-2">
                      <span className="block">{r.clockIn ? `出 ${r.clockIn}` : ""}</span>
                      <span className="block">{r.clockOut ? `退 ${r.clockOut}` : ""}</span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          ))}
          <p className="text-xs text-ink-3">名前を押して「出勤」「退勤」を押します。有給休暇・振替休日・打刻修正・休日出勤の申請は、名前を押して「申請する」から (ログインのパスワードで本人を確かめます)。所属の店舗に関係なく、どの店舗の打刻端末でも打刻できます。時刻はサーバーの時刻で記録します。</p>
        </>
      )}
    </main>
  );
}
