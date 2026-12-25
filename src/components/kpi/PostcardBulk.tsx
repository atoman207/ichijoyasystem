"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { Camera, CircleCheck, FileStack, TriangleAlert, X } from "lucide-react";
import { prepareFile } from "@/components/attachments/image-prep";
import { toast } from "@/components/ui/toast";
import { buttonClass } from "@/components/ui";
import Link from "@/components/ui/Link";
import { cancelPostcardUpload, readPostcardPage, registerPostcardRows, splitPostcardPage, type PostcardActionResult } from "@/lib/actions/survey-bulk";
import type { PostcardFixField, PostcardRow } from "@/lib/survey-bulk";

/**
 * アンケート読み込み (お客様のご要望 2026-12-25「年度を選択 → 撮影・スキャンした画像をアップロード だけで完了するのが理想」)。
 * 1. 年度を押す  2. 撮影する・写真 / PDF を選ぶ → 写真・ページごとに はがき 1 枚ずつに分けて AI が読み取り、はっきり読めたものはその場で登録する
 * 3. 読み取れないところのあるはがきだけを、この画面の一覧で写真を見ながら直し、下のボタンでまとめて登録する (1 枚ずつ画面を開かない)
 */

const ACCEPT = "application/pdf,.pdf,image/jpeg,image/png,image/webp";
const OK_TYPE = /^(application\/pdf|image\/(jpeg|png|webp))$/;
const MAX = Math.floor(9.5 * 1024 * 1024);
/** 区切り (写真・ページ) を同時にいくつ */
const SPLIT_PARALLEL = 2;
/** はがきの読み取りを同時に何枚 (1 枚ずつ AI。同時を増やすとまとめての待ち時間が短くなる) */
const READ_PARALLEL = 5;
/**
 * 写真の縮小の上限: 何枚か並べて撮った写真でも はがき 1 枚ずつを細かく読めるよう、ふつうの書類取込 (375 万画素) より大きいまま送る
 * (1,600 万画素まで = iPhone の Safari で縮小できる上限より小さく。1 ファイル 9 MB まで)
 */
const PHOTO_LIMITS = { maxEdge: 5200, maxPixels: 16_000_000, maxBytes: 9 * 1024 * 1024 };

/** 並べて動かす (同時に n 個まで) */
async function runPool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

export interface ReaderYear {
  fy: number;
  label: string;
  range: string;
}

export interface SharedCard {
  id: string;
  no: string;
  scores: string;
  staff: string;
  photoId?: string;
}

interface Edit {
  postcardNo: string;
  storeId: string;
  scores: number[];
  salesUserIds: string[];
  deliveryUserIds: string[];
}

interface ReadResult {
  registered: PostcardActionResult[];
  duplicates: PostcardActionResult[];
  check: number;
}

const editOf = (r: PostcardRow): Edit => ({ postcardNo: r.postcardNo ?? "", storeId: r.storeId, scores: r.status === "failed" ? [0, 0, 0, 0] : [...r.scores], salesUserIds: r.salesUserIds, deliveryUserIds: r.deliveryUserIds });

