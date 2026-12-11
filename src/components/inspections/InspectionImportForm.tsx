"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { importInspectionList, type InspectionImportResult } from "@/lib/actions/inspections";
import { toast } from "@/components/ui/toast";
import { Button } from "@/components/ui";

/**
 * 以前の点検リスト (Excel・CSV) の取込: ファイルを選ぶ → 「確かめる」(件数・店舗・結び付いたお客様を見るだけ) → 「取り込む」。
 * 取り込むときも同じファイルを送り、確かめた件数と同じときだけ書く (actions/inspections.ts の importInspectionList)
 */
export function InspectionImportForm({ campaignId, stores, defaultStore, chooseStore }: { campaignId: string; stores: { id: string; name: string }[]; defaultStore?: string; chooseStore: boolean }) {
  const form = useRef<HTMLFormElement>(null);
  const [preview, setPreview] = useState<InspectionImportResult["preview"]>();
  const [pending, start] = useTransition();
  const router = useRouter();

  const run = (mode: "preview" | "apply") => {
    if (!form.current) return;
    const fd = new FormData(form.current);
    fd.set("mode", mode);
    if (mode === "apply" && preview) fd.set("expected", String(preview.total));
    start(async () => {
      const r = await importInspectionList(fd);
      if (!r.ok) {
        toast.error(r.error ?? "取り込めませんでした。");
        return;
      }
      if (mode === "preview") setPreview(r.preview);
      else {
        toast.success(r.message ?? "取り込みました。");
        setPreview(undefined);
        form.current?.reset();
        router.refresh();
      }
    });
  };

  return (
    <form ref={form} onSubmit={(e) => e.preventDefault()} className="space-y-3" data-testid="inspection-import">
      <input type="hidden" name="campaignId" value={campaignId} />
      <div className="flex flex-wrap items-end gap-2">
        <label className="block">
          <span className="label">ファイル (.xlsx・.csv)</span>
          <input type="file" name="file" accept=".xlsx,.csv" required className="field" onChange={() => setPreview(undefined)} />
        </label>
        {chooseStore ? (
          <label className="block">
            <span className="label">店舗の列も売上もないときの店舗</span>
            <select name="storeId" defaultValue={defaultStore} className="field w-auto" onChange={() => setPreview(undefined)}>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <input type="hidden" name="storeId" value={defaultStore ?? ""} />
        )}
        <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => run("preview")}>
          確かめる
        </Button>
      </div>
      {preview && (
        <div className="space-y-2 rounded-xl border border-line bg-subtle/60 p-3 text-sm" data-testid="inspection-import-preview">
          <p>
            取り込む行: <strong className="tnum">{preview.total}</strong> 件 (お客様に結び付いた {preview.matched} 件)
            {preview.byStore.length > 0 && ` · ${preview.byStore.map((s) => `${s.name} ${s.count}`).join("・")}`}
          </p>
          <p className="text-xs text-ink-3">
            読んだシート: {preview.sheets.map((s) => `${s.name} (${s.rows} 行)`).join("・")} · 取り込まない行: 電話番号なし {preview.skipped.noPhone}・同じお客様 {preview.skipped.duplicate}・この回の一覧に入っている {preview.skipped.already}
          </p>
          {preview.sample.length > 0 && (
            <div className="overflow-x-auto">
              <table className="min-w-[640px] text-xs">
                <thead>
                  <tr className="text-left text-ink-3">
                    <th className="pr-3">得意先名</th>
                    <th className="pr-3">住所</th>
                    <th className="pr-3">店舗</th>
                    <th className="pr-3">最新売上</th>
                    <th className="pr-3">電話</th>
                    <th>結び付けたお客様</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.sample.map((r, i) => (
                    <tr key={i} className="border-t border-line/60">
                      <td className="pr-3">{r.name}</td>
                      <td className="pr-3">{r.address}</td>
                      <td className="pr-3">{r.store}</td>
                      <td className="pr-3">{r.lastSaleDate.replaceAll("-", "/")}</td>
                      <td className="pr-3">{r.phones}</td>
                      <td>{r.customer || "なし (一覧の写しで電話)"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {preview.total > 0 && (
            <Button type="button" size="sm" disabled={pending} onClick={() => run("apply")}>
              この内容で取り込む ({preview.total} 件)
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
