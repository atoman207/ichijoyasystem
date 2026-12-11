"use client";

import { useState } from "react";
import { ExternalLink, FileText, Search, X } from "lucide-react";
import type { SharedColumn, SharedRecordRef, SharedValue } from "@/lib/db/types-shared";
import type { ClientRow } from "@/lib/shared-tables/view";
import { isRecordRef } from "@/lib/shared-tables/columns";
import { useSearch } from "@/components/features/LinkSearch";

/** 画面で選ぶ社員・店舗 */
export interface PickOptions {
  users: { id: string; name: string; storeId: string; active: boolean }[];
  stores: { id: string; name: string }[];
}

/** セルの表示 (リンク・写真・チェック) */
export function CellView({ col, row, compact = false }: { col: SharedColumn; row: ClientRow; compact?: boolean }) {
  const text = row.text[col.id] ?? "";
  const link = row.links[col.id];
  if (col.type === "check") return row.cells[col.id] === true ? <span className="font-bold text-good-ink" aria-label="チェックあり">✓</span> : null;
  if (col.type === "file") {
    const files = row.files[col.id] ?? [];
    if (!files.length) return null;
    return (
      <span className="flex flex-wrap items-center gap-1">
        {files.slice(0, compact ? 3 : 8).map((f) =>
          f.thumbUrl ? (
            <a key={f.id} href={f.url} target="_blank" rel="noreferrer" title={f.fileName} onClick={(e) => e.stopPropagation()}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={f.thumbUrl} alt={f.fileName} className={compact ? "h-7 w-7 rounded object-cover" : "h-14 w-14 rounded-lg object-cover"} loading="lazy" />
            </a>
          ) : (
            <a key={f.id} href={f.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-xs text-accent-ink underline" onClick={(e) => e.stopPropagation()}>
              <FileText className="h-3.5 w-3.5" aria-hidden />
              {compact ? "" : f.fileName}
            </a>
          ),
        )}
        {files.length > (compact ? 3 : 8) && <span className="text-xs text-ink-3">ほか {files.length - (compact ? 3 : 8)} 件</span>}
      </span>
    );
  }
  if (link && (col.type === "record" || col.type === "url")) {
    return (
      <a href={link} target={col.type === "url" ? "_blank" : undefined} rel={col.type === "url" ? "noreferrer" : undefined} className="inline-flex items-center gap-1 text-accent-ink underline" onClick={(e) => e.stopPropagation()}>
        {col.type === "url" ? shortUrl(text) : text}
        {col.type === "url" && <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />}
      </a>
    );
  }
  if (col.type === "longtext") return <span className={compact ? "line-clamp-2 whitespace-pre-wrap" : "whitespace-pre-wrap"}>{text}</span>;
  return <span className={col.type === "number" || col.type === "money" ? "tabular-nums" : undefined}>{text}</span>;
}

const shortUrl = (u: string) => u.replace(/^https?:\/\//, "").slice(0, 40);

/** 入力の欄の初めの値 (セルの値 → 入力) */
export function draftOf(col: SharedColumn, v: SharedValue | undefined): unknown {
  if (v === null || v === undefined) return col.type === "multi" ? [] : col.type === "check" ? false : col.type === "record" ? null : "";
  if (col.type === "number" || col.type === "money") return typeof v === "number" ? String(v) : "";
  if (col.type === "multi") return Array.isArray(v) ? v : [];
  if (col.type === "record") return isRecordRef(v) && v.id ? v : null;
  return v;
}

/** 入力の欄 (表のセル・カードの欄で共通) */
export function CellInput({
  col,
  value,
  label,
  onChange,
  options,
  autoFocus,
  onKeyDown,
  inline = false,
}: {
  col: SharedColumn;
  value: unknown;
  /** お客様・案件の今の表示 */
  label?: string;
  onChange: (v: unknown) => void;
  options: PickOptions;
  autoFocus?: boolean;
  onKeyDown?: (e: React.KeyboardEvent<HTMLElement>) => void;
  inline?: boolean;
}) {
  const cls = inline ? "field h-8 w-full rounded-md px-2 py-1 text-sm" : "field";
  switch (col.type) {
    case "longtext":
      return <textarea className={inline ? "field min-h-20 w-full rounded-md px-2 py-1 text-sm" : "field min-h-24"} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} onKeyDown={onKeyDown} aria-label={col.name} />;
    case "date":
      return <input type="date" className={cls} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} onKeyDown={onKeyDown} aria-label={col.name} />;
    case "number":
    case "money":
      return <input type="text" inputMode="decimal" className={`${cls} text-right tabular-nums`} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} onKeyDown={onKeyDown} aria-label={col.name} placeholder={col.type === "money" ? "円" : undefined} />;
    case "choice":
      return (
        <select className={cls} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} onKeyDown={onKeyDown} aria-label={col.name}>
          <option value="">(空欄)</option>
          {(col.choices ?? []).map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      );
    case "multi": {
      const list = Array.isArray(value) ? (value as string[]) : [];
      return (
        <div className={inline ? "flex max-h-40 flex-col gap-0.5 overflow-auto rounded-md border border-line bg-panel p-1.5 text-sm" : "flex flex-wrap gap-x-3 gap-y-1"} onKeyDown={onKeyDown} role="group" aria-label={col.name}>
          {(col.choices ?? []).map((c, i) => (
            <label key={c} className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={list.includes(c)} autoFocus={autoFocus && i === 0} onChange={(e) => onChange(e.target.checked ? [...list, c] : list.filter((x) => x !== c))} />
              {c}
            </label>
          ))}
        </div>
      );
    }
    case "check":
      return (
        <label className="inline-flex items-center gap-2">
          <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} autoFocus={autoFocus} onKeyDown={onKeyDown} />
          <span className="text-sm">{col.name}</span>
        </label>
      );
    case "user": {
      const stores = options.stores;
      const active = options.users.filter((u) => u.active || u.id === value);
      return (
        <select className={cls} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} onKeyDown={onKeyDown} aria-label={col.name}>
          <option value="">(空欄)</option>
          {stores.map((s) => {
            const list = active.filter((u) => u.storeId === s.id);
            return list.length ? (
              <optgroup key={s.id} label={s.name}>
                {list.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </optgroup>
            ) : null;
          })}
        </select>
      );
    }
    case "store":
      return (
        <select className={cls} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} onKeyDown={onKeyDown} aria-label={col.name}>
          <option value="">(空欄)</option>
          {options.stores.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      );
    case "record":
      return <RecordPicker value={isRecordRef(value) ? value : null} label={label} onChange={onChange} autoFocus={autoFocus} />;
    case "file":
      return <span className="text-xs text-ink-3">写真・ファイルは行の画面で登録します</span>;
    default:
      return <input type={col.type === "url" ? "url" : "text"} className={cls} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} autoFocus={autoFocus} onKeyDown={onKeyDown} aria-label={col.name} />;
  }
}

