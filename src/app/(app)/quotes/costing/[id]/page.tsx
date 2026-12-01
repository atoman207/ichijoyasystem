import Link from "@/components/ui/Link";
import { notFound } from "next/navigation";
import { Calculator } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canUseCosting } from "@/lib/auth/permissions";
import { buildCaseMap, caseHref } from "@/lib/case-group";
import { canViewAttachment } from "@/lib/attachments";
import { actualMargin, costingConfig, sheetOf } from "@/lib/costing/store";
import { sheetView } from "@/lib/costing/view";
import { pct } from "@/lib/costing/calc";
import { unconfirmedSources } from "@/lib/costing/read";
import { deleteCosting, reflectCosting } from "@/lib/actions/costing";
import { Badge, Card, CardHeader, Note, PageHeader, StoreTag, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { CostingEditor, type CaseFile } from "@/components/costing/CostingEditor";
import { MakerDocsPanel } from "@/components/costing/MakerDocsPanel";
import { makerPanelData } from "@/lib/maker-docs/view";
import { kouteisFor, planOf } from "@/lib/costing/koutei-store";
import { mdOf } from "@/lib/costing/koutei";
import { createKoutei } from "@/lib/actions/koutei";
import { ConfirmSubmit } from "@/components/costing/ConfirmSubmit";

/**
 * 原価・粗利の計算 (リフォームの見積。お客様のご説明 2026-11-30「見積の作成方法」)
 * 協力業者様の見積 (原価) → 粗利率 → 項目への振り分け → 見積書に反映。原価・粗利は社内だけ
 */

export const dynamic = "force-dynamic";
// 協力業者様の見積書の AI の読み取り・チャットの調整
export const maxDuration = 60;

const yen = (v: number) => `¥${Math.round(v).toLocaleString("ja-JP")}`;

export default async function CostingPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireUser();
  const db = getDb();
  const sheet = sheetOf(db, id);
  if (!sheet) notFound();
  if (!canUseCosting(user, sheet.storeId)) {
    return (
      <div>
        <PageHeader title="原価・粗利の計算" back={{ href: "/quotes/costing", label: "原価・粗利の計算の一覧" }} />
        <Note tone="warn">この計算を見る権限がありません (担当店舗の社員・店長・本部・管理者)。</Note>
      </div>
    );
  }
  const view = sheetView(db, sheet);
  const cfg = costingConfig(db);
  // 案件・お客様に登録済みの資料 (PDF・写真): メール・LINE で届いて登録した協力業者様の見積書を選べる
  const map = buildCaseMap(db);
  const m = sheet.caseId ? map.members(sheet.caseId) : undefined;
  const parents = new Map<string, string>([[sheet.customerId, "お客様"]]);
  for (const i of m?.inquiries ?? []) parents.set(i.id, `問い合わせ ${i.number}`);
  for (const q of m?.quotes ?? []) parents.set(q.id, `見積 ${q.number}`);
  for (const o of m?.orders ?? []) parents.set(o.id, `受注 ${o.number}`);
  const caseFiles: CaseFile[] = db.attachments
    .filter((a) => parents.has(a.parentId) && (/\.pdf$/i.test(a.fileName) || a.contentType === "application/pdf" || a.kind === "photo") && canViewAttachment(user, db, a))
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
    .slice(0, 60)
    .map((a) => ({ id: a.id, name: a.caption || a.fileName, where: parents.get(a.parentId) ?? "" }));
  const actual = actualMargin(db, sheet);
  const lastQuoted = view.quoted.at(-1);
  const store = db.stores.find((s) => s.id === sheet.storeId);
  const kouteis = kouteisFor(db, { costingId: sheet.id });

  return (
    <div>
      <PageHeader
        back={sheet.caseId ? { href: caseHref(sheet.caseId), label: "案件の画面" } : { href: `/customers/${sheet.customerId}`, label: `${view.customerName} 様` }}
        eyebrow={<span className="inline-flex items-center gap-1"><Calculator className="h-3.5 w-3.5" aria-hidden />原価・粗利の計算 (社内だけ)</span>}
        title={view.title}
        badge={
          <span className="flex flex-wrap items-center gap-1.5">
            <StoreTag store={store} />
            <span className="text-sm text-ink-2">{view.customerName} 様</span>
            {view.quoteNumber ? <Badge tone="good">見積書 {view.quoteNumber} ({view.quoteStatus})</Badge> : <Badge tone="neutral">見積書はまだ</Badge>}
          </span>
        }
        actions={<Link href="/quotes/costing" className={buttonClass("ghost", "sm")}>一覧</Link>}
      />

      <CostingEditor initial={view} cfg={cfg} caseFiles={caseFiles} canEdit />

      {/* ④ 見積書に反映 */}
      <Card className="mt-4" id="reflect">
        <CardHeader title="見積書に反映" description="保存した内容の単価・数量で見積書を作ります (原価・粗利率は載りません)。作った見積書は今までの見積と同じように承認・PDF・受注にできます" />
        <form action={reflectCosting.bind(null, sheet.id)} className="space-y-2" data-testid="costing-reflect">
          <label className="block text-sm">
            <span className="text-ink-2">見積書の件名</span>
            <input name="title" defaultValue={view.title} maxLength={120} className="mt-1 w-full rounded-md border border-line bg-white px-2 py-1 text-sm" />
          </label>
          {view.quoteId && view.quoteEditable && (
            <fieldset className="space-y-1 text-sm">
              <label className="flex items-center gap-2"><input type="radio" name="mode" value="update" defaultChecked /> 見積書 {view.quoteNumber} を今の内容に直す (確定済みの見積は今までどおり変更の申請・承認)</label>
              <label className="flex items-center gap-2"><input type="radio" name="mode" value="create" /> 別の見積書として作る</label>
              <input name="reason" placeholder="変更の理由 (確定済みの見積で差額が大きいときに必要)" maxLength={200} className="w-full rounded-md border border-line bg-white px-2 py-1 text-sm" />
            </fieldset>
          )}
          {view.quoteId && !view.quoteEditable && <p className="text-xs text-ink-3">見積書 {view.quoteNumber} は今は直せない状態 (承認待ち・変更の申請中など) のため、反映すると別の見積書を作ります。</p>}
          {unconfirmedSources(view.state).length > 0 && (
            <p className="text-xs text-critical" data-testid="costing-reflect-unconfirmed">
              読み取った見積書のうち、まだ確かめていないものがあります ({unconfirmedSources(view.state).map((x) => x.vendor || "協力業者").join("・")})。上の「① 協力業者様の見積」で元の見積書と見比べ、「確かめました」を押してから反映してください。
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <PendingButton type="submit" name="intent" value="save" className={buttonClass("primary", "sm")}>見積書に反映 (下書き)</PendingButton>
            {!(view.quoteId && view.quoteEditable) && <PendingButton type="submit" name="intent" value="submit" className={buttonClass("secondary", "sm")}>見積書を作成して確定 (承認不要)</PendingButton>}
          </div>
        </form>
        {view.quoteId && (
          <p className="mt-2 text-sm">
            <Link href={`/print/proposal/${view.quoteId}`} className="text-accent hover:underline">提案資料を印刷 (見積書 + 工程表 + 商品資料)</Link>
          </p>
        )}
        {view.quoted.length > 0 && (
          <ul className="mt-3 divide-y divide-line text-xs" data-testid="costing-quoted">
            {view.quoted.map((x, i) => (
              <li key={i} className="flex flex-wrap gap-2 py-1">
                <span className="text-ink-3">{x.at.slice(0, 16).replace("T", " ")}</span>
                <Link href={`/quotes/${x.quoteId}`} className="text-accent hover:underline">{x.quoteNumber ?? "見積書"}</Link>
                <span>原価 {yen(x.cost)} → 見積 (税抜) {yen(x.totalEx)} · 計画の粗利率 {pct(x.margin)}</span>
                <span className="text-ink-3">{x.byName}</span>
                {x.reason && <span className="text-ink-2">理由: {x.reason}</span>}
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* 工程表 (見積の工事項目から) */}
      <Card className="mt-4" id="koutei">
        <CardHeader title="工程表" description="見積の工事項目 (解体 → 土間 → フェンス → カーポート など) から、作業の順番と日数の案を作り、休業日を避けて日程を組みます。お客様の「工事予定日・工程表」の書式で印刷・Excel にでき、受注のあとに確定すると予定表と近隣挨拶文の工期になります" />
        {kouteis.length > 0 && (
          <ul className="mb-2 divide-y divide-line text-sm" data-testid="costing-kouteis">
            {kouteis.map((k) => {
              const p = planOf(db, k);
              return (
                <li key={k.id} className="flex flex-wrap items-center gap-2 py-1">
                  <Link href={`/quotes/koutei/${k.id}`} className="text-accent hover:underline">{k.title}</Link>
                  <span className="text-xs text-ink-2">{p.start && p.end ? `${mdOf(p.start)} 〜 ${mdOf(p.end)} · 作業日 ${p.workdays} 日 · ${k.state.tasks.length} 工程` : "日程なし"}</span>
                  {k.confirmed ? <Badge tone="good">確定済み</Badge> : <Badge tone="neutral">案</Badge>}
                </li>
              );
            })}
          </ul>
        )}
        <form action={createKoutei}>
          <input type="hidden" name="costingId" value={sheet.id} />
          <PendingButton type="submit" className={buttonClass(kouteis.length ? "secondary" : "primary", "sm")}>{kouteis.length ? "工程表をもう 1 つ作る" : "工程表を作る (AI で案)"}</PendingButton>
          <span className="ml-2 text-xs text-ink-3">保存した計算の項目から作ります (10〜30 秒)。</span>
        </form>
      </Card>

      <div className="mt-4">
        <MakerDocsPanel costingId={sheet.id} initial={makerPanelData(db, sheet)} canEdit />
      </div>

      {/* 計画と実際の粗利 */}
      <Card className="mt-4" id="actual">
        <CardHeader title="計画の粗利率と実際の粗利" description="受注にひも付けた仕入 (協力業者様の請求) から、実際の粗利を出します。工事の種類ごとの傾向は一覧の画面で見られます" />
        {actual.status === "none" && <p className="text-sm text-ink-3">見積書が受注になると、ここに実際の粗利が出ます。</p>}
        {actual.status === "waiting" && (
          <p className="text-sm text-ink-2">
            受注 <Link href={`/orders/${actual.orderId}`} className="text-accent hover:underline">{actual.orderNumber}</Link> (売上 税抜 {yen(actual.sales ?? 0)})。協力業者様の請求を仕入として登録し、受注にひも付けると実際の粗利が出ます。
          </p>
        )}
        {actual.status === "ok" && (
          <p className="text-sm text-ink" data-testid="costing-actual">
            受注 <Link href={`/orders/${actual.orderId}`} className="text-accent hover:underline">{actual.orderNumber}</Link>: 売上 (税抜) {yen(actual.sales ?? 0)} − 仕入 (税抜) {yen(actual.cost ?? 0)} = 粗利 {yen((actual.sales ?? 0) - (actual.cost ?? 0))} · 実際の粗利率 <b>{pct(actual.margin)}</b>
            {lastQuoted ? ` (計画 ${pct(lastQuoted.margin)})` : ""}
            {!actual.done ? " · 施工完了の前のため途中の値です" : ""}
          </p>
        )}
      </Card>

      <form action={deleteCosting.bind(null, sheet.id)} className="mt-6 text-right">
        <ConfirmSubmit message="この原価・粗利の計算を削除しますか？ (見積書は消えません)" className="text-xs text-critical hover:underline">この計算を削除する (見積書は残ります)</ConfirmSubmit>
      </form>
    </div>
  );
}
