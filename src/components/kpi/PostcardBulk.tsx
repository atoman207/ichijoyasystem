"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Camera, CheckCircle2, FileStack, Pencil, Trash2, Upload } from "lucide-react";
import { prepareFile } from "@/components/attachments/image-prep";
import { toast } from "@/components/ui/toast";
import { Badge, buttonClass } from "@/components/ui";
import Link from "@/components/ui/Link";
import { cancelPostcardUpload, discardPostcards, readPostcardPage, registerPostcards } from "@/lib/actions/survey-bulk";
import type { PostcardRow, PostcardStatus } from "@/lib/survey-bulk";

/**
 * アンケートはがきをまとめて読み取る (お客様のご要望 2026-12-10「■9」)。
 * 写真 (何枚でも)・複合機でスキャンした PDF (1 ページ = 1 枚) を選ぶ → 1 枚ずつ AI で読み取る (同時に 2 枚) →
 * 一覧で 案件・店舗・担当・二重登録 を確かめ → 「登録できる」はがきをまとめて登録。要確認のはがきは「確認・修正」(書類取込の画面) か、選んで登録
 */

const ACCEPT = "application/pdf,.pdf,image/jpeg,image/png,image/webp";
const OK_TYPE = /^(application\/pdf|image\/(jpeg|png|webp))$/;
const MAX = Math.floor(9.5 * 1024 * 1024);
const PARALLEL = 2;

const STATUS: Record<PostcardStatus, { label: string; tone: "good" | "warn" | "neutral" | "critical" }> = {
  ready: { label: "登録できます", tone: "good" },
  check: { label: "要確認", tone: "warn" },
  duplicate: { label: "登録済みと同じはがき", tone: "neutral" },
  failed: { label: "読み取れません", tone: "critical" },
  blocked: { label: "権限なし", tone: "critical" },
};
const HOW: Record<PostcardRow["orderHow"], string> = { ref: "受注番号", order_number: "はがきの受注番号", postcard_no: "はがきの受注番号", ledger: "はがき No. と売上台帳", none: "" };
const FROM: Record<PostcardRow["staffFrom"], string> = { saved: "作業の担当 (確定)", written: "はがきの手書き", auto: "予定の担当者", none: "" };

