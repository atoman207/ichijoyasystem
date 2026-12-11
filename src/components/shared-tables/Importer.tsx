"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FileSpreadsheet, Link2, Loader2 } from "lucide-react";
import type { SharedColumn, SharedColumnType } from "@/lib/db/types-shared";
import type { ImportColumnSetting, ImportSettings } from "@/lib/shared-tables/import";
import type { ImportPreview } from "@/lib/shared-tables/import-stage";
import { COLUMN_TYPES, TYPE_LABEL } from "@/lib/shared-tables/columns";
import { applySharedImport } from "@/lib/actions/shared-tables";
import { toast } from "@/components/ui/toast";

/**
 * 取込 (Excel・CSV・Google スプレッドシート → 共有の表)
 * 1. ファイルを選ぶ / リンクを貼る → サーバーが元のファイルを控えて確認の内容を返す (何も書かない)
 * 2. 見出しの行・段・列の名前と種類・取り込まない列・「空欄は上の行と同じ」を選び直すたびに確認し直す
 * 3. 取り込める行の数と読めなかった値 (理由つき) を確かめて「取り込む」→ 同じ指定でサーバーが作り直して取り込む
 */

type Settings = Omit<ImportSettings, "columns"> & { columns: Record<string, ImportColumnSetting> };

export function Importer({ table, baseYear }: { table?: { id: string; name: string; columns: SharedColumn[] }; baseYear: number }) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [link, setLink] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [settings, setSettings] = useState<Settings>({ baseYear, columns: {} });
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");

  async function post(body: FormData | Record<string, unknown>): Promise<ImportPreview | null> {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/tables/import", body instanceof FormData ? { method: "POST", body } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; preview?: ImportPreview } | null;
      if (!json?.ok || !json.preview) {
        setError(json?.error ?? "ファイルを読めませんでした。");
        return null;
      }
      return json.preview;
    } catch {
      setError("通信できませんでした。もう一度お試しください。");
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    let p: ImportPreview | null = null;
    if (file) {
      const fd = new FormData();
      fd.append("file", file);
      if (table) fd.append("tableId", table.id);
      p = await post(fd);
    } else if (link.trim()) {
      p = await post({ link: link.trim(), tableId: table?.id });
    } else {
      setError("ファイルを選ぶか、Google スプレッドシートのリンクを貼ってください。");
      return;
    }
    if (!p) return;
    setPreview(p);
    setSettings({ baseYear, columns: {}, headerRow: p.plan.headerRow, headerRows: p.plan.headerRows });
    if (!name) setName(p.fileName.replace(/\.(xlsx|csv|tsv|txt)$/i, "").slice(0, 60));
  }

  async function recheck(next: Settings, sheet = preview?.sheet) {
    if (!preview) return;
    setSettings(next);
    const p = await post({ stageId: preview.stageId, sheet, settings: next, tableId: table?.id });
    if (p) setPreview(p);
  }

  const setCol = (key: string, patch: ImportColumnSetting) => recheck({ ...settings, columns: { ...settings.columns, [key]: { ...settings.columns[key], ...patch } } });

  async function apply() {
    if (!preview) return;
    if (!table && !name.trim()) return void setError("表の名前を入れてください。");
    if (!window.confirm(`${preview.plan.rowCount} 行を${table ? `「${table.name}」に` : "新しい表として"}取り込みますか？`)) return;
    setBusy(true);
    const res = await applySharedImport({ stageId: preview.stageId, sheet: preview.sheet, settings, tableId: table?.id, name: name.trim(), description: description.trim() });
    setBusy(false);
    if (!res.ok || !res.data) return void setError(res.error ?? "取り込めませんでした。");
    toast.success(`${res.data.rows} 行を取り込みました。取込の記録から取り消せます。`);
    router.push(`/tables/${res.data.tableId}`);
  }

  if (!preview) {
    return (
      <div className="@container space-y-4">
        <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-2">
          <label className="block rounded-xl border border-dashed border-line-strong bg-panel p-4">
            <span className="mb-2 flex items-center gap-1.5 text-sm font-medium">
              <FileSpreadsheet className="h-4 w-4 text-accent" /> Excel・CSV のファイル
            </span>
            <input
              type="file"
              accept=".xlsx,.csv,.tsv,.txt"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setLink("");
              }}
              className="block w-full text-sm"
              data-testid="import-file"
            />
            <span className="mt-1 block text-[11px] text-ink-3">.xlsx・.csv (9.5 MB まで)。古い .xls は Excel で「.xlsx」に保存し直してください。</span>
          </label>
          <label className="block rounded-xl border border-dashed border-line-strong bg-panel p-4">
            <span className="mb-2 flex items-center gap-1.5 text-sm font-medium">
              <Link2 className="h-4 w-4 text-accent" /> Google スプレッドシートのリンク
            </span>
            <input
              className="field"
              value={link}
              onChange={(e) => {
                setLink(e.target.value);
                setFile(null);
              }}
              placeholder="https://docs.google.com/spreadsheets/d/…"
            />
            <span className="mt-1 block text-[11px] text-ink-3">開いているタブを読みます。共有されていないシートは、共有先のメールアドレスをお知らせします。</span>
          </label>
        </div>
        {error && <p className="text-sm text-critical-ink">{error}</p>}
        <button type="button" className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-accent px-4 text-sm text-white hover:bg-accent-hover disabled:opacity-50" onClick={start} disabled={busy} data-testid="import-read">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />} 読み込んで確認する
        </button>
      </div>
    );
  }

  const plan = preview.plan;
  const shownCols = plan.columns.filter((c) => !c.skip);
  return (
    <div className="@container space-y-4">
      <div className="rounded-xl border border-line bg-panel p-4 shadow-card">
        <p className="text-sm font-medium">
          {preview.fileName}
          {preview.sheets.length > 1 ? ` · ${preview.sheet}` : ""}
        </p>
        <div className="mt-3 grid grid-cols-1 gap-3 @3xl:grid-cols-4">
          {preview.sheets.length > 1 && (
            <label className="block">
              <span className="mb-0.5 block text-[11px] text-ink-3">シート</span>
              <select className="field" value={preview.sheet} onChange={(e) => recheck({ baseYear: settings.baseYear, columns: {} }, e.target.value)} disabled={busy}>
                {preview.sheets.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name} ({s.rows} 行)
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="block">
            <span className="mb-0.5 block text-[11px] text-ink-3">見出しの行</span>
            <select className="field" value={plan.headerRow} onChange={(e) => recheck({ ...settings, headerRow: Number(e.target.value), columns: {} })} disabled={busy}>
              {preview.headerOptions.map((h) => (
                <option key={h.row} value={h.row}>
                  {h.row} 行目: {h.text}
                </option>
              ))}
              <option value={0}>見出しなし</option>
            </select>
          </label>
          <label className="block">
            <span className="mb-0.5 block text-[11px] text-ink-3">見出しの段</span>
            <select className="field" value={plan.headerRows} onChange={(e) => recheck({ ...settings, headerRows: Number(e.target.value) === 2 ? 2 : 1, columns: {} })} disabled={busy}>
              <option value={1}>1 段</option>
              <option value={2}>2 段 (上の段 + 下の段)</option>
            </select>
          </label>
          <label className="block">
            <span className="mb-0.5 block text-[11px] text-ink-3">年のない日付 (12/10 など) の年</span>
            <input className="field" type="number" min={1990} max={2100} value={settings.baseYear} onChange={(e) => setSettings({ ...settings, baseYear: Number(e.target.value) || baseYear })} onBlur={() => recheck(settings)} disabled={busy} />
          </label>
        </div>
        <label className="mt-2 inline-flex items-center gap-1.5 text-xs">
          <input type="checkbox" checked={settings.stopAtRepeat !== false} onChange={(e) => recheck({ ...settings, stopAtRepeat: e.target.checked })} disabled={busy} />
          同じ見出しがもう一度出てきたら、そこで止める (同じシートの別の表を取り込まない)
        </label>
      </div>

      <div className="grid grid-cols-2 gap-2 @3xl:grid-cols-5">
        <Count label="取り込む行" value={plan.rowCount} tone="good" />
        <Count label="読めなかった値 (空欄で取込)" value={plan.rejectedCount} tone={plan.rejectedCount ? "warn" : "neutral"} />
        <Count label="取り込まない行" value={plan.rejectedRows.length} tone={plan.rejectedRows.length ? "warn" : "neutral"} />
        <Count label="空の行・注記の行" value={plan.skipped.blank + plan.skipped.notes + (plan.skipped.headers ?? 0)} />
        <Count label="合計の行" value={plan.skipped.totals} />
      </div>
      {plan.stoppedAt && <p className="text-xs text-warn-ink">{plan.stoppedAt.row} 行目で止めました: {plan.stoppedAt.reason}</p>}
      {plan.notes.map((n) => (
        <p key={n} className="text-xs text-ink-2">
          {n}
        </p>
      ))}

      <div className="overflow-x-auto rounded-xl border border-line bg-panel">
        <table className="w-full min-w-[860px] text-xs">
          <thead className="bg-subtle text-ink-2">
            <tr>
              <th className="px-2 py-1.5 text-left font-medium">元の列</th>
              <th className="px-2 py-1.5 text-left font-medium">列の名前</th>
              <th className="px-2 py-1.5 text-left font-medium">種類</th>
              {table && <th className="px-2 py-1.5 text-left font-medium">入れる列</th>}
              <th className="px-2 py-1.5 text-left font-medium">空欄は上と同じ</th>
              <th className="px-2 py-1.5 text-left font-medium">取り込まない</th>
              <th className="px-2 py-1.5 text-left font-medium">値の例</th>
              <th className="px-2 py-1.5 text-right font-medium">値 / 読めない</th>
            </tr>
          </thead>
          <tbody>
            {plan.columns.map((c) => (
              <tr key={c.key} className={`border-t border-line ${c.skip ? "text-ink-3" : ""}`}>
                <td className="px-2 py-1 whitespace-nowrap">{c.letters}</td>
                <td className="px-2 py-1">
                  <input className="field h-8 min-w-32" defaultValue={c.name} key={`${c.key}:${c.name}`} onBlur={(e) => e.target.value.trim() !== c.name && setCol(c.key, { name: e.target.value.trim() })} disabled={busy || c.skip} />
                </td>
                <td className="px-2 py-1">
                  <select className="field h-8" value={c.type} onChange={(e) => setCol(c.key, { type: e.target.value as SharedColumnType })} disabled={busy || c.skip || (!!table && !!c.target && c.target !== "new")}>
                    {COLUMN_TYPES.filter((t) => t.type !== "file" && t.type !== "record").map((t) => (
                      <option key={t.type} value={t.type}>
                        {t.label}
                        {t.type === c.guessed ? " (推定)" : ""}
                      </option>
                    ))}
                  </select>
                  {c.choices && c.choices.length > 0 && <span className="mt-0.5 block max-w-48 truncate text-[10px] text-ink-3">選択肢: {c.choices.join("・")}</span>}
                </td>
                {table && (
                  <td className="px-2 py-1">
                    <select className="field h-8" value={c.target ?? "new"} onChange={(e) => setCol(c.key, { target: e.target.value })} disabled={busy || c.skip}>
                      <option value="new">列を足す</option>
                      {table.columns
                        .filter((t) => t.type !== "file" && t.type !== "record")
                        .map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name} ({TYPE_LABEL[t.type]})
                          </option>
                        ))}
                    </select>
                  </td>
                )}
                <td className="px-2 py-1 text-center">
                  <input type="checkbox" checked={c.fillDown} onChange={(e) => setCol(c.key, { fillDown: e.target.checked })} disabled={busy || c.skip} aria-label="空欄は上の行と同じ" />
                </td>
                <td className="px-2 py-1 text-center">
                  <input type="checkbox" checked={c.skip} onChange={(e) => setCol(c.key, { skip: e.target.checked })} disabled={busy} aria-label="取り込まない" />
                </td>
                <td className="max-w-56 px-2 py-1">
                  <span className="block truncate text-ink-2">{c.samples.join(" / ")}</span>
                  {c.note && <span className="block truncate text-[10px] text-ink-3">{c.note}</span>}
                </td>
                <td className="px-2 py-1 text-right whitespace-nowrap">
                  {c.filled}
                  {c.rejected > 0 && <span className="text-warn-ink"> / {c.rejected}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {preview.sample.length > 0 && (
        <details className="rounded-xl border border-line bg-panel p-3" open>
          <summary className="cursor-pointer text-sm font-medium">取り込む行の見本 (はじめの {preview.sample.length} 行)</summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[640px] text-xs">
              <thead>
                <tr className="text-ink-3">
                  <th className="px-2 py-1 text-left font-medium">元の行</th>
                  {shownCols.map((c) => (
                    <th key={c.key} className="px-2 py-1 text-left font-medium whitespace-nowrap">
                      {c.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.sample.map((r) => (
                  <tr key={r.row} className="border-t border-line">
                    <td className="px-2 py-1 text-ink-3">{r.row}</td>
                    {shownCols.map((c) => (
                      <td key={c.key} className="max-w-48 truncate px-2 py-1">
                        {r.cells[c.key]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      {(preview.rejected.length > 0 || plan.rejectedRows.length > 0) && (
        <details className="rounded-xl border border-warn/30 bg-warn-soft p-3" open={preview.rejected.length <= 20}>
          <summary className="cursor-pointer text-sm font-medium text-warn-ink">読めなかった値・取り込まない行 (理由つき)</summary>
          <ul className="mt-2 max-h-72 space-y-0.5 overflow-y-auto text-xs">
            {plan.rejectedRows.map((r) => (
              <li key={`row-${r.row}`}>
                {r.row} 行目: 取り込みません ({r.reason})
              </li>
            ))}
            {preview.rejected.map((r, i) => (
              <li key={`${r.row}-${r.column}-${i}`}>
                {r.row} 行目「{r.column}」: 「{r.value}」{r.reason} (空欄で取り込みます)
              </li>
            ))}
          </ul>
        </details>
      )}

      {!table && (
        <div className="grid grid-cols-1 gap-3 rounded-xl border border-line bg-panel p-4 @3xl:grid-cols-2">
          <label className="block">
            <span className="mb-0.5 block text-xs text-ink-2">表の名前</span>
            <input className="field" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="block">
            <span className="mb-0.5 block text-xs text-ink-2">説明</span>
            <input className="field" value={description} maxLength={500} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <p className="text-[11px] text-ink-3 @3xl:col-span-2">新しい表は、見られる人・編集できる人 = 全員で作ります。取り込んだあと、表の設定で変えてください。</p>
        </div>
      )}
      {error && <p className="text-sm text-critical-ink">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-accent px-4 text-sm text-white hover:bg-accent-hover disabled:opacity-50" onClick={apply} disabled={busy || plan.rowCount === 0} data-testid="import-apply">
          {busy && <Loader2 className="h-4 w-4 animate-spin" />} {plan.rowCount} 行を取り込む
        </button>
        <button
          type="button"
          className="inline-flex h-9 items-center rounded-xl border border-line px-4 text-sm hover:bg-subtle"
          onClick={() => {
            setPreview(null);
            setError("");
          }}
        >
          ファイルを選び直す
        </button>
      </div>
    </div>
  );
}

function Count({ label, value, tone = "neutral" }: { label: string; value: number; tone?: "good" | "warn" | "neutral" }) {
  const color = tone === "good" ? "text-good-ink" : tone === "warn" ? "text-warn-ink" : "text-ink";
  return (
    <div className="rounded-xl border border-line bg-panel px-3 py-2">
      <p className="text-[11px] text-ink-3">{label}</p>
      <p className={`text-lg font-semibold ${color}`}>{value.toLocaleString()}</p>
    </div>
  );
}
