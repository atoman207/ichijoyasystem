import { Camera } from "lucide-react";
import type { AttachmentParent, Database, User } from "@/lib/db/types";
import { ATTACHMENT_ACCEPT, attachmentsOf, canAddToParent, canViewAttachment, resolveParent, toView } from "@/lib/attachments";
import { deleteAttachment } from "@/lib/actions/attachments";
import { Card, CardHeader } from "@/components/ui";
import { folderSummary, parentRefText, usesFolders, type ParentRef } from "@/lib/attachment-folders";
import { AttachmentsPanel, type FolderSetup } from "./AttachmentsPanel";

/**
 * 資料・写真のカード
 * - parent: その記録の添付を表示し、権限があれば登録できる
 * - customerId を渡すと、その顧客に関係する添付 (問い合わせ・見積・受注などに登録したもの) もまとめて表示する (顧客 360)
 */
export function AttachmentsCard({
  db,
  user,
  parent,
  customerId,
  extraParents,
  returnTo,
  title = "資料・写真",
  description,
}: {
  db: Database;
  user: User;
  parent: { type: AttachmentParent; id: string };
  customerId?: string;
  /** ほかの記録の資料もあわせて出す (案件の画面: 同じ案件の問い合わせ・見積・受注。登録は parent に) */
  extraParents?: { type: AttachmentParent; id: string }[];
  returnTo: string;
  title?: string;
  description?: string;
}) {
  const p = resolveParent(db, parent.type, parent.id);
  if (!p) return null;
  const rows = customerId
    ? db.attachments.filter((a) => a.customerId === customerId || (a.parentType === parent.type && a.parentId === parent.id)).sort((a, b) => (b.takenAt ?? b.uploadedAt).localeCompare(a.takenAt ?? a.uploadedAt))
    : extraParents?.length
      ? [parent, ...extraParents.filter((x) => x.type !== parent.type || x.id !== parent.id)].flatMap((x) => attachmentsOf(db, x.type, x.id)).sort((a, b) => (b.takenAt ?? b.uploadedAt).localeCompare(a.takenAt ?? a.uploadedAt))
      : attachmentsOf(db, parent.type, parent.id);
  const visible = rows.filter((a) => canViewAttachment(user, db, a));
  const items = visible.map((a) => toView(db, user, a));
  const canAdd = canAddToParent(user, db, p);
  const photos = items.filter((i) => i.kind === "photo").length;
  // フォルダ (顧客・問い合わせ・見積・受注。お客様のご要望 2026-12-13「■6」): この画面に出している記録のフォルダを名前でまとめる
  let folders: FolderSetup | undefined;
  if (usesFolders(p.type)) {
    const scope = new Map<string, ParentRef>();
    const add = (r: ParentRef) => {
      if (usesFolders(r.type)) scope.set(parentRefText(r), r);
    };
    add({ type: p.type, id: p.id });
    for (const x of extraParents ?? []) add(x);
    for (const a of visible) add({ type: a.parentType, id: a.parentId });
    const parents = [...scope.values()];
    folders = { names: folderSummary(db, parents, visible).map((f) => f.name), scope: parents.map(parentRefText), home: parentRefText({ type: p.type, id: p.id }), canManage: canAdd };
  }
  return (
    <Card>
      <CardHeader
        title={title}
        icon={<Camera />}
        description={description ?? (customerId ? "この顧客と、問い合わせ・見積・受注に登録した写真・資料をまとめて表示します" : "スマートフォン・タブレットのカメラで撮った写真や、PDF などの資料を登録できます")}
        action={items.length > 0 ? <span className="text-xs text-ink-3">写真 {photos} 枚 · 資料 {items.length - photos} 件</span> : undefined}
      />
      {/* 案件の記録は資料の種類 (現場図面・採寸図・現場の写真・施工前・施工後・資料) を選んで登録する (お客様のご要望 2026-11-25「⑤」)。
          フォルダを作って整理できる (お客様のご要望 2026-12-13「■6」) */}
      <AttachmentsPanel
        items={items}
        folders={folders}
        uploader={canAdd ? { parentType: p.type, parentId: p.id, accept: ATTACHMENT_ACCEPT, categories: p.type === "customer" || p.type === "inquiry" || p.type === "quote" || p.type === "order" } : undefined}
        deleteAction={deleteAttachment}
        returnTo={returnTo}
        showParent={Boolean(customerId) || Boolean(extraParents?.length)}
      />
    </Card>
  );
}
