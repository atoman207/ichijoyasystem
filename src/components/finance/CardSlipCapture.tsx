"use client";

import { useRef, useState, useTransition } from "react";
import { Camera, ImageUp, LoaderCircle } from "lucide-react";
import { readCardSlipPhoto } from "@/lib/actions/cashless";
import { prepareFile } from "@/components/attachments/image-prep";
import { buttonClass } from "@/components/ui";

/**
 * カードの加盟店控えの撮影 (撮影する = 端末のカメラ / 写真を選ぶ)。写真は縮小してから送り、AI で読み取って確認の画面へ
 */
export function CardSlipCapture({ invoiceId, orderId, returnTo, ai }: { invoiceId?: string; orderId?: string; returnTo?: string; ai: boolean }) {
  const cam = useRef<HTMLInputElement>(null);
  const pick = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const send = async (f: File | undefined) => {
    if (!f) return;
    setError("");
    try {
      const p = await prepareFile(f);
      const fd = new FormData();
      fd.set("photo", p.file, p.file.name);
      if (invoiceId) fd.set("invoice", invoiceId);
      if (orderId) fd.set("order", orderId);
      if (returnTo) fd.set("returnTo", returnTo);
      start(async () => {
        await readCardSlipPhoto(fd);
      });
    } catch {
      setError("写真を読み込めませんでした。もう一度撮影してください。");
    } finally {
      if (cam.current) cam.current.value = "";
      if (pick.current) pick.current.value = "";
    }
  };
  if (pending)
    return (
      <p className="flex items-center gap-2 rounded-lg bg-accent-soft px-3 py-2 text-sm font-medium text-accent-ink" aria-live="polite">
        <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden />
        {ai ? "控えを読み取っています (10〜20 秒)。終わると確認の画面が開きます…" : "写真を保存しています…"}
      </p>
    );
  return (
    <div className="space-y-2" data-testid="card-slip-capture">
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => cam.current?.click()} className={buttonClass("primary", "lg")}>
          <Camera aria-hidden />
          控えを撮影する
        </button>
        <button type="button" onClick={() => pick.current?.click()} className={buttonClass("secondary", "lg")}>
          <ImageUp aria-hidden />
          写真を選ぶ
        </button>
      </div>
      <input ref={cam} type="file" accept="image/*" capture="environment" hidden onChange={(e) => send(e.target.files?.[0])} />
      <input ref={pick} type="file" accept="image/*" hidden onChange={(e) => send(e.target.files?.[0])} />
      {error && <p className="text-xs text-critical-ink">{error}</p>}
    </div>
  );
}
