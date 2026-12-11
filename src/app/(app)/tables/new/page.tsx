import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Table2 } from "lucide-react";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canCreateSharedTable } from "@/lib/auth/permissions";
import { createSharedTable } from "@/lib/actions/shared-tables";
import { AccessFields } from "@/components/shared-tables/AccessFields";
import { Button, Card, Field, FormActions, Input, LinkButton, Note, PageHeader, Select, Textarea } from "@/components/ui";

export const metadata: Metadata = { title: "共有の表 · 表を作る" };

/** 共有の表を作る (名前・説明・担当者・はじめの列・見られる人・編集できる人)。列の種類と入力のきまりは作ったあとの表の設定で */
export default async function NewSharedTablePage() {
  const user = await requireUser();
  if (!canCreateSharedTable(user)) redirect("/tables");
  const db = getDb();
  const staff = db.users.filter((u) => u.active).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const stores = db.stores.map((s) => ({ id: s.id, name: s.name }));

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <PageHeader title="表を作る" icon={<Table2 />} back={{ href: "/tables", label: "共有の表" }} description="今お使いの Excel・CSV・Google スプレッドシートがあれば、取り込んで作ると列の種類と行をそのまま入れられます。" />
      <Note tone="accent">
        Excel・CSV から作るときは{" "}
        <Link href="/tables/import" className="underline">
          Excel・CSV・Google スプレッドシートから作る
        </Link>{" "}
        へ。
      </Note>
      <Card>
        <form action={createSharedTable} className="@container space-y-4">
          <Field label="表の名前" required>
            <Input name="name" required maxLength={60} placeholder="例: 車両のオイル交換予定" />
          </Field>
          <Field label="説明" hint="何の表か・だれが入れるか (一覧と表の上に出ます)">
            <Textarea name="description" rows={2} maxLength={500} />
          </Field>
          <Field label="表の担当者" hint="担当者と管理者が列・見られる人・期限のお知らせなどを決めます">
            <Select name="ownerId" defaultValue={user.id}>
              {staff.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="はじめの列" hint="1 行に 1 つの列の名前。種類 (日付・数値・選択肢・社員など) は作ったあとの表の設定で選べます">
            <Textarea name="columns" rows={5} placeholder={"車番\n車種\n使用者\n車検満了日"} />
          </Field>
          <AccessFields stores={stores} viewLevel="all" viewStores={[]} editLevel="all" editStores={[]} />
          <FormActions>
            <LinkButton href="/tables" variant="secondary">
              やめる
            </LinkButton>
            <Button type="submit">表を作る</Button>
          </FormActions>
        </form>
      </Card>
    </div>
  );
}
