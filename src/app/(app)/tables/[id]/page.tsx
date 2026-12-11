import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { History, Settings, Table2, Upload } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canSeeAllStores, canViewSharedTable } from "@/lib/auth/permissions";
import { jstYear, tableOf } from "@/lib/shared-tables/ops";
import { tableRows } from "@/lib/shared-tables/view";
import { ACCESS_LABEL } from "@/lib/shared-tables/columns";
import { sharedTablesReady } from "@/lib/shared-tables/tables";
import { TableGrid } from "@/components/shared-tables/TableGrid";
import { Badge, LinkButton, Note, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "共有の表" };

/** 共有の表の画面 (表 / カード。src/components/shared-tables/TableGrid.tsx) */
export default async function SharedTablePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const t = tableOf(db, id);
  if (!t || !canViewSharedTable(user, t)) notFound();
  const { rows, canEdit, canManage } = tableRows(db, user, t);
  const views = t.views.filter((v) => v.shared || v.createdBy === user.id);
  const initialView = views.find((v) => v.id === sp.view);
  const options = {
    users: db.users.map((u) => ({ id: u.id, name: u.name, storeId: u.storeId, active: u.active })),
    stores: db.stores.map((s) => ({ id: s.id, name: s.name })),
  };
  const newRowStore = t.ownStoreRows && t.storeCol && !canSeeAllStores(user) && !canManage && user.storeId ? { colId: t.storeCol, storeId: user.storeId } : undefined;
  const owner = db.users.find((u) => u.id === t.ownerId)?.name;

  return (
    <div className="space-y-3">
      <PageHeader
        title={t.name}
        icon={<Table2 />}
        back={{ href: "/tables", label: "共有の表" }}
        badge={
          <>
            {t.deletedAt && <Badge tone="critical">削除した表</Badge>}
            {!canEdit && !t.deletedAt && <Badge tone="info">見るだけ</Badge>}
          </>
        }
        description={
          <>
            {t.description && <span className="block whitespace-pre-wrap">{t.description}</span>}
            <span className="block text-xs">
              担当者 {owner ?? "-"} · 見られる人 {ACCESS_LABEL[t.viewLevel]} · 編集できる人 {ACCESS_LABEL[t.editLevel]}
              {t.ownStoreRows && t.storeCol ? " (自店舗の行だけ)" : ""}
            </span>
          </>
        }
        actions={
          <>
            <LinkButton href={`/tables/${t.id}/history`} variant="secondary" size="sm">
              <History /> 変更の記録・削除した行
            </LinkButton>
            {canManage && (
              <LinkButton href={`/tables/import?table=${t.id}`} variant="secondary" size="sm">
                <Upload /> 取り込む
              </LinkButton>
            )}
            {canManage && (
              <LinkButton href={`/tables/${t.id}/settings`} variant="secondary" size="sm">
                <Settings /> 表の設定
              </LinkButton>
            )}
          </>
        }
      />
      {!sharedTablesReady() && <Note tone="warn">共有の表のテーブルがまだデータベースにありません。保存はできません。</Note>}
      {t.columns.length === 0 ? (
        <Note tone="accent">{canManage ? "列がまだありません。「表の設定」で列を足してください。" : "列がまだありません。表の担当者が列を決めるまでお待ちください。"}</Note>
      ) : (
        <TableGrid
          key={`${t.id}:${initialView?.id ?? ""}:${t.columns.map((c) => c.id).join(",")}`}
          tableId={t.id}
          columns={t.columns}
          rows={rows}
          views={views}
          initialView={initialView}
          canEdit={canEdit}
          canManage={canManage}
          options={options}
          newRowStore={newRowStore}
          userId={user.id}
          baseYear={jstYear()}
        />
      )}
    </div>
  );
}
