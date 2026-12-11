import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Table2 } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditSharedRow, canViewSharedTable } from "@/lib/auth/permissions";
import { tableOf } from "@/lib/shared-tables/ops";
import { displayValue } from "@/lib/shared-tables/columns";
import { clientRow, labelsFor } from "@/lib/shared-tables/view";
import { restoreSharedRowForm } from "@/lib/actions/shared-tables";
import { fmtDateTime } from "@/lib/format";
import { CellView } from "@/components/shared-tables/cells";
import { RowDetail } from "@/components/shared-tables/RowDetail";
import { Badge, Button, Card, CardHeader, Note, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "共有の表 · 行" };

const ACTION_LABEL = { create: "行を追加", update: "変更", delete: "削除", restore: "元に戻す", import: "取込" } as const;

/** 共有の表の 1 行 (内容・編集・写真とファイル・変更の記録・取込の元) */
export default async function SharedRowPage({ params }: { params: Promise<{ id: string; rowId: string }> }) {
  const { id, rowId } = await params;
  const user = await requireUser();
  const db = getDb();
  const t = tableOf(db, id);
  if (!t || !canViewSharedTable(user, t)) notFound();
  const raw = (db.sharedRows ?? []).find((r) => r.id === rowId && r.tableId === t.id);
  if (!raw) notFound();
  const labels = labelsFor(db, user);
  const names = new Map(db.users.map((u) => [u.id, u.name]));
  const row = clientRow(t, raw, user, labels, names);
  const canEdit = !raw.deletedAt && canEditSharedRow(user, t, raw);
  const options = {
    users: db.users.map((u) => ({ id: u.id, name: u.name, storeId: u.storeId, active: u.active })),
    stores: db.stores.map((s) => ({ id: s.id, name: s.name })),
  };
  const cols = new Map([...t.columns, ...(t.removedColumns ?? [])].map((c) => [c.id, c]));
  const valueText = (colId: string | undefined, v: unknown) => {
    const c = colId ? cols.get(colId) : undefined;
    if (!c || v === undefined) return "";
    return displayValue(c, v as never, labels) || "(空欄)";
  };
  const here = `/tables/${t.id}/rows/${raw.id}`;

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader
        title={`${t.name} · ${raw.seq} 行目`}
        icon={<Table2 />}
        back={{ href: `/tables/${t.id}`, label: t.name }}
        badge={raw.deletedAt ? <Badge tone="critical">削除した行</Badge> : !canEdit ? <Badge tone="info">見るだけ</Badge> : undefined}
      />
      {raw.deletedAt && (
        <Note tone="warn">
          この行は {fmtDateTime(raw.deletedAt)} に {names.get(raw.deletedBy ?? "") ?? "-"} さんが削除しました。
          {canEditSharedRow(user, t, raw) && (
            <form action={restoreSharedRowForm} className="mt-2">
              <input type="hidden" name="tableId" value={t.id} />
              <input type="hidden" name="rowId" value={raw.id} />
              <input type="hidden" name="returnTo" value={here} />
              <Button size="sm" variant="secondary">
                元に戻す
              </Button>
            </form>
          )}
        </Note>
      )}
      {canEdit ? (
        <RowDetail tableId={t.id} columns={t.columns} row={row} options={options} canEdit={canEdit} />
      ) : (
        <Card className="@container">
          <dl className="grid grid-cols-1 gap-x-4 gap-y-2 @xl:grid-cols-[10rem_1fr]">
            {t.columns.map((c) => (
              <div key={c.id} className="contents">
                <dt className="text-xs text-ink-3">{c.name}</dt>
                <dd className="text-sm">
                  <CellView col={c} row={row} />
                </dd>
              </div>
            ))}
          </dl>
        </Card>
      )}
      <Card>
        <CardHeader title="この行の変更の記録" description={raw.importRef ? `取込の元: ${raw.importRef.file}${raw.importRef.sheet ? ` · ${raw.importRef.sheet}` : ""} の ${raw.importRef.row} 行目` : undefined} />
        <ul className="space-y-1.5 text-xs">
          {[...(raw.history ?? [])].reverse().map((h, i) => (
            <li key={`${h.at}-${i}`} className="flex flex-wrap gap-x-2 border-b border-line/60 pb-1.5 last:border-0">
              <span className="whitespace-nowrap text-ink-3">{fmtDateTime(h.at)}</span>
              <span className="whitespace-nowrap">{names.get(h.by) ?? "-"}</span>
              <span className="font-medium">
                {ACTION_LABEL[h.action]}
                {h.colName ? `: ${h.colName}` : ""}
              </span>
              {h.action === "update" && (
                <span className="min-w-0 break-all">
                  <span className="text-ink-3">{valueText(h.col, h.before)}</span> → {valueText(h.col, h.after)}
                </span>
              )}
            </li>
          ))}
        </ul>
        <p className="mt-2 text-[11px] text-ink-3">
          最後の変更: {fmtDateTime(raw.updatedAt)} {names.get(raw.updatedBy ?? "") ?? ""} · 版 {raw.version}
        </p>
      </Card>
    </div>
  );
}
