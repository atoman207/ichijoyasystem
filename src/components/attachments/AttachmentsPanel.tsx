"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { Folder, FolderInput, FolderOpen, FolderPen, FolderPlus, FolderX, ListChecks, X } from "lucide-react";
import type { AttachmentView } from "@/lib/attachments";
import { FOLDER_NAME_MAX, FOLDER_NONE, cleanFolderName, sameFolder, sortFolders } from "@/lib/attachment-folder-name";
import { createAttachmentFolder, deleteAttachmentFolder, moveAttachmentsToFolder, renameAttachmentFolder, type FolderResult } from "@/lib/actions/attachment-folders";
import { toast } from "@/components/ui/toast";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { AttachmentGallery } from "./AttachmentGallery";
import { AttachmentUploader } from "./AttachmentUploader";

type DeleteAction = (id: string, formData: FormData) => Promise<void>;

export interface FolderSetup {
  /** 画面に出している記録に作ったフォルダの名前 (ファイルのないフォルダを含む) */
  names: string[];
  /** 画面に出している記録 (「種類:ID」。名前の変更・削除はこのすべてに行う) */
  scope: string[];
  /** フォルダを作る記録 (資料・写真の登録先「種類:ID」) */
  home: string;
  /** フォルダを作る・名前を変える・削除できる */
  canManage: boolean;
}

/**
 * 資料・写真 (登録 + フォルダ + 一覧)。お客様のご要望 2026-12-13「■6」: 任意のフォルダを作って、資料・写真をフォルダごとに整理する
 * ------------------------------------------------------------
 * - 上の段: すべて / フォルダ (件数) / 未分類 / ＋フォルダを作成。フォルダを選ぶと、そのフォルダのファイルだけを出し、登録もそのフォルダに入る
 * - 選んだフォルダの「名前を変更」「フォルダを削除」(中のファイルは消さずに未分類に戻す)
 * - ファイルごとの「フォルダへ移動」と、「まとめて移動」(選んでから移す先を選ぶ)
 * folders がないとき (経費・仕入請求書) は今までどおりの登録と一覧だけ
 */
