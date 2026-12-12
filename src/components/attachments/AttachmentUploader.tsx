"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Camera, CircleAlert, CircleCheck, LoaderCircle, Paperclip, Upload } from "lucide-react";
import { prepareFile } from "./image-prep";
import { matchesAccept } from "@/lib/attachment-name";
import { toast } from "@/components/ui/toast";
import type { AttachmentCategory } from "@/lib/db/types";
import { ATTACHMENT_CATEGORIES, ATTACHMENT_CATEGORY } from "@/lib/attachment-category";
import clsx from "clsx";
import { CameraDialog, useTouchDevice } from "./CameraDialog";

/** 1 回に選べるファイルの数 */
const MAX_FILES = 20;

interface Row {
  name: string;
  state: "wait" | "send" | "done" | "error";
  error?: string;
}

/** ドラッグしているのがファイルか (文字・リンクのドラッグは扱わない) */
function hasFiles(dt: DataTransfer | null): boolean {
  return Boolean(dt && Array.from(dt.types ?? []).includes("Files"));
}

/**
 * 写真・資料の登録 (スマートフォン・タブレットのカメラ / アルバム / ファイル。パソコンはブラウザーのカメラ = CameraDialog で続けて撮影)。
 * パソコンのファイル (エクスプローラー・Finder・デスクトップ) は枠にドラッグ＆ドロップでも登録できる (お客様のご要望 2026-11-30)。
 * 写真は縮小してから 1 枚ずつ送り、すべて終わったら画面を更新する
 */
