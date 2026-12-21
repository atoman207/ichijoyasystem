"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import Link from "@/components/ui/Link";
import { ChevronLeft, ChevronRight, Download, FileText, Folder, FolderInput, PenLine, Pencil, Trash2, X } from "lucide-react";
import type { AttachmentView } from "@/lib/attachments";
import { ATTACHMENT_CAPTION_MAX, ATTACHMENT_NAME_MAX, extOf, stemOf } from "@/lib/attachment-name";
import { updateAttachmentInfo } from "@/lib/actions/attachments";
import { toast } from "@/components/ui/toast";
import { AnnotateDialog } from "./AnnotateDialog";
import { RotateTools, rotateStyle } from "./RotateTools";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

type DeleteAction = (id: string, formData: FormData) => Promise<void>;

function size(n: number): string {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

function DeleteButton({ item, action, returnTo, look = "dark" }: { item: AttachmentView; action: DeleteAction; returnTo: string; look?: "dark" | "compact" | "tile" }) {
  if (!item.canDelete) return null;
  return (
    <form
      action={action.bind(null, item.id)}
      onSubmit={(e) => {
        if (!window.confirm(`「${item.fileName}」を削除します。よろしいですか？\n削除したファイルは元に戻せません (削除したことは変更履歴に残ります)。`)) e.preventDefault();
      }}
    >
      <input type="hidden" name="returnTo" value={returnTo} />
      <button
        type="submit"
        title="削除"
        className={
          look === "compact"
            ? "rounded-md p-1.5 text-critical hover:bg-critical-soft hover:text-critical-ink"
            : look === "tile"
              ? "inline-flex h-8 w-8 items-center justify-center rounded-lg bg-white/95 text-critical shadow-sm ring-1 ring-black/10 hover:bg-critical hover:text-white"
              : "group inline-flex h-9 items-center gap-1 rounded-lg bg-white/10 px-3 text-xs text-white hover:bg-critical"
        }
        aria-label={`${item.fileName} を削除`}
        data-testid="attachment-delete"
      >
        <Trash2 className={look === "dark" ? "h-4 w-4 text-critical group-hover:text-white" : "h-4 w-4"} aria-hidden />
        {look === "dark" && "削除"}
      </button>
    </form>
  );
}

/** ファイル名・メモの変更 (お客様のご要望 2026-11-30「取り込み後にファイル名の変更」)。拡張子は元のまま */
function EditInfoDialog({ item, onClose, onSaved }: { item: AttachmentView; onClose: () => void; onSaved: () => void }) {
  const ext = extOf(item.fileName);
  const [name, setName] = useState(stemOf(item.fileName));
  const [caption, setCaption] = useState(item.caption ?? "");
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const save = () => {
    if (!name.trim()) {
      setError("ファイル名を入力してください。");
      return;
    }
    setError("");
    start(async () => {
      try {
        const r = await updateAttachmentInfo(item.id, { fileName: ext ? `${name}.${ext}` : name, caption });
        if (!r.ok) {
          setError(r.error ?? "変更できませんでした。");
          return;
        }
        toast.success(`「${r.fileName}」に変更しました。`);
        onSaved();
      } catch {
        setError("通信できませんでした。もう一度お試しください。");
      }
    });
  };

  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="ファイル名・メモの変更" className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <form
        className="w-full max-w-md rounded-2xl bg-panel p-4 text-ink shadow-xl"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <NoEnterSubmit />
        <div className="mb-3 flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold">ファイル名・メモを変更</div>
            <div className="truncate text-[11px] text-ink-3">今の名前: {item.fileName}</div>
          </div>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-ink-3 hover:bg-subtle hover:text-ink" aria-label="閉じる"><X className="h-4 w-4" aria-hidden /></button>
        </div>
        <label className="block text-xs font-medium text-ink-2">
          ファイル名
          <span className="mt-1 flex items-center gap-1">
            <input ref={inputRef} value={name} onChange={(e) => setName(e.target.value)} maxLength={ATTACHMENT_NAME_MAX} className="field h-10 min-w-0 flex-1" data-testid="attachment-name-input" disabled={pending} />
            {ext && <span className="shrink-0 text-sm text-ink-3">.{ext}</span>}
          </span>
        </label>
        <label className="mt-3 block text-xs font-medium text-ink-2">
          メモ (任意)
          <input value={caption} onChange={(e) => setCaption(e.target.value)} maxLength={ATTACHMENT_CAPTION_MAX} placeholder="例: 施工前・和室6畳" className="field mt-1 h-10 w-full" disabled={pending} />
        </label>
        <p className="mt-2 text-[11px] leading-relaxed text-ink-3">{ext ? `拡張子 (.${ext}) は変えられません。` : ""}使えない文字 ({"/ \\ : * ? \" < > |"}) は外して保存します。変更は変更履歴に残ります。</p>
        {error && <p className="mt-2 text-xs text-critical-ink" role="alert">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-10 rounded-xl border border-line px-4 text-sm hover:bg-subtle" disabled={pending}>やめる</button>
          <button type="submit" className="h-10 rounded-xl bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60" disabled={pending} data-testid="attachment-name-save">{pending ? "保存中…" : "保存する"}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

function RenameButton({ item, onOpen, look }: { item: AttachmentView; onOpen: (item: AttachmentView) => void; look: "dark" | "compact" | "tile" }) {
  if (!item.canEdit) return null;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(item);
      }}
      title="名前を変更"
      className={
        look === "compact"
          ? "rounded-md p-1.5 text-ink-3 hover:bg-subtle hover:text-ink"
          : look === "tile"
            ? "inline-flex h-8 w-8 items-center justify-center rounded-lg bg-white/95 text-ink-2 shadow-sm ring-1 ring-black/10 hover:bg-accent hover:text-white"
            : "inline-flex h-9 items-center gap-1 rounded-lg bg-white/10 px-3 hover:bg-white/20"
      }
      aria-label={`${item.fileName} の名前を変更`}
      data-testid="attachment-rename"
    >
      <Pencil className="h-4 w-4" aria-hidden />
      {look === "dark" && "名前を変更"}
    </button>
  );
}

