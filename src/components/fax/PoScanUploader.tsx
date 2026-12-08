"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Camera, FileUp } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { toast } from "@/components/ui/toast";
import { prepareFile } from "@/components/attachments/image-prep";

/**
 * 手書きの発注書 (フリーハンド用・建具注文表) を撮影・スキャンして取り込む (/api/purchase-orders/<ID>/scan)
 * 写真は送る前に縮小する (image-prep.ts)。何枚も選べる (選んだ順に 1 ページずつ)
 */
export function PoScanUploader({ poId }: { poId: string }) {
  const router = useRouter();
  const camera = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    let done = 0;
    try {
      for (const f of Array.from(files)) {
        const file = f.type.startsWith("image/") ? (await prepareFile(f)).file : f;
        const fd = new FormData();
        fd.append("file", file, file.name);
        const res = await fetch(`/api/purchase-orders/${encodeURIComponent(poId)}/scan`, { method: "POST", body: fd });
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; bumped?: boolean };
        if (!res.ok || !data.ok) {
          toast.error(data.error ?? "取り込めませんでした。時間をおいてもう一度お試しください。");
          break;
        }
        done += 1;
        if (data.bumped) toast.info("送信済みの発注書に取り込んだため、訂正版 (新しい版) になりました。もう一度送信してください。");
      }
    } catch {
      toast.error("取り込めませんでした。通信状況を確認してください。");
    } finally {
      setBusy(false);
      if (camera.current) camera.current.value = "";
      if (picker.current) picker.current.value = "";
    }
    if (done) {
      toast.success(`手書きの発注書を ${done} 件取り込みました`);
      router.refresh();
    }
  }

  return (
    <div className="flex flex-wrap gap-2" data-testid="po-scan-uploader">
      <input ref={camera} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => void upload(e.target.files)} />
      <input ref={picker} type="file" accept="image/jpeg,image/png,application/pdf,image/*" multiple className="hidden" onChange={(e) => void upload(e.target.files)} />
      <button type="button" className={buttonClass("primary", "sm")} disabled={busy} onClick={() => camera.current?.click()}>
        <Camera className="h-4 w-4" aria-hidden /> {busy ? "取り込み中…" : "撮影する"}
      </button>
      <button type="button" className={buttonClass("secondary", "sm")} disabled={busy} onClick={() => picker.current?.click()}>
        <FileUp className="h-4 w-4" aria-hidden /> スキャンした PDF・写真を選ぶ
      </button>
    </div>
  );
}
