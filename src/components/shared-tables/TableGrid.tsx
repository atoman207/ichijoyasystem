"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, Columns3, Download, Filter, Plus, Printer, RefreshCw, Save, Trash2, X } from "lucide-react";
import type { SharedColumn, SharedFilter, SharedSort, SharedTotal, SharedView } from "@/lib/db/types-shared";
import type { ClientRow } from "@/lib/shared-tables/view";
import { applyQuery, FILTER_OPS, stateParam, totalOf, totalsFor } from "@/lib/shared-tables/query";
import { TOTAL_LABEL } from "@/lib/shared-tables/columns";
import { parseClipboard, planPaste } from "@/lib/shared-tables/paste";
import { addSharedRows, deleteSharedRows, deleteSharedView, restoreSharedRows, saveSharedCells, saveSharedColumns, saveSharedView } from "@/lib/actions/shared-tables";
import { toast } from "@/components/ui/toast";
import Link from "@/components/ui/Link";
import { CellInput, CellView, draftOf, type PickOptions } from "./cells";
import { RowCard, RowEditor } from "./RowCard";

/**
 * 共有の表の画面 (パソコン = 表、スマートフォン = 1 行 1 枚のカード。どちらも欄の幅 (コンテナクエリ) で切り替える)
 * - セルを押す / 選んで Enter・F2 で編集、Tab・Enter で次のセル、Esc でやめる、Delete で空にする、矢印で移動
 * - Excel・Google スプレッドシートからコピーした範囲を選んだセルに貼り付け (表の下は新しい行)
 * - 並べ替え (見出しを押す)・絞り込み・検索・隠す列・合計・表示の保存、書き出し・印刷
 * 保存はセルごとにサーバーで確かめ、先に別の人が同じ行を変えていたら断って今の内容を出す
 */

export interface TableGridProps {
  tableId: string;
  columns: SharedColumn[];
  rows: ClientRow[];
  views: SharedView[];
  initialView?: SharedView;
  canEdit: boolean;
  canManage: boolean;
  options: PickOptions;
  /** 新しい行の店舗の初めの値 (自店舗の行だけ編集の表) */
  newRowStore?: { colId: string; storeId: string };
  userId: string;
  baseYear: number;
}

type Edit = { rowId: string; colId: string; draft: unknown };
type Panel = "filter" | "columns" | "view" | null;

const PAGE = 200;