/** フォルダへ移動 (お客様のご要望 2026-12-13「■6」。移す先は AttachmentsPanel の MoveDialog で選ぶ) */
function MoveButton({ item, onMove, look }: { item: AttachmentView; onMove?: (item: AttachmentView) => void; look: "dark" | "compact" | "tile" }) {
  if (!onMove || !item.canMove) return null;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onMove(item);
      }}
      title="フォルダへ移動"
      className={
        look === "compact"
          ? "rounded-md p-1.5 text-ink-3 hover:bg-subtle hover:text-ink"
          : look === "tile"
            ? "inline-flex h-8 w-8 items-center justify-center rounded-lg bg-white/95 text-ink-2 shadow-sm ring-1 ring-black/10 hover:bg-accent hover:text-white"
            : "inline-flex h-9 items-center gap-1 rounded-lg bg-white/10 px-3 hover:bg-white/20"
      }
      aria-label={`${item.fileName} をフォルダへ移動`}
      data-testid="attachment-move"
    >
      <FolderInput className="h-4 w-4" aria-hidden />
      {look === "dark" && "フォルダへ移動"}
    </button>
  );
}

/**
 * 写真 (サムネイル + 拡大表示) と資料 (一覧)。資料の種類 (現場図面・採寸図など) で絞り込み、
 * 写真は「書き込む」で番号・線を書いて新しい写真として保存できる (お客様のご要望 2026-11-25「⑤」)
 */