interface CustomerItem {
  id: string;
  label: string;
  sub: string;
}

/** お客様・案件を探して選ぶ (お客様を選んだあと、そのお客様の案件も選べる) */
export function RecordPicker({ value, label, onChange, autoFocus }: { value: SharedRecordRef | null; label?: string; onChange: (v: SharedRecordRef | null) => void; autoFocus?: boolean }) {
  const s = useSearch<CustomerItem>("/api/tables/records");
  const [customer, setCustomer] = useState<CustomerItem | null>(null);
  const [cases, setCases] = useState<{ id: string; label: string }[] | null>(null);
  const [picked, setPicked] = useState<string>(label ?? "");
  const choose = async (c: CustomerItem) => {
    setCustomer(c);
    setPicked(c.label);
    onChange({ kind: "customer", id: c.id });
    setCases(null);
    const res = await fetch(`/api/tables/records?customer=${encodeURIComponent(c.id)}`, { cache: "no-store" }).catch(() => null);
    const body = res ? ((await res.json().catch(() => null)) as { cases?: { id: string; label: string }[] } | null) : null;
    setCases(body?.cases ?? []);
  };
  return (
    <div className="space-y-1.5 text-sm">
      {value && (
        <div className="flex items-center gap-2 rounded-md bg-accent-soft px-2 py-1 text-accent-ink">
          <span className="min-w-0 flex-1 truncate">{picked || "選んだお客様・案件"}</span>
          <button
            type="button"
            className="rounded p-0.5 hover:bg-panel"
            aria-label="紐付けを外す"
            onClick={() => {
              onChange(null);
              setPicked("");
              setCustomer(null);
              setCases(null);
            }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <label className="relative block">
        <span className="sr-only">お客様を探す</span>
        <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" aria-hidden />
        <input type="search" className="field h-8 pl-8 text-sm" value={s.q} onChange={(e) => s.setQ(e.target.value)} placeholder="お名前・電話・住所・顧客コード" autoFocus={autoFocus} autoComplete="off" />
      </label>
      {s.error && <p className="text-xs text-critical-ink">{s.error}</p>}
      {s.q.trim() && !s.busy && !s.items.length && <p className="text-xs text-ink-3">見つかりません</p>}
      {s.items.length > 0 && (
        <ul className="max-h-48 overflow-auto rounded-md border border-line bg-panel">
          {s.items.map((c) => (
            <li key={c.id}>
              <button type="button" className="w-full px-2 py-1.5 text-left hover:bg-subtle" onClick={() => void choose(c)}>
                <span className="block font-medium">{c.label}</span>
                {c.sub && <span className="block truncate text-xs text-ink-3">{c.sub}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {customer && cases && cases.length > 0 && (
        <div>
          <p className="text-xs text-ink-3">案件に紐付けるときは案件を選びます (お客様のままでもかまいません)</p>
          <ul className="mt-1 max-h-40 overflow-auto rounded-md border border-line bg-panel">
            {cases.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  className="w-full px-2 py-1.5 text-left hover:bg-subtle"
                  onClick={() => {
                    onChange({ kind: "case", id: c.id });
                    setPicked(`${c.label} (${customer.label})`);
                  }}
                >
                  {c.label}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
