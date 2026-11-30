import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageCostingSettings, canUseCosting } from "@/lib/auth/permissions";
import { actualMargin, categoryTrends, costingConfig, sheetsOf } from "@/lib/costing/store";
import { computeCosting, pct, WEIGHT_LABEL } from "@/lib/costing/calc";
import { saveCostingConfig } from "@/lib/actions/costing";
import { saveKouteiPresets } from "@/lib/actions/koutei";
import { kouteiPresets, kouteisOf } from "@/lib/costing/koutei-store";
import { InboxTab, visibleInbox } from "./tab-inbox";
import { KouteiTab } from "./tab-koutei";
import { MakerTermsSettings } from "./settings-makers";
import { Card, CardHeader, Flash, LinkTabs, Note, PageHeader, StoreTag, Table, Td, Th, Tr, EmptyRow, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";

export const dynamic = "force-dynamic";
// 届いた見積書の読み取り (AI)
export const maxDuration = 60;

const yen = (v: number) => `¥${Math.round(v).toLocaleString("ja-JP")}`;
const fieldClass = "mt-1 w-full rounded-md border border-line bg-white px-2 py-1 text-sm";

/** 原価・粗利の計算の一覧・工事の種類ごとの傾向・設定 (お客様のご説明 2026-11-30「見積の作成方法」) */
export default async function CostingListPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const cfg = costingConfig(db);
  const tab = sp.tab === "trend" || sp.tab === "settings" || sp.tab === "inbox" || sp.tab === "koutei" ? sp.tab : "list";
  const sheets = sheetsOf(db).filter((s) => canUseCosting(user, s.storeId));
  const customers = new Map(db.customers.map((c) => [c.id, c.name]));
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const canSettings = canManageCostingSettings(user);
  const inboxNew = visibleInbox(db, user).filter((i) => i.status === "new").length;
  const kouteiCount = kouteisOf(db).filter((k) => canUseCosting(user, k.storeId)).length;
  const tabs = [
    { href: "/quotes/costing", label: `一覧 (${sheets.length})` },
    { href: "/quotes/costing?tab=inbox", label: `届いた見積書${inboxNew ? ` (未対応 ${inboxNew})` : ""}` },
    { href: "/quotes/costing?tab=koutei", label: `工程表 (${kouteiCount})` },
    { href: "/quotes/costing?tab=trend", label: "工事の種類ごとの傾向" },
    { href: "/quotes/costing?tab=settings", label: "設定" },
  ];
  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="原価・粗利の計算 (リフォームの見積)"
        back={{ href: "/quotes", label: "見積の一覧" }}
        description="協力業者様の見積 (原価) から、粗利率で見積総額を決め、項目ごとに濃淡をつけて振り分けた計算の一覧です。原価・粗利は社内だけ。新しい計算は案件の画面の「協力業者の見積から作成 (原価・粗利)」か、「届いた見積書」から。工程表・商品資料も計算の画面から"
      />
      <LinkTabs items={tabs} current={tab === "list" ? "/quotes/costing" : `/quotes/costing?tab=${tab}`} />
      {tab === "list" && (
        <Card padded={false}>
          <Table minWidth="min-w-[960px]">
            <thead>
              <tr>
                <Th>更新</Th>
                <Th>お客様・件名</Th>
                <Th>店舗</Th>
                <Th align="right">原価 (税抜)</Th>
                <Th align="right">見積 (税抜)</Th>
                <Th align="right">粗利率</Th>
                <Th>理由のメモ</Th>
                <Th>見積書</Th>
                <Th align="right">実際の粗利率</Th>
              </tr>
            </thead>
            <tbody>
              {sheets.length === 0 && <EmptyRow colSpan={9}>まだ計算はありません。案件の画面の「協力業者の見積から作成 (原価・粗利)」から始めます。</EmptyRow>}
              {sheets.map((s) => {
                const r = computeCosting(s.state, cfg);
                const q = s.quoteId ? db.quotes.find((x) => x.id === s.quoteId) : undefined;
                const a = actualMargin(db, s);
                return (
                  <Tr key={s.id}>
                    <Td className="whitespace-nowrap text-xs text-ink-3">{s.updatedAt.slice(0, 10)}<br />{users.get(s.updatedBy) ?? ""}</Td>
                    <Td>
                      <Link href={`/quotes/costing/${s.id}`} className="font-medium text-accent hover:underline">{s.title}</Link>
                      <div className="text-xs text-ink-2">{customers.get(s.customerId) ?? ""} 様</div>
                    </Td>
                    <Td><StoreTag store={db.stores.find((x) => x.id === s.storeId)} short /></Td>
                    <Td align="right" className="tnum">{yen(r.cost)}</Td>
                    <Td align="right" className="tnum">{yen(r.totalEx)}</Td>
                    <Td align="right" className="tnum">{pct(r.margin)}</Td>
                    <Td className="max-w-[16rem] truncate text-xs text-ink-2" >{s.state.reason ?? ""}</Td>
                    <Td className="text-xs">{q ? <Link href={`/quotes/${q.id}`} className="text-accent hover:underline">{q.number}</Link> : "―"}</Td>
                    <Td align="right" className="tnum text-xs">{a.status === "ok" ? pct(a.margin) : a.status === "waiting" ? "仕入の登録待ち" : "―"}</Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
        </Card>
      )}
      {tab === "inbox" && <InboxTab db={db} user={user} status={sp.status ?? ""} />}
      {tab === "koutei" && <KouteiTab db={db} user={user} />}
      {tab === "trend" && <Trend sheets={sheets} />}
      {tab === "settings" && (
        <Card>
          <CardHeader title="計算の設定" description="粗利率のボタン・振り分けの重み・区分 (品名の言葉で自動で選ぶ)・単価のそろえ方。見積の作り方が変わったら、ここで変えられます (店長・本部・管理者)" />
          {!canSettings && <Note tone="neutral">設定を変えられるのは店長・本部・管理者です。今の設定を表示しています。</Note>}
          <form action={saveCostingConfig} className="space-y-4">
            <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-3">
              <label className="text-sm">粗利率のボタン (％。カンマ区切り)<input name="marginOptions" defaultValue={cfg.marginOptions.join(", ")} className={fieldClass} disabled={!canSettings} /></label>
              <label className="text-sm">新しい計算の粗利率 (％)<input name="defaultMargin" defaultValue={cfg.defaultMargin} className={fieldClass} disabled={!canSettings} /></label>
              <label className="text-sm">お客様向けの単価<select name="taxMode" defaultValue={cfg.taxMode} className={fieldClass} disabled={!canSettings}><option value="included">内税 (税込)</option><option value="excluded">外税 (税抜)</option></select></label>
            </div>
            <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-3">
              <label className="text-sm">重み: 利益を厚めに<input name="wThick" defaultValue={cfg.weights.thick} className={fieldClass} disabled={!canSettings} /></label>
              <label className="text-sm">重み: 標準<input name="wNormal" defaultValue={cfg.weights.normal} className={fieldClass} disabled={!canSettings} /></label>
              <label className="text-sm">重み: 利益を薄めに<input name="wThin" defaultValue={cfg.weights.thin} className={fieldClass} disabled={!canSettings} /></label>
            </div>
            <p className="text-xs text-ink-3">厚め・標準・薄めの項目は「原価 × (1 + k × 重み)」で、k を見積総額に合うように決めます。例: 薄め 0.85・厚め 1.2 で、薄めの項目が原価の 1.4 倍のとき厚めの項目は約 1.57 倍。</p>
            <label className="block text-sm">
              区分 (1 行 1 区分: key | 名前 | 厚め・標準・薄め・原価 | 品名の言葉 (、区切り)。上の行から当てはめます)
              <textarea name="categories" rows={8} className={`${fieldClass} font-mono text-xs`} disabled={!canSettings} defaultValue={cfg.categories.map((c) => `${c.key} | ${c.label} | ${c.weight === "thick" ? "厚め" : c.weight === "thin" ? "薄め" : c.weight === "cost" ? "原価" : "標準"} | ${c.words.join("、")}`).join("\n")} />
            </label>
            <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-[12rem_minmax(0,1fr)]">
              <label className="text-sm">単価のそろえ方<select name="direction" defaultValue={cfg.rounding.direction} className={fieldClass} disabled={!canSettings}><option value="up">切り上げ</option><option value="nearest">四捨五入</option><option value="down">切り捨て</option></select></label>
              <label className="text-sm">
                単価 (税抜) の単位 (1 行 1 つ: 「1000 未満: 10」= 1,000 円未満は 10 円単位。最後の行は単位だけ)
                <textarea name="steps" rows={5} className={`${fieldClass} font-mono text-xs`} disabled={!canSettings} defaultValue={cfg.rounding.steps.map((s) => (s.below ? `${s.below} 未満: ${s.step}` : `${s.step}`)).join("\n")} />
              </label>
            </div>
            <p className="text-xs text-ink-3">今の濃淡の名前: {Object.values(WEIGHT_LABEL).join("・")}</p>
            {canSettings && <PendingButton type="submit" className={buttonClass("primary", "sm")}>設定を保存</PendingButton>}
          </form>
        </Card>
      )}
      {tab === "settings" && (
        <Card className="mt-4" id="koutei-presets">
          <CardHeader title="工程表の目安 (区分ごと)" description="AI が使えないときの工程の案と、AI への参考にします。1 行 1 区分: 区分の key | 見出し | 並び (小さいほど先) | 日数 | 同時 (前の工程と同じ日に始めるなら「同時」) | 養生 (言葉/言葉:日数。例 土間/コンクリ:3)" />
          <form action={saveKouteiPresets} className="space-y-2">
            <textarea name="presets" rows={7} className={`${fieldClass} font-mono text-xs`} disabled={!canSettings} defaultValue={kouteiPresets(db).map((p) => `${p.category} | ${p.group} | ${p.order} | ${p.days} | ${p.parallel ? "同時" : ""} | ${p.cure ? `${p.cure.words.join("/")}:${p.cure.days}` : ""}`).join("\n")} />
            <p className="text-xs text-ink-3">区分の key は上の「区分」の key (demolition・earth・product・interior・equipment・other など) と同じにします。</p>
            {canSettings && <PendingButton type="submit" className={buttonClass("primary", "sm")}>工程表の目安を保存</PendingButton>}
          </form>
        </Card>
      )}
      {tab === "settings" && <MakerTermsSettings db={db} canEdit={canSettings} />}
    </div>
  );

  function Trend({ sheets: list }: { sheets: typeof sheets }) {
    const rows = categoryTrends(list, cfg);
    const done = list.map((s) => ({ s, a: actualMargin(db, s) })).filter((x) => x.a.status === "ok");
    return (
      <div className="space-y-4">
        <Card padded={false}>
          <div className="p-4 pb-0"><CardHeader title="区分ごとの見積 (見積書に反映した計算)" description="これまでに見積書に反映した計算の、区分ごとの原価・見積・粗利率。今後の基準づくりの参考に" /></div>
          <Table minWidth="min-w-[640px]">
            <thead><tr><Th>区分</Th><Th align="right">計算の数</Th><Th align="right">原価 (税抜)</Th><Th align="right">見積 (税抜)</Th><Th align="right">粗利率</Th></tr></thead>
            <tbody>
              {rows.length === 0 && <EmptyRow colSpan={5}>見積書に反映した計算がまだありません。</EmptyRow>}
              {rows.map((r) => (
                <Tr key={r.key}><Td>{r.label}</Td><Td align="right">{r.sheets}</Td><Td align="right" className="tnum">{yen(r.cost)}</Td><Td align="right" className="tnum">{yen(r.price)}</Td><Td align="right" className="tnum">{pct(r.margin)}</Td></Tr>
              ))}
            </tbody>
          </Table>
        </Card>
        <Card padded={false}>
          <div className="p-4 pb-0"><CardHeader title="計画の粗利率と実際の粗利率" description="受注にひも付けた仕入 (協力業者様の請求) がある計算だけ" /></div>
          <Table minWidth="min-w-[640px]">
            <thead><tr><Th>件名</Th><Th>受注</Th><Th align="right">計画</Th><Th align="right">実際</Th><Th>理由のメモ</Th></tr></thead>
            <tbody>
              {done.length === 0 && <EmptyRow colSpan={5}>まだありません。</EmptyRow>}
              {done.map(({ s, a }) => (
                <Tr key={s.id}>
                  <Td><Link href={`/quotes/costing/${s.id}`} className="text-accent hover:underline">{s.title}</Link></Td>
                  <Td>{a.orderNumber}{a.done ? "" : " (施工中)"}</Td>
                  <Td align="right" className="tnum">{pct(s.quoted?.at(-1)?.margin)}</Td>
                  <Td align="right" className="tnum">{pct(a.margin)}</Td>
                  <Td className="text-xs text-ink-2">{s.state.reason ?? ""}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      </div>
    );
  }
}