export function AttachmentsPanel({
  items,
  folders,
  uploader,
  deleteAction,
  returnTo,
  showParent = false,
  onChanged,
  empty = "まだ登録されていません。",
}: {
  items: AttachmentView[];
  folders?: FolderSetup;
  uploader?: { parentType: string; parentId: string; accept: string; categories?: boolean; note?: string };
  deleteAction?: DeleteAction;
  returnTo: string;
  showParent?: boolean;
  /** 変えたあと (予定表の小さな画面は画面の更新の代わりに読み直す) */
  onChanged?: () => void;
  empty?: string;
}) {
  const router = useRouter();
  const refresh = () => (onChanged ? onChanged() : router.refresh());
  const [current, setCurrent] = useState<string>("");
  const [made, setMade] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [moving, setMoving] = useState<string[] | null>(null);
  const [pending, start] = useTransition();

  // フォルダの一覧 (作ったフォルダ + ファイルに付いているフォルダ。同じ名前は 1 つ)
  const names = useMemo(() => {
    const out: string[] = [];
    for (const n of [...(folders?.names ?? []), ...made, ...items.map((i) => i.folder ?? "")]) if (n && !out.some((x) => sameFolder(x, n))) out.push(n);
    return sortFolders(out.map((name) => ({ name }))).map((x) => x.name);
  }, [folders?.names, made, items]);
  const countOf = (name: string) => items.filter((i) => sameFolder(i.folder, name)).length;
  const unfiled = items.filter((i) => !i.folder).length;
  const active = current && current !== FOLDER_NONE && !names.some((n) => sameFolder(n, current)) ? "" : current;
  const shown = !folders || !active ? items : active === FOLDER_NONE ? items.filter((i) => !i.folder) : items.filter((i) => sameFolder(i.folder, active));
  const inFolder = active && active !== FOLDER_NONE ? names.find((n) => sameFolder(n, active)) : undefined;

  const done = (r: FolderResult, after?: () => void) => {
    if (!r.ok) {
      toast.error(r.error ?? "変更できませんでした。");
      return false;
    }
    if (r.message) toast.success(r.message);
    after?.();
    refresh();
    return true;
  };
  const call = (fn: () => Promise<FolderResult>, after?: (r: FolderResult) => void) =>
    start(async () => {
      try {
        const r = await fn();
        done(r, () => after?.(r));
      } catch {
        toast.error("通信できませんでした。もう一度お試しください。");
      }
    });

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const stopSelecting = () => {
    setSelecting(false);
    setSelected(new Set());
  };

  return (
    <div className="space-y-3" data-testid="attachments-panel">
      {folders && (names.length > 0 || folders.canManage) && (
        <div className="space-y-2" data-testid="attachment-folders">
          <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="フォルダ">
            <FolderChip label="すべて" count={items.length} on={!active} onClick={() => setCurrent("")} />
            {names.map((n) => (
              <FolderChip key={n} label={n} count={countOf(n)} on={sameFolder(active, n)} folder onClick={() => setCurrent(n)} />
            ))}
            {names.length > 0 && <FolderChip label="未分類" count={unfiled} on={active === FOLDER_NONE} onClick={() => setCurrent(FOLDER_NONE)} muted />}
            {folders.canManage && !creating && (
              <button type="button" onClick={() => setCreating(true)} className="inline-flex items-center gap-1 rounded-full border border-dashed border-accent/60 px-2.5 py-1 text-xs text-accent-ink hover:bg-accent-soft" data-testid="folder-new">
                <FolderPlus className="h-3.5 w-3.5" aria-hidden />
                フォルダを作成
              </button>
            )}
          </div>
          {creating && (
            <NameForm
              label="新しいフォルダの名前"
              placeholder="例: 図面・契約書・施工前の写真"
              submit="作成する"
              pending={pending}
              onCancel={() => setCreating(false)}
              onSubmit={(name) =>
                call(
                  () => createAttachmentFolder({ parent: folders.home, name }),
                  (r) => {
                    setCreating(false);
                    if (r.name) {
                      setMade((m) => [...m, r.name!]);
                      setCurrent(r.name);
                    }
                  },
                )
              }
              testId="folder-create"
            />
          )}
          {inFolder && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-accent-soft/40 px-3 py-2 text-xs" data-testid="folder-current">
              <FolderOpen className="h-4 w-4 text-accent" aria-hidden />
              <span className="font-semibold text-ink">{inFolder}</span>
              <span className="text-ink-3">{countOf(inFolder)} 件 · ここで登録した写真・資料はこのフォルダに入ります</span>
              {folders.canManage && !renaming && (
                <span className="ml-auto flex gap-1.5">
                  <button type="button" onClick={() => setRenaming(true)} className="inline-flex items-center gap-1 rounded-md border border-line bg-panel px-2 py-1 hover:bg-subtle" data-testid="folder-rename">
                    <FolderPen className="h-3.5 w-3.5" aria-hidden />
                    名前を変更
                  </button>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => {
                      const n = countOf(inFolder);
                      if (!window.confirm(`フォルダ「${inFolder}」を削除します。よろしいですか？\n${n ? `中の ${n} 件の写真・資料は消さずに「未分類」に戻します。` : "フォルダは空です。"}\n(削除したことは変更履歴に残ります)`)) return;
                      call(
                        () => deleteAttachmentFolder({ scope: folders.scope, name: inFolder }),
                        () => {
                          setMade((m) => m.filter((n) => !sameFolder(n, inFolder)));
                          setCurrent("");
                        },
                      );
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-line bg-panel px-2 py-1 text-critical hover:bg-critical-soft"
                    data-testid="folder-delete"
                  >
                    <FolderX className="h-3.5 w-3.5" aria-hidden />
                    フォルダを削除
                  </button>
                </span>
              )}
            </div>
          )}
          {inFolder && renaming && (
            <NameForm
              label={`「${inFolder}」の新しい名前`}
              initial={inFolder}
              submit="名前を変える"
              pending={pending}
              onCancel={() => setRenaming(false)}
              onSubmit={(name) =>
                call(
                  () => renameAttachmentFolder({ scope: folders.scope, from: inFolder, to: name }),
                  (r) => {
                    setRenaming(false);
                    setMade((m) => m.filter((n) => !sameFolder(n, inFolder)));
                    if (r.name) setCurrent(r.name);
                  },
                )
              }
              testId="folder-rename-form"
            />
          )}
        </div>
      )}

      {uploader && (
        <AttachmentUploader
          parentType={uploader.parentType}
          parentId={uploader.parentId}
          accept={uploader.accept}
          categories={uploader.categories}
          note={uploader.note}
          folder={folders ? inFolder : undefined}
          onDone={onChanged ? () => onChanged() : undefined}
        />
      )}

      {folders && items.some((i) => i.canMove) && shown.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {!selecting ? (
            <button type="button" onClick={() => setSelecting(true)} className="inline-flex items-center gap-1 rounded-md border border-line px-2 py-1 text-ink-2 hover:bg-subtle" data-testid="folder-select-start">
              <ListChecks className="h-3.5 w-3.5" aria-hidden />
              まとめてフォルダへ移動
            </button>
          ) : (
            <div className="flex w-full flex-wrap items-center gap-2 rounded-lg border border-accent/40 bg-accent-soft/30 px-3 py-2" data-testid="folder-select-bar">
              <span className="font-medium text-ink">{selected.size} 件を選択中</span>
              <span className="text-ink-3">写真・資料を押して選びます</span>
              <button type="button" onClick={() => setSelected(new Set(shown.filter((i) => i.canMove).map((i) => i.id)))} className="rounded-md border border-line bg-panel px-2 py-1 hover:bg-subtle">
                表示中をすべて選ぶ
              </button>
              <button type="button" disabled={!selected.size} onClick={() => setMoving([...selected])} className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 font-medium text-white hover:bg-accent-hover disabled:opacity-50" data-testid="folder-select-move">
                <FolderInput className="h-3.5 w-3.5" aria-hidden />
                移す先を選ぶ
              </button>
              <button type="button" onClick={stopSelecting} className="ml-auto rounded-md px-2 py-1 text-ink-3 hover:bg-subtle">
                やめる
              </button>
            </div>
          )}
        </div>
      )}

      {shown.length > 0 ? (
        <AttachmentGallery
          items={shown}
          deleteAction={deleteAction}
          returnTo={returnTo}
          showParent={showParent}
          onChanged={onChanged}
          onMove={folders ? (it) => setMoving([it.id]) : undefined}
          selecting={selecting}
          selected={selected}
          onToggle={toggle}
          showFolder={Boolean(folders) && !active}
        />
      ) : (
        <p className="text-xs text-ink-3">{items.length && folders ? (active === FOLDER_NONE ? "未分類の写真・資料はありません。" : "このフォルダはまだ空です。上の欄から登録するか、「フォルダへ移動」で写真・資料を入れてください。") : empty}</p>
      )}

      {moving && folders && (
        <MoveDialog
          count={moving.length}
          names={names}
          from={moving.length === 1 ? items.find((i) => i.id === moving[0])?.folder : undefined}
          canCreate={folders.canManage}
          pending={pending}
          onClose={() => setMoving(null)}
          onMove={(folder) =>
            call(
              () => moveAttachmentsToFolder({ ids: moving, folder, parent: folders.home }),
              (r) => {
                setMoving(null);
                stopSelecting();
                if (r.name && !names.some((n) => sameFolder(n, r.name))) setMade((m) => [...m, r.name!]);
              },
            )
          }
        />
      )}
    </div>
  );
}