export function PostcardBulk({ rows, names, storeNames, stores, defaultStoreId }: { rows: PostcardRow[]; names: Record<string, string>; storeNames: Record<string, string>; stores?: { id: string; name: string }[]; defaultStoreId: string }) {
  const router = useRouter();
  const pick = useRef<HTMLInputElement>(null);
  const shoot = useRef<HTMLInputElement>(null);
  const [storeId, setStoreId] = useState(defaultStoreId);
  const [busy, setBusy] = useState<{ done: number; total: number; file: string } | null>(null);
  const [over, setOver] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [pending, start] = useTransition();
  const ready = useMemo(() => rows.filter((r) => r.status === "ready").map((r) => r.docId), [rows]);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(ready));
  // 読み取りで増えた「登録できる」はがきは選んだ状態にする (外したものはそのまま)
  const seen = useRef(new Set(rows.map((r) => r.docId)));
  useEffect(() => {
    const fresh = rows.filter((r) => !seen.current.has(r.docId));
    if (!fresh.length) return;
    for (const r of fresh) seen.current.add(r.docId);
    setChosen((cur) => {
      const next = new Set(cur);
      for (const r of fresh) if (r.status === "ready") next.add(r.docId);
      return next;
    });
  }, [rows]);
  const selectable = (r: PostcardRow) => r.status === "ready" || r.status === "check";
  const selected = rows.filter((r) => chosen.has(r.docId) && selectable(r));
  const counts = rows.reduce<Record<PostcardStatus, number>>((a, r) => ((a[r.status] += 1), a), { ready: 0, check: 0, duplicate: 0, failed: 0, blocked: 0 });

  async function readAll(list: File[]) {
    const files = list.filter((f) => OK_TYPE.test(f.type) || /\.(pdf|jpe?g|png|webp)$/i.test(f.name));
    if (list.length - files.length) toast.warn(`写真 (JPEG・PNG・WebP)・PDF ではないファイルが ${list.length - files.length} 個あったため、読み取っていません。`);
    if (!files.length) return;
    const out: string[] = [];
    let done = 0;
    let total = files.length;
    let read = 0;
    setBusy({ done, total, file: files[0].name });
    for (const f of files) {
      let key = "";
      let pages = 0;
      try {
        const prep = f.type.startsWith("image/") ? (await prepareFile(f)).file : f;
        if (prep.size > MAX) {
          out.push(`${f.name}: ${(prep.size / 1048576).toFixed(1)} MB あります (1 ファイル 9.5 MB まで)`);
          done += 1;
          setBusy({ done, total, file: f.name });
          continue;
        }
        const fd = new FormData();
        fd.set("file", prep, f.name);
        fd.set("storeId", storeId);
        const res = await fetch("/api/kpi/postcards", { method: "POST", body: fd });
        const j = (await res.json().catch(() => ({}))) as { ok?: boolean; key?: string; pages?: number; error?: string };
        if (!res.ok || !j.ok || !j.key) {
          out.push(`${f.name}: ${j.error ?? "送れませんでした"}`);
          done += 1;
          setBusy({ done, total, file: f.name });
          continue;
        }
        key = j.key;
        pages = j.pages ?? 1;
      } catch {
        out.push(`${f.name}: 送れませんでした (通信を確かめてください)`);
        done += 1;
        setBusy({ done, total, file: f.name });
        continue;
      }
      // PDF は 1 ページ = はがき 1 枚。全体の枚数にページ数を足す
      total += pages - 1;
      setBusy({ done, total, file: f.name });
      let next = 1;
      const worker = async () => {
        while (next <= pages) {
          const p = next++;
          try {
            const r = await readPostcardPage(key, p);
            if (!r.ok || r.failed) out.push(r.message);
            if (r.ok && !r.failed) read += 1;
          } catch {
            out.push(`${f.name}${pages > 1 ? ` (${p} ページ目)` : ""}: 読み取りの途中で止まりました。もう一度選んでください`);
          }
          done += 1;
          setBusy({ done, total, file: f.name });
          if (done % 4 === 0) router.refresh();
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, pages) }, worker));
      if (next <= pages) await cancelPostcardUpload(key);
    }
    setBusy(null);
    setNotes(out);
    if (read) toast.success(`${read} 枚のはがきを読み取りました。下の一覧で確かめてから登録してください。`);
    else toast.warn("読み取れたはがきはありません。下の理由を確かめてください。");
    if (pick.current) pick.current.value = "";
    if (shoot.current) shoot.current.value = "";
    router.refresh();
  }

  function register() {
    if (!selected.length) return toast.warn("登録するはがきを選んでください。");
    const checks = selected.filter((r) => r.status === "check").length;
    if (checks && !window.confirm(`要確認のはがきが ${checks} 枚含まれています。読み取った内容のまま登録しますか？ (あとからアンケートの画面で直せます)`)) return;
    start(async () => {
      const r = await registerPostcards(selected.map((x) => x.docId));
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      setNotes(r.skipped.map((s) => `${rows.find((x) => x.docId === s.docId)?.fileName ?? s.docId}: ${s.reason}`));
      router.refresh();
    });
  }

  function discard() {
    if (!selected.length) return toast.warn("外すはがきを選んでください。");
    if (!window.confirm(`選んだ ${selected.length} 枚を一覧から外しますか？ (アンケートとしては登録しません)`)) return;
    start(async () => {
      const r = await discardPostcards(selected.map((x) => x.docId));
      if (r.ok) toast.success(r.message);
      else toast.error(r.message);
      router.refresh();
    });
  }

  const toggle = (id: string, on: boolean) =>
    setChosen((cur) => {
      const next = new Set(cur);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  return (
    <div className="@container space-y-4" data-testid="postcard-bulk">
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
          if (!busy) void readAll([...e.dataTransfer.files]);
        }}
        className={`rounded-xl border-2 border-dashed p-4 ${over ? "border-accent bg-accent-soft" : "border-line bg-white"}`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <label className={buttonClass("primary", "lg", busy ? "pointer-events-none opacity-60" : "cursor-pointer")}>
            <FileStack aria-hidden /> はがきの写真・PDF を選ぶ (何枚でも)
            <input ref={pick} data-testid="postcard-bulk-files" type="file" accept={ACCEPT} multiple className="sr-only" disabled={Boolean(busy)} onChange={(e) => e.target.files && void readAll([...e.target.files])} />
          </label>
          <label className={buttonClass("secondary", "lg", busy ? "pointer-events-none opacity-60" : "cursor-pointer")}>
            <Camera aria-hidden /> 撮影する
            <input ref={shoot} type="file" accept="image/*" capture="environment" className="sr-only" disabled={Boolean(busy)} onChange={(e) => e.target.files && void readAll([...e.target.files])} />
          </label>
          {stores && stores.length > 0 && (
            <label className="flex items-center gap-1 text-sm">
              <span className="text-ink-2">はがきの店舗</span>
              <select value={storeId} onChange={(e) => setStoreId(e.target.value)} className="field h-9 w-auto py-1 text-sm" aria-label="はがきの店舗" disabled={Boolean(busy)}>
                {stores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {busy ? (
          <div className="mt-3" data-testid="postcard-bulk-progress">
            <p className="text-sm text-ink-2">
              <Upload className="mr-1 inline h-4 w-4" aria-hidden />
              読み取っています… {busy.done} / {busy.total} 枚 <span className="text-ink-3">({busy.file})</span>
            </p>
            <div className="mt-1 h-2 rounded-full bg-subtle">
              <div className="h-2 rounded-full bg-accent transition-[width]" style={{ width: `${busy.total ? Math.round((busy.done / busy.total) * 100) : 0}%` }} />
            </div>
            <p className="mt-1 text-xs text-ink-3">1 枚 10〜20 秒ほどかかります。読み取ったはがきから下の一覧に並びます (画面を閉じると、それより後のはがきは読み取りません)。</p>
          </div>
        ) : (
          <p className="mt-2 text-xs text-ink-3">
            ここにファイルを落としても読み取れます。複合機でまとめてスキャンした PDF は 1 ページを 1 枚のはがきとして読みます (1 つの PDF は 60 ページまで)。案件ははがきに書いた受注番号 → はがき No. で、担当は確定した作業の担当 → はがきの手書きの名前 (略字・名字だけも) → 予定の担当者 の順に決めます。
          </p>
        )}
      </div>

      {notes.length > 0 && (
        <ul className="space-y-0.5 rounded-lg bg-warn-soft px-3 py-2 text-xs text-warn-ink" data-testid="postcard-bulk-notes">
          {notes.slice(0, 30).map((l, i) => (
            <li key={i}>・{l}</li>
          ))}
        </ul>
      )}

      {rows.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-ink-2">
            読み取り済み {rows.length} 枚: <span className="font-medium text-good-ink">登録できる {counts.ready}</span> · 要確認 {counts.check} · 登録済みと同じ {counts.duplicate} · 読み取れない {counts.failed + counts.blocked}
          </span>
          <span className="flex-1" />
          <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setChosen(new Set(rows.filter(selectable).map((r) => r.docId)))}>
            すべて選ぶ
          </button>
          <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setChosen(new Set(ready))}>
            登録できるものだけ
          </button>
          <button type="button" className={buttonClass("danger", "sm")} disabled={pending || !selected.length} onClick={discard} data-testid="postcard-bulk-discard">
            <Trash2 aria-hidden /> 選んだはがきを外す
          </button>
          <button type="button" className={buttonClass("primary", "md")} disabled={pending || Boolean(busy) || !selected.length} onClick={register} data-testid="postcard-bulk-register">
            <CheckCircle2 aria-hidden /> 選んだ {selected.length} 枚をまとめて登録
          </button>
        </div>
      )}

      <ul className="grid grid-cols-1 gap-3 @4xl:grid-cols-2" data-testid="postcard-bulk-rows">
        {rows.map((r) => {
          const st = STATUS[r.status];
          const can = selectable(r);
          return (
            <li key={r.docId} data-testid="postcard-bulk-row" data-status={r.status} className={`flex gap-3 rounded-xl border bg-panel p-3 ${chosen.has(r.docId) && can ? "border-accent" : "border-line"}`}>
              <div className="flex shrink-0 flex-col items-center gap-2">
                <input type="checkbox" className="h-5 w-5" checked={can && chosen.has(r.docId)} disabled={!can} onChange={(e) => toggle(r.docId, e.target.checked)} aria-label={`${r.fileName} を選ぶ`} />
                {r.attachmentId ? (
                  <a href={`/api/attachments/${r.attachmentId}`} target="_blank" rel="noreferrer" className="block">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={`/api/attachments/${r.attachmentId}${r.photo ? "?size=thumb" : ""}`} alt="はがきの画像" className="h-24 w-20 rounded border border-line object-cover" loading="lazy" />
                  </a>
                ) : (
                  <span className="flex h-24 w-20 items-center justify-center rounded border border-line text-xs text-ink-3">画像なし</span>
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-1 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={st.tone}>{st.label}</Badge>
                  <span className="font-medium">No.{r.postcardNo ?? "—"}</span>
                  <span className="text-xs text-ink-3">{r.answeredOn ? `回答 ${r.answeredOn}` : ""}</span>
                  <span className="flex-1" />
                  <Link href={`/capture?doc=${r.docId}`} className="inline-flex items-center gap-1 text-xs text-accent-ink hover:underline">
                    <Pencil className="h-3.5 w-3.5" aria-hidden /> 確認・修正
                  </Link>
                </div>
                <p className="text-xs tnum">
                  {["① 電話", "② 営業", "③ 職人", "④ 仕上がり"].map((l, i) => (
                    <span key={l} className={`mr-2 ${r.scores[i] === null ? "text-warn-ink" : ""}`}>
                      {l} {r.scores[i] ?? "?"}
                    </span>
                  ))}
                </p>
                <p className="text-xs">
                  <span className="text-ink-3">案件 </span>
                  {r.orderId ? (
                    <Link href={`/orders/${r.orderId}`} className="hover:underline">
                      {r.orderLabel}
                    </Link>
                  ) : (
                    <span className="text-warn-ink">見つかりません{r.orderNumber ? ` (受注番号 ${r.orderNumber})` : ""}</span>
                  )}
                  {r.orderId && HOW[r.orderHow] && <span className="text-ink-3"> ({HOW[r.orderHow]}から)</span>}
                  <span className="text-ink-3"> · 店舗 </span>
                  {storeNames[r.storeId] ?? r.storeId}
                </p>
                <p className="text-xs">
                  <span className="text-ink-3">② 営業 </span>
                  {r.salesUserId ? names[r.salesUserId] : <span className="text-warn-ink">未定</span>}
                  {r.salesName && <span className="text-ink-3"> (手書き「{r.salesName}」)</span>}
                  <span className="text-ink-3"> · ③ 工事 </span>
                  {r.deliveryUserIds.length ? r.deliveryUserIds.map((id) => names[id] ?? id).join("・") : <span className="text-warn-ink">未定</span>}
                  {r.craftsmanName && <span className="text-ink-3"> (手書き「{r.craftsmanName}」)</span>}
                  {FROM[r.staffFrom] && <span className="text-ink-3"> · {FROM[r.staffFrom]}から</span>}
                </p>
                {r.reasons.length > 0 && (
                  <ul className={`text-xs ${r.status === "ready" ? "text-ink-3" : "text-warn-ink"}`}>
                    {r.reasons.slice(0, 5).map((x, i) => (
                      <li key={i}>・{x}</li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
