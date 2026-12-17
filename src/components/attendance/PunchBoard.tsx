"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, FilePenLine, Info, TriangleAlert, X } from "lucide-react";
import type { PunchResult } from "@/lib/hr/punch-ops";
import type { PunchRow } from "@/lib/hr/punch-board";
import { Avatar } from "@/components/ui";
import { LiveClock } from "./LiveClock";
import { PunchApply } from "./PunchApply";
import { PunchToggleButton, nextPunch, useRemaining, type PunchKind } from "./PunchToggleButton";

/**
 * 店舗の打刻端末の画面 (お客様のご要望 2026-12-01「■5」)。名前を押す → 打刻のボタンを押す、だけで打刻できる (ログインなし)。
 * 打刻のボタンは 1 つ (お客様のご要望 2026-12-17「■10」): 出勤前は「出勤」、出勤後は「退勤」。押したあと 10 秒間は同じボタンが「取り消す」になり、
 * もう一度押すと直前の打刻を取り消す (同じ端末。PunchToggleButton.tsx)。10 秒たつと一覧に戻る。20 秒ごとに全社員の出退勤を読み直す。
 * 名前を押したあとの「申請する」から 有給休暇・振替休日・打刻修正・休日出勤・その他 (特別休暇) を申請できる (パスワードで本人を確かめる。PunchApply.tsx。お客様のご要望 2026-12-10「■7」)
 *
 * 一晩中開いたままでも朝そのまま使えるように (お客様のご連絡 2026-12-11「■4」):
 * 読み込み・打刻は版が変わっても同じ場所 /api/punch を呼ぶ。つながらないときは数秒後に読み直し、続けて 2 回つながらないときだけ「通信できません」。
 * 画面に戻ったとき・電波が戻ったときもすぐ読み直す。サーバーの版 (build) が新しくなっていたら、誰も操作していないときに画面を読み込み直す
 */

const REFRESH_MS = 20_000;
const BACK_MS = 6_000;
/** 打刻のあと、同じボタンで取り消せる時間 (src/lib/hr/timecard-apply.ts の RESTAMP_UNDO_SECONDS と同じ) */
const RESTAMP_UNDO_MS = 10_000;
/** つながらなかったときの読み直し (3 秒後・10 秒後) */
const RETRY_MS = [3_000, 10_000];
const FETCH_TIMEOUT_MS = 12_000;
/** 長く開いたままの画面は、操作していないときに読み込み直す (つながっているときだけ) */
const MAX_OPEN_MS = 12 * 60 * 60_000;

/** /api/punch を呼ぶ (12 秒で打ち切る)。サーバーの答え (JSON) がなければ投げる */
async function callPunch(body?: { op: "in" | "out" | "undo"; userId: string; kind?: "in" | "out" }): Promise<PunchResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch("/api/punch", {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json", "x-punch": "1" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      credentials: "same-origin",
      signal: ctrl.signal,
    });
    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("application/json")) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as PunchResult;
  } finally {
    clearTimeout(timer);
  }
}

interface Props {
  device: { name: string; storeId: string };
  stores: { id: string; name: string; color: string }[];
  initial: PunchRow[];
  initialNow: string;
  notice?: { tone: "ok" | "error"; text: string };
  /** 勤怠の運用の確認の期間 (この日までの打刻・申請は翌日 0:00 に消える。src/lib/hr/trial-reset.ts) */
  trial?: { until: string; startsOn: string };
  /** この画面を作ったアプリの版 (src/lib/build-id.ts)。サーバーの版が変わったら読み込み直す */
  build?: string;
}

const STATE: Record<PunchRow["state"], { label: string; className: string }> = {
  none: { label: "未出勤", className: "text-ink-3" },
  in: { label: "出勤中", className: "text-good-ink" },
  done: { label: "退勤済み", className: "text-accent-ink" },
  outOnly: { label: "退勤だけ", className: "text-critical-ink" },
};

