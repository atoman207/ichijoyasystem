import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { History } from "lucide-react";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditSharedRow, canManageSharedTable, canViewSharedTable } from "@/lib/auth/permissions";
import { tableOf } from "@/lib/shared-tables/ops";
import { displayValue } from "@/lib/shared-tables/columns";
import { labelsFor } from "@/lib/shared-tables/view";
import { restoreSharedRowForm, undoSharedImport } from "@/lib/actions/shared-tables";
import { fmtDateTime } from "@/lib/format";
import { ConfirmSubmit } from "@/components/costing/ConfirmSubmit";
import { Badge, Button, buttonClass, Card, CardHeader, LinkTabs, PageHeader, Table, Td, Th, Tr, EmptyRow } from "@/components/ui";

export const metadata: Metadata = { title: "共有の表 · 変更の記録" };

const ACTION_LABEL = { create: "行を追加", update: "変更", delete: "削除", restore: "元に戻す", import: "取込" } as const;

/** 共有の表の変更の記録 (セルごと)・削除した行 (元に戻す)・取込の記録 (取り消す) */
export default async function SharedTableHistoryPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const t = tableOf(db, id);
  if (!t || !canViewSharedTable(user, t)) notFound();
  const tab = sp.tab === "deleted" || sp.tab === "imports" ? sp.tab : "changes";
  const here = `/tables/${t.id}/history${tab === "changes" ? "" : `?tab=${tab}`}`;
  const labels = labelsFor(db, user);
  const names = new Map(db.users.map((u) => [u.id, u.name]));
  const cols = new Map([...t.columns, ...(t.removedColumns ?? [])].map((c) => [c.id, c]));
  const rows = (db.sharedRows ?? []).filter((r) => r.tableId === t.id);
  const manage = canManageSharedTable(user, t);

  const changes = rows
    .flatMap((r) => (r.history ?? []).map((h) => ({ row: r, h })))
    .sort((a, b) => b.h.at.localeCompare(a.h.at))
    .slice(0, 300);
  const deleted = rows.filter((r) => r.deletedAt).sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? ""));
  const firstCols = t.columns.filter((c) => c.type !== "file").slice(0, 3);
  const valueText = (colId: string | undefined, v: unknown) => {
    const c = colId ? cols.get(colId) : undefined;
    if (!c || v === undefined) return "";
    return displayValue(c, v as never, labels) || "(空欄)";
  };

  return (
    <div className="space-y-4">
      <PageHeader title={`${t.name} · 変更の記録`} icon={<History />} back={{ href: `/tables/${t.id}`, label: t.name }} />
      <LinkTabs
        current={here}
        items={[
          { href: `/tables/${t.id}/history`, label: "セルの変更" },
          { href: `/tables/${t.id}/history?tab=deleted`, label: "削除した行", count: deleted.length },
          { href: `/tables/${t.id}/history?tab=imports`, label: "取込の記録", count: t.imports.length },
        ]}
      />

      {tab === "changes" && (
        <Card padded={false}>
          <div className="p-4 pb-0">
            <CardHeader title="セルの変更 (新しい順・300 件まで)" description="行ごとの記録は、表の行番号を押した行の画面でも見られます。" />
          </div>
          <Table minWidth="min-w-[760px]">
            <thead>
              <tr>
                <Th>日時</Th>
                <Th>変えた人</Th>
                <Th>行</Th>
                <Th>内容</Th>
                <Th>変更前</Th>
                <Th>変更後</Th>
              </tr>
            </thead>
            <tbody>
              {changes.length === 0 && <EmptyRow colSpan={6}>まだ変更はありません</EmptyRow>}
              {changes.map(({ row, h }, i) => (
                <Tr key={`${row.id}-${i}-${h.at}`}>
                  <Td className="whitespace-nowrap text-xs">{fmtDateTime(h.at)}</Td>
                  <Td className="whitespace-nowrap text-xs">{names.get(h.by) ?? "-"}</Td>
                  <Td className="whitespace-nowrap text-xs">
                    <Link href={`/tables/${t.id}/rows/${row.id}`} className="text-accent-ink hover:underline">
                      {row.seq} 行目
                    </Link>
                    {row.deletedAt && <Badge tone="critical">削除</Badge>}
                  </Td>
                  <Td className="text-xs">
                    {ACTION_LABEL[h.action]}
                    {h.colName ? `: ${h.colName}` : ""}
                  </Td>
                  <Td className="max-w-60 truncate text-xs text-ink-3">{valueText(h.col, h.before)}</Td>
                  <Td className="max-w-60 truncate text-xs">{valueText(h.col, h.after)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {tab === "deleted" && (
        <Card padded={false}>
          <div className="p-4 pb-0">
            <CardHeader title="削除した行" description="元に戻すと、削除する前の内容で表に戻ります。" />
          </div>
          <Table minWidth="min-w-[640px]">
            <thead>
              <tr>
                <Th>行</Th>
                {firstCols.map((c) => (
                  <Th key={c.id}>{c.name}</Th>
                ))}
                <Th>削除</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {deleted.length === 0 && <EmptyRow colSpan={firstCols.length + 3}>削除した行はありません</EmptyRow>}
              {deleted.map((r) => (
                <Tr key={r.id}>
                  <Td className="text-xs">
                    <Link href={`/tables/${t.id}/rows/${r.id}`} className="text-accent-ink hover:underline">
                      {r.seq} 行目
                    </Link>
                  </Td>
                  {firstCols.map((c) => (
                    <Td key={c.id} className="max-w-48 truncate text-xs">
                      {displayValue(c, r.cells[c.id] ?? null, labels)}
                    </Td>
                  ))}
                  <Td className="whitespace-nowrap text-xs">
                    {fmtDateTime(r.deletedAt)} {names.get(r.deletedBy ?? "") ?? ""}
                  </Td>
                  <Td>
                    {canEditSharedRow(user, t, r) && (
                      <form action={restoreSharedRowForm}>
                        <input type="hidden" name="tableId" value={t.id} />
                        <input type="hidden" name="rowId" value={r.id} />
                        <input type="hidden" name="returnTo" value={here} />
                        <Button size="sm" variant="secondary">
                          元に戻す
                        </Button>
                      </form>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {tab === "imports" && (
        <Card padded={false}>
          <div className="p-4 pb-0">
            <CardHeader title="取込の記録" description="取り消すと、その取込で入った行を消します (取り込んだあとに変えた行は削除にして、元に戻せるようにします)。元のファイルは控えとして残ります。" />
          </div>
          <Table minWidth="min-w-[640px]">
            <thead>
              <tr>
                <Th>日時</Th>
                <Th>ファイル</Th>
                <Th align="right">行</Th>
                <Th align="right">読めなかった値</Th>
                <Th>取り込んだ人</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {t.imports.length === 0 && <EmptyRow colSpan={6}>取込の記録はありません</EmptyRow>}
              {[...t.imports].reverse().map((imp) => (
                <Tr key={imp.id}>
                  <Td className="whitespace-nowrap text-xs">{fmtDateTime(imp.at)}</Td>
                  <Td className="text-xs">
                    {imp.fileName}
                    {imp.sheet ? ` · ${imp.sheet}` : ""}
                    <span className="text-ink-3"> (見出し {imp.headerRow} 行目)</span>
                  </Td>
                  <Td align="right" className="text-xs">
                    {imp.rows}
                  </Td>
                  <Td align="right" className="text-xs">
                    {imp.rejected}
                  </Td>
                  <Td className="text-xs">{names.get(imp.by) ?? "-"}</Td>
                  <Td>
                    {imp.undoneAt ? (
                      <Badge tone="neutral">取り消し済み ({fmtDateTime(imp.undoneAt)})</Badge>
                    ) : manage ? (
                      <form action={undoSharedImport}>
                        <input type="hidden" name="tableId" value={t.id} />
                        <input type="hidden" name="importId" value={imp.id} />
                        <input type="hidden" name="returnTo" value={here} />
                        <ConfirmSubmit message={`「${imp.fileName}」の取込を取り消しますか？`} className={buttonClass("secondary", "sm")}>
                          取り消す
                        </ConfirmSubmit>
                      </form>
                    ) : null}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}
