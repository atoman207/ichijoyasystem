import type { Metadata } from "next";
import { Table2, Upload, Plus } from "lucide-react";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canCreateSharedTable, canEditSharedTable, canManageSharedTable, canRestoreSharedTable } from "@/lib/auth/permissions";
import { visibleTables } from "@/lib/shared-tables/view";
import { liveRowsOf } from "@/lib/shared-tables/ops";
import { ACCESS_LABEL } from "@/lib/shared-tables/columns";
import { sharedTablesReady } from "@/lib/shared-tables/tables";
import { restoreSharedTable } from "@/lib/actions/shared-tables";
import { fmtDateTime } from "@/lib/format";
import { Badge, Button, Card, EmptyState, LinkButton, LinkTabs, Note, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "共有の表" };

/**
 * 共有の表の一覧 (src/lib/shared-tables)
 * スプレッドシートで管理していた一覧 (車両のオイル交換・設備・SNS のネタ・イベントなど) をシステムの中の表にする。
 * 見られる表だけを出す。削除した表は管理者だけ (?deleted=1 から元に戻す)
 */
export default async function SharedTablesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const deleted = sp.deleted === "1" && canRestoreSharedTable(user);
  const tables = visibleTables(db, user, { deleted });
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const stores = new Map(db.stores.map((s) => [s.id, s.shortName ?? s.name]));
  const access = (level: keyof typeof ACCESS_LABEL, list: string[]) => (level === "stores" ? list.map((id) => stores.get(id) ?? id).join("・") || ACCESS_LABEL.stores : ACCESS_LABEL[level]);
  const canCreate = canCreateSharedTable(user);

  return (
    <div className="space-y-4">
      <PageHeader
        title="共有の表"
        description="車両・設備・SNS のネタ・イベントなど、スプレッドシートで管理していた一覧をシステムの中の表で入力・確認します。"
        icon={<Table2 />}
        actions={
          canCreate ? (
            <div className="flex flex-wrap gap-2">
              <LinkButton href="/tables/import" variant="secondary">
                <Upload /> Excel・CSV から作る
              </LinkButton>
              <LinkButton href="/tables/new">
                <Plus /> 表を作る
              </LinkButton>
            </div>
          ) : undefined
        }
      />
      {!sharedTablesReady() && <Note tone="warn">共有の表のテーブルがまだデータベースにありません。表を作る・保存することはできません。システムの管理担当に連絡してください。</Note>}
      {canRestoreSharedTable(user) && (
        <LinkTabs
          current={deleted ? "/tables?deleted=1" : "/tables"}
          items={[
            { href: "/tables", label: "表" },
            { href: "/tables?deleted=1", label: "削除した表" },
          ]}
        />
      )}
      {tables.length === 0 ? (
        <EmptyState
          icon={<Table2 />}
          title={deleted ? "削除した表はありません" : "見られる表はまだありません"}
          description={deleted ? undefined : canCreate ? "「表を作る」で列を決めて作るか、今お使いの Excel・CSV・Google スプレッドシートから取り込んで作れます。" : "表は店長・本部・管理者が作ります。"}
        />
      ) : (
        <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-2 @5xl:grid-cols-3">
          {tables.map((t) => {
            const count = liveRowsOf(db, t.id).length;
            const edit = canEditSharedTable(user, t);
            return (
              <Card key={t.id} className="flex flex-col gap-2">
                <div className="flex items-start justify-between gap-2">
                  <Link href={`/tables/${t.id}`} className="text-base font-semibold text-accent-ink hover:underline" data-testid="shared-table-link">
                    {t.name}
                  </Link>
                  <Badge tone="neutral">{count.toLocaleString()} 行</Badge>
                </div>
                {t.description && <p className="line-clamp-3 text-xs text-ink-2">{t.description}</p>}
                <dl className="mt-auto grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-ink-2">
                  <dt className="text-ink-3">担当者</dt>
                  <dd>{users.get(t.ownerId) ?? "-"}</dd>
                  <dt className="text-ink-3">見られる人</dt>
                  <dd>{access(t.viewLevel, t.viewStores)}</dd>
                  <dt className="text-ink-3">編集できる人</dt>
                  <dd>
                    {access(t.editLevel, t.editStores)}
                    {t.ownStoreRows && t.storeCol ? " (自店舗の行だけ)" : ""}
                  </dd>
                  <dt className="text-ink-3">{deleted ? "削除" : "更新"}</dt>
                  <dd>{fmtDateTime(deleted ? (t.deletedAt ?? t.updatedAt) : t.updatedAt)}</dd>
                </dl>
                <div className="flex flex-wrap items-center gap-2">
                  {!deleted && !edit && <Badge tone="info">見るだけ</Badge>}
                  {!deleted && canManageSharedTable(user, t) && (
                    <Link href={`/tables/${t.id}/settings`} className="text-xs text-accent-ink hover:underline">
                      表の設定
                    </Link>
                  )}
                  {deleted && (
                    <form action={restoreSharedTable}>
                      <input type="hidden" name="tableId" value={t.id} />
                      <Button size="sm" variant="secondary">
                        元に戻す
                      </Button>
                    </form>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
