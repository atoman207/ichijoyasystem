import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Upload } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canCreateSharedTable, canManageSharedTable } from "@/lib/auth/permissions";
import { jstYear, tableOf } from "@/lib/shared-tables/ops";
import { sharedTablesReady } from "@/lib/shared-tables/tables";
import { Importer } from "@/components/shared-tables/Importer";
import { Note, PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "共有の表 · 取込" };
export const maxDuration = 60;

/**
 * Excel・CSV・Google スプレッドシートから共有の表を作る / 既存の表に行を足す (?table=<表の ID>)
 * 見出しの行・結合したセル・空の行・「〃」・和暦の日付・全角の数字を読み、取り込める行と読めなかった値を確かめてから取り込む
 */
export default async function SharedTableImportPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const t = sp.table ? tableOf(db, sp.table) : undefined;
  if (sp.table && (!t || t.deletedAt || !canManageSharedTable(user, t))) redirect(sp.table ? `/tables/${sp.table}` : "/tables");
  if (!t && !canCreateSharedTable(user)) redirect("/tables");

  return (
    <div className="space-y-4">
      <PageHeader
        title={t ? `${t.name} · 取り込む` : "Excel・CSV・Google スプレッドシートから作る"}
        icon={<Upload />}
        back={t ? { href: `/tables/${t.id}`, label: t.name } : { href: "/tables", label: "共有の表" }}
        description={t ? "ファイルの行を、この表の終わりに足します。列は名前で合わせ、合わない列は足すか取り込まないかを選べます。" : "今お使いの表を読み、列の種類 (日付・数値・金額・選択肢・社員・店舗など) を推定して新しい表を作ります。元のファイルは控えとして残ります。"}
      />
      {!sharedTablesReady() && <Note tone="warn">共有の表のテーブルがまだデータベースにありません。取り込めません。</Note>}
      <Note>
        結合したセル・2 段の見出し・空の行・「〃」「同上」・「R8.12.10」のような和暦・全角の数字も読みます。合計の行と、※ で始まる注記の行は取り込みません。取り込んだあとも、表の「変更の記録」→「取込の記録」から取り消せます。
      </Note>
      <Importer table={t ? { id: t.id, name: t.name, columns: t.columns } : undefined} baseYear={jstYear()} />
    </div>
  );
}