export function AttachmentGallery({
  items,
  deleteAction,
  returnTo,
  showParent = false,
  onChanged,
  onMove,
  selecting = false,
  selected,
  onToggle,
  showFolder = false,
}: {
  items: AttachmentView[];
  deleteAction?: DeleteAction;
  returnTo: string;
  showParent?: boolean;
  onChanged?: () => void;
  /** フォルダへ移動のボタンを出す (資料・写真のフォルダ。お客様のご要望 2026-12-13「■6」) */
  onMove?: (item: AttachmentView) => void;
  /** まとめて移すファイルを選んでいるとき (写真・資料を押すと選ぶ) */
  selecting?: boolean;
  selected?: ReadonlySet<string>;
  onToggle?: (id: string) => void;
  /** 写真・資料の下にフォルダの名前を出す (「すべて」を見ているとき) */
  showFolder?: boolean;
}) {
  const router = useRouter();
  const cats = [...new Map(items.filter((i) => i.category).map((i) => [i.category!, i.categoryLabel ?? i.category!])).entries()];
  const [filter, setFilter] = useState<string>("");
  const shown = filter ? items.filter((i) => i.category === filter) : items;
  const photos = shown.filter((i) => i.kind === "photo");
  const files = shown.filter((i) => i.kind === "file");
  // 拡大表示の写真は ID で持つ (書き込み・向き・名前の変更を保存して一覧を読み込み直しても、同じ写真のまま。
  // 書き込みの保存のあとは保存した新しい写真を開く = want、一覧に出るまでは元の写真 = fallback。お客様のご要望 2026-12-21「■2」)
  const [view, setView] = useState<{ want: string; fallback?: string } | null>(null);
  const [annotate, setAnnotate] = useState<AttachmentView | null>(null);
  const [editing, setEditing] = useState<AttachmentView | null>(null);
  // 拡大表示で回した向き (保存の前。写真を移ると元に戻す) と、保存した写真の新しい版 (?v= で読み直す。お客様のご要望 2026-12-11「■9」)
  const [turn, setTurn] = useState(0);
  const [revs, setRevs] = useState<Record<string, number>>({});
  const revOf = (p: AttachmentView) => Math.max(p.rev ?? 0, revs[p.id] ?? 0);
  const ver = (p: AttachmentView, size = "") => {
    const qs = new URLSearchParams();
    if (size) qs.set("size", size);
    qs.set("v", String(revOf(p)));
    const s = qs.toString();
    return `/api/attachments/${p.id}${s ? `?${s}` : ""}`;
  };
  const count = photos.length;
  const indexOf = (id?: string) => (id ? photos.findIndex((p) => p.id === id) : -1);
  const wantIx = view ? indexOf(view.want) : -1;
  const openIx = wantIx >= 0 ? wantIx : view ? indexOf(view.fallback) : -1;
  const open = openIx >= 0 ? openIx : null;
  const setOpen = (i: number | null) => setView(i === null || !photos[i] ? null : { want: photos[i].id });
  const close = () => {
    setView(null);
    setTurn(0);
  };
  const move = (d: number) => {
    setTurn(0);
    if (open !== null && count) setOpen((open + d + count) % count);
  };
  const moveRef = useRef(move);
  useEffect(() => {
    moveRef.current = move;
  });

  const editingRef = useRef(false);
  useEffect(() => {
    editingRef.current = Boolean(editing);
  }, [editing]);

  const isOpen = open !== null;
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (editingRef.current) return;
      if (e.key === "Escape") {
        setView(null);
        setTurn(0);
      }
      if (e.key === "ArrowRight") moveRef.current(1);
      if (e.key === "ArrowLeft") moveRef.current(-1);
    };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [isOpen]);

  const current = open !== null ? photos[open] : null;

  return (
    <div className="space-y-4">
      {cats.length > 0 && (
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="資料の種類で絞り込む">
          {[["", "すべて"] as [string, string], ...cats].map(([k, label]) => (
            <button key={k || "all"} type="button" role="radio" aria-checked={filter === k} onClick={() => setFilter(k)} className={clsx("rounded-full border px-2.5 py-0.5 text-[11px]", filter === k ? "border-accent bg-accent-soft font-medium text-accent-ink" : "border-line text-ink-2 hover:border-accent/50")}>
              {label}
              {k ? ` (${items.filter((i) => i.category === k).length})` : ""}
            </button>
          ))}
        </div>
      )}
      {photos.length > 0 && (
        <ul className="grid grid-cols-2 gap-2 @xl:grid-cols-3 @3xl:grid-cols-4" aria-label="写真">
          {photos.map((p, i) => (
            <li key={p.id} className="group relative overflow-hidden rounded-xl border border-line bg-subtle">
              <button
                type="button"
                onClick={() => (selecting ? p.canMove && onToggle?.(p.id) : setOpen(i))}
                className={clsx("block w-full text-left focus:outline-none focus-visible:ring-4 focus-visible:ring-accent/25", selecting && selected?.has(p.id) && "ring-4 ring-accent ring-inset")}
                aria-label={selecting ? `${p.fileName} を${selected?.has(p.id) ? "選ぶのをやめる" : "選ぶ"}` : `${p.fileName} を拡大表示`}
                aria-pressed={selecting ? Boolean(selected?.has(p.id)) : undefined}
                data-testid={selecting ? "attachment-select" : undefined}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={ver(p, "thumb")} alt={p.caption || p.fileName} loading="lazy" className="aspect-[4/3] w-full object-cover transition group-hover:scale-[1.02]" />
                {selecting ? (
                  <span className={clsx("absolute top-1.5 left-1.5 inline-flex h-6 w-6 items-center justify-center rounded-md border-2 text-xs font-bold", !p.canMove ? "border-white/60 bg-black/30 text-white/60" : selected?.has(p.id) ? "border-accent bg-accent text-white" : "border-white bg-black/30 text-transparent")} aria-hidden>
                    ✓
                  </span>
                ) : (
                  p.categoryLabel && <span className="absolute top-1.5 left-1.5 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">{p.categoryLabel}{p.derived ? "・書き込み" : ""}</span>
                )}
                <span className="block px-2 py-1.5 text-[11px] leading-snug">
                  <span className="block truncate font-medium text-ink" data-testid="attachment-name">{p.fileName}</span>
                  {p.caption && <span className="block truncate text-ink-2">{p.caption}</span>}
                  <span className="block truncate text-ink-3">撮影 {p.takenLabel ?? "-"} · {p.uploaderName}</span>
                  {showFolder && p.folder && (
                    <span className="flex items-center gap-1 truncate text-ink-3" data-testid="attachment-folder">
                      <Folder className="h-3 w-3 shrink-0" aria-hidden />
                      {p.folder}
                    </span>
                  )}
                  {showParent && <span className="block truncate text-ink-3">{p.parentLabel}</span>}
                </span>
              </button>
              {/* 名前の変更・削除はタッチの端末でも押せるように、写真の右上にいつも出す (お客様のご要望 2026-11-30) */}
              {!selecting && (p.canEdit || (deleteAction && p.canDelete)) && (
                <div className="absolute top-1.5 right-1.5 flex gap-1">
                  <MoveButton item={p} onMove={onMove} look="tile" />
                  <RenameButton item={p} onOpen={setEditing} look="tile" />
                  {deleteAction && <DeleteButton item={p} action={deleteAction} returnTo={returnTo} look="tile" />}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {files.length > 0 && (
        <ul className="divide-y divide-line rounded-xl border border-line" aria-label="資料">
          {files.map((f) => (
            <li key={f.id} className={clsx("flex items-center gap-3 px-3 py-2", selecting && selected?.has(f.id) && "bg-accent-soft")}>
              {selecting && (
                <input type="checkbox" checked={Boolean(selected?.has(f.id))} disabled={!f.canMove} onChange={() => onToggle?.(f.id)} className="h-4 w-4 shrink-0" aria-label={`${f.fileName} を選ぶ`} data-testid="attachment-select-file" />
              )}
              <FileText className="h-5 w-5 shrink-0 text-accent" aria-hidden />
              <div className="min-w-0 flex-1 text-xs">
                <a href={`/api/attachments/${f.id}`} target="_blank" rel="noreferrer" className="block truncate text-sm font-medium text-accent hover:underline">{f.fileName}</a>
                <span className="block truncate text-ink-3">
                  {showFolder && f.folder ? `📁 ${f.folder} · ` : ""}{f.categoryLabel ? `${f.categoryLabel} · ` : ""}{size(f.size)} · 登録 {f.uploadedLabel} · {f.uploaderName}{f.caption ? ` · ${f.caption}` : ""}
                  {showParent && <> · <Link href={f.parentHref} className="hover:underline">{f.parentLabel}</Link></>}
                </span>
              </div>
              {!selecting && <MoveButton item={f} onMove={onMove} look="compact" />}
              <RenameButton item={f} onOpen={setEditing} look="compact" />
              <a href={`/api/attachments/${f.id}?download=1`} className="rounded-md p-1.5 text-ink-3 hover:bg-subtle hover:text-ink" aria-label={`${f.fileName} を保存`} title="保存"><Download className="h-4 w-4" aria-hidden /></a>
              {deleteAction && <DeleteButton item={f} action={deleteAction} returnTo={returnTo} look="compact" />}
            </li>
          ))}
        </ul>
      )}

      {/* 画面 (body) に直接出す (本文の枠の中だと fixed が本文の枠を基準にしてしまう。EventQuick.tsx と同じ) */}
      {current &&
        createPortal(
        <div role="dialog" aria-modal="true" aria-label={`写真 ${open! + 1} / ${photos.length}`} className="fixed inset-0 z-50 flex flex-col bg-black/90 text-white" onClick={close}>
          <div className="flex flex-wrap items-center gap-2 px-4 py-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{current.fileName}{current.caption ? ` · ${current.caption}` : ""}</div>
              <div className="truncate text-white/70">
                {open! + 1} / {photos.length} · 撮影 {current.takenLabel ?? "-"} · 登録 {current.uploadedLabel} {current.uploaderName}
                {showParent && <> · <Link href={current.parentHref} className="underline">{current.parentLabel}</Link></>}
              </div>
            </div>
            {current.canAnnotate && (
              <button type="button" onClick={() => setAnnotate(current)} className="inline-flex h-9 items-center gap-1 rounded-lg bg-accent px-3 font-medium hover:bg-accent-hover" data-testid="annotate-open">
                <PenLine className="h-4 w-4" aria-hidden />
                書き込む (番号・線)
              </button>
            )}
            {current.canRotate && (
              <RotateTools
                id={current.id}
                rev={revOf(current)}
                turn={turn}
                setTurn={setTurn}
                dark
                onSaved={(rev) => {
                  setRevs((r) => ({ ...r, [current.id]: rev }));
                  if (onChanged) onChanged();
                  else router.refresh();
                }}
              />
            )}
            <MoveButton
              item={current}
              onMove={
                onMove &&
                ((it) => {
                  close();
                  onMove(it);
                })
              }
              look="dark"
            />
            <RenameButton item={current} onOpen={setEditing} look="dark" />
            <a href={`/api/attachments/${current.id}?download=1`} className="inline-flex h-9 items-center gap-1 rounded-lg bg-white/10 px-3 hover:bg-white/20"><Download className="h-4 w-4" aria-hidden />保存</a>
            {deleteAction && <DeleteButton item={current} action={deleteAction} returnTo={returnTo} />}
            <button type="button" onClick={close} className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20" aria-label="閉じる"><X className="h-5 w-5" aria-hidden /></button>
          </div>
          <div className="relative flex min-h-0 flex-1 items-center justify-center px-2 pb-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img key={`${current.id}:${revOf(current)}`} src={ver(current)} alt={current.caption || current.fileName} className="max-h-full max-w-full object-contain" style={rotateStyle(turn, { maxWidth: "calc(100vw - 1rem)", maxHeight: "calc(100vh - 8rem)" })} onClick={(e) => e.stopPropagation()} />
            {photos.length > 1 && (
              <>
                <button type="button" onClick={(e) => { e.stopPropagation(); move(-1); }} className="absolute top-1/2 left-2 -translate-y-1/2 rounded-full bg-black/50 p-2 hover:bg-black/70" aria-label="前の写真"><ChevronLeft className="h-6 w-6" aria-hidden /></button>
                <button type="button" onClick={(e) => { e.stopPropagation(); move(1); }} className="absolute top-1/2 right-2 -translate-y-1/2 rounded-full bg-black/50 p-2 hover:bg-black/70" aria-label="次の写真"><ChevronRight className="h-6 w-6" aria-hidden /></button>
              </>
            )}
          </div>
        </div>,
          document.body,
        )}
      {editing && (
        <EditInfoDialog
          item={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            if (onChanged) onChanged();
            else router.refresh();
          }}
        />
      )}
      {annotate && (
        <AnnotateDialog
          attachmentId={annotate.id}
          rev={revOf(annotate)}
          fileName={annotate.fileName}
          parentType={annotate.parentType}
          parentId={annotate.parentId}
          onClose={() => setAnnotate(null)}
          onSaved={(newId) => {
            setAnnotate(null);
            if (newId && current) setView({ want: newId, fallback: current.id });
            toast.success("書き込んだ写真を保存しました (元の写真も残っています)。");
            if (onChanged) onChanged();
            else router.refresh();
          }}
        />
      )}
    </div>
  );
}