export function AttachmentUploader({
  parentType,
  parentId,
  accept,
  endpoint = "/api/attachments",
  note,
  categories = false,
  folder,
  onDone,
}: {
  parentType: string;
  parentId: string;
  accept: string;
  endpoint?: string;
  note?: string;
  /** 資料の種類 (現場図面・採寸図・現場の写真・施工前・施工後・資料) を選んで登録する (お客様のご要望 2026-11-25「⑤」) */
  categories?: boolean;
  /** 登録が終わったとき (予定表の小さな画面は画面の更新の代わりに読み直す) */
  onDone?: (count: number) => void;
  /** このフォルダに登録する (資料・写真のフォルダ。お客様のご要望 2026-12-13「■6」) */
  folder?: string;
}) {
  const [category, setCategory] = useState<AttachmentCategory | "">("");
  const router = useRouter();
  const cameraRef = useRef<HTMLInputElement>(null);
  const pickRef = useRef<HTMLInputElement>(null);
  const [caption, setCaption] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const pc = useTouchDevice() === false;
  const [camera, setCamera] = useState(false);
  /** ファイルを枠の上に持ってきている / 画面のどこかでファイルをドラッグしている (枠を目立たせる) */
  const [over, setOver] = useState(false);
  const [dragging, setDragging] = useState(false);

  // 枠の外にファイルを落としても、ブラウザーがそのファイルを開いて画面が切り替わらないようにする
  // (ほかの欄 (住宅地図・書類取込など) が受け取ったドロップには触れない = defaultPrevented)
  useEffect(() => {
    let timer: number | undefined;
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      setDragging(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setDragging(false), 300);
      if (e.defaultPrevented) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e.dataTransfer)) return;
      setDragging(false);
      if (!e.defaultPrevented) e.preventDefault();
    };
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  async function upload(list: FileList | File[] | null) {
    const all = Array.from(list ?? []);
    if (!all.length) return;
    if (busy) {
      toast.warn("登録中です。終わってからもう一度お試しください。");
      return;
    }
    if (all.length > MAX_FILES) {
      setRows([{ name: `${all.length} 件`, state: "error", error: `1 回に登録できるのは ${MAX_FILES} 件までです。分けて登録してください。` }]);
      return;
    }
    // この欄で受け付けない種類 (ドラッグ＆ドロップのフォルダー・ほかの種類のファイル) は送らずに知らせる
    const files = all.filter((f) => matchesAccept(f, accept));
    const rejected: Row[] = all.filter((f) => !matchesAccept(f, accept)).map((f) => ({ name: f.name || "(名前なし)", state: "error", error: f.type || /\.[A-Za-z0-9]{1,8}$/.test(f.name) ? "この欄には登録できない種類のファイルです。" : "フォルダーは登録できません。中のファイルを選んでドロップしてください。" }));
    if (!files.length) {
      setRows(rejected);
      return;
    }
    setBusy(true);
    const next: Row[] = [...files.map((f): Row => ({ name: f.name, state: "wait" })), ...rejected];
    setRows([...next]);
    let ok = 0;
    for (let i = 0; i < files.length; i++) {
      next[i] = { ...next[i], state: "send" };
      setRows([...next]);
      try {
        const p = await prepareFile(files[i]);
        const fd = new FormData();
        fd.set("parentType", parentType);
        fd.set("parentId", parentId);
        fd.set("file", p.file, p.file.name);
        if (p.thumb) fd.set("thumb", p.thumb, "thumb.jpg");
        if (p.width) fd.set("width", String(p.width));
        if (p.height) fd.set("height", String(p.height));
        if (p.takenAt) fd.set("takenAt", p.takenAt);
        if (caption.trim()) fd.set("caption", caption.trim());
        if (category) fd.set("category", category);
        if (folder) fd.set("folder", folder);
        const res = await fetch(endpoint, { method: "POST", body: fd });
        const body = res.headers.get("content-type")?.includes("application/json") ? ((await res.json()) as { ok: boolean; error?: string }) : null;
        if (!body) throw new Error(res.status === 413 ? "ファイルが大きすぎます (1 ファイル 4 MB まで)。" : "ログインの有効期限が切れた可能性があります。ログインし直してください。");
        if (!body.ok) throw new Error(body.error ?? "登録できませんでした。");
        next[i] = { ...next[i], state: "done" };
        ok += 1;
      } catch (err) {
        next[i] = { ...next[i], state: "error", error: err instanceof Error && err.message !== "Failed to fetch" ? err.message : "通信できませんでした。電波の良い場所で再度お試しください。" };
      }
      if (i < files.length - 1) setRows([...next]);
    }
    const final = [...next];
    setRows(final);
    setBusy(false);
    if (cameraRef.current) cameraRef.current.value = "";
    if (pickRef.current) pickRef.current.value = "";
    if (ok > 0) {
      setCaption("");
      if (onDone) onDone(ok);
      else router.refresh();
    }
    // 全件成功したら一覧を数秒後に閉じる (その間に次の登録を始めたら閉じない)
    if (ok === files.length && !rejected.length) setTimeout(() => setRows((r) => (r === final ? [] : r)), 4000);
  }

  const done = rows.filter((r) => r.state === "done").length;
  return (
    <div
      data-attach-drop=""
      className={clsx("relative rounded-xl border border-dashed p-3 transition-colors", over ? "border-accent bg-accent-soft" : dragging ? "border-accent bg-accent-soft/40 ring-2 ring-accent/30" : "border-line-strong bg-subtle/40")}
      onDragEnter={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = busy ? "none" : "copy";
        if (!over) setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        setOver(false);
        setDragging(false);
        void upload(e.dataTransfer.files);
      }}
      data-testid="attachment-drop"
    >
      {over && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-accent-soft/90 text-sm font-semibold text-accent-ink">
          <Upload className="mr-1.5 h-5 w-5" aria-hidden />
          ここに離すと登録します
        </div>
      )}
      {categories && (
        <div className="mb-2" role="radiogroup" aria-label="資料の種類">
          <div className="mb-1 text-[11px] font-semibold text-ink-2">何の資料ですか (選んでから撮影・選択)</div>
          <div className="flex flex-wrap gap-1.5">
            {ATTACHMENT_CATEGORIES.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={category === c}
                onClick={() => setCategory(category === c ? "" : c)}
                title={ATTACHMENT_CATEGORY[c].hint}
                className={clsx("rounded-lg border px-2.5 py-1.5 text-xs", category === c ? "border-accent bg-accent-soft font-medium text-accent-ink" : "border-line bg-panel text-ink-2 hover:border-accent/50")}
                data-testid={`att-cat-${c}`}
              >
                {ATTACHMENT_CATEGORY[c].short}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {pc ? (
          <button type="button" onClick={() => setCamera(true)} disabled={busy} className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60">
            <Camera className="h-4 w-4" aria-hidden />
            カメラで撮影
          </button>
        ) : (
          <label className={`inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-xl bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover ${busy ? "pointer-events-none opacity-60" : ""}`}>
            <Camera className="h-4 w-4" aria-hidden />
            カメラで撮影
            <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="sr-only" disabled={busy} onChange={(e) => upload(e.target.files)} />
          </label>
        )}
        <label className={`inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-xl border border-line bg-panel px-4 text-sm font-medium text-ink hover:bg-subtle ${busy ? "pointer-events-none opacity-60" : ""}`}>
          <Paperclip className="h-4 w-4" aria-hidden />
          写真・資料を選ぶ (複数可)
          <input ref={pickRef} type="file" multiple accept={accept} className="sr-only" disabled={busy} onChange={(e) => upload(e.target.files)} data-testid="attachment-input" />
        </label>
        <input
          value={caption}
          onChange={(e) => setCaption(e.target.value)}
          placeholder="メモ (任意。例: 施工前・和室6畳)"
          maxLength={200}
          className="field h-10 min-w-0 flex-1 basis-48"
          aria-label="写真・資料のメモ"
          disabled={busy}
        />
      </div>
      {camera && (
        <CameraDialog
          multiple
          title="カメラで撮影 (続けて撮れます)"
          hint="撮りたいものをカメラに向けて「撮影」を押し、「この写真を追加」で何枚でも続けて撮れます。最後に「登録する」を押します。"
          onClose={() => setCamera(false)}
          onDone={(files) => {
            setCamera(false);
            void upload(files);
          }}
        />
      )}
      {pc && (
        <p className="mt-2 flex items-center gap-1 text-xs text-ink-2">
          <Upload className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden />
          パソコンのファイルは、この枠にドラッグ＆ドロップしても登録できます (複数可)
        </p>
      )}
      {folder && (
        <p className="mt-2 text-[11px] font-medium text-accent-ink" data-testid="upload-folder">
          📁 フォルダ「{folder}」に登録します
        </p>
      )}
      <p className="mt-2 text-[11px] leading-relaxed text-ink-3">{note ?? `写真は自動で縮小して送ります (撮影日時・登録者を記録)。PDF・Excel・Word などは 1 ファイル 4 MB まで。1 回に ${MAX_FILES} 件まで選べます。`}</p>
      {rows.length > 0 && (
        <div className="mt-3 rounded-lg bg-panel p-2 text-xs" aria-live="polite">
          <div className="mb-1 font-medium text-ink">{busy ? `登録中… ${done} / ${rows.length}` : `${done} / ${rows.length} 件を登録しました`}</div>
          <ul className="max-h-40 space-y-0.5 overflow-y-auto">
            {rows.map((r, i) => (
              <li key={i} className="flex items-start gap-1.5">
                {r.state === "done" ? <CircleCheck className="mt-px h-3.5 w-3.5 shrink-0 text-good" aria-label="完了" /> : r.state === "error" ? <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0 text-critical" aria-label="失敗" /> : r.state === "send" ? <LoaderCircle className="mt-px h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-label="送信中" /> : <span className="mt-px h-3.5 w-3.5 shrink-0 rounded-full border border-line" aria-label="待機中" />}
                <span className="min-w-0 break-all text-ink-2">
                  {r.name}
                  {r.error && <span className="block text-critical-ink">{r.error}</span>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
