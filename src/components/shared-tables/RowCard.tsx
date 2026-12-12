"use client";

import { useState } from "react";
import { Pencil } from "lucide-react";
import type { SharedColumn } from "@/lib/db/types-shared";
import type { ClientRow } from "@/lib/shared-tables/view";
import { AttachmentUploader } from "@/components/attachments/AttachmentUploader";
import Link from "@/components/ui/Link";
import { CellInput, CellView, draftOf, type PickOptions } from "./cells";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/**
 * 共有の表の 1 行のカード (スマートフォン) と、行の入力の欄 (新しい行・カードの編集・行の画面で共通)。
 * 写真・ファイルの列は、カードの編集の中で撮影・登録できる (登録の入口は /api/tables/upload)
 */

export function RowCard({
  tableId,
  row,
  columns,
  allColumns,
  options,
  canEdit,
  busy,
  onSave,
  onUploaded,
}: {
  tableId: string;
  row: ClientRow;
  columns: SharedColumn[];
  allColumns: SharedColumn[];
  options: PickOptions;
  canEdit: boolean;
  busy: boolean;
  onSave: (cells: Record<string, unknown>) => Promise<boolean>;
  onUploaded: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const title = columns[0];
  if (editing)
    return (
      <RowEditor
        title={`${row.seq} 行目を編集`}
        columns={allColumns}
        options={options}
        row={row}
        busy={busy}
        onCancel={() => setEditing(false)}
        onSave={async (cells) => {
          const ok = await onSave(cells);
          if (ok) setEditing(false);
        }}
        upload={{ tableId, onDone: onUploaded }}
      />
    );
  return (
    <div className="rounded-xl border border-line bg-panel p-3 shadow-card">
      <div className="mb-1.5 flex items-start gap-2">
        <Link href={`/tables/${tableId}/rows/${row.id}`} className="text-xs text-ink-3 hover:underline">
          {row.seq}
        </Link>
        <div className="min-w-0 flex-1 font-medium">{title ? <CellView col={title} row={row} /> : null}</div>
        {canEdit && (
          <button type="button" className="inline-flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-xs hover:bg-subtle" onClick={() => setEditing(true)}>
            <Pencil className="h-3.5 w-3.5" /> 編集
          </button>
        )}
      </div>
      <dl className="grid grid-cols-1 gap-x-3 gap-y-1 text-sm @xl:grid-cols-2">
        {columns.slice(1).map((c) => {
          const empty = c.type === "file" ? !(row.files[c.id] ?? []).length : c.type === "check" ? row.cells[c.id] !== true : !row.text[c.id];
          if (empty) return null;
          return (
            <div key={c.id} className="flex min-w-0 gap-2">
              <dt className="w-24 shrink-0 text-xs text-ink-3">{c.name}</dt>
              <dd className="min-w-0 flex-1 break-words">
                <CellView col={c} row={row} />
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

/** 行の入力の欄 (新しい行 = row なし。保存するのは変えた欄だけ) */
export function RowEditor({
  title,
  columns,
  options,
  row,
  initial,
  busy,
  onCancel,
  onSave,
  upload,
}: {
  title: string;
  columns: SharedColumn[];
  options: PickOptions;
  row?: ClientRow;
  initial?: Record<string, unknown>;
  busy: boolean;
  onCancel?: () => void;
  onSave: (cells: Record<string, unknown>) => Promise<void>;
  upload?: { tableId: string; onDone: () => void };
}) {
  const start = () => Object.fromEntries(columns.filter((c) => c.type !== "file").map((c) => [c.id, row ? draftOf(c, row.cells[c.id]) : (initial?.[c.id] ?? draftOf(c, null))]));
  const [draft, setDraft] = useState<Record<string, unknown>>(start);
  const [base] = useState<Record<string, unknown>>(start);
  const changed = () => {
    const out: Record<string, unknown> = {};
    for (const c of columns) {
      if (c.type === "file") continue;
      if (row && JSON.stringify(draft[c.id]) === JSON.stringify(base[c.id])) continue;
      if (!row && (draft[c.id] === "" || draft[c.id] === null || (Array.isArray(draft[c.id]) && !(draft[c.id] as unknown[]).length) || draft[c.id] === false)) continue;
      out[c.id] = draft[c.id];
    }
    return out;
  };
  const fileCols = columns.filter((c) => c.type === "file");
  return (
    <div className="@container rounded-xl border border-accent/40 bg-panel p-3 shadow-card">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void onSave(changed());
        }}
      >
        <NoEnterSubmit />
        <p className="mb-2 text-sm font-medium">{title}</p>
        <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
          {columns
            .filter((c) => c.type !== "file")
            .map((c) => (
              <div key={c.id} className={c.type === "longtext" || c.type === "record" || c.type === "multi" ? "@xl:col-span-2" : undefined}>
                {c.type !== "check" && (
                  <span className="mb-1 block text-xs font-medium text-ink-2">
                    {c.name}
                    {c.required && <span className="text-critical-ink"> *</span>}
                    {c.note && <span className="ml-1 font-normal text-ink-3">{c.note}</span>}
                  </span>
                )}
                <CellInput col={c} value={draft[c.id]} label={row?.text[c.id]} onChange={(v) => setDraft((d) => ({ ...d, [c.id]: v }))} options={options} />
              </div>
            ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="submit" className="inline-flex h-9 items-center rounded-xl bg-accent px-4 text-sm text-white hover:bg-accent-hover disabled:opacity-50" disabled={busy}>
            {row ? "保存" : "行を足す"}
          </button>
          {onCancel && (
            <button type="button" className="inline-flex h-9 items-center rounded-xl border border-line px-4 text-sm hover:bg-subtle" onClick={onCancel}>
              やめる
            </button>
          )}
        </div>
      </form>
      {fileCols.length > 0 && (
        <div className="mt-3 space-y-3 border-t border-line pt-3">
          {fileCols.map((c) => (
            <div key={c.id}>
              <span className="mb-1 block text-xs font-medium text-ink-2">{c.name}</span>
              {row && upload ? (
                <div className="space-y-1.5">
                  <CellView col={c} row={row} />
                  <AttachmentUploader parentType={`${upload.tableId}:${c.id}`} parentId={row.id} accept="image/*,application/pdf,.xlsx,.xls,.docx,.doc,.csv,.txt" endpoint="/api/tables/upload" onDone={upload.onDone} />
                </div>
              ) : (
                <span className="text-xs text-ink-3">行を足したあと、行の画面で写真・ファイルを登録できます</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
