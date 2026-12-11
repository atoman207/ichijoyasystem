"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type { SharedColumn, SharedColumnType } from "@/lib/db/types-shared";
import { COLUMN_TYPES, MAX_COLUMNS } from "@/lib/shared-tables/columns";
import { saveSharedColumns } from "@/lib/actions/shared-tables";
import { toast } from "@/components/ui/toast";

/**
 * 列の編集 (表の設定)。追加・名前・並び・削除・種類・入力のきまり (必ず入れる・下限と上限・選択肢)。
 * 保存はサーバーで確かめる (種類・選択肢を変えて今の値が読めなくなるときは断る)。削除した列の値は行に残り、元に戻せる
 */

type Draft = {
  key: string;
  id?: string;
  name: string;
  type: SharedColumnType;
  required: boolean;
  min: string;
  max: string;
  choices: string;
  note: string;
  width?: number;
  aliases?: Record<string, string>;
};

const toDraft = (c: SharedColumn): Draft => ({
  key: c.id,
  id: c.id,
  name: c.name,
  type: c.type,
  required: !!c.required,
  min: c.min === undefined ? "" : String(c.min),
  max: c.max === undefined ? "" : String(c.max),
  choices: (c.choices ?? []).join("\n"),
  note: c.note ?? "",
  width: c.width,
  aliases: c.aliases,
});

export function ColumnEditor({ tableId, columns, rowCounts }: { tableId: string; columns: SharedColumn[]; rowCounts: Record<string, number> }) {
  const router = useRouter();
  const [list, setList] = useState<Draft[]>(() => columns.map(toDraft));
  const [busy, setBusy] = useState(false);
  const set = (i: number, patch: Partial<Draft>) => setList((l) => l.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const move = (i: number, d: number) =>
    setList((l) => {
      const j = i + d;
      if (j < 0 || j >= l.length) return l;
      const next = [...l];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  const remove = (i: number) => {
    const d = list[i];
    const n = d.id ? (rowCounts[d.id] ?? 0) : 0;
    if (n && !window.confirm(`列「${d.name}」を削除しますか？ ${n} 行に値があります。値は残り、表の設定の「削除した列」から元に戻せます (保存するまで反映しません)。`)) return;
    setList((l) => l.filter((_, j) => j !== i));
  };
  const add = () => setList((l) => [...l, { key: `new_${Date.now()}_${l.length}`, name: "", type: "text", required: false, min: "", max: "", choices: "", note: "" }]);

  async function save() {
    setBusy(true);
    const res = await saveSharedColumns(
      tableId,
      list.map((d) => ({ id: d.id, name: d.name, type: d.type, required: d.required, min: d.min, max: d.max, choices: d.choices, note: d.note, width: d.width, aliases: d.aliases })),
    );
    setBusy(false);
    if (!res.ok) return void toast.error(res.error ?? "保存できませんでした。");
    toast.success("列を保存しました。");
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        {list.map((d, i) => (
          <div key={d.key} className="@container rounded-xl border border-line bg-subtle/40 p-3" data-testid="column-row">
            <div className="grid grid-cols-1 gap-2 @xl:grid-cols-[1fr_12rem_auto]">
              <label className="block">
                <span className="mb-0.5 block text-[11px] text-ink-3">列の名前</span>
                <input className="field" value={d.name} maxLength={40} onChange={(e) => set(i, { name: e.target.value })} placeholder="例: 車検満了日" />
              </label>
              <label className="block">
                <span className="mb-0.5 block text-[11px] text-ink-3">種類</span>
                <select className="field" value={d.type} onChange={(e) => set(i, { type: e.target.value as SharedColumnType })}>
                  {COLUMN_TYPES.map((t) => (
                    <option key={t.type} value={t.type}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex items-end gap-1">
                <button type="button" className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-panel hover:bg-subtle disabled:opacity-40" onClick={() => move(i, -1)} disabled={i === 0} aria-label="上へ">
                  <ArrowUp className="h-4 w-4" />
                </button>
                <button type="button" className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-panel hover:bg-subtle disabled:opacity-40" onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label="下へ">
                  <ArrowDown className="h-4 w-4" />
                </button>
                <button type="button" className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-panel text-critical hover:bg-critical-soft" onClick={() => remove(i)} aria-label="列を削除">
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
            <p className="mt-1 text-[11px] text-ink-3">{COLUMN_TYPES.find((t) => t.type === d.type)?.hint}</p>
            <div className="mt-2 grid grid-cols-1 gap-2 @xl:grid-cols-2">
              <label className="inline-flex items-center gap-1.5 text-xs">
                <input type="checkbox" checked={d.required} onChange={(e) => set(i, { required: e.target.checked })} />
                必ず入れる
              </label>
              <label className="block">
                <span className="sr-only">説明</span>
                <input className="field" value={d.note} maxLength={200} onChange={(e) => set(i, { note: e.target.value })} placeholder="入力の欄に出す説明 (なくてもよい)" />
              </label>
              {(d.type === "number" || d.type === "money") && (
                <div className="flex items-center gap-2 text-xs @xl:col-span-2">
                  <span className="text-ink-3">入れられる範囲</span>
                  <input className="field w-28" inputMode="decimal" value={d.min} onChange={(e) => set(i, { min: e.target.value })} placeholder="下限" aria-label="下限" />
                  〜
                  <input className="field w-28" inputMode="decimal" value={d.max} onChange={(e) => set(i, { max: e.target.value })} placeholder="上限" aria-label="上限" />
                </div>
              )}
              {(d.type === "choice" || d.type === "multi") && (
                <label className="block @xl:col-span-2">
                  <span className="mb-0.5 block text-[11px] text-ink-3">選択肢 (1 行に 1 つ。選択肢にない値は入れられません)</span>
                  <textarea className="field min-h-20" value={d.choices} onChange={(e) => set(i, { choices: e.target.value })} />
                </label>
              )}
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="inline-flex h-9 items-center gap-1 rounded-xl border border-line bg-panel px-3 text-sm hover:bg-subtle disabled:opacity-50" onClick={add} disabled={list.length >= MAX_COLUMNS}>
          <Plus className="h-4 w-4" /> 列を足す
        </button>
        <button type="button" className="inline-flex h-9 items-center rounded-xl bg-accent px-4 text-sm text-white hover:bg-accent-hover disabled:opacity-50" onClick={save} disabled={busy} data-testid="save-columns">
          列を保存
        </button>
      </div>
    </div>
  );
}
