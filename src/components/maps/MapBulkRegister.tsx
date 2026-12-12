"use client";

import { useEffect, useRef, useState, type DragEvent } from "react";
import { Check, CircleAlert, CircleCheck, Copy, ExternalLink, FileUp, LoaderCircle, X } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { MAP_USE_PURPOSES, MAP_USE_PURPOSE_LABEL, MAP_USE_PURPOSE_NOTE } from "@/lib/maps/purpose";
import type { MapUsePurpose } from "@/lib/db/types";

/**
 * 住宅地図のまとめて登録 (画面 /maps/register)。ゼンリン GIS には自動取得の仕組みがないため、
 * 1 行ずつ「住所をコピー」→ ゼンリン GIS の地点検索に貼り付けて「印刷」(PDF) か「画像出力」(画像をコピー) →
 * この画面の行にファイルを落とす・選ぶ・貼り付ける (Ctrl+V) で、その行のお客様 (施工場所) に登録する。
 * 用途・表札の有無・利用許諾の確認は画面の上で 1 回だけ決める (行ごとに聞かない)。
 * 送信先は 1 件ずつの登録と同じ /api/maps/documents (権限・PDF の中身の確認はサーバー)
 */

export interface BulkMapRow {
  key: string;
  targetType: "customer" | "order";
  targetId: string;
  customerCode: string;
  customerName: string;
  customerHref: string;
  address: string;
  searchText: string;
  store: string;
  priorityLabel: string;
  detail: string;
}

const MAP_FILE_TYPES = /^(application\/pdf|image\/png|image\/jpeg)$/;
const MAP_FILE_NAMES = /\.(pdf|png|jpe?g)$/i;
const ZENRIN_WINDOW = "ichijoya-zenrin-gis";

type RowState = { status: "idle" } | { status: "pending"; file: File; note: string } | { status: "busy" } | { status: "done"; text: string } | { status: "error"; text: string };

function isTextEntry(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA") return true;
  return el.tagName === "INPUT" && !["file", "checkbox", "radio", "button", "submit", "reset"].includes((el as HTMLInputElement).type);
}

