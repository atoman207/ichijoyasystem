"use client";

import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ChevronLeft, ChevronRight, ExternalLink, FileImage, X } from "lucide-react";

/**
 * 手書き見積書の原本・現場図面をワンクリックでその場に表示する (お客様のご要望 2026-11-29「材料発注画面の視認性・操作性」)。
 * 画面を移らず、画面の上に大きく出す (写真はそのまま、PDF はページの画像 /api/attachments/<ID>/page?p=。Esc・背景・× で閉じる)。
 * 開けない形式のファイルは別のタブで開く
 */
export interface PreviewFile {
  id: string;
  label: string;
  name: string;
  kind: "image" | "pdf" | "other";
}

export function FilePreviewButtons({ files, className }: { files: PreviewFile[]; className?: string }) {
  const [open, setOpen] = useState<number | null>(null);
  if (!files.length) return null;
  return (
    <>
      <div className={clsx("flex flex-wrap gap-1.5", className)}>
        {files.map((f, i) => (
          <button
            key={f.id}
            type="button"
            onClick={() => (f.kind === "other" ? window.open(`/api/attachments/${encodeURIComponent(f.id)}`, "_blank", "noopener") : setOpen(i))}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-accent/40 bg-accent-soft px-2.5 text-xs font-semibold text-accent-ink hover:border-accent"
            data-testid="material-file"
          >
            <FileImage className="h-3.5 w-3.5" aria-hidden />
            {f.label}
          </button>
        ))}
      </div>
      {open !== null && files[open] && <PreviewDialog files={files} index={open} onIndex={setOpen} onClose={() => setOpen(null)} />}
    </>
  );
}

function PreviewDialog({ files, index, onIndex, onClose }: { files: PreviewFile[]; index: number; onIndex: (i: number) => void; onClose: () => void }) {
  const f = files[index];
  const [pages, setPages] = useState<number | null>(f.kind === "pdf" ? null : 1);
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight" && index < files.length - 1) onIndex(index + 1);
      if (e.key === "ArrowLeft" && index > 0) onIndex(index - 1);
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [index, files.length, onClose, onIndex]);
  useEffect(() => {
    if (f.kind !== "pdf") return;
    let alive = true;
    fetch(`/api/attachments/${encodeURIComponent(f.id)}/page?info=1`)
      .then((r) => (r.ok ? r.json() : { pages: 0 }))
      .then((j: { pages: number }) => alive && setPages(Math.max(0, Number(j.pages) || 0)))
      .catch(() => alive && setPages(0));
    return () => {
      alive = false;
    };
  }, [f.id, f.kind]);
  const srcs = f.kind === "image" ? [`/api/attachments/${encodeURIComponent(f.id)}`] : Array.from({ length: pages ?? 0 }, (_, i) => `/api/attachments/${encodeURIComponent(f.id)}/page?p=${i + 1}`);
  return (
    <div className="fixed inset-0 z-[90] flex flex-col bg-black/80" role="dialog" aria-modal="true" aria-label={f.label} onClick={onClose}>
      <div className="flex items-center gap-2 px-3 py-2 text-white" onClick={(e) => e.stopPropagation()}>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">
          {f.label} <span className="font-normal text-white/70">{f.name}</span>
          {files.length > 1 && <span className="ml-2 text-xs text-white/70">{index + 1} / {files.length}</span>}
        </span>
        {files.length > 1 && (
          <>
            <button type="button" disabled={index === 0} onClick={() => onIndex(index - 1)} className="rounded-lg p-1.5 hover:bg-white/15 disabled:opacity-30" aria-label="前の資料">
              <ChevronLeft className="h-5 w-5" />
            </button>
            <button type="button" disabled={index === files.length - 1} onClick={() => onIndex(index + 1)} className="rounded-lg p-1.5 hover:bg-white/15 disabled:opacity-30" aria-label="次の資料">
              <ChevronRight className="h-5 w-5" />
            </button>
          </>
        )}
        <a href={`/api/attachments/${encodeURIComponent(f.id)}`} target="_blank" rel="noreferrer" className="hide-in-app rounded-lg p-1.5 hover:bg-white/15" aria-label="別のタブで開く" title="別のタブで開く">
          <ExternalLink className="h-5 w-5" />
        </a>
        <button ref={closeRef} type="button" onClick={onClose} className="rounded-lg bg-white/15 px-3 py-1.5 text-sm font-semibold hover:bg-white/25" aria-label="閉じる">
          <X className="mr-1 inline h-4 w-4" aria-hidden />
          閉じる
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-4" onClick={onClose}>
        {pages === null && <p className="mt-10 text-center text-sm text-white/80">読み込んでいます…</p>}
        {pages === 0 && f.kind === "pdf" && (
          <p className="mt-10 text-center text-sm text-white/80">
            PDF を画像にできませんでした。
            <a href={`/api/attachments/${encodeURIComponent(f.id)}`} target="_blank" rel="noreferrer" className="ml-1 underline">
              別のタブで開く
            </a>
          </p>
        )}
        <div className="mx-auto flex max-w-5xl flex-col items-center gap-3">
          {srcs.map((src, i) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={src} src={src} alt={`${f.label}${srcs.length > 1 ? ` ${i + 1} ページ` : ""}`} className="max-w-full rounded bg-white shadow-lg" onClick={(e) => e.stopPropagation()} />
          ))}
        </div>
      </div>
    </div>
  );
}
