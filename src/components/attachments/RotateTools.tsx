"use client";

import { useState, useTransition, type CSSProperties } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { RotateCcw, RotateCw, Save, Undo2 } from "lucide-react";
import { rotateAttachment } from "@/lib/actions/attachments";
import { toast } from "@/components/ui/toast";

/**
 * 取り込んだ写真の向きを 90 度単位で回して保存する (お客様のご要望 2026-12-11「■9」)。
 * 「左に回転」「右に回転」で画面の上だけ回して見せ、「この向きで保存」で写真そのものを回して保存する
 * (src/lib/actions/attachments.ts の rotateAttachment。縮小画像も作り直す)。「元に戻す」は保存の前の向きに戻すだけ
 */

/** 画面の上での回し方 (turn = 右回りに 90 度を何回)。横向きにしたときは幅と高さの上限を入れ替える */
export function rotateStyle(turn: number, box?: { maxWidth: string; maxHeight: string }): CSSProperties {
  const t = ((turn % 4) + 4) % 4;
  if (!t) return {};
  const sideways = t % 2 === 1;
  return {
    transform: `rotate(${t * 90}deg)`,
    transition: "transform 0.15s",
    ...(sideways && box ? { maxWidth: box.maxHeight, maxHeight: box.maxWidth } : {}),
  };
}

export function RotateTools({ id, rev, turn, setTurn, onSaved, dark = false, compact = false }: { id: string; rev: number; turn: number; setTurn: (t: number) => void; onSaved: (rev: number) => void; dark?: boolean; compact?: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const t = ((turn % 4) + 4) % 4;
  const btn = dark ? "bg-white/10 hover:bg-white/20" : "border border-line bg-panel hover:bg-subtle";
  const h = compact ? "h-8" : "h-9";
  const save = () =>
    start(async () => {
      const res = await rotateAttachment(id, t, rev);
      if (!res.ok) {
        toast.error(res.error ?? "写真の向きを保存できませんでした。");
        // ほかの人が先に回していた: 新しい向きを読み込み直す (画面の上の回し方は元に戻す)
        if (res.error?.includes("読み込み直して")) {
          setTurn(0);
          router.refresh();
        }
        return;
      }
      toast.success("写真をこの向きで保存しました。");
      setTurn(0);
      onSaved(res.rev ?? 0);
    });
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="rotate-tools" onClick={(e) => e.stopPropagation()}>
      <button type="button" disabled={pending} onClick={() => setTurn(t + 3)} className={clsx("inline-flex items-center gap-1 rounded-lg px-2.5 text-xs disabled:opacity-50", h, btn)} aria-label="左に 90 度回転" title="左に 90 度回転" data-testid="rotate-left">
        <RotateCcw className="h-4 w-4" aria-hidden />
        {!compact && "左に回転"}
      </button>
      <button type="button" disabled={pending} onClick={() => setTurn(t + 1)} className={clsx("inline-flex items-center gap-1 rounded-lg px-2.5 text-xs disabled:opacity-50", h, btn)} aria-label="右に 90 度回転" title="右に 90 度回転" data-testid="rotate-right">
        <RotateCw className="h-4 w-4" aria-hidden />
        {!compact && "右に回転"}
      </button>
      {t !== 0 && (
        <>
          <button type="button" disabled={pending} onClick={save} className={clsx("inline-flex items-center gap-1 rounded-lg bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-60", h)} data-testid="rotate-save">
            <Save className="h-4 w-4" aria-hidden />
            {pending ? "保存しています…" : "この向きで保存"}
          </button>
          <button type="button" disabled={pending} onClick={() => setTurn(0)} className={clsx("inline-flex items-center gap-1 rounded-lg px-2.5 text-xs disabled:opacity-50", h, btn)} data-testid="rotate-reset">
            <Undo2 className="h-4 w-4" aria-hidden />
            元に戻す
          </button>
        </>
      )}
    </div>
  );
}

/**
 * 書類取込の元の画像・はがきの写真などの 1 枚の写真 (押すと元の大きさで開く) + 向きの変更。
 * rev = 画像の版 (src/lib/attachment-rotate.ts の rotationCount)。保存したら新しい版の URL で読み直す
 */
export function RotatableImage({ id, rev, thumb = true, alt, imgClassName, linkClassName, canRotate }: { id: string; rev: number; thumb?: boolean; alt: string; imgClassName?: string; linkClassName?: string; canRotate: boolean }) {
  const router = useRouter();
  const [turn, setTurn] = useState(0);
  const [v, setV] = useState(rev);
  const q = (extra: string) => {
    const p = new URLSearchParams();
    if (extra) p.set("size", extra);
    p.set("v", String(v));
    return `/api/attachments/${id}?${p.toString()}`;
  };
  return (
    <div>
      <a href={q("")} target="_blank" rel="noopener" className={clsx("block overflow-hidden", linkClassName)} title="押すと元の大きさで開きます">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={q(thumb ? "thumb" : "")} alt={alt} className={imgClassName} style={rotateStyle(turn)} />
      </a>
      {canRotate && (
        <div className="mt-1">
          <RotateTools
            id={id}
            rev={v}
            turn={turn}
            setTurn={setTurn}
            compact
            onSaved={(r) => {
              setV(r);
              router.refresh();
            }}
          />
        </div>
      )}
    </div>
  );
}
