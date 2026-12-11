import Link from "next/link";
import { FileSpreadsheet, Printer } from "lucide-react";
import type { Database, User } from "@/lib/db/types";
import { canEditPromoPlanStore, canManagePromoPlan, canReadStoreRecords } from "@/lib/auth/permissions";
import { areaDrill, reactionReport, type ReactionForecastCell } from "@/lib/promo-plan/reaction";
import { readAreas } from "@/lib/promo-plan/model";
import type { PromoPlanScope } from "@/lib/promo-plan/view";
import { addTownToArea, saveForecastRates } from "@/lib/actions/promo-plan";
import { Badge, Button, Card, CardHeader, Note } from "@/components/ui";
import { PlanScopeForm, ToolLink, rate } from "./plan-parts";

const n = (v: number | undefined) => (v === undefined ? "" : Math.round(v).toLocaleString("ja-JP"));
const d1 = (v: number | undefined) => (v === undefined ? "" : (Math.round(v * 10) / 10).toLocaleString("ja-JP"));
const SRC: Record<NonNullable<ReactionForecastCell["rateSource"]>, string> = { manual: "入力した値", sheet: "スプレッドシートの予測", actual: "前年の実績" };

/**
 * 販促と媒体の分析 → 町別反応率 (スプレッドシート「町別反応率」の代わり)。
 * 反応率エリア × 年の 配布部数・個人件数・反応率、翌年度の予測、計画と実績。計算は src/lib/promo-plan/reaction.ts
 */
