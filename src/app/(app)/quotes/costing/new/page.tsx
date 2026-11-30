import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { buildCaseMap } from "@/lib/case-group";
import { canUseCosting } from "@/lib/auth/permissions";
import { createCosting } from "@/lib/actions/costing";
import { Card, CardHeader, Flash, Note, PageHeader, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";

export const dynamic = "force-dynamic";

/** 原価・粗利の計算を始める (案件の画面・お客様の画面・見積の作成の画面から。案件・お客様を引き継ぐ) */
export default async function NewCostingPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const map = buildCaseMap(db);
  const caseId = sp.caseId ? map.caseOf(sp.caseId) : undefined;
  const m = caseId ? map.members(caseId) : undefined;
  const customerId = sp.customerId || [...(m?.orders ?? []), ...(m?.quotes ?? []), ...(m?.inquiries ?? [])].find((r) => r.customerId)?.customerId;
  const customer = customerId ? db.customers.find((c) => c.id === customerId) : undefined;
  const storeId = (m ? (m.orders.at(-1) ?? m.quotes.at(-1) ?? m.inquiries.at(-1))?.storeId : undefined) ?? customer?.storeId;
  const title = m?.quotes.at(-1)?.title || m?.inquiries.at(-1)?.summary || "";
  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="協力業者様の見積から見積書を作る (原価・粗利)" back={{ href: "/quotes/costing", label: "原価・粗利の計算の一覧" }} description="協力業者様の見積書 (原価) を読み取り、粗利率から見積総額を決めて、項目ごとに濃淡をつけて振り分け、お客様向けの見積書にします" />
      {!customer ? (
        <Note tone="warn">
          お客様が決まっていません。<Link href="/cases" className="text-accent underline">案件の画面</Link>か<Link href="/customers" className="text-accent underline">お客様の画面</Link>の「協力業者の見積から作成 (原価・粗利)」から開いてください。
        </Note>
      ) : !storeId || !canUseCosting(user, storeId) ? (
        <Note tone="warn">この店舗の計算を作る権限がありません (担当店舗の社員・店長・本部・管理者)。</Note>
      ) : (
        <Card>
          <CardHeader title={`${customer.name} 様${caseId ? " の案件" : ""}`} description={caseId ? "この案件の原価・粗利の計算を作ります。反映した見積書はこの案件の見積になります" : "新しい案件として見積書を作ります"} />
          <form action={createCosting} className="space-y-3">
            <input type="hidden" name="customerId" value={customer.id} />
            {caseId && <input type="hidden" name="caseId" value={caseId} />}
            <label className="block text-sm">
              <span className="text-ink-2">件名 (あとで変えられます)</span>
              <input name="title" defaultValue={title} maxLength={120} placeholder="例: 外構工事 (駐車場・フェンス・カーポート)" className="mt-1 w-full rounded-md border border-line bg-white px-2 py-1 text-sm" />
            </label>
            <PendingButton type="submit" className={buttonClass("primary", "md")}>計算を始める</PendingButton>
          </form>
        </Card>
      )}
    </div>
  );
}
