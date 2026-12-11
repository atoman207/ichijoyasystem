import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Settings } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageSharedTable, canViewSharedTable } from "@/lib/auth/permissions";
import { liveRowsOf, tableOf } from "@/lib/shared-tables/ops";
import { isEmptyValue, TYPE_LABEL } from "@/lib/shared-tables/columns";
import { deleteSharedTable, restoreSharedColumn, saveSharedPermissions, saveSharedReminder, updateSharedTableInfo } from "@/lib/actions/shared-tables";
import { AccessFields } from "@/components/shared-tables/AccessFields";
import { ColumnEditor } from "@/components/shared-tables/ColumnEditor";
import { ConfirmSubmit } from "@/components/costing/ConfirmSubmit";
import { Button, buttonClass, Card, CardHeader, Field, FormActions, Input, Note, PageHeader, Select, Textarea } from "@/components/ui";

export const metadata: Metadata = { title: "共有の表 · 表の設定" };

/** 表の設定 (担当者と管理者): 名前・説明・担当者 / 列と入力のきまり / 見られる人・編集できる人 / 期限のお知らせ / 削除した列 / 表の削除 */
export default async function SharedTableSettingsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser();
  const db = getDb();
  const t = tableOf(db, id);
  if (!t || !canViewSharedTable(user, t)) notFound();
  if (!canManageSharedTable(user, t)) redirect(`/tables/${id}`);
  const staff = db.users.filter((u) => u.active || u.id === t.ownerId).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const stores = db.stores.map((s) => ({ id: s.id, name: s.name }));
  const rows = liveRowsOf(db, t.id);
  const rowCounts = Object.fromEntries([...t.columns, ...(t.removedColumns ?? [])].map((c) => [c.id, rows.filter((r) => !isEmptyValue(r.cells[c.id])).length]));
  const storeCols = t.columns.filter((c) => c.type === "store");
  const dateCols = t.columns.filter((c) => c.type === "date");
  const userCols = t.columns.filter((c) => c.type === "user");
  const checkCols = t.columns.filter((c) => c.type === "check");
  const rem = t.reminder;

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <PageHeader title={`${t.name} · 表の設定`} icon={<Settings />} back={{ href: `/tables/${t.id}`, label: t.name }} />

      <Card>
        <CardHeader title="名前・説明・担当者" />
        <form action={updateSharedTableInfo} className="space-y-3">
          <input type="hidden" name="tableId" value={t.id} />
          <Field label="表の名前" required>
            <Input name="name" defaultValue={t.name} required maxLength={60} />
          </Field>
          <Field label="説明">
            <Textarea name="description" defaultValue={t.description ?? ""} rows={2} maxLength={500} />
          </Field>
          <Field label="表の担当者" hint="担当者と管理者が表の設定を変えられます">
            <Select name="ownerId" defaultValue={t.ownerId}>
              {staff.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>
          </Field>
          <FormActions>
            <Button type="submit">保存</Button>
          </FormActions>
        </form>
      </Card>

      <Card id="columns">
        <CardHeader title="列と入力のきまり" description="列の名前・並び・種類・必ず入れる・入れられる範囲・選択肢を決めます。入力のきまりに合わない値は保存のときに断ります。" />
        <ColumnEditor key={t.updatedAt} tableId={t.id} columns={t.columns} rowCounts={rowCounts} />
        {(t.removedColumns ?? []).length > 0 && (
          <div className="mt-4 border-t border-line pt-3">
            <p className="mb-2 text-xs font-medium text-ink-2">削除した列 (値は残っています)</p>
            <ul className="space-y-1.5">
              {t.removedColumns.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
                  <span>
                    {c.name} <span className="text-xs text-ink-3">({TYPE_LABEL[c.type]} · 値のある行 {rowCounts[c.id] ?? 0})</span>
                  </span>
                  <form action={restoreSharedColumn}>
                    <input type="hidden" name="tableId" value={t.id} />
                    <input type="hidden" name="colId" value={c.id} />
                    <Button size="sm" variant="secondary">
                      元に戻す
                    </Button>
                  </form>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <Card id="access">
        <CardHeader title="見られる人・編集できる人" />
        <form action={saveSharedPermissions} className="@container space-y-3">
          <input type="hidden" name="tableId" value={t.id} />
          <AccessFields stores={stores} viewLevel={t.viewLevel} viewStores={t.viewStores} editLevel={t.editLevel} editStores={t.editStores} />
          <div className="space-y-2 rounded-xl border border-line p-3">
            <Field label="行の店舗の列" hint="店舗の種類の列を選ぶと、行ごとの店舗になります">
              <Select name="storeCol" defaultValue={t.storeCol ?? ""}>
                <option value="">なし</option>
                {storeCols.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </Field>
            <label className="inline-flex items-center gap-1.5 text-sm">
              <input type="checkbox" name="ownStoreRows" value="1" defaultChecked={t.ownStoreRows} />
              自店舗の行だけ編集できる (本部・管理者・表の担当者は全部の行)
            </label>
            {storeCols.length === 0 && <p className="text-xs text-ink-3">店舗の種類の列がまだありません。上の「列と入力のきまり」で足してください。</p>}
          </div>
          <FormActions>
            <Button type="submit">保存</Button>
          </FormActions>
        </form>
      </Card>

      <Card id="reminder">
        <CardHeader title="期限のお知らせ" description="日付の列の日の前日と当日に、社員の列の人へ知らせます (ベルとスマートフォンの通知。1 つの行は 1 日に 1 回)。" />
        {dateCols.length === 0 || userCols.length === 0 ? (
          <Note>「日付」と「社員」の種類の列があると設定できます。</Note>
        ) : (
          <form action={saveSharedReminder} className="space-y-3">
            <input type="hidden" name="tableId" value={t.id} />
            <label className="inline-flex items-center gap-1.5 text-sm">
              <input type="checkbox" name="enabled" value="1" defaultChecked={rem?.enabled ?? false} />
              期限を知らせる
            </label>
            <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3">
              <Field label="期限の日付の列">
                <Select name="dateCol" defaultValue={rem?.dateCol ?? dateCols[0].id}>
                  {dateCols.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="知らせる人の列">
                <Select name="personCol" defaultValue={rem?.personCol ?? userCols[0].id}>
                  {userCols.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="済みの印の列" hint="チェックの入った行は知らせない">
                <Select name="doneCol" defaultValue={rem?.doneCol ?? ""}>
                  <option value="">なし</option>
                  {checkCols.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <label className="inline-flex items-center gap-1.5 text-sm">
              <input type="checkbox" name="dayBefore" value="1" defaultChecked={rem?.dayBefore ?? true} />
              前日にも知らせる
            </label>
            <FormActions>
              <Button type="submit">保存</Button>
            </FormActions>
          </form>
        )}
      </Card>

      <Card id="delete">
        <CardHeader title="表を削除" description={`行 (${rows.length} 行) は残り、管理者が元に戻せます。`} />
        <form action={deleteSharedTable}>
          <input type="hidden" name="tableId" value={t.id} />
          <ConfirmSubmit message={`表「${t.name}」を削除しますか？ 行は残り、管理者が元に戻せます。`} className={buttonClass("danger")}>
            この表を削除
          </ConfirmSubmit>
        </form>
      </Card>
    </div>
  );
}
