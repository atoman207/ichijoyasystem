import Link from "@/components/ui/Link";
import { notFound } from "next/navigation";
import { CalendarRange } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canUseCosting } from "@/lib/auth/permissions";
import { caseHref } from "@/lib/case-group";
import { documentSettings } from "@/lib/doc-settings";
import { toDateKey } from "@/lib/format";
import { kouteiOf } from "@/lib/costing/koutei-store";
import { kouteiView } from "@/lib/costing/koutei-view";
import { mdOf } from "@/lib/costing/koutei";
import { confirmKoutei, deleteKoutei } from "@/lib/actions/koutei";
import { Badge, Card, CardHeader, Note, PageHeader, StoreTag, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { KouteiEditor } from "@/components/costing/KouteiEditor";
import { ConfirmSubmit } from "@/components/costing/ConfirmSubmit";

/**
 * 工程表 (オプション機能「AI によるリフォーム見積の作成」(7)。お客様の「工事予定日・工程表」の書式)
 * 見積の工事項目 → 工程の案 (AI・区分の目安) → 日数・順番を直す → 印刷・Excel (見積書と一緒にお出しする) → 受注のあとに確定 → 予定表・近隣挨拶文
 */

export const dynamic = "force-dynamic";
// 工程の案 (AI)
export const maxDuration = 60;

export default async function KouteiPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser();
  const db = getDb();
  const sheet = kouteiOf(db, id);
  if (!sheet) notFound();
  if (!canUseCosting(user, sheet.storeId)) {
    return (
      <div>
        <PageHeader title="工程表" back={{ href: "/quotes/costing?tab=koutei", label: "工程表の一覧" }} />
        <Note tone="warn">この工程表を見る権限がありません (担当店舗の社員・店長・本部・管理者)。</Note>
      </div>
    );
  }
  const view = kouteiView(db, sheet, toDateKey(new Date()));
  const ds = documentSettings(db);
  const store = db.stores.find((s) => s.id === sheet.storeId);
  const back = sheet.costingId ? { href: `/quotes/costing/${sheet.costingId}`, label: "原価・粗利の計算" } : sheet.quoteId ? { href: `/quotes/${sheet.quoteId}`, label: "見積" } : sheet.caseId ? { href: caseHref(sheet.caseId), label: "案件の画面" } : { href: "/quotes/costing?tab=koutei", label: "工程表の一覧" };
  const confirmedOrder = view.confirmed?.orderId;

  return (
    <div>
      <PageHeader
        back={back}
        eyebrow={<span className="inline-flex items-center gap-1"><CalendarRange className="h-3.5 w-3.5" aria-hidden />工程表</span>}
        title={view.title}
        badge={
          <span className="flex flex-wrap items-center gap-1.5">
            <StoreTag store={store} />
            <span className="text-sm text-ink-2">{view.customerName} 様</span>
            {view.quoteNumber && <Badge tone="neutral">見積 {view.quoteNumber}</Badge>}
            {view.confirmed ? <Badge tone="good">確定済み (受注 {view.confirmed.orderNumber}・予定 {view.events} 件)</Badge> : <Badge tone="neutral">案</Badge>}
            {view.via === "ai" && <Badge tone="accent">AI の案</Badge>}
          </span>
        }
        actions={
          <div className="flex flex-wrap gap-2">
            {sheet.caseId && <Link href={caseHref(sheet.caseId)} className={buttonClass("ghost", "sm")}>案件の画面</Link>}
            <Link href="/quotes/costing?tab=koutei" className={buttonClass("ghost", "sm")}>一覧</Link>
          </div>
        }
      />

      <KouteiEditor initial={view} company={ds.companyName.replace(/^株式会社\s*/, "株式会社　")} canEdit />

      <Card className="mt-4" id="outputs">
        <CardHeader title="出力 (見積書と一緒にお出しする)" description="保存した内容で出します。原価・粗利は載りません" />
        <div className="flex flex-wrap gap-2">
          <Link href={`/print/koutei/${sheet.id}`} className={buttonClass("primary", "sm")} data-testid="koutei-print">工程表を印刷 (A4 横)</Link>
          <a href={`/api/koutei/${sheet.id}/xlsx`} className={buttonClass("secondary", "sm")} data-testid="koutei-xlsx">Excel (工程表の書式)</a>
          {view.quoteId && <Link href={`/print/proposal/${view.quoteId}?koutei=${sheet.id}`} className={buttonClass("secondary", "sm")}>見積書と工程表をまとめて印刷</Link>}
          {confirmedOrder && <Link href={`/print/greeting/${confirmedOrder}?returnTo=${encodeURIComponent(`/quotes/koutei/${sheet.id}`)}`} className={buttonClass("secondary", "sm")}>近隣挨拶文を作る</Link>}
        </div>
      </Card>

      <Card className="mt-4" id="confirm">
        <CardHeader title="確定して予定表に登録" description="受注のあとに、工程ごとの作業日を予定表の「施工 (リフォーム)」の予定にします。休業日で区切った日ごとのまとまりで登録します。近隣挨拶文の工事予定日・内容にもなります。直してから押し直すと、登録した予定を書き換えます (今日より前の予定は残します)" />
        {view.orders.length === 0 ? (
          <p className="text-sm text-ink-3">この案件にまだ受注がありません。見積を受注にしてから確定してください。</p>
        ) : (
          <form action={confirmKoutei.bind(null, sheet.id)} className="space-y-2" data-testid="koutei-confirm">
            <label className="block text-sm">
              <span className="text-ink-2">受注</span>
              <select name="orderId" defaultValue={confirmedOrder ?? view.orders[0]?.id} className="mt-1 w-full max-w-md rounded-md border border-line bg-white px-2 py-1 text-sm">
                {view.orders.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.number} {o.title} ({o.status})
                  </option>
                ))}
              </select>
            </label>
            {view.others.length > 0 && (
              <Note tone="warn">
                この受注には、ほかにも工事の予定があります: {view.others.map((e) => `${mdOf(e.date)}${e.endDate ? `〜${mdOf(e.endDate)}` : ""} ${e.work || e.title}`).join(" / ")}。工程表の予定と重なるときは、予定表でどちらかを消してください (近隣挨拶文には両方が載ります)。
              </Note>
            )}
            <PendingButton type="submit" className={buttonClass("primary", "sm")}>{view.confirmed ? "予定表の予定を今の工程表に合わせる" : "確定して予定表に登録"}</PendingButton>
            {view.confirmed && (
              <p className="text-xs text-ink-3">
                前回の確定: {view.confirmed.at.slice(0, 16).replace("T", " ")} {view.confirmed.byName} (受注 {view.confirmed.orderNumber}・{view.confirmed.start ? mdOf(view.confirmed.start) : ""}〜{view.confirmed.end ? mdOf(view.confirmed.end) : ""})
              </p>
            )}
          </form>
        )}
      </Card>

      <form action={deleteKoutei.bind(null, sheet.id)} className="mt-6 text-right">
        <ConfirmSubmit message="この工程表を削除しますか？ (予定表に登録した予定はそのまま残ります)" className="text-xs text-critical hover:underline">この工程表を削除する</ConfirmSubmit>
      </form>
    </div>
  );
}
