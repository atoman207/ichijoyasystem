import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageCashAccounts } from "@/lib/auth/permissions";
import { cashAccountsOf } from "@/lib/cash-accounts";
import { CashAccountEditor } from "@/components/finance/CashAccountEditor";
import { Card, Flash, Note, PageHeader } from "@/components/ui";
import { isSitePath } from "@/lib/site-path";

/**
 * 現金出納帳の勘定科目・摘要の登録 (お客様のご要望 2026-12-01「■2」)。
 * 全店舗で共通のマスター。店長・本部スタッフ・管理者が変更でき、ほかの社員は一覧を見るだけ
 */
export default async function CashAccountsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const master = cashAccountsOf(db.settings);
  const canEdit = canManageCashAccounts(user);
  const back = isSitePath(sp.returnTo) && sp.returnTo.startsWith("/cashbook") ? sp.returnTo : "/cashbook";
  const self = `/cashbook/accounts?returnTo=${encodeURIComponent(back)}`;
  // 科目ごとの記帳の件数 (全店舗。削除するときの確認に出す)
  const usage: Record<string, number> = {};
  for (const c of db.cashEntries) usage[`${c.direction}:${c.account}`] = (usage[`${c.direction}:${c.account}`] ?? 0) + 1;
  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="勘定科目・摘要の登録"
        description="現金出納帳で記帳するときの勘定科目と、科目ごとの摘要の候補です。記帳の画面で科目を選ぶと、その科目の摘要が候補のボタンで出ます (押すと摘要に入ります)。全店舗で共通です"
        back={{ href: back, label: "現金出納帳に戻る" }}
      />
      <Note tone="neutral">
        {canEdit
          ? "既定の科目は、自動の記帳と会計データの仕訳に使うため名前を変えられません (使わない科目は「記帳で選べる」を外します)。追加した科目は名前の変更・削除ができます。名前を変えても、記帳済みの行の科目は変わりません。"
          : "勘定科目・摘要の登録・変更は、店長・本部スタッフ・管理者が行います。"}
      </Note>
      <Card className="mt-4">
        <CashAccountEditor initial={{ in: master.in, out: master.out }} usage={usage} canEdit={canEdit} returnTo={self} />
      </Card>
    </div>
  );
}