export function ReactionTab({ db, user, realUser, scope, back, today, sp }: { db: Database; user: User; realUser: User; scope: PromoPlanScope; back: string; today: string; sp: Record<string, string | undefined> }) {
  const r = reactionReport(db, scope.fy, scope.storeIds, today, scope.startMonth);
  const q = new URLSearchParams({ kind: "reaction", pfy: String(scope.fy), ...(scope.store ? { store: scope.store } : {}) }).toString();
  const drillYear = Number(sp.y) || r.years.find((y) => !r.historyYears.includes(y)) || r.years[0];
  const drill = sp.area ? areaDrill(db, sp.area, drillYear) : undefined;
  const drillOk = drill && scope.storeIds.includes(drill.area.storeId);
  const manage = canManagePromoPlan(realUser);
  const areasAll = readAreas(db);
  const link = (extra: Record<string, string>) => `/promotions?${new URLSearchParams({ tab: "reaction", pfy: String(scope.fy), ...(scope.store ? { store: scope.store } : {}), ...extra }).toString()}`;
  return (
    <div className="space-y-4">
      <PlanScopeForm tab="reaction" scope={scope}>
        <ToolLink href={`/print/promo-plan?${q}`} icon={<Printer className="h-3.5 w-3.5" aria-hidden />}>印刷</ToolLink>
        <ToolLink href={`/api/promotions/plan?${q}`} download icon={<FileSpreadsheet className="h-3.5 w-3.5" aria-hidden />}>Excel</ToolLink>
      </PlanScopeForm>
      <Note>
        反応率 = 個人件数 ÷ 配布部数 × 100 (%)。実績は暦年 (1〜12 月)、予測と計画は年度です。{r.historyYears.length ? `${r.historyYears.join("・")} 年はスプレッドシートから取り込んだ値、` : ""}それより後の年は システムの記録 (配布済みにした計画の行の部数を町名へ配り、個人のお客様の案件を現場の住所の町名で数えたもの) です。
        予測反応率の初期値は前年の実績 (スプレッドシートの予測があればその値)。予測件数 = 予測反応率 × 予定部数 ÷ 100。予定部数は年間チラシ計画の発注エリアごとの部数から (入れていない店舗はスプレッドシートの配布予定)。
      </Note>
      {r.stores.length === 0 && <Card><p className="text-sm text-ink-3">反応率エリアがまだありません。「エリア設定」で登録するか、スプレッドシートを取り込んでください。</p></Card>}

      {r.stores.map((s) => {
        const editable = canEditPromoPlanStore(realUser, s.storeId);
        const formId = `fc-${s.storeId}`;
        return (
          <Card key={s.storeId} padded={false}>
            <div className="px-5 pt-5"><CardHeader title={`${scope.storeName(s.storeId)} (${s.rows.length} エリア)`} description={`${scope.fy}年度の予測: ${n(s.total.forecast.copies)} 部 → ${d1(s.total.forecast.customers)} 件 (${rate(s.total.forecast.rate)})・${scope.fy}年度の配布済み ${n(s.total.fyPlan.distributed)} 部 → ${n(s.total.fyPlan.customers)} 件`} /></div>
            {editable && (
              <form id={formId} action={saveForecastRates}>
                <input type="hidden" name="fy" value={scope.fy} />
                <input type="hidden" name="storeId" value={s.storeId} />
                <input type="hidden" name="returnTo" value={back} />
              </form>
            )}
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1100px] text-xs" data-testid={`reaction-${s.storeId}`}>
                <thead>
                  <tr className="bg-subtle text-ink-2">
                    <th className="px-3 py-1.5 text-left font-medium" rowSpan={2}>エリア</th>
                    <th className="border-l border-line px-2 py-1 text-center font-medium" colSpan={3}>{scope.fy}年度の予測</th>
                    {r.years.map((y) => <th key={y} className="border-l border-line px-2 py-1 text-center font-medium" colSpan={3}>{y}年{r.historyYears.includes(y) ? "" : " (システム)"}</th>)}
                    <th className="border-l border-line px-2 py-1 text-center font-medium" colSpan={3}>{scope.fy}年度の計画と実績</th>
                  </tr>
                  <tr className="bg-subtle text-ink-3">
                    <th className="border-l border-line px-2 py-1 text-right font-normal">反応率</th><th className="px-2 py-1 text-right font-normal">予定部数</th><th className="px-2 py-1 text-right font-normal">予測件数</th>
                    {r.years.flatMap((y) => [<th key={`${y}r`} className="border-l border-line px-2 py-1 text-right font-normal">反応率</th>, <th key={`${y}c`} className="px-2 py-1 text-right font-normal">件数</th>, <th key={`${y}p`} className="px-2 py-1 text-right font-normal">部数</th>])}
                    <th className="border-l border-line px-2 py-1 text-right font-normal">計画部数</th><th className="px-2 py-1 text-right font-normal">配布済み</th><th className="px-2 py-1 text-right font-normal">件数</th>
                  </tr>
                </thead>
                <tbody>
                  {s.rows.map((row) => (
                    <tr key={row.area.id} className="border-t border-line">
                      <td className="max-w-[18rem] px-3 py-1"><Link href={link({ area: row.area.id, y: String(drillYear) })} className="hover:underline">{row.area.name}</Link>{row.area.review.length > 0 && <span className="ml-1 text-[10px] text-warn-ink" title={row.area.review.join(" / ")}>要確認</span>}</td>
                      <td className="border-l border-line px-2 py-1 text-right tnum">
                        {editable ? <input form={formId} name={`r_${row.area.id}`} defaultValue={row.forecast.rateSource === "manual" ? row.forecast.rate : ""} placeholder={row.forecast.rate !== undefined ? row.forecast.rate.toFixed(2) : ""} inputMode="decimal" className="field h-7 w-16 px-1.5 py-0 text-right text-xs" title={row.forecast.rateSource ? `今の値: ${SRC[row.forecast.rateSource]}` : undefined} aria-label={`${row.area.name}の予測反応率 (%)`} /> : rate(row.forecast.rate)}
                      </td>
                      <td className="px-2 py-1 text-right tnum" title={row.forecast.copiesSource === "sheet" ? "スプレッドシートの配布予定" : undefined}>{n(row.forecast.copies)}{row.forecast.copiesSource === "sheet" ? "*" : ""}</td>
                      <td className="px-2 py-1 text-right tnum">{d1(row.forecast.customers)}</td>
                      {r.years.flatMap((y) => {
                        const c = row.years[y];
                        return [
                          <td key={`${y}r`} className="border-l border-line px-2 py-1 text-right tnum">{rate(c?.rate)}</td>,
                          <td key={`${y}c`} className="px-2 py-1 text-right tnum">{c?.customers !== undefined ? d1(c.customers) : ""}</td>,
                          <td key={`${y}p`} className="px-2 py-1 text-right tnum text-ink-3">{n(c?.copies)}</td>,
                        ];
                      })}
                      <td className="border-l border-line px-2 py-1 text-right tnum">{n(row.fyPlan.planned || undefined)}</td>
                      <td className="px-2 py-1 text-right tnum">{n(row.fyPlan.distributed || undefined)}</td>
                      <td className="px-2 py-1 text-right tnum">{n(row.fyPlan.customers || undefined)}</td>
                    </tr>
                  ))}
                  <tr className="border-t border-line bg-subtle/60 font-semibold">
                    <td className="px-3 py-1.5">合計</td>
                    <td className="border-l border-line px-2 py-1.5 text-right tnum">{rate(s.total.forecast.rate)}</td>
                    <td className="px-2 py-1.5 text-right tnum">{n(s.total.forecast.copies)}</td>
                    <td className="px-2 py-1.5 text-right tnum">{d1(s.total.forecast.customers)}</td>
                    {r.years.flatMap((y) => [
                      <td key={`${y}r`} className="border-l border-line px-2 py-1.5 text-right tnum">{rate(s.total.years[y]?.rate)}</td>,
                      <td key={`${y}c`} className="px-2 py-1.5 text-right tnum">{d1(s.total.years[y]?.customers)}</td>,
                      <td key={`${y}p`} className="px-2 py-1.5 text-right tnum">{n(s.total.years[y]?.copies)}</td>,
                    ])}
                    <td className="border-l border-line px-2 py-1.5 text-right tnum">{n(s.total.fyPlan.planned)}</td>
                    <td className="px-2 py-1.5 text-right tnum">{n(s.total.fyPlan.distributed)}</td>
                    <td className="px-2 py-1.5 text-right tnum">{n(s.total.fyPlan.customers)}</td>
                  </tr>
                  {r.years.some((y) => s.outside.customers[y] || s.outside.copies[y]) && (
                    <tr className="border-t border-line text-ink-3">
                      <td className="px-3 py-1">エリアに入らない件数・部数</td>
                      <td className="border-l border-line px-2 py-1" colSpan={3} />
                      {r.years.flatMap((y) => [<td key={`${y}r`} className="border-l border-line px-2 py-1" />, <td key={`${y}c`} className="px-2 py-1 text-right tnum">{s.outside.customers[y] ? n(s.outside.customers[y]) : ""}</td>, <td key={`${y}p`} className="px-2 py-1 text-right tnum">{s.outside.copies[y] ? n(s.outside.copies[y]) : ""}</td>])}
                      <td className="border-l border-line px-2 py-1" colSpan={2} />
                      <td className="px-2 py-1 text-right tnum">{s.outside.fyCustomers ? n(s.outside.fyCustomers) : ""}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {editable && (
              <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3 text-xs text-ink-3">
                <Button form={formId} type="submit" size="sm">予測反応率を保存</Button>
                <span>空欄 = 前年の実績 (またはスプレッドシートの予測) を使います。値は % で入れます (例: 0.12)。</span>
              </div>
            )}
          </Card>
        );
      })}

      {drill && drillOk && (
        <Card id="drill">
          <CardHeader title={`${scope.storeName(drill.area.storeId)} ${drill.area.name} の町名と案件 (${drill.year}年)`} description={`町名: ${drill.area.towns.join("・") || "なし"}${drill.area.exclude.length ? ` (除く ${drill.area.exclude.join("・")})` : ""}`} />
          <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
            {r.years.filter((y) => !r.historyYears.includes(y)).map((y) => <Link key={y} href={`${link({ area: drill.area.id, y: String(y) })}#drill`} className={`rounded-md border px-2 py-0.5 ${y === drill.year ? "border-accent bg-accent-soft text-accent-ink" : "border-line hover:bg-subtle"}`}>{y}年</Link>)}
          </div>
          {r.historyYears.includes(drill.year) && <p className="mb-2 text-xs text-ink-3">{drill.year} 年はスプレッドシートから取り込んだ合計の値です。町名ごとの内訳はシステムの記録 (案件の住所) から数えたものです。</p>}
          <div className="grid grid-cols-1 gap-4 @3xl:grid-cols-2">
            <table className="w-full text-xs">
              <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-1.5 text-left font-medium">町名</th><th className="px-2 py-1.5 text-right font-medium">件数</th><th className="px-3 py-1.5 text-right font-medium">部数</th></tr></thead>
              <tbody>
                {drill.towns.length === 0 && <tr><td colSpan={3} className="px-3 py-4 text-center text-ink-3">この年の記録はありません。</td></tr>}
                {drill.towns.map((t) => <tr key={t.town} className="border-t border-line"><td className="px-3 py-1">{t.town}</td><td className="px-2 py-1 text-right tnum">{n(t.customers || undefined)}</td><td className="px-3 py-1 text-right tnum">{n(t.copies || undefined)}</td></tr>)}
              </tbody>
            </table>
            <table className="w-full text-xs">
              <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-1.5 text-left font-medium">売上の月</th><th className="px-2 py-1.5 text-left font-medium">受注</th><th className="px-3 py-1.5 text-left font-medium">町名・住所</th></tr></thead>
              <tbody>
                {drill.orders.slice(0, 200).map((o, i) => {
                  const order = db.orders.find((x) => x.id === o.orderId);
                  const see = canReadStoreRecords(user, o.storeId);
                  return (
                    <tr key={`${o.orderId}-${i}`} className="border-t border-line">
                      <td className="px-3 py-1 tnum">{o.month.replace("-", "/")}</td>
                      <td className="px-2 py-1">{see && order ? <Link href={`/orders/${order.id}`} className="text-accent hover:underline">{order.number}</Link> : (order?.number ?? "")}</td>
                      <td className="px-3 py-1">{see ? o.address || o.town : o.town}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Card id="unmapped">
        <CardHeader title={`どのエリアにも入らない町名 (${r.unmapped.length} 件)`} description="直近 3 年の個人のお客様の案件の住所と、計画の発注エリアの町名のうち、店舗のどの反応率エリアにも入らないもの。エリアに入れると反応率に数えます" />
        {r.unmapped.length === 0 ? (
          <p className="text-sm text-ink-3">ありません。</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-xs" data-testid="unmapped-towns">
              <thead><tr className="bg-subtle text-ink-2"><th className="px-3 py-1.5 text-left font-medium">店舗</th><th className="px-2 py-1.5 text-left font-medium">町名</th><th className="px-2 py-1.5 text-right font-medium">件数</th><th className="px-2 py-1.5 text-right font-medium">計画の部数</th><th className="px-2 py-1.5 text-left font-medium">見つけたところ</th>{manage && <th className="px-3 py-1.5 text-left font-medium">エリアに入れる</th>}</tr></thead>
              <tbody>
                {r.unmapped.slice(0, 300).map((u) => (
                  <tr key={`${u.storeId}|${u.town}`} className="border-t border-line">
                    <td className="px-3 py-1">{scope.storeName(u.storeId)}</td>
                    <td className="px-2 py-1">{u.town}</td>
                    <td className="px-2 py-1 text-right tnum">{n(u.customers || undefined)}</td>
                    <td className="px-2 py-1 text-right tnum">{n(u.copies || undefined)}</td>
                    <td className="px-2 py-1">{u.from.map((x) => <Badge key={x} tone={x === "customer" ? "info" : "warn"}>{x === "customer" ? "お客様の住所" : "発注エリア"}</Badge>)}</td>
                    {manage && (
                      <td className="px-3 py-1">
                        <form action={addTownToArea} className="flex items-center gap-1">
                          <input type="hidden" name="town" value={u.town} />
                          <input type="hidden" name="returnTo" value={`${back}#unmapped`} />
                          <select name="areaId" className="field h-7 max-w-[14rem] py-0 text-xs" defaultValue="">
                            <option value="" disabled>エリアを選ぶ</option>
                            {areasAll.filter((a) => a.storeId === u.storeId).map((a) => <option key={a.id} value={a.id}>{a.name.slice(0, 30)}</option>)}
                          </select>
                          <Button type="submit" size="sm" variant="secondary">入れる</Button>
                        </form>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {Object.keys(r.noAddress).length > 0 && <p className="mt-2 text-xs text-ink-3">住所の分からない案件: {Object.entries(r.noAddress).map(([sid, c]) => `${scope.storeName(sid)} ${c} 件`).join("・")} (数えていません)</p>}
      </Card>
    </div>
  );
}
