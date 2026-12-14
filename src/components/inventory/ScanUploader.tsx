"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Camera, RefreshCw, Upload } from "lucide-react";
import { prepareFile } from "@/components/attachments/image-prep";
import { toast } from "@/components/ui/toast";
import { buttonClass } from "@/components/ui";
import { readStocktakeScanPage } from "@/lib/actions/inventory";

/**
 * 手書きの棚卸表の撮影・スキャン (写真は何枚でも・複合機でスキャンした PDF はページごと)。
 * ファイルを /api/inventory/scans に預け → 1 ページずつ AI で読み取る (同時に 2 ページ) → はっきり読めた行は自動で棚卸表に入り、残りは下の「確かめる行」で確かめて反映する
 */

const ACCEPT = "application/pdf,.pdf,image/jpeg,image/png,image/webp";
const OK_TYPE = /^(application\/pdf|image\/(jpeg|png|webp))$/;
const MAX = Math.floor(9.5 * 1024 * 1024);
const PARALLEL = 2;

export function ScanUploader({ date, storeId }: { date: string; storeId: string }) {
  const router = useRouter();
  const pick = useRef<HTMLInputElement>(null);
  const shoot = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<{ done: number; total: number; file: string } | null>(null);
  const [over, setOver] = useState(false);

  async function readAll(list: File[]) {
    const files = list.filter((f) => OK_TYPE.test(f.type) || /\.(pdf|jpe?g|png|webp)$/i.test(f.name));
    if (list.length - files.length) toast.warn(`写真 (JPEG・PNG・WebP)・PDF ではないファイルが ${list.length - files.length} 個あったため、読み取っていません。`);
    if (!files.length) return;
    const notes: string[] = [];
    let done = 0;
    let total = files.length;
    let rows = 0;
    let applied = 0;
    setBusy({ done, total, file: files[0].name });
    for (const f of files) {
      let scanId = "";
      let pages = 0;
      try {
        const prep = f.type.startsWith("image/") ? (await prepareFile(f)).file : f;
        if (prep.size > MAX) {
          notes.push(`${f.name}: ${(prep.size / 1048576).toFixed(1)} MB あります (1 ファイル 9.5 MB まで)`);
          setBusy({ done: ++done, total, file: f.name });
          continue;
        }
        const fd = new FormData();
        fd.set("file", prep, f.name);
        fd.set("date", date);
        fd.set("store", storeId);
        const res = await fetch("/api/inventory/scans", { method: "POST", body: fd });
        const j = (await res.json().catch(() => ({}))) as { ok?: boolean; scanId?: string; pages?: number; error?: string };
        if (!res.ok || !j.ok || !j.scanId) {
          notes.push(`${f.name}: ${j.error ?? "送れませんでした"}`);
          setBusy({ done: ++done, total, file: f.name });
          continue;
        }
        scanId = j.scanId;
        pages = j.pages ?? 1;
      } catch {
        notes.push(`${f.name}: 送れませんでした (通信を確かめてください)`);
        setBusy({ done: ++done, total, file: f.name });
        continue;
      }
      total += pages - 1;
      setBusy({ done, total, file: f.name });
      let next = 1;
      const worker = async () => {
        while (next <= pages) {
          const p = next++;
          try {
            const r = await readStocktakeScanPage(date, storeId, scanId, p);
            if (!r.ok) notes.push(`${f.name}${pages > 1 ? ` (${p} ページ目)` : ""}: ${r.message}`);
            rows += r.rows ?? 0;
            applied += r.applied ?? 0;
          } catch {
            notes.push(`${f.name}${pages > 1 ? ` (${p} ページ目)` : ""}: 読み取りの途中で止まりました。下の「もう一度読み取る」を押してください`);
          }
          setBusy({ done: ++done, total, file: f.name });
          if (done % 3 === 0) router.refresh();
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, pages) }, worker));
    }
    setBusy(null);
    if (notes.length) toast.warn(notes.slice(0, 4).join(" / "));
    if (rows) toast.success(`${rows} 行を読み取り、${applied} 行を棚卸表に入れました。${rows > applied ? `残りの ${rows - applied} 行は、下の「確かめる行」で確かめてください。` : ""}`);
    if (pick.current) pick.current.value = "";
    if (shoot.current) shoot.current.value = "";
    router.refresh();
  }

  return (
    <div
      data-testid="stocktake-scan-drop"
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
      className={`rounded-2xl border-2 border-dashed p-4 text-center transition ${over ? "border-accent bg-accent-soft" : "border-line bg-subtle/40"}`}
    >
      <p className="text-sm text-ink-2">記入した棚卸表を撮影するか、複合機でスキャンした PDF を選んでください (何枚でも)。</p>
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        <span className="hidden pointer-coarse:inline">
          <button type="button" disabled={Boolean(busy)} onClick={() => shoot.current?.click()} className={buttonClass("primary", "md")}>
            <Camera /> 撮影する
          </button>
        </span>
        <button type="button" disabled={Boolean(busy)} onClick={() => pick.current?.click()} className={buttonClass("secondary", "md")}>
          <Upload /> 写真・PDF を選ぶ
        </button>
      </div>
      <input ref={shoot} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => e.target.files && void readAll([...e.target.files])} />
      <input ref={pick} type="file" accept={ACCEPT} multiple className="hidden" onChange={(e) => e.target.files && void readAll([...e.target.files])} />
      {busy && (
        <p className="mt-3 text-sm font-medium text-accent-ink" role="status">
          読み取っています… {busy.done} / {busy.total} ({busy.file})
        </p>
      )}
    </div>
  );
}

/** 1 ページを読み取り直す (失敗・まだ読み取っていないページ) */
export function ReadPageButton({ date, storeId, scanId, page, label = "もう一度読み取る" }: { date: string; storeId: string; scanId: string; page: number; label?: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      disabled={pending}
      className={buttonClass("secondary", "sm")}
      onClick={() =>
        start(async () => {
          const r = await readStocktakeScanPage(date, storeId, scanId, page);
          if (r.ok) toast.success(r.message);
          else toast.error(r.message);
          router.refresh();
        })
      }
    >
      <RefreshCw /> {pending ? "読み取っています…" : label}
    </button>
  );
}
