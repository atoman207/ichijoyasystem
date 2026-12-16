"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Upload } from "lucide-react";
import { prepareFile } from "@/components/attachments/image-prep";
import { toast } from "@/components/ui/toast";

/**
 * 請求書の受信箱へのまとめての追加 (PDF・写真をいくつでも。1 ファイルずつ順に /api/bills/upload へ送る)。
 * 9 MB より大きなファイル (まとめてスキャンした 50 通ほどの PDF) は 8 MB ずつ /api/bills/upload-part へ送る (1 ファイル 150 MB まで。
 * お客様のご要望 2026-12-13)。写真は細かい文字が読めるように大きめのまま送る (1,600 万画素まで。image-prep.ts)。
 * ドラッグ＆ドロップも可。終わったら一覧を読み込み直す
 */

const ACCEPT = "application/pdf,.pdf,image/jpeg,image/png,image/webp";
const OK_TYPE = /^(application\/pdf|image\/(jpeg|png|webp))$/;
/** 1 回で送る上限 (nginx の 10 MB の中) と、分けて送るときの 1 回の大きさ (src/lib/bills/upload.ts の PART_SIZE と同じ) */
const ONE_SHOT = 9 * 1024 * 1024;
const PART = 8 * 1024 * 1024;
const MAX = 150 * 1024 * 1024;
/** 写真の縮小の上限 (A4 を 200 dpi 相当より細かく。iPhone の Safari の canvas の上限より小さく) */
const PHOTO_LIMITS = { maxEdge: 5200, maxPixels: 16_000_000, maxBytes: 8 * 1024 * 1024 };

type Reply = { ok?: boolean; ids?: string[]; note?: string; error?: string; skipped?: string[] };

const mb = (n: number) => (n / 1048576).toFixed(n >= 10 * 1048576 ? 0 : 1);

function uploadId(): string {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function BillUploader({ stores, defaultStoreId, noticeId, compact = false }: { stores?: { id: string; name: string }[]; defaultStoreId?: string; noticeId?: string; compact?: boolean }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<{ done: number; total: number; sent?: number; size?: number } | null>(null);
  const [over, setOver] = useState(false);
  const [storeId, setStoreId] = useState(defaultStoreId ?? "");
  const [lines, setLines] = useState<string[]>([]);

  const extra = () => {
    const fd = new FormData();
    if (storeId) fd.set("storeId", storeId);
    if (noticeId) fd.set("noticeId", noticeId);
    return fd;
  };

  async function sendOne(file: Blob, name: string): Promise<Reply> {
    const fd = extra();
    fd.set("file", file, name);
    const res = await fetch("/api/bills/upload", { method: "POST", body: fd });
    const j = (await res.json().catch(() => ({}))) as Reply;
    return res.ok && j.ok ? j : { ok: false, error: j.error ?? `送れませんでした (${res.status})` };
  }

  /** 8 MB ずつ送る (通信が切れたかけらは 1 回だけ送り直す)。最後のかけらの応答が取り込みの結果 */
  async function sendParts(file: Blob, name: string, progress: (sent: number) => void): Promise<Reply> {
    const id = uploadId();
    const total = Math.ceil(file.size / PART);
    for (let k = 0; k < total; k++) {
      const fd = extra();
      fd.set("uploadId", id);
      fd.set("index", String(k));
      fd.set("total", String(total));
      fd.set("size", String(file.size));
      fd.set("name", name);
      fd.set("chunk", file.slice(k * PART, Math.min(file.size, (k + 1) * PART)), `${k}.part`);
      let res: Response | undefined;
      for (let attempt = 0; attempt < 2 && !res; attempt++) {
        try {
          res = await fetch("/api/bills/upload-part", { method: "POST", body: fd });
        } catch {
          res = undefined;
        }
      }
      if (!res) return { ok: false, error: "送れませんでした (通信を確かめてください)" };
      const j = (await res.json().catch(() => ({}))) as Reply;
      if (!res.ok || !j.ok) return { ok: false, error: j.error ?? `送れませんでした (${res.status})` };
      progress(Math.min(file.size, (k + 1) * PART));
      if (k === total - 1) return j;
    }
    return { ok: false, error: "送れませんでした" };
  }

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
        const prep = f.type.startsWith("image/") ? (await prepareFile(f, PHOTO_LIMITS)).file : f;
        if (prep.size > MAX) {
          out.push(`${f.name}: ${mb(prep.size)} MB あります (1 ファイル 150 MB まで。いくつかの PDF に分けてください)`);
          continue;
        }
        const j = prep.size <= ONE_SHOT ? await sendOne(prep, f.name) : await sendParts(prep, f.name, (sent) => setBusy({ done: i, total: files.length, sent, size: prep.size }));
        if (!j.ok) out.push(`${f.name}: ${j.error ?? "送れませんでした"}`);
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
          <select value={storeId} onChange={(e) => setStoreId(e.target.value)} className="field h-8 w-auto max-w-full py-0.5 text-sm" aria-label="店舗">
            <option value="">店舗: 仕入先のいつもの店舗 (分からなければ本部)</option>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
        {busy ? (
          <span className="text-sm text-ink-2" data-testid="bill-upload-progress">
            送っています… {busy.done} / {busy.total} ファイル{busy.size ? ` (${mb(busy.sent ?? 0)} / ${mb(busy.size)} MB)` : ""}
          </span>
        ) : (
          !compact && <span className="text-xs text-ink-3">ここにファイルを落としても追加できます。まとめてスキャンした PDF (50 通ほど・150 MB・300 ページまで) は、請求書ごとに分けて向きを直してから読み取ります。</span>
        )}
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
