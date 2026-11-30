import { CalendarRange } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { buildCaseMap, caseHref } from "@/lib/case-group";
import { createKoutei } from "@/lib/actions/koutei";
import { kouteiSourceItems } from "@/lib/costing/koutei-store";
import { sheetsForQuote } from "@/lib/costing/store";
import { Card, CardHeader, Note, PageHeader, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";

export const dynamic = "force-dynamic";
// 工程の案 (AI)
export const maxDuration = 60;

/** 工程表を作る (案件・見積から。原価・粗利の計算からは計算の画面のボタン) */
export default async function KouteiNewPage({ searchParams }: { searchParams: Promise<{ caseId?: string; quoteId?: string; costingId?: string }> }) {
  const sp = await searchParams;
  await requireUser();
  const db = getDb();
  const map = buildCaseMap(db);
  const caseId = map.caseOf(sp.quoteId || sp.caseId);
  const m = caseId ? map.members(caseId) : undefined;
  const quote = sp.quoteId ? db.quotes.find((q) => q.id === sp.quoteId) : m?.quotes.filter((q) => !q.deleted).at(-1);
  const costing = sp.costingId ? undefined : quote ? sheetsForQuote(db, quote.id)[0] : undefined;
  const items = kouteiSourceItems(db, { costingId: sp.costingId || costing?.id, quoteId: quote?.id });
  const customer = db.customers.find((c) => c.id === (quote?.customerId ?? m?.inquiries.at(-1)?.customerId));
  return (
    <div>
      <PageHeader title="工程表を作る" eyebrow={<span className="inline-flex items-center gap-1"><CalendarRange className="h-3.5 w-3.5" aria-hidden />工程表</span>} back={caseId ? { href: caseHref(caseId), label: "案件の画面" } : { href: "/quotes/costing?tab=koutei", label: "工程表の一覧" }} />
      <Card>
        <CardHeader title={`${customer?.name ?? ""} 様 ${quote ? `· 見積 ${quote.number} ${quote.title}` : ""}`} description="見積の工事項目から、作業の順番と日数の案を AI で作ります (AI が使えないときは区分ごとの目安)。着工日は受注の施工予定 (なければ 2 週間後) にし、休業日を避けて日程を組みます。作ったあとで日数・順番・着工日を直せます" />
        {!items.length && <Note tone="warn">見積の項目がありません。空の工程表を作り、工程を手で足します。</Note>}
        {items.length > 0 && <p className="mb-2 text-sm text-ink-2">見積の項目 ({items.length} 件): {items.slice(0, 12).map((i) => i.name).join("・")}{items.length > 12 ? " ほか" : ""}</p>}
        <form action={createKoutei}>
          {sp.costingId || costing ? <input type="hidden" name="costingId" value={sp.costingId || costing!.id} /> : null}
          {quote && <input type="hidden" name="quoteId" value={quote.id} />}
          {caseId && <input type="hidden" name="caseId" value={caseId} />}
          <PendingButton type="submit" className={buttonClass("primary", "sm")}>工程表の案を作る</PendingButton>
          <span className="ml-2 text-xs text-ink-3">10〜30 秒ほどかかります。</span>
        </form>
      </Card>
    </div>
  );
}
