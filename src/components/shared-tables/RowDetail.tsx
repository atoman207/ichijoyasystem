"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Trash2 } from "lucide-react";
import type { SharedColumn } from "@/lib/db/types-shared";
import type { ClientRow } from "@/lib/shared-tables/view";
import { deleteSharedRows, saveSharedCells } from "@/lib/actions/shared-tables";
import { toast } from "@/components/ui/toast";
import type { PickOptions } from "./cells";
import { RowEditor } from "./RowCard";

/** 行の画面の入力 (写真・ファイルの登録もここ)。保存は版つき (先に別の人が変えていたら断る) */
export function RowDetail({ tableId, columns, row, options, canEdit }: { tableId: string; columns: SharedColumn[]; row: ClientRow; options: PickOptions; canEdit: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  if (!canEdit) return null;

  async function save(cells: Record<string, unknown>) {
    if (!Object.keys(cells).length) return void toast.info("変えた欄はありません。");
    setBusy(true);
    const res = await saveSharedCells(tableId, [{ rowId: row.id, version: row.version, cells }]);
    setBusy(false);
    if (!res.ok) {
      toast.error(res.error ?? "保存できませんでした。");
      if (res.conflict) router.refresh();
      return;
    }
    toast.success("保存しました。");
    router.refresh();
  }

  async function remove() {
    if (!window.confirm(`${row.seq} 行目を削除しますか？ 「変更の記録」の「削除した行」から元に戻せます。`)) return;
    setBusy(true);
    const res = await deleteSharedRows(tableId, [row.id]);
    setBusy(false);
    if (!res.ok) return void toast.error(res.error ?? "削除できませんでした。");
    toast.success("行を削除しました。");
    router.push(`/tables/${tableId}`);
  }

  return (
    <div className="space-y-2">
      <RowEditor key={row.version} title={`${row.seq} 行目を編集`} columns={columns} options={options} row={row} busy={busy} onSave={save} upload={{ tableId, onDone: () => router.refresh() }} />
      <button type="button" className="inline-flex h-8 items-center gap-1 rounded-xl border border-critical/30 bg-panel px-3 text-xs text-critical-ink hover:bg-critical-soft disabled:opacity-50" onClick={remove} disabled={busy}>
        <Trash2 className="h-3.5 w-3.5" /> この行を削除
      </button>
    </div>
  );
}
