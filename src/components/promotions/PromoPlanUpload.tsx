"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Upload } from "lucide-react";
import { toast } from "@/components/ui/toast";

/** 年間チラシ計画のスプレッドシート (.xlsx かタブごとの CSV) を 1 つずつ送る (/api/promotions/plan-import) */
export function PromoPlanUpload() {
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  const send = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    try {
      for (const f of Array.from(files)) {
        const fd = new FormData();
        fd.append("file", f);
        const res = await fetch("/api/promotions/plan-import", { method: "POST", body: fd });
        const j = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!res.ok || !j.ok) {
          toast.error(j.error ?? `「${f.name}」を読み込めませんでした。`);
          break;
        }
      }
      router.refresh();
    } finally {
      setBusy(false);
      if (ref.current) ref.current.value = "";
    }
  };
  return (
    <label className={`inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl border border-line bg-panel px-3 text-sm font-medium text-ink shadow-xs hover:bg-subtle ${busy ? "pointer-events-none opacity-60" : ""}`} data-testid="promo-plan-upload">
      <Upload className="h-4 w-4" aria-hidden />
      {busy ? "読み込んでいます…" : "ファイルを選んで読み込む"}
      <input ref={ref} type="file" accept=".xlsx,.csv,.tsv,.txt" multiple className="sr-only" onChange={(e) => void send(e.target.files)} />
    </label>
  );
}