export function PunchBoard({ device, stores, initial, notice, trial, build }: Props) {
  const [rows, setRows] = useState(initial);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [busy, setBusy] = useState<"in" | "out" | "undo" | null>(null);
  const [done, setDone] = useState<{ ok: boolean; message: string } | null>(notice ? { ok: notice.tone === "ok", message: notice.text } : null);
  /** 直前の打刻 (10 秒のあいだ同じボタンで取り消せる) */
  const [just, setJust] = useState<{ userId: string; kind: PunchKind; until: number; message: string } | null>(null);
  const remaining = useRemaining(just?.until ?? null);
  // 結果の知らせ (?msg= / ?err=) は 1 回だけ: URL から外す (画面の読み込み直し・システムの更新のたびに同じ知らせが出ないように)
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => {
      const u = new URL(window.location.href);
      if (!u.searchParams.has("msg") && !u.searchParams.has("err")) return;
      u.searchParams.delete("msg");
      u.searchParams.delete("err");
      window.history.replaceState(null, "", `${u.pathname}${u.search}${u.hash}`);
    }, 0);
    return () => window.clearTimeout(t);
  }, [notice]);
  const [offline, setOffline] = useState(false);
  const [storeId, setStoreId] = useState("all");
  const [reloadWanted, setReloadWanted] = useState(false);
  const busyRef = useRef(false);
  const backTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadedAt = useRef(0);
  const failures = useRef(0);

  useEffect(() => {
    loadedAt.current = Date.now();
  }, []);

  const apply = useCallback(
    (r: PunchResult) => {
      if (r.unregistered) {
        window.location.reload();
        return;
      }
      if (r.rows) setRows(r.rows);
      // サーバーの版が新しくなった・長く開いたまま → 操作していないときに読み込み直す (下の effect)
      if ((r.build && build && r.build !== build) || (loadedAt.current && Date.now() - loadedAt.current > MAX_OPEN_MS)) setReloadWanted(true);
    },
    [build],
  );

  // 全社員の状況を読み直す (ほかの端末での打刻)。つながらないときは数秒後に読み直し、続けて 2 回だめなときだけ知らせる
  useEffect(() => {
    let retry: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;
    let stopped = false;
    const load = () => {
      if (stopped || inFlight || busyRef.current || document.visibilityState !== "visible") return;
      inFlight = true;
      if (retry) clearTimeout(retry);
      retry = null;
      callPunch()
        .then((r) => {
          failures.current = 0;
          setOffline(false);
          apply(r);
        })
        .catch(() => {
          failures.current += 1;
          if (failures.current >= 2) setOffline(true);
          const wait = RETRY_MS[Math.min(failures.current - 1, RETRY_MS.length - 1)];
          if (!stopped) retry = setTimeout(load, wait);
        })
        .finally(() => {
          inFlight = false;
        });
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    const onShow = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("online", load);
    window.addEventListener("focus", load);
    return () => {
      stopped = true;
      clearInterval(t);
      if (retry) clearTimeout(retry);
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("online", load);
      window.removeEventListener("focus", load);
    };
  }, [apply]);

  // 読み込み直しは、名前を選んでいない・申請の画面を開いていない・打刻の結果を出していないときだけ (操作の途中で画面を消さない)
  useEffect(() => {
    if (reloadWanted && !pickedId && !applying && !busy && !done && !just) window.location.reload();
  }, [reloadWanted, pickedId, applying, busy, done, just]);

  // 打刻のあと 10 秒たったら、取り消しの時間を終えて一覧に戻る (結果の知らせは一覧の上に数秒)
  useEffect(() => {
    if (!just) return;
    const t = setTimeout(() => {
      setJust(null);
      setPickedId(null);
      setDone({ ok: true, message: just.message });
    }, Math.max(0, just.until - Date.now()));
    return () => clearTimeout(t);
  }, [just]);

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
    if (!pickedId || applying || just) return;
    const t = setTimeout(() => setPickedId(null), 30_000);
    return () => clearTimeout(t);
  }, [pickedId, applying, just]);

  const order = useMemo(() => [...stores.filter((s) => s.id === device.storeId), ...stores.filter((s) => s.id !== device.storeId)], [stores, device.storeId]);
  const groups = order.map((s) => ({ store: s, rows: rows.filter((r) => r.storeId === s.id) })).filter((g) => g.rows.length && (storeId === "all" || g.store.id === storeId));
  const picked = rows.find((r) => r.userId === pickedId);

  const run = async (kind: PunchKind, undo = false, userId = pickedId) => {
    if (!userId || busyRef.current) return;
    busyRef.current = true;
    setBusy(undo ? "undo" : kind);
    try {
      const r = await callPunch(undo ? { op: "undo", userId, kind } : { op: kind, userId });
      failures.current = 0;
      setOffline(false);
      apply(r);
      if (r.ok && !undo) {
        // 打刻できた: 10 秒のあいだ、同じボタンで取り消せるようにこの人の画面のまま
        setDone(null);
        setJust({ userId, kind, until: Date.now() + RESTAMP_UNDO_MS, message: r.message });
      } else {
        setJust(null);
        setPickedId(null);
        setDone({ ok: r.ok, message: r.message });
      }
    } catch {
      setOffline(true);
      setJust(null);
      setPickedId(null);
      setDone({ ok: false, message: "通信できませんでした。打刻されていないことがあります。電波・Wi-Fi を確かめて、一覧の時刻を見てから、打刻されていなければもう一度押してください。" });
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
            <button
              type="button"
              onClick={() => {
                setJust(null);
                setPickedId(null);
              }}
              className="inline-flex min-h-12 items-center gap-1 rounded-xl border border-line px-4 text-base text-ink-2 hover:bg-subtle"
            >
              <X className="h-5 w-5" aria-hidden /> {just ? "閉じる" : "やめる"}
            </button>
          </div>
          <div className="mt-5">
            <PunchToggleButton
              next={nextPunch(picked.clockIn, picked.clockOut)}
              recent={just && just.userId === picked.userId ? just.kind : null}
              remaining={just && just.userId === picked.userId ? remaining : 0}
              busy={Boolean(busy)}
              onPress={(kind, undo) => run(kind, undo, picked.userId)}
            />
          </div>
          <button type="button" onClick={() => setApplying(true)} disabled={Boolean(busy) || Boolean(just)} className="mt-4 inline-flex min-h-14 w-full items-center justify-center gap-2 rounded-2xl border border-line bg-subtle/60 text-lg font-medium text-ink hover:bg-subtle" data-testid="punch-apply-start">
            <FilePenLine className="h-6 w-6" aria-hidden /> 申請する (有給・振休・打刻修正・休日出勤・その他)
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
          <p className="text-xs text-ink-3">名前を押して打刻のボタンを押します (出勤前は「出勤」、出勤後は「退勤」。押し間違えたときは 10 秒以内にもう一度押すと取り消せます)。有給休暇・振替休日・打刻修正・休日出勤・特別休暇の申請は、名前を押して「申請する」から (ログインのパスワードで本人を確かめます)。所属の店舗に関係なく、どの店舗の打刻端末でも打刻できます。時刻はサーバーの時刻で記録します。</p>
        </>
      )}
    </main>
  );
}