export function TableGrid(props: TableGridProps) {
  const { tableId, columns, canEdit, canManage, options, baseYear } = props;
  const router = useRouter();
  // 保存で返ってきた行 (版の新しいほうを使う)・足した行・消した行
  const [saved, setSaved] = useState<Map<string, ClientRow>>(new Map());
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const rows = useMemo(() => {
    const byId = new Map(props.rows.map((r) => [r.id, r]));
    for (const [id, r] of saved) {
      const p = byId.get(id);
      if (!p || p.version < r.version) byId.set(id, r);
    }
    return [...byId.values()].filter((r) => !removed.has(r.id));
  }, [props.rows, saved, removed]);
  const [sort, setSort] = useState<SharedSort[]>(props.initialView?.sort ?? []);
  const [filters, setFilters] = useState<SharedFilter[]>(props.initialView?.filters ?? []);
  const [search, setSearch] = useState(props.initialView?.search ?? "");
  const [hidden, setHidden] = useState<string[]>(props.initialView?.hidden ?? []);
  const [totals, setTotals] = useState<Record<string, SharedTotal>>(props.initialView?.totals ?? {});
  const [viewId, setViewId] = useState(props.initialView?.id ?? "");
  const [widths, setWidths] = useState<Record<string, number>>(() => Object.fromEntries(columns.map((c) => [c.id, c.width ?? defaultWidth(c)])));
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [panel, setPanel] = useState<Panel>(null);
  const [adding, setAdding] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [viewName, setViewName] = useState("");
  const [viewShared, setViewShared] = useState(false);
  const gridRef = useRef<HTMLDivElement>(null);

  const visibleCols = columns.filter((c) => !hidden.includes(c.id));
  const shown = useMemo(() => applyQuery(rows, columns, { sort, filters, search }, baseYear), [rows, columns, sort, filters, search, baseYear]);
  const page = shown.slice(0, limit);
  const state = stateParam({ sort, filters, search, hidden, totals });
  const views = props.views;

  const merge = (list: ClientRow[]) =>
    setSaved((m) => {
      const next = new Map(m);
      for (const r of list) next.set(r.id, r);
      return next;
    });

  /* ---------- 保存 ---------- */

  async function commit(e: Edit, move?: { dr: number; dc: number }) {
    const row = rows.find((r) => r.id === e.rowId);
    const col = columns.find((c) => c.id === e.colId);
    if (!row || !col) return setEdit(null);
    const before = draftOf(col, row.cells[col.id]);
    if (JSON.stringify(before) === JSON.stringify(e.draft)) {
      setEdit(null);
      moveSel(move);
      return;
    }
    setBusy(true);
    const res = await saveSharedCells(tableId, [{ rowId: row.id, version: row.version, cells: { [col.id]: e.draft } }]);
    setBusy(false);
    if (res.ok && res.data) {
      merge(res.data);
      setEdit(null);
      moveSel(move);
      gridRef.current?.focus();
      return;
    }
    if (res.conflict?.row) {
      merge([res.conflict.row]);
      setEdit(null);
    }
    toast.error(res.error ?? "保存できませんでした。");
  }

  async function saveRowEdits(edits: { rowId: string; cells: Record<string, unknown> }[]) {
    const payload = edits.map((x) => ({ rowId: x.rowId, version: rows.find((r) => r.id === x.rowId)?.version ?? 0, cells: x.cells }));
    setBusy(true);
    const res = await saveSharedCells(tableId, payload);
    setBusy(false);
    if (res.ok && res.data) {
      merge(res.data);
      return true;
    }
    if (res.conflict?.row) merge([res.conflict.row]);
    toast.error(res.error ?? "保存できませんでした。");
    return false;
  }

  async function addRows(inputs: Record<string, unknown>[]) {
    setBusy(true);
    const res = await addSharedRows(tableId, inputs);
    setBusy(false);
    if (res.ok && res.data) {
      merge(res.data);
      toast.success(`${res.data.length} 行を足しました。`);
      return true;
    }
    toast.error(res.error ?? "行を足せませんでした。");
    return false;
  }

  async function removeChecked() {
    const ids = [...checked];
    if (!ids.length) return;
    if (!window.confirm(`選んだ ${ids.length} 行を削除しますか？ (変更の記録から元に戻せます)`)) return;
    setBusy(true);
    const res = await deleteSharedRows(tableId, ids);
    setBusy(false);
    if (!res.ok) return void toast.error(res.error ?? "削除できませんでした。");
    setRemoved((s) => new Set([...s, ...ids]));
    setChecked(new Set());
    toast.success(`${ids.length} 行を削除しました。`, {
      action: {
        label: "元に戻す",
        onClick: async () => {
          const r = await restoreSharedRows(tableId, ids);
          if (!r.ok) return void toast.error(r.error ?? "元に戻せませんでした。");
          setRemoved((s) => new Set([...s].filter((x) => !ids.includes(x))));
          router.refresh();
        },
      },
    });
  }

  /* ---------- セルの選択・キー ---------- */

  function moveSel(move?: { dr: number; dc: number }) {
    if (!move) return;
    setSel((s) => (s ? { r: clamp(s.r + move.dr, 0, page.length - 1), c: clamp(s.c + move.dc, 0, visibleCols.length - 1) } : s));
  }

  function startEdit(r: number, c: number, first?: string) {
    const row = page[r];
    const col = visibleCols[c];
    if (!row || !col || !canEdit || !row.canEdit) return;
    if (col.type === "file") return router.push(`/tables/${tableId}/rows/${row.id}`);
    if (col.type === "check") return void saveRowEdits([{ rowId: row.id, cells: { [col.id]: row.cells[col.id] !== true } }]);
    const draft = first !== undefined && ["text", "longtext", "number", "money", "url"].includes(col.type) ? first : draftOf(col, row.cells[col.id]);
    setEdit({ rowId: row.id, colId: col.id, draft });
  }

  function onGridKey(e: React.KeyboardEvent<HTMLDivElement>) {
    if (edit || !sel) return;
    const k = e.key;
    if (k === "ArrowDown" || k === "ArrowUp" || k === "ArrowLeft" || k === "ArrowRight") {
      e.preventDefault();
      moveSel({ dr: k === "ArrowDown" ? 1 : k === "ArrowUp" ? -1 : 0, dc: k === "ArrowRight" ? 1 : k === "ArrowLeft" ? -1 : 0 });
    } else if (k === "Tab") {
      e.preventDefault();
      moveSel({ dr: 0, dc: e.shiftKey ? -1 : 1 });
    } else if (k === "Enter" || k === "F2") {
      e.preventDefault();
      startEdit(sel.r, sel.c);
    } else if (k === "Escape") {
      setSel(null);
    } else if ((k === "Delete" || k === "Backspace") && canEdit) {
      const row = page[sel.r];
      const col = visibleCols[sel.c];
      if (row?.canEdit && col && col.type !== "file") {
        e.preventDefault();
        void saveRowEdits([{ rowId: row.id, cells: { [col.id]: col.type === "check" ? false : null } }]);
      }
    } else if (k === " " && visibleCols[sel.c]?.type === "check") {
      e.preventDefault();
      startEdit(sel.r, sel.c);
    } else if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "c") {
      const row = page[sel.r];
      const col = visibleCols[sel.c];
      if (row && col) void navigator.clipboard?.writeText(row.text[col.id] ?? "").catch(() => undefined);
    } else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      startEdit(sel.r, sel.c, k);
    }
  }

  function onEditorKey(e: React.KeyboardEvent<HTMLElement>, col: SharedColumn) {
    if (!edit) return;
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setEdit(null);
      gridRef.current?.focus();
    } else if (e.key === "Tab") {
      e.preventDefault();
      void commit(edit, { dr: 0, dc: e.shiftKey ? -1 : 1 });
    } else if (e.key === "Enter" && !(col.type === "longtext" && (e.shiftKey || e.altKey)) && col.type !== "record") {
      e.preventDefault();
      void commit(edit, { dr: 1, dc: 0 });
    }
  }

  async function onPaste(e: React.ClipboardEvent<HTMLDivElement>) {
    if (edit || !sel || !canEdit) return;
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    const grid = parseClipboard(text);
    if (!grid.length) return;
    const plan = planPaste(grid, { row: sel.r, col: sel.c }, page.map((r) => ({ id: r.id, canEdit: r.canEdit })), visibleCols);
    if (plan.adds.length && !window.confirm(`貼り付けで ${plan.edits.length} 行を変え、表の下に ${plan.adds.length} 行を足します。よろしいですか？`)) return;
    if (plan.edits.length) {
      const ok = await saveRowEdits(plan.edits);
      if (!ok) return;
    }
    if (plan.adds.length) await addRows(plan.adds);
    else if (plan.edits.length) toast.success(`${plan.edits.length} 行に貼り付けました。`);
    if (plan.skipped.length) toast.warn(`「${plan.skipped.join("・")}」の列は貼り付けでは入れられません (お客様・案件は検索して選ぶ、写真・ファイルは行の画面で登録)。`);
    if (plan.locked) toast.warn(`ほかの店舗の行 ${plan.locked} 行には入れていません。`);
  }

  /* ---------- 並べ替え・表示 ---------- */

  function toggleSort(colId: string, multi: boolean) {
    setSort((list) => {
      const cur = list.find((s) => s.col === colId);
      const next: SharedSort | null = !cur ? { col: colId, dir: "asc" } : cur.dir === "asc" ? { col: colId, dir: "desc" } : null;
      const rest = multi ? list.filter((s) => s.col !== colId) : [];
      return next ? [...rest, next] : rest;
    });
  }

  function applyView(id: string) {
    const v = views.find((x) => x.id === id);
    setViewId(id);
    setSort(v?.sort ?? []);
    setFilters(v?.filters ?? []);
    setSearch(v?.search ?? "");
    setHidden(v?.hidden ?? []);
    setTotals(v?.totals ?? {});
  }

  async function saveView(asNew: boolean) {
    const name = viewName.trim() || views.find((v) => v.id === viewId)?.name || "";
    if (!name) return void toast.error("表示の名前を入れてください。");
    const res = await saveSharedView(tableId, { id: asNew ? undefined : viewId || undefined, name, sort, filters, search, hidden, totals, shared: viewShared });
    if (!res.ok || !res.data) return void toast.error(res.error ?? "保存できませんでした。");
    setViewId(res.data.id);
    setViewName("");
    toast.success(`表示「${res.data.name}」を保存しました。`);
    router.refresh();
  }

  async function removeView() {
    const v = views.find((x) => x.id === viewId);
    if (!v || !window.confirm(`表示「${v.name}」を削除しますか？`)) return;
    const res = await deleteSharedView(tableId, v.id);
    if (!res.ok) return void toast.error(res.error ?? "削除できませんでした。");
    setViewId("");
    router.refresh();
  }

  async function saveWidths() {
    const res = await saveSharedColumns(tableId, columns.map((c) => ({ ...c, width: widths[c.id] })));
    if (!res.ok) return void toast.error(res.error ?? "保存できませんでした。");
    toast.success("列の幅を全員の初めの幅として保存しました。");
    router.refresh();
  }

  function startResize(colId: string, e: React.PointerEvent) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widths[colId] ?? 140;
    const move = (ev: PointerEvent) => setWidths((w) => ({ ...w, [colId]: clamp(startW + ev.clientX - startX, 60, 600) }));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  const allChecked = page.length > 0 && page.every((r) => checked.has(r.id));
  const showTotals = visibleCols.some((c) => totals[c.id]);
  const newDefaults: Record<string, unknown> = props.newRowStore ? { [props.newRowStore.colId]: props.newRowStore.storeId } : {};

  return (
    <div className="@container space-y-3">
      {/* 上の操作 */}
      <div className="flex flex-wrap items-center gap-2">
        <label className="min-w-48 flex-1">
          <span className="sr-only">検索</span>
          <input type="search" className="field" placeholder="表の中を検索 (空白で区切ると、すべての言葉を含む行)" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <select className="field w-auto" value={viewId} onChange={(e) => applyView(e.target.value)} aria-label="保存した表示">
          <option value="">すべての行 (並べ替えなし)</option>
          {views.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
              {v.shared ? " (全員の表示)" : ""}
            </option>
          ))}
        </select>
        <button type="button" className={btn(panel === "filter")} onClick={() => setPanel(panel === "filter" ? null : "filter")}>
          <Filter /> 絞り込み{filters.length ? ` (${filters.length})` : ""}
        </button>
        <button type="button" className={btn(panel === "columns")} onClick={() => setPanel(panel === "columns" ? null : "columns")}>
          <Columns3 /> 列・合計{hidden.length ? ` (隠す ${hidden.length})` : ""}
        </button>
        <button type="button" className={btn(panel === "view")} onClick={() => setPanel(panel === "view" ? null : "view")}>
          <Save /> 表示を保存
        </button>
        <a className={btn(false)} href={`/api/tables/${tableId}/export?format=xlsx&state=${state}`}>
          <Download /> Excel
        </a>
        <a className={btn(false)} href={`/api/tables/${tableId}/export?format=csv&state=${state}`}>
          <Download /> CSV
        </a>
        <a className={btn(false)} href={`/print/tables/${tableId}?state=${state}`} target="_blank" rel="noreferrer">
          <Printer /> 印刷
        </a>
        <button type="button" className={btn(false)} onClick={() => router.refresh()} title="ほかの人の変更を読み込む">
          <RefreshCw /> 新しくする
        </button>
      </div>

      {panel === "filter" && (
        <div className="space-y-2 rounded-xl border border-line bg-panel p-3">
          {filters.map((f, i) => {
            const op = FILTER_OPS.find((o) => o.op === f.op);
            return (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <select className="field w-auto" value={f.col} onChange={(e) => setFilters(filters.map((x, j) => (j === i ? { ...x, col: e.target.value } : x)))} aria-label="列">
                  {columns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <select className="field w-auto" value={f.op} onChange={(e) => setFilters(filters.map((x, j) => (j === i ? { ...x, op: e.target.value as SharedFilter["op"] } : x)))} aria-label="条件">
                  {FILTER_OPS.map((o) => (
                    <option key={o.op} value={o.op}>
                      {o.label}
                    </option>
                  ))}
                </select>
                {op?.needsValue && <input className="field w-48" value={f.value ?? ""} onChange={(e) => setFilters(filters.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} placeholder="値 (日付は 2026/12/10・12/10)" aria-label="値" />}
                <button type="button" className={btn(false)} onClick={() => setFilters(filters.filter((_, j) => j !== i))} aria-label="この条件を外す">
                  <X />
                </button>
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn(false)} onClick={() => setFilters([...filters, { col: columns[0]?.id ?? "", op: "contains", value: "" }])}>
              <Plus /> 条件を足す
            </button>
            {filters.length > 0 && (
              <button type="button" className={btn(false)} onClick={() => setFilters([])}>
                条件をすべて外す
              </button>
            )}
          </div>
        </div>
      )}

      {panel === "columns" && (
        <div className="grid grid-cols-1 gap-2 rounded-xl border border-line bg-panel p-3 @xl:grid-cols-2 @4xl:grid-cols-3">
          {columns.map((c) => (
            <div key={c.id} className="flex items-center gap-2 text-sm">
              <label className="flex min-w-0 flex-1 items-center gap-1.5">
                <input type="checkbox" checked={!hidden.includes(c.id)} onChange={(e) => setHidden(e.target.checked ? hidden.filter((x) => x !== c.id) : [...hidden, c.id])} />
                <span className="truncate">{c.name}</span>
              </label>
              <select className="field h-8 w-28 text-xs" value={totals[c.id] ?? ""} onChange={(e) => setTotals(e.target.value ? { ...totals, [c.id]: e.target.value as SharedTotal } : Object.fromEntries(Object.entries(totals).filter(([k]) => k !== c.id)))} aria-label={`${c.name}の合計`}>
                <option value="">合計なし</option>
                {totalsFor(c).map((t) => (
                  <option key={t} value={t}>
                    {TOTAL_LABEL[t]}
                  </option>
                ))}
              </select>
            </div>
          ))}
          {canManage && (
            <div className="@xl:col-span-2 @4xl:col-span-3">
              <button type="button" className={btn(false)} onClick={() => void saveWidths()}>
                今の列の幅を全員の初めの幅にする
              </button>
            </div>
          )}
        </div>
      )}

      {panel === "view" && (
        <div className="flex flex-wrap items-end gap-2 rounded-xl border border-line bg-panel p-3">
          <label className="block">
            <span className="mb-1 block text-xs text-ink-2">表示の名前</span>
            <input className="field w-56" value={viewName} onChange={(e) => setViewName(e.target.value)} placeholder={views.find((v) => v.id === viewId)?.name ?? "例: 今月の点検"} />
          </label>
          {canManage && (
            <label className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" checked={viewShared} onChange={(e) => setViewShared(e.target.checked)} /> 全員の表示にする
            </label>
          )}
          <button type="button" className={btn(false, true)} onClick={() => void saveView(true)}>
            新しい表示として保存
          </button>
          {viewId && (
            <>
              <button type="button" className={btn(false)} onClick={() => void saveView(false)}>
                今の表示を上書き
              </button>
              <button type="button" className={btn(false)} onClick={() => void removeView()}>
                <Trash2 className="text-critical" /> この表示を削除
              </button>
            </>
          )}
          <p className="w-full text-xs text-ink-3">並べ替え・絞り込み・検索・隠す列・合計をまとめて保存します。保存した表示は上の選択から選べます (全員の表示は表の担当者と管理者が作れます)。</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
        <span>
          {shown.length.toLocaleString("ja-JP")} 行{shown.length !== rows.length ? ` (全 ${rows.length.toLocaleString("ja-JP")} 行)` : ""}
        </span>
        {canEdit && (
          <button type="button" className={btn(false, true)} onClick={() => setAdding(!adding)} disabled={busy}>
            <Plus /> 行を足す
          </button>
        )}
        {canEdit && checked.size > 0 && (
          <button type="button" className={btn(false)} onClick={() => void removeChecked()} disabled={busy}>
            <Trash2 className="text-critical" /> 選んだ {checked.size} 行を削除
          </button>
        )}
        {busy && <span className="text-ink-3">保存しています…</span>}
        <span className="ml-auto hidden text-ink-3 @3xl:inline">セルを押して編集 (Enter・Tab で次へ、Esc でやめる)。Excel からコピーした範囲を貼り付けられます</span>
      </div>

      {adding && (
        <RowEditor
          title="新しい行"
          columns={columns}
          options={options}
          initial={newDefaults}
          busy={busy}
          onCancel={() => setAdding(false)}
          onSave={async (cells) => {
            const ok = await addRows([cells]);
            if (ok) setAdding(false);
          }}
        />
      )}

      {/* パソコン: 表 */}
      <div
        ref={gridRef}
        tabIndex={0}
        onKeyDown={onGridKey}
        onPaste={(e) => void onPaste(e)}
        className="hidden max-h-[75vh] overflow-auto rounded-xl border border-line bg-panel shadow-card outline-none focus-visible:ring-2 focus-visible:ring-accent/30 @3xl:block"
        aria-label="表 (矢印で移動、Enter で編集)"
      >
        <table className="border-separate border-spacing-0 text-sm" style={{ minWidth: "100%" }}>
          <thead className="sticky top-0 z-20">
            <tr>
              <th className="sticky left-0 z-30 w-14 border-b border-line bg-subtle px-2 py-2 text-left">
                {canEdit && <input type="checkbox" checked={allChecked} onChange={(e) => setChecked(e.target.checked ? new Set(page.map((r) => r.id)) : new Set())} aria-label="表示している行をすべて選ぶ" />}
              </th>
              {visibleCols.map((c, ci) => {
                const s = sort.find((x) => x.col === c.id);
                return (
                  <th key={c.id} style={{ width: widths[c.id], minWidth: widths[c.id], maxWidth: widths[c.id], left: ci === 0 ? "3.5rem" : undefined }} className={`relative border-b border-l border-line bg-subtle px-2 py-2 text-left font-medium text-ink-2 ${ci === 0 ? "sticky z-30" : ""}`}>
                    <button type="button" className="flex w-full items-center gap-1 text-left" onClick={(e) => toggleSort(c.id, e.shiftKey)} title="押すと並べ替え (Shift を押しながらで 2 つ目の並べ替え)">
                      <span className="truncate">
                        {c.name}
                        {c.required && <span className="text-critical-ink"> *</span>}
                      </span>
                      {s && (s.dir === "asc" ? <ArrowUp className="h-3.5 w-3.5 shrink-0" aria-label="小さい順" /> : <ArrowDown className="h-3.5 w-3.5 shrink-0" aria-label="大きい順" />)}
                    </button>
                    <span role="separator" aria-orientation="vertical" className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-accent/30" onPointerDown={(e) => startResize(c.id, e)} />
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {page.map((row, ri) => (
              <tr key={row.id} className={checked.has(row.id) ? "bg-accent-soft/40" : undefined}>
                <td className="sticky left-0 z-10 w-14 border-b border-line bg-panel px-2 py-1 align-top text-xs text-ink-3">
                  <div className="flex items-center gap-1">
                    {canEdit && row.canEdit && <input type="checkbox" checked={checked.has(row.id)} onChange={(e) => setChecked((s) => toggle(s, row.id, e.target.checked))} aria-label={`${row.seq} 行目を選ぶ`} />}
                    <Link href={`/tables/${tableId}/rows/${row.id}`} className="hover:underline" title="行の画面 (変更の記録・写真)">
                      {row.seq}
                    </Link>
                  </div>
                </td>
                {visibleCols.map((col, ci) => {
                  const isSel = sel?.r === ri && sel?.c === ci;
                  const isEdit = edit?.rowId === row.id && edit.colId === col.id;
                  return (
                    <td
                      key={col.id}
                      style={{ width: widths[col.id], minWidth: widths[col.id], maxWidth: widths[col.id], left: ci === 0 ? "3.5rem" : undefined }}
                      className={`border-b border-l border-line px-2 py-1 align-top ${ci === 0 ? "sticky z-10 bg-panel" : ""} ${isSel && !isEdit ? "outline outline-2 -outline-offset-2 outline-accent" : ""} ${!row.canEdit ? "bg-subtle/50" : ""} ${col.type === "number" || col.type === "money" ? "text-right" : ""}`}
                      onClick={() => {
                        if (isEdit) return;
                        if (isSel) startEdit(ri, ci);
                        else {
                          setSel({ r: ri, c: ci });
                          gridRef.current?.focus();
                        }
                      }}
                      onDoubleClick={() => startEdit(ri, ci)}
                    >
                      {isEdit ? (
                        <div onClick={(e) => e.stopPropagation()} className="min-w-40">
                          <CellInput col={col} value={edit.draft} label={row.text[col.id]} onChange={(v) => setEdit({ ...edit, draft: v })} options={options} autoFocus inline onKeyDown={(e) => onEditorKey(e, col)} />
                          {(col.type === "record" || col.type === "multi" || col.type === "longtext") && (
                            <div className="mt-1 flex gap-1">
                              <button type="button" className={btn(false, true)} onClick={() => void commit(edit)} disabled={busy}>
                                保存
                              </button>
                              <button type="button" className={btn(false)} onClick={() => setEdit(null)}>
                                やめる
                              </button>
                            </div>
                          )}
                          {col.type !== "record" && col.type !== "multi" && col.type !== "longtext" && <p className="mt-0.5 text-[11px] text-ink-3">Enter で保存・Esc でやめる</p>}
                        </div>
                      ) : (
                        <div className="max-h-24 overflow-hidden break-words">
                          <CellView col={col} row={row} compact />
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
            {!page.length && (
              <tr>
                <td colSpan={visibleCols.length + 1} className="px-4 py-10 text-center text-ink-3">
                  {rows.length ? "条件に合う行がありません" : "まだ行がありません。「行を足す」か、Excel からコピーした範囲を貼り付けてください"}
                </td>
              </tr>
            )}
          </tbody>
          {showTotals && (
            <tfoot className="sticky bottom-0 z-20">
              <tr>
                <td className="sticky left-0 z-30 border-t border-line bg-subtle px-2 py-1.5 text-xs font-medium">計</td>
                {visibleCols.map((c, ci) => (
                  <td key={c.id} style={{ left: ci === 0 ? "3.5rem" : undefined }} className={`border-t border-l border-line bg-subtle px-2 py-1.5 text-xs font-medium ${ci === 0 ? "sticky z-30" : ""} ${c.type === "number" || c.type === "money" ? "text-right tabular-nums" : ""}`}>
                    {totals[c.id] ? `${TOTAL_LABEL[totals[c.id]]} ${totalOf(c, shown, totals[c.id])}` : ""}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {/* スマートフォン: 1 行 1 枚のカード */}
      <div className="space-y-2 @3xl:hidden">
        {showTotals && (
          <div className="rounded-xl border border-line bg-subtle px-3 py-2 text-xs">
            {visibleCols
              .filter((c) => totals[c.id])
              .map((c) => (
                <span key={c.id} className="mr-3 inline-block">
                  {c.name}: {TOTAL_LABEL[totals[c.id]]} {totalOf(c, shown, totals[c.id])}
                </span>
              ))}
          </div>
        )}
        {page.map((row) => (
          <RowCard key={row.id} tableId={tableId} row={row} columns={visibleCols} allColumns={columns} options={options} canEdit={canEdit && row.canEdit} busy={busy} onSave={(cells) => saveRowEdits([{ rowId: row.id, cells }])} onUploaded={() => router.refresh()} />
        ))}
        {!page.length && <p className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-sm text-ink-3">{rows.length ? "条件に合う行がありません" : "まだ行がありません"}</p>}
      </div>

      {shown.length > limit && (
        <div className="text-center">
          <button type="button" className={btn(false)} onClick={() => setLimit(limit + PAGE)}>
            さらに {Math.min(PAGE, shown.length - limit)} 行を表示 (残り {shown.length - limit} 行)
          </button>
        </div>
      )}
    </div>
  );
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

function toggle(s: Set<string>, id: string, on: boolean): Set<string> {
  const next = new Set(s);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

function defaultWidth(c: SharedColumn): number {
  if (c.type === "longtext") return 260;
  if (c.type === "check") return 70;
  if (c.type === "number" || c.type === "money" || c.type === "date") return 120;
  if (c.type === "record" || c.type === "file") return 200;
  return 160;
}

function btn(active: boolean, primary = false): string {
  return `inline-flex h-9 items-center gap-1.5 rounded-xl px-3 text-sm whitespace-nowrap [&>svg]:h-4 [&>svg]:w-4 ${primary ? "bg-accent text-white hover:bg-accent-hover" : active ? "border border-accent bg-accent-soft text-accent-ink" : "border border-line bg-panel text-ink hover:bg-subtle"} disabled:opacity-50`;
}