export function MapBulkRegister({ rows, zenrinUrl }: { rows: BulkMapRow[]; zenrinUrl: string }) {
  const [purpose, setPurpose] = useState<MapUsePurpose>("internal");
  const [nameplate, setNameplate] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [active, setActive] = useState<string | null>(rows[0]?.key ?? null);
  const [copied, setCopied] = useState<string | null>(null);
  const [states, setStates] = useState<Record<string, RowState>>({});
  const confirmRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef(new Map<string, HTMLLIElement>());
  const done = Object.values(states).filter((s) => s.status === "done").length;

  const setRow = (key: string, s: RowState) => setStates((m) => ({ ...m, [key]: s }));

  // 画像の貼り付け (Ctrl+V): 選んでいる行 (最後に「住所をコピー」を押した・触れた行) が受け取る。登録は「この画像を登録する」を押してから
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (!active) return;
      const target = e.target instanceof Element ? e.target : null;
      if (isTextEntry(target)) return;
      const item = [...(e.clipboardData?.items ?? [])].find((i) => i.kind === "file" && /^image\/(png|jpeg)$/.test(i.type));
      const f = item?.getAsFile();
      if (!f) return;
      e.preventDefault();
      const ext = f.type === "image/jpeg" ? "jpg" : "png";
      const stamp = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Tokyo" }).replace(/[-: ]/g, "").slice(0, 12);
      setRow(active, { status: "pending", file: new File([f], `住宅地図_${stamp}.${ext}`, { type: f.type }), note: "貼り付けた画像" });
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [active]);

  async function upload(row: BulkMapRow, file: File) {
    if (!confirmed) {
      setRow(row.key, { status: "error", text: "画面の上の「利用許諾の確認」にチェックしてから登録してください。" });
      confirmRef.current?.focus();
      return;
    }
    if (!(MAP_FILE_TYPES.test(file.type) || MAP_FILE_NAMES.test(file.name))) {
      setRow(row.key, { status: "error", text: "PDF か画像 (PNG・JPEG) のファイルにしてください。" });
      return;
    }
    if (file.size > 9 * 1024 * 1024) {
      setRow(row.key, { status: "error", text: `${(file.size / 1048576).toFixed(1)} MB あります。1 ファイル 9 MB までです。` });
      return;
    }
    setRow(row.key, { status: "busy" });
    const fd = new FormData();
    fd.set("file", file);
    fd.set("targetType", row.targetType);
    fd.set("targetId", row.targetId);
    fd.set("provider", "zenrin");
    fd.set("kind", "residential");
    fd.set("copyrightNotice", "© ZENRIN CO., LTD.");
    fd.set("usePurpose", purpose);
    if (nameplate) fd.set("nameplate", "1");
    fd.set("licenseConfirmed", "1");
    try {
      const res = await fetch("/api/maps/documents", { method: "POST", body: fd });
      const body = res.headers.get("content-type")?.includes("application/json") ? ((await res.json()) as { ok: boolean; error?: string; message?: string }) : null;
      if (!body) throw new Error(res.status === 413 ? "ファイルが大きすぎます (1 ファイル 9 MB まで)。" : "ログインの有効期限が切れた可能性があります。ログインし直してください。");
      if (!body.ok) throw new Error(body.error ?? "登録できませんでした。");
      setRow(row.key, { status: "done", text: body.message ?? "登録しました。" });
      // 次の行を選んでおく (続けて「住所をコピー」を押せるように)
      const i = rows.findIndex((r) => r.key === row.key);
      const next = rows.slice(i + 1).find((r) => states[r.key]?.status !== "done");
      if (next) {
        setActive(next.key);
        rowRefs.current.get(next.key)?.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    } catch (err) {
      setRow(row.key, { status: "error", text: (err as Error).message });
    }
  }

  async function copy(row: BulkMapRow) {
    setActive(row.key);
    try {
      await navigator.clipboard.writeText(row.searchText);
      setCopied(row.key);
      window.setTimeout(() => setCopied((k) => (k === row.key ? null : k)), 5000);
    } catch {
      window.prompt("住所をコピーしてください", row.searchText);
    }
  }

  function onDrop(row: BulkMapRow, e: DragEvent<HTMLElement>) {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    setActive(row.key);
    const f = [...e.dataTransfer.files].find((x) => MAP_FILE_TYPES.test(x.type) || MAP_FILE_NAMES.test(x.name));
    if (!f) {
      setRow(row.key, { status: "error", text: "PDF か画像 (PNG・JPEG) のファイルを落としてください。" });
      return;
    }
    void upload(row, f);
  }

  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-line bg-panel p-3 text-xs" data-testid="map-bulk-settings">
        <div className="mb-2 font-semibold text-ink">登録する地図の情報 (この画面で登録する地図すべてに使います)</div>
        <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
          <label className="block">
            <span className="label">ゼンリン GIS で出力したときの用途</span>
            <select value={purpose} onChange={(e) => setPurpose(e.target.value as MapUsePurpose)} className="field mt-1">
              {MAP_USE_PURPOSES.map((p) => <option key={p} value={p}>{MAP_USE_PURPOSE_LABEL[p]}</option>)}
            </select>
          </label>
          <label className="flex items-end gap-2 pb-2">
            <input type="checkbox" checked={nameplate} onChange={(e) => setNameplate(e.target.checked)} className="mb-0.5" />
            <span>表札 (居住者名) の情報を含む</span>
          </label>
          <p className="text-[11px] leading-relaxed text-ink-3 @xl:col-span-2">{MAP_USE_PURPOSE_NOTE[purpose]}</p>
        </div>
        <label className="mt-2 flex items-start gap-2 rounded-lg border border-warn/40 bg-warn-soft/60 p-2 text-warn-ink">
          <input ref={confirmRef} type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} className="mt-0.5" data-testid="map-bulk-confirm" />
          <span>この画面で登録する地図は、当社が契約しているゼンリン GIS から当社の担当者が出力したもので、契約の範囲 (社内での保存・閲覧) で使います (ログイン画面の自動操作や社外の人による出力ではありません)。</span>
        </label>
        {done > 0 && <p className="mt-2 font-medium text-good-ink">この画面で {done} 件登録しました。画面を読み込み直すと、登録した行は一覧から消えます。</p>}
      </div>

      <ul className="space-y-2" data-testid="map-bulk-list">
        {rows.map((row, i) => {
          const st = states[row.key] ?? { status: "idle" };
          const isActive = active === row.key;
          return (
            <li
              key={row.key}
              ref={(el) => {
                if (el) rowRefs.current.set(row.key, el);
                else rowRefs.current.delete(row.key);
              }}
              className={`rounded-xl border p-3 text-xs ${st.status === "done" ? "border-good/40 bg-good-soft/30" : isActive ? "border-accent bg-accent-soft/20 ring-2 ring-accent/20" : "border-line bg-panel"}`}
              onPointerDown={() => setActive(row.key)}
              onDragOver={(e) => {
                if (!e.dataTransfer.types.includes("Files") || st.status === "done") return;
                e.preventDefault();
              }}
              onDrop={(e) => (st.status === "done" ? undefined : onDrop(row, e))}
              data-testid="map-bulk-row"
              data-active={isActive ? "1" : undefined}
            >
              <div className="grid grid-cols-1 gap-2 @3xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-ink-3">{i + 1}.</span>
                    <a href={row.customerHref} target="_blank" rel="noreferrer" className="text-sm font-semibold text-accent hover:underline">{row.customerName || "(お名前なし)"}</a>
                    <span className="text-ink-3">{row.customerCode}</span>
                    <span className="rounded bg-subtle px-1.5 text-[10px] text-ink-2">{row.store}</span>
                    <span className="rounded bg-subtle px-1.5 text-[10px] text-ink-2">{row.priorityLabel}</span>
                  </div>
                  <div className="break-all text-ink-2">{row.targetType === "order" ? "施工場所: " : "住所: "}{row.address}</div>
                  {row.detail && <div className="text-ink-3">{row.detail}</div>}
                </div>
                <div className="min-w-0 space-y-1.5">
                  {st.status === "done" ? (
                    <p className="flex items-start gap-1.5 text-good-ink" role="status"><CircleCheck className="mt-px h-4 w-4 shrink-0" />{st.text}</p>
                  ) : (
                    <>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button type="button" className={buttonClass(isActive ? "primary" : "secondary", "sm")} onClick={() => void copy(row)} title={`コピーする住所: ${row.searchText}`} data-testid="map-bulk-copy">
                          {copied === row.key ? <Check /> : <Copy />}
                          {copied === row.key ? "コピーしました" : "① 住所をコピー"}
                        </button>
                        <a href={zenrinUrl} target={ZENRIN_WINDOW} rel="noreferrer" className={buttonClass("ghost", "sm")} onClick={() => setActive(row.key)}>
                          <ExternalLink />
                          ② ゼンリン GIS
                        </a>
                        <label className={`${buttonClass("secondary", "sm")} cursor-pointer`}>
                          <FileUp />
                          ③ ファイルを選ぶ
                          <input
                            type="file"
                            accept="application/pdf,.pdf,image/png,image/jpeg,.png,.jpg,.jpeg"
                            className="sr-only"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              e.target.value = "";
                              if (f) void upload(row, f);
                            }}
                          />
                        </label>
                      </div>
                      {copied === row.key && <div className="break-all text-[11px] text-good-ink">{row.searchText}</div>}
                      <div className={`rounded-lg border border-dashed px-2 py-1.5 text-[11px] ${isActive ? "border-accent text-accent-ink" : "border-line text-ink-3"}`}>
                        {st.status === "busy" ? (
                          <span className="flex items-center gap-1.5"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />確認して登録しています…</span>
                        ) : st.status === "pending" ? (
                          <span className="flex flex-wrap items-center gap-2">
                            <span>{st.note}: {st.file.name}</span>
                            <button type="button" className={buttonClass("primary", "sm")} onClick={() => void upload(row, st.file)} data-testid="map-bulk-paste-ok">この画像を登録する</button>
                            <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setRow(row.key, { status: "idle" })}><X />やめる</button>
                          </span>
                        ) : (
                          <span>ゼンリン GIS の「印刷」で保存した PDF をこの枠に落とすか、「画像出力」でコピーした画像を{isActive ? "そのまま" : "この行を選んでから"} Ctrl+V (Mac は ⌘+V) で貼り付けます</span>
                        )}
                      </div>
                      {st.status === "error" && <p className="flex items-start gap-1.5 text-critical-ink" role="alert"><CircleAlert className="mt-px h-4 w-4 shrink-0" />{st.text}</p>}
                    </>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
