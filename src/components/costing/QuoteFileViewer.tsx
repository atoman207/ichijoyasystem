"use client";

import { useEffect, useState } from "react";
import { RotateCw, ZoomIn, ZoomOut } from "lucide-react";

/**
 * 協力業者様の見積書 (PDF・写真) をその場で見る (読み取った内容と並べて見比べる。オプション機能 (2) の「並べて確認できる画面」)。
 * PDF はページごとの画像 (サーバーで画像にする: ?info=1 でページ数、?p=<ページ> で画像)。横向き・逆さまのスキャンは回して見る
 */

export interface ViewerFile {
  name: string;
  /** ファイルそのもの */
  url: string;
  /** ページの画像の URL の元 (PDF。「?p=<ページ>」か「&p=<ページ>」を足す)。なければ url */
  pages?: string;
  /** ページ数の URL (PDF) */
  info?: string;
  pdf: boolean;
}

export function QuoteFileViewer({ files, maxHeight = "70vh" }: { files: ViewerFile[]; maxHeight?: string }) {
  const [idx, setIdx] = useState(0);
  const [rot, setRot] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [pages, setPages] = useState<Record<string, number>>({});
  const f = files[idx];

  useEffect(() => {
    if (!f?.pdf || !f.info || pages[f.url] !== undefined) return;
    let alive = true;
    fetch(f.info)
      .then((r) => (r.ok ? r.json() : { pages: 0 }))
      .then((j: { pages?: number }) => alive && setPages((p) => ({ ...p, [f.url]: j.pages ?? 0 })))
      .catch(() => alive && setPages((p) => ({ ...p, [f.url]: 0 })));
    return () => {
      alive = false;
    };
  }, [f, pages]);

  if (!f) return <p className="text-xs text-ink-3">元の見積書のファイルがありません。</p>;
  const n = f.pdf ? pages[f.url] : 1;
  const base = f.pages ?? f.url;
  const imgs = f.pdf ? Array.from({ length: n ?? 0 }, (_, i) => `${base}${base.includes("?") ? "&" : "?"}p=${i + 1}`) : [f.url];
  const sideways = rot % 180 !== 0;

  return (
    <div className="rounded-lg border border-line bg-subtle" data-testid="quote-file-viewer">
      <div className="flex flex-wrap items-center gap-1 border-b border-line bg-white px-2 py-1 text-xs">
        {files.length > 1 &&
          files.map((x, i) => (
            <button key={x.url} type="button" onClick={() => setIdx(i)} className={`rounded px-1.5 py-0.5 ${i === idx ? "bg-accent text-white" : "text-ink-2 hover:bg-subtle"}`}>
              {i + 1}. {x.name.slice(0, 18)}
            </button>
          ))}
        {files.length === 1 && <span className="truncate text-ink-2">{f.name}</span>}
        <span className="ml-auto flex items-center gap-1">
          <button type="button" className="rounded p-1 hover:bg-subtle" onClick={() => setZoom((z) => Math.max(1, z - 0.5))} aria-label="縮小">
            <ZoomOut className="h-4 w-4" aria-hidden />
          </button>
          <button type="button" className="rounded p-1 hover:bg-subtle" onClick={() => setZoom((z) => Math.min(3, z + 0.5))} aria-label="拡大">
            <ZoomIn className="h-4 w-4" aria-hidden />
          </button>
          <button type="button" className="rounded p-1 hover:bg-subtle" onClick={() => setRot((r) => (r + 90) % 360)} aria-label="回す">
            <RotateCw className="h-4 w-4" aria-hidden />
          </button>
          <a href={f.url} target="_blank" rel="noreferrer" className="text-accent hover:underline">
            別のタブ
          </a>
        </span>
      </div>
      <div className="overflow-auto p-2" style={{ maxHeight }}>
        {f.pdf && n === undefined && <p className="text-xs text-ink-3">読み込み中…</p>}
        {f.pdf && n === 0 && <p className="text-xs text-ink-3">ページを表示できません。「別のタブ」で開いてください。</p>}
        <div className="space-y-2" style={{ width: `${zoom * 100}%` }}>
          {imgs.map((src) => (
            <div key={src} className="flex items-center justify-center overflow-hidden bg-white" style={sideways ? { aspectRatio: "1.414 / 1" } : undefined}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={src} alt={f.name} loading="lazy" className="block max-w-full" style={{ transform: `rotate(${rot}deg)`, ...(sideways ? { maxWidth: "70%" } : {}) }} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
