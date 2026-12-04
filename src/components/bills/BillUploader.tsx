"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Upload } from "lucide-react";
import { prepareFile } from "@/components/attachments/image-prep";
import { toast } from "@/components/ui/toast";

/**
 * 請求書の受信箱へのまとめての追加 (PDF・写真をいくつでも。1 ファイルずつ順に /api/bills/upload へ送る)。
 * 写真は送る前に縮小する (image-prep.ts)。ドラッグ＆ドロップも可。終わったら一覧を読み込み直す
 */

const ACCEPT = "application/pdf,.pdf,image/jpeg,image/png,image/webp";
const OK_TYPE = /^(application\/pdf|image\/(jpeg|png|webp))$/;
const MAX = Math.floor(9.5 * 1024 * 1024);

export function BillUploader({ stores, defaultStoreId, noticeId, compact = false }: { stores?: { id: string; name: string }[]; defaultStoreId?: string; noticeId?: string; compact?: boolean }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [over, setOver] = useState(false);
  const [storeId, setStoreId] = useState(defaultStoreId ?? "");
  const [lines, setLines] = useState<string[]>([]);

  async function send(list: File[]) {
    const files = list.filter((f) => OK_TYPE.test(f.type) || /\.(pdf|jpe?g|png|webp)$/i.test(f.name));
    const rejected = list.length - files.length;
    if (rejected) toast.warn(`PDF・写真 (JPEG・PNG・WebP) ではないファイルが ${rejected} 個あったため、送っていません。`);
    if (!files.length) return;
    setBusy({ done: 0, total: files.length });
    const out: string[] = [];
    let added = 0;
    for (const [i, f] of files.entries()) {
      try {
        const prep = f.type.startsWith("image/") ? (await prepareFile(f)).file : f;
        if (prep.size > MAX) {
          out.push(`${f.name}: ${(prep.size / 1048576).toFixed(1)} MB あります (画面からは 9.5 MB まで)`);
          continue;
        }
        const fd = new FormData();
        fd.set("file", prep, f.name);
        if (storeId) fd.set("storeId", storeId);
        if (noticeId) fd.set("noticeId", noticeId);
        const res = await fetch("/api/bills/upload", { method: "POST", body: fd });
        const j = (await res.json().catch(() => ({}))) as { ok?: boolean; ids?: string[]; note?: string; error?: string; skipped?: string[] };
        if (!res.ok || !j.ok) out.push(`${f.name}: ${j.error ?? "送れませんでした"}`);
        else {
          added += j.ids?.length ?? 0;
          if (j.note) out.push(j.note);
          if (j.ids && j.ids.length > 1) out.push(`${f.name}: ${j.ids.length} 通の請求書に分けました`);
          for (const s of j.skipped ?? []) out.push(s);
        }
      } catch {
        out.push(`${f.name}: 送れませんでした (通信を確かめてください)`);
      }
      setBusy({ done: i + 1, total: files.length });
    }
    setBusy(null);
    setLines(out);
    if (added) toast.success(`${added} 通の請求書を受信箱に入れました。${noticeId ? "お知らせは「取得済み」にしました。" : ""}`);
    else if (out.length) toast.warn("受信箱に入れた請求書はありません。下の理由を確かめてください。");
    if (input.current) input.current.value = "";
    router.refresh();
  }

  return (
    <div
      data-testid="bill-uploader"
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
        if (!busy) void send([...e.dataTransfer.files]);
      }}
      className={`rounded-lg border-2 border-dashed ${over ? "border-accent bg-accent-soft" : "border-line bg-white"} ${compact ? "p-2" : "p-4"}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <label className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 ${busy ? "pointer-events-none opacity-60" : ""}`}>
          <Upload className="h-4 w-4" aria-hidden />
          {noticeId ? "取得した請求書の PDF を追加" : "請求書を追加 (PDF・写真・複数可)"}
          <input ref={input} type="file" accept={ACCEPT} multiple className="sr-only" disabled={Boolean(busy)} onChange={(e) => e.target.files && void send([...e.target.files])} />
        </label>
        {stores && stores.length > 0 && (
          <select value={storeId} onChange={(e) => setStoreId(e.target.value)} className="field h-8 w-auto py-0.5 text-sm" aria-label="店舗">
            <option value="">店舗: 仕入先のいつもの店舗 (分からなければ本部)</option>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
        {busy ? <span className="text-sm text-ink-2">送っています… {busy.done} / {busy.total}</span> : !compact && <span className="text-xs text-ink-3">ここにファイルを落としても追加できます。1 つの PDF に何通もの請求書があれば、請求書ごとに分けます。</span>}
      </div>
      {lines.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-ink-2">
          {lines.slice(0, 20).map((l, i) => (
            <li key={i}>・{l}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