function FolderChip({ label, count, on, folder = false, muted = false, onClick }: { label: string; count: number; on: boolean; folder?: boolean; muted?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={on}
      onClick={onClick}
      className={clsx("inline-flex max-w-full items-center gap-1 rounded-full border px-2.5 py-1 text-xs", on ? "border-accent bg-accent-soft font-semibold text-accent-ink" : muted ? "border-line text-ink-3 hover:border-accent/50" : "border-line text-ink-2 hover:border-accent/50")}
      data-testid={folder ? "folder-chip" : undefined}
    >
      {folder && (on ? <FolderOpen className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden />)}
      <span className="truncate">{label}</span>
      <span className="tnum text-[10px] text-ink-3">{count}</span>
    </button>
  );
}

/** フォルダの名前の入力 (作成・名前の変更)。Enter キーでは確定しない (お客様のご要望 2026-12-13「■1」) */
function NameForm({ label, placeholder, initial = "", submit, pending, onSubmit, onCancel, testId }: { label: string; placeholder?: string; initial?: string; submit: string; pending: boolean; onSubmit: (name: string) => void; onCancel: () => void; testId: string }) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState("");
  return (
    <form
      className="flex flex-wrap items-end gap-2 rounded-lg border border-line bg-subtle/40 p-2.5"
      onSubmit={(e) => {
        e.preventDefault();
        const c = cleanFolderName(name);
        if (c.error || !c.name) {
          setError(c.error ?? "名前を入力してください。");
          return;
        }
        setError("");
        onSubmit(c.name);
      }}
      data-testid={testId}
    >
      <NoEnterSubmit />
      <label className="min-w-0 flex-1 text-xs font-medium text-ink-2">
        {label}
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={FOLDER_NAME_MAX} placeholder={placeholder} className="field mt-1 h-9 w-full" autoFocus disabled={pending} data-testid={`${testId}-name`} />
      </label>
      <button type="submit" disabled={pending} className="h-9 rounded-lg bg-accent px-3 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60" data-testid={`${testId}-submit`}>
        {pending ? "保存中…" : submit}
      </button>
      <button type="button" onClick={onCancel} className="h-9 rounded-lg border border-line px-3 text-sm hover:bg-subtle" disabled={pending}>
        やめる
      </button>
      {error && (
        <p className="w-full text-xs text-critical-ink" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

/** 移す先のフォルダを選ぶ (未分類・作ったフォルダ・新しいフォルダ) */
function MoveDialog({ count, names, from, canCreate, pending, onMove, onClose }: { count: number; names: string[]; from?: string; canCreate: boolean; pending: boolean; onMove: (folder: string) => void; onClose: () => void }) {
  const NEW = "__new__";
  const [pick, setPick] = useState<string>(names.find((n) => !sameFolder(n, from)) ?? (canCreate ? NEW : ""));
  const [name, setName] = useState("");
  const [error, setError] = useState("");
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
  const options: [string, string][] = [...names.map((n) => [n, n] as [string, string]), ["", "未分類 (フォルダから出す)"]];
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="フォルダへ移動" className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <form
        className="w-full max-w-sm rounded-2xl bg-panel p-4 text-ink shadow-xl"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (pick === NEW) {
            const c = cleanFolderName(name);
            if (c.error || !c.name) {
              setError(c.error ?? "フォルダの名前を入力してください。");
              return;
            }
            onMove(c.name);
            return;
          }
          onMove(pick);
        }}
        data-testid="folder-move-dialog"
      >
        <NoEnterSubmit />
        <div className="mb-3 flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold">フォルダへ移動</div>
            <div className="text-[11px] text-ink-3">{count} 件の写真・資料を移します{from ? ` (今は「${from}」)` : ""}</div>
          </div>
          <button type="button" onClick={onClose} className="rounded-md p-1 text-ink-3 hover:bg-subtle hover:text-ink" aria-label="閉じる">
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
        <div className="max-h-72 space-y-1 overflow-y-auto" role="radiogroup" aria-label="移す先">
          {options.map(([value, label]) => (
            <label key={value || "none"} className={clsx("flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm", pick === value ? "border-accent bg-accent-soft" : "border-line hover:bg-subtle")}>
              <input type="radio" name="folder" value={value} checked={pick === value} onChange={() => setPick(value)} />
              {value ? <Folder className="h-4 w-4 text-ink-3" aria-hidden /> : null}
              <span className="truncate">{label}</span>
            </label>
          ))}
          {canCreate && (
            <label className={clsx("flex cursor-pointer flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm", pick === NEW ? "border-accent bg-accent-soft" : "border-line hover:bg-subtle")}>
              <input type="radio" name="folder" value={NEW} checked={pick === NEW} onChange={() => setPick(NEW)} />
              <FolderPlus className="h-4 w-4 text-ink-3" aria-hidden />
              新しいフォルダ
              {pick === NEW && <input value={name} onChange={(e) => setName(e.target.value)} maxLength={FOLDER_NAME_MAX} placeholder="フォルダの名前" className="field h-9 w-full" autoFocus data-testid="folder-move-new" />}
            </label>
          )}
        </div>
        {error && (
          <p className="mt-2 text-xs text-critical-ink" role="alert">
            {error}
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-10 rounded-xl border border-line px-4 text-sm hover:bg-subtle" disabled={pending}>
            やめる
          </button>
          <button type="submit" className="h-10 rounded-xl bg-accent px-4 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60" disabled={pending} data-testid="folder-move-submit">
            {pending ? "移動中…" : "移動する"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