/** 担当の選択 (選んだ人だけを出し、足すときだけ一覧を開く) */
function StaffPick({ label, ids, onChange, staff, storeId, warn, disabled, testId }: { label: string; ids: string[]; onChange: (ids: string[]) => void; staff: { id: string; name: string; storeId: string }[]; storeId: string; warn: boolean; disabled: boolean; testId: string }) {
  const nameOf = (id: string) => staff.find((s) => s.id === id)?.name ?? id;
  const rest = staff.filter((s) => !ids.includes(s.id));
  return (
    <div className="min-w-0">
      <span className={clsx("label", warn && "font-semibold text-warn-ink")}>{label}</span>
      <div className={clsx("flex min-h-11 flex-wrap items-center gap-1.5 rounded-lg border px-2 py-1.5", warn ? "border-warn bg-warn-soft/40" : "border-line bg-panel")} data-testid={testId}>
        {ids.map((id) => (
          <button key={id} type="button" disabled={disabled} onClick={() => onChange(ids.filter((x) => x !== id))} className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-1 text-sm text-accent-ink hover:bg-subtle" aria-label={`${nameOf(id)}さんを外す`}>
            {nameOf(id)}
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        ))}
        <select value="" disabled={disabled} onChange={(e) => e.target.value && onChange([...ids, e.target.value])} aria-label={`${label}を足す`} className="h-8 min-w-0 flex-1 bg-transparent text-sm text-ink-3 outline-none">
          <option value="">{ids.length ? "＋ 足す" : "選んでください"}</option>
          {[...rest.filter((s) => s.storeId === storeId), ...rest.filter((s) => s.storeId !== storeId)].map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

/** はがきの写真 (押すと画面いっぱいに大きく。画面は移らない) */
function CardPhoto({ id, alt, onOpen, className }: { id: string; alt: string; onOpen: (id: string) => void; className?: string }) {
  return (
    <button type="button" onClick={() => onOpen(id)} className={clsx("block overflow-hidden rounded-lg border border-line bg-subtle", className)} title="押すと大きくします">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={`/api/attachments/${id}`} alt={alt} loading="lazy" className="mx-auto max-h-80 w-full object-contain" />
    </button>
  );
}

export function PostcardBulk({ rows, shared, staff, stores, years, storeId, aiReady }: { rows: PostcardRow[]; shared: Record<string, SharedCard[]>; staff: { id: string; name: string; storeId: string }[]; stores: { id: string; name: string }[]; years: ReaderYear[]; storeId: string; aiReady: boolean }) {
  const router = useRouter();
  const pick = useRef<HTMLInputElement>(null);
  const shoot = useRef<HTMLInputElement>(null);
  const resultRef = useRef<HTMLDivElement>(null);
  const [fy, setFy] = useState<number | null>(null);
  const [busy, setBusy] = useState<{ done: number; total: number; step: "send" | "split" | "read" } | null>(null);
  const [over, setOver] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [result, setResult] = useState<ReadResult | null>(null);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [skip, setSkip] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [zoom, setZoom] = useState<string | null>(null);
  const year = years.find((y) => y.fy === fy);
  const storeName = (id: string) => stores.find((s) => s.id === id)?.name ?? "";
  const names = (ids: string[]) => ids.map((id) => staff.find((s) => s.id === id)?.name ?? "").filter(Boolean).join("・") || "担当なし";

  // 読み取り中に画面を閉じると、残りのはがきが読み取られないため確かめる
  useEffect(() => {
    if (!busy) return;
    const stop = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", stop);
    return () => window.removeEventListener("beforeunload", stop);
  }, [busy]);
  useEffect(() => {
    if (!zoom) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setZoom(null);
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [zoom]);

  async function readAll(list: File[]) {
    if (!year) return;
    const files = list.filter((f) => OK_TYPE.test(f.type) || /\.(pdf|jpe?g|png|webp)$/i.test(f.name));
    const out: string[] = [];
    if (list.length - files.length) out.push(`写真 (JPEG・PNG・WebP)・PDF ではないファイルが ${list.length - files.length} 個あったため、読み取っていません。`);
    const got: ReadResult = { registered: [], duplicates: [], check: 0 };
    let done = 0;
    let total = files.length;
    setResult(null);
    setNotes([]);
    setBusy({ done, total, step: "send" });
    for (const f of files) {
      let key = "";
      let pages = 0;
      const failed = (why: string) => {
        out.push(`${f.name}: ${why}`);
        done += 1;
        setBusy({ done, total, step: "send" });
      };
      try {
        const prep = f.type.startsWith("image/") ? (await prepareFile(f, PHOTO_LIMITS)).file : f;
        if (prep.size > MAX) {
          failed(`${(prep.size / 1048576).toFixed(1)} MB あります (1 ファイル 9.5 MB まで)`);
          continue;
        }
        const fd = new FormData();
        fd.set("file", prep, f.name);
        fd.set("storeId", storeId);
        fd.set("fiscalYear", String(year.fy));
        const res = await fetch("/api/kpi/postcards", { method: "POST", body: fd });
        const j = (await res.json().catch(() => ({}))) as { ok?: boolean; key?: string; pages?: number; error?: string };
        if (!res.ok || !j.ok || !j.key) {
          failed(j.error ?? "送れませんでした");
          continue;
        }
        key = j.key;
        pages = j.pages ?? 1;
      } catch {
        failed("送れませんでした (通信を確かめてください)");
        continue;
      }
      try {
        // 1. 写真・ページを はがき 1 枚ずつに分ける (何枚か並べて撮影・スキャンしたもの)。分けられなければ全体を 1 枚として読む
        setBusy({ done, total, step: "split" });
        const tasks: { page: number; card?: number }[] = [];
        await runPool(
          Array.from({ length: pages }, (_, i) => i + 1),
          SPLIT_PARALLEL,
          async (p) => {
            try {
              const r = await splitPostcardPage(key, p);
              if (!r.ok) {
                out.push(r.message);
                return;
              }
              if (r.message && r.cards === 0) out.push(r.message);
              if (r.cards > 0) for (let c = 1; c <= r.cards; c++) tasks.push({ page: p, card: c });
              else tasks.push({ page: p });
            } catch {
              tasks.push({ page: p });
            }
          },
        );
        tasks.sort((a, b) => a.page - b.page || (a.card ?? 0) - (b.card ?? 0));
        // 全体の枚数を、分けた はがきの枚数にする
        total += tasks.length - 1;
        if (!tasks.length) done += 1;
        setBusy({ done, total, step: "read" });
        // 2. 1 枚ずつ読み取る (はっきり読めたものはサーバーがその場で登録する)
        await runPool(tasks, READ_PARALLEL, async (t) => {
          try {
            const r = await readPostcardPage(key, t.page, t.card);
            if (!r.ok) out.push(r.message);
            else if (r.outcome === "registered") got.registered.push(r);
            else if (r.outcome === "duplicate") got.duplicates.push(r);
            else got.check += 1;
          } catch {
            out.push(`${f.name}${pages > 1 ? ` (${t.page} ページ目)` : ""}${t.card ? ` の ${t.card} 枚目` : ""}: 読み取りの途中で止まりました。もう一度選んでください`);
          }
          done += 1;
          setBusy({ done, total, step: "read" });
        });
      } finally {
        // 一時保存 (預けたファイル・分けた はがきの画像) を消す
        await cancelPostcardUpload(key).catch(() => undefined);
      }
    }
    setBusy(null);
    setNotes(out);
    setResult(got);
    if (pick.current) pick.current.value = "";
    if (shoot.current) shoot.current.value = "";
    router.refresh();
    setTimeout(() => resultRef.current?.scrollIntoView({ block: "start", behavior: "smooth" }), 100);
  }

  const set = (r: PostcardRow, patch: Partial<Edit>) => {
    setEdits((all) => ({ ...all, [r.docId]: { ...(all[r.docId] ?? editOf(r)), ...patch } }));
    setErrors((all) => ({ ...all, [r.docId]: "" }));
  };
  const live = rows.filter((r) => !skip.includes(r.docId));
  const register = async () => {
    setSaving(true);
    const list = live.map((r) => ({ docId: r.docId, ...(edits[r.docId] ?? editOf(r)), compared: r.sharedSurveyIds.length > 0, noStaffOk: (errors[r.docId] ?? "").includes("担当なしで登録") }));
    const res = await registerPostcardRows(list, skip.filter((id) => rows.some((r) => r.docId === id))).catch(() => null);
    setSaving(false);
    if (!res) {
      toast.error("登録できませんでした。通信を確かめて、もう一度押してください。");
      return;
    }
    setErrors(Object.fromEntries(res.errors.map((e) => [e.docId, e.message])));
    if (res.ok) toast.success(res.message);
    else toast.warn(res.message);
    router.refresh();
    const first = res.errors[0]?.docId;
    if (first) setTimeout(() => document.getElementById(`pc-${first}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 300);
  };

  const stepNo = (n: number, on: boolean) => <span className={clsx("inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm font-bold", on ? "bg-accent text-white" : "bg-subtle text-ink-3")}>{n}</span>;

  return (
    <div className="@container space-y-5" data-testid="postcard-bulk">
      {busy ? (
        <div className="rounded-2xl border border-line bg-panel px-5 py-8 text-center" data-testid="postcard-bulk-progress" role="status">
          <p className="text-lg font-semibold text-ink">{busy.step === "send" ? "写真を送っています" : busy.step === "split" ? "はがきを 1 枚ずつに分けています" : "読み取っています"}</p>
          <p className="mt-1 text-2xl font-bold text-accent tnum">
            {busy.done} / {busy.total} 枚
          </p>
          <div className="mx-auto mt-3 h-3 max-w-md rounded-full bg-subtle">
            <div className="h-3 rounded-full bg-accent transition-[width]" style={{ width: `${busy.total ? Math.round((busy.done / busy.total) * 100) : 0}%` }} />
          </div>
          <p className="mt-3 text-sm text-ink-2">終わるまで、この画面を開いたままお待ちください。</p>
        </div>
      ) : (
        <div className="space-y-5 rounded-2xl border border-line bg-panel p-5">
          <section>
            <h2 className="flex items-center gap-2 text-base font-semibold text-ink">{stepNo(1, true)} 年度を選ぶ</h2>
            <div className="mt-3 grid grid-cols-1 gap-2 @xl:grid-cols-2" role="radiogroup" aria-label="年度">
              {years.map((y) => (
                <button key={y.fy} type="button" role="radio" aria-checked={fy === y.fy} data-testid={`reader-year-${y.fy}`} onClick={() => setFy(y.fy)} className={clsx("rounded-xl border-2 px-4 py-3 text-left", fy === y.fy ? "border-accent bg-accent-soft" : "border-line hover:bg-subtle")}>
                  <span className="block text-lg font-bold text-ink">{y.label}</span>
                  <span className="block text-sm text-ink-2">{y.range}</span>
                </button>
              ))}
            </div>
          </section>
          <section>
            <h2 className={clsx("flex items-center gap-2 text-base font-semibold", year ? "text-ink" : "text-ink-3")}>{stepNo(2, Boolean(year))} はがきを読み込む</h2>
            {year && (
              <div
                data-testid="postcard-bulk-drop"
                onDragOver={(e) => {
                  if (!e.dataTransfer.types.includes("Files")) return;
                  e.preventDefault();
                  setOver(true);
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  if (!e.dataTransfer.files.length) return;
                  e.preventDefault();
                  setOver(false);
                  if (aiReady) void readAll([...e.dataTransfer.files]);
                }}
                className={clsx("mt-3 grid grid-cols-1 gap-2 rounded-xl @xl:grid-cols-2", over && "outline-2 outline-accent outline-dashed")}
              >
                <label className={clsx(buttonClass("primary", "lg", aiReady ? "cursor-pointer" : "pointer-events-none opacity-60"), "h-16 justify-center text-base")}>
                  <Camera aria-hidden /> 撮影する
                  <input ref={shoot} type="file" accept="image/*" capture="environment" className="sr-only" disabled={!aiReady} onChange={(e) => e.target.files?.length && void readAll([...e.target.files])} />
                </label>
                <label className={clsx(buttonClass("primary", "lg", aiReady ? "cursor-pointer" : "pointer-events-none opacity-60"), "h-16 justify-center text-base")}>
                  <FileStack aria-hidden /> 写真・スキャンを選ぶ
                  <input ref={pick} data-testid="postcard-bulk-files" type="file" accept={ACCEPT} multiple className="sr-only" disabled={!aiReady} onChange={(e) => e.target.files?.length && void readAll([...e.target.files])} />
                </label>
                <p className="text-sm text-ink-2 @xl:col-span-2">何枚か並べて撮った写真も、1 枚ずつに分けて読み取ります。</p>
              </div>
            )}
          </section>
        </div>
      )}

      <div ref={resultRef} className="scroll-mt-24 space-y-3">
        {result && (
          <div className="rounded-2xl border border-good/40 bg-good-soft px-5 py-4" data-testid="reader-result" role="status">
            <p className="flex items-center gap-2 text-lg font-bold text-good-ink">
              <CircleCheck className="h-6 w-6 shrink-0" aria-hidden />
              {result.registered.length ? `${result.registered.length} 枚を登録しました` : "そのまま登録できたはがきはありません"}
            </p>
            {result.check > 0 && <p className="mt-1 text-sm font-semibold text-ink">確認が必要なはがきが {result.check} 枚あります。下の一覧で直してください。</p>}
            {result.duplicates.length > 0 && <p className="mt-1 text-sm text-ink-2">登録済みと同じはがきが {result.duplicates.length} 枚あり、二重に登録していません (No.{result.duplicates.map((x) => x.card?.no || "-").join("・")})。</p>}
            {result.registered.length > 0 && (
              <details className="mt-2 text-sm text-ink-2">
                <summary className="cursor-pointer">登録した内容を見る</summary>
                <ul className="mt-1 space-y-1" data-testid="reader-registered">
                  {result.registered.map((x) => (
                    <li key={x.docId} className="flex flex-wrap gap-x-3">
                      <Link href={`/kpi/surveys/${x.card?.surveyId}`} className="font-medium text-accent-ink underline">
                        No.{x.card?.no || "-"}
                      </Link>
                      <span>{storeName(x.card?.storeId ?? "")}</span>
                      <span className="tnum">{x.card?.scores.map((n, i) => `${"①②③④"[i]}${n}`).join(" ")}</span>
                      <span>
                        営業 {names(x.card?.salesUserIds ?? [])} / 工事 {names(x.card?.deliveryUserIds ?? [])}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
        {notes.length > 0 && (
          <ul className="space-y-0.5 rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn-ink" data-testid="postcard-bulk-notes">
            {notes.slice(0, 30).map((l, i) => (
              <li key={i}>・{l}</li>
            ))}
          </ul>
        )}
      </div>

      {rows.length > 0 && !busy && (
        <section data-testid="reader-check">
          <h2 className="text-base font-semibold text-ink">確認が必要なはがき {rows.length} 枚</h2>
          <p className="mt-0.5 text-sm text-ink-2">黄色のところを写真と見比べて、違っていれば直してください。直し終わったら、下のボタンでまとめて登録します。</p>
          <ul className="mt-3 space-y-3" data-testid="postcard-bulk-rows">
            {rows.map((r) => {
              const v = edits[r.docId] ?? editOf(r);
              const off = skip.includes(r.docId);
              const warn = (k: PostcardFixField) => !off && r.fix.includes(k);
              const field = (k: PostcardFixField) => clsx("field h-11 text-base", warn(k) && "border-warn bg-warn-soft/40");
              const others = shared[r.docId] ?? [];
              return (
                <li key={r.docId} id={`pc-${r.docId}`} data-testid="postcard-bulk-row" data-status={r.status} className={clsx("rounded-2xl border bg-panel p-3", errors[r.docId] ? "border-critical" : "border-line", off && "opacity-60")}>
                  <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
                    <div className={clsx("grid gap-2", others.length > 0 ? "grid-cols-2 @3xl:grid-cols-1" : "grid-cols-1")}>
                      {r.attachmentId ? (
                        <div>
                          {others.length > 0 && <p className="mb-1 text-xs font-semibold text-ink">今回のはがき</p>}
                          <CardPhoto id={r.attachmentId} alt={`はがき No.${r.postcardNo ?? "-"}`} onOpen={setZoom} className="w-full" />
                        </div>
                      ) : (
                        <p className="rounded-lg bg-subtle p-4 text-center text-sm text-ink-3">写真がありません</p>
                      )}
                      {others.map((o) => (
                        <div key={o.id} data-testid="reader-shared">
                          <p className="mb-1 text-xs font-semibold text-ink">登録済みの No.{o.no}</p>
                          {o.photoId && <CardPhoto id={o.photoId} alt={`登録済みのはがき No.${o.no}`} onOpen={setZoom} className="w-full" />}
                          <p className="mt-1 text-xs text-ink-2">
                            {o.scores} · {o.staff}
                          </p>
                        </div>
                      ))}
                    </div>
                    <div className="min-w-0 space-y-3">
                      {errors[r.docId] && (
                        <p className="rounded-lg bg-critical-soft px-3 py-2 text-sm font-semibold text-critical-ink" role="alert">
                          {errors[r.docId]}
                        </p>
                      )}
                      {!off && r.reasons.length > 0 && (
                        <ul className="space-y-0.5 text-sm text-warn-ink">
                          {r.reasons.slice(0, 4).map((x, i) => (
                            <li key={i} className="flex gap-1.5">
                              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                              {x}
                            </li>
                          ))}
                        </ul>
                      )}
                      <div className="grid grid-cols-2 gap-3">
                        <label className="block min-w-0">
                          <span className={clsx("label", warn("no") && "font-semibold text-warn-ink")}>はがき No.</span>
                          <input value={v.postcardNo} disabled={off || saving} onChange={(e) => set(r, { postcardNo: e.target.value })} className={field("no")} data-testid="row-no" autoComplete="off" />
                        </label>
                        <label className="block min-w-0">
                          <span className={clsx("label", warn("store") && "font-semibold text-warn-ink")}>店舗</span>
                          <select value={v.storeId} disabled={off || saving} onChange={(e) => set(r, { storeId: e.target.value })} className={field("store")} data-testid="row-store">
                            {!stores.some((s) => s.id === v.storeId) && <option value={v.storeId}>選んでください</option>}
                            {stores.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <div className="grid grid-cols-4 gap-2">
                        {["① 電話", "② 営業", "③ 職人", "④ 仕上"].map((label, i) => (
                          <label key={label} className="block min-w-0">
                            <span className={clsx("label whitespace-nowrap", warn("scores") && "font-semibold text-warn-ink")}>{label}</span>
                            <select value={v.scores[i] || ""} disabled={off || saving} onChange={(e) => set(r, { scores: v.scores.map((n, j) => (j === i ? Number(e.target.value) : n)) })} className={clsx(field("scores"), "text-center font-semibold")} data-testid={`row-score-${i + 1}`}>
                              {!v.scores[i] && <option value="">-</option>}
                              {[5, 4, 3, 2, 1].map((n) => (
                                <option key={n} value={n}>
                                  {n}
                                </option>
                              ))}
                            </select>
                          </label>
                        ))}
                      </div>
                      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
                        <StaffPick label="営業担当" testId="row-sales" ids={v.salesUserIds} onChange={(ids) => set(r, { salesUserIds: ids })} staff={staff} storeId={v.storeId} warn={warn("sales")} disabled={off || saving} />
                        <StaffPick label="工事担当" testId="row-delivery" ids={v.deliveryUserIds} onChange={(ids) => set(r, { deliveryUserIds: ids })} staff={staff} storeId={v.storeId} warn={warn("delivery")} disabled={off || saving} />
                      </div>
                      <button type="button" disabled={saving} onClick={() => setSkip((all) => (off ? all.filter((x) => x !== r.docId) : [...all, r.docId]))} className="text-sm text-ink-2 underline" data-testid="row-skip">
                        {off ? "やっぱり登録する" : "このはがきは登録しない"}
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
          {/* 一覧のどこを見ていても押せるように、画面の下 (「質問する」などの固定のボタンの上) に付けておく */}
          <div className="sticky bottom-20 z-20 mt-3 flex justify-end">
            <button type="button" onClick={() => void register()} disabled={saving} className={clsx(buttonClass("primary", "lg"), "h-14 w-full justify-center px-6 text-base shadow-lg @xl:w-auto")} data-testid="reader-register">
              {saving ? "登録しています…" : live.length ? `確認した ${live.length} 枚を登録する` : `${rows.length} 枚を一覧から外す`}
            </button>
          </div>
        </section>
      )}

      {zoom && (
        <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/80 p-2" role="dialog" aria-modal="true" aria-label="はがきの写真" onClick={() => setZoom(null)} data-testid="reader-zoom">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/attachments/${zoom}`} alt="はがきの写真" className="max-h-full max-w-full object-contain" />
          <button type="button" onClick={() => setZoom(null)} className="absolute top-3 right-3 inline-flex h-11 items-center gap-1 rounded-full bg-white px-4 text-sm font-semibold text-ink" autoFocus>
            <X className="h-4 w-4" aria-hidden /> 閉じる
          </button>
        </div>
      )}
    </div>
  );
}
