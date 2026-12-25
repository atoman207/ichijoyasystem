import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canReadStoreRecords, canSeeAllStoreFigures } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";

import { answerCounts, deliveryOf, fmtRate, salesOf, storeKpi, surveyKpiDate } from "@/lib/kpi";
import { unnamedCard } from "@/lib/kpi-basis";
import { surveyTallyView, surveyView } from "@/lib/survey-tally-view";
import { kpiSettings } from "@/lib/kpi-settings";
import { resolvePeriod } from "@/lib/kpi-period";
import { fmtDate, toDateKey } from "@/lib/format";
import { comparePostcardNo, SCORE_QUESTIONS } from "@/lib/survey";
import { KpiTabs } from "@/components/kpi/KpiTabs";
import { fiscalYearOfCountMonth } from "@/lib/survey-count";
import { PeriodSelect } from "@/components/kpi/PeriodSelect";
import { Card, CardHeader, Flash, LinkButton, PageHeader, Pager, Select, StoreTag, paginate } from "@/components/ui";
import { SurveyYearCompare } from "@/components/kpi/SurveyYearCompare";
import { SurveyTally } from "@/components/kpi/SurveyTally";
import { surveyYearComparison } from "@/lib/survey-workbook/compare";

function Bars({ rows, total }: { rows: [string, number][]; total: number }) {
  if (!rows.length) return <p className="text-xs text-ink-3">回答はありません</p>;
  const max = Math.max(...rows.map((r) => r[1]));
  return (
    <ul className="space-y-1">
      {rows.map(([label, n]) => (
        <li key={label} className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)_3.5rem] items-center gap-2 text-xs">
          <span className="truncate text-ink-2">{label}</span>
          <span className="h-2.5 rounded-full bg-subtle"><span className="block h-2.5 rounded-full bg-accent" style={{ width: `${(n / max) * 100}%` }} /></span>
          <span className="text-right tnum">{n} <span className="text-ink-3">({total ? Math.round((n / total) * 100) : 0}%)</span></span>
        </li>
      ))}
    </ul>
  );
}

export default async function SurveysPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const settings = kpiSettings(db);
  const today = toDateKey(new Date());
  const rp = resolvePeriod(sp, settings.fiscalStartMonth, today);
  // はがきの一覧は顧客情報、年度ごとの比較は経営の数字の閲覧の範囲 (src/lib/access-policy.ts)
  const reader = policyReader(db, user);
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  // はがきは集計月 (スプレッドシートの「月」) で期間を判定する (src/lib/kpi-core.ts の surveyKpiDate)。一覧・集計表・CSV で同じ絞り込み (survey-tally-view.ts)
  const q = sp.q?.trim() ?? "";
  let view = surveyView(db, reader, rp.period, { store: sp.store, link: sp.link, q });
  // 番号などで探して、選んだ年度になければ、ほかの年度からも探す (お客様のご要望 2026-12-25: 検索の手間を減らす)
  let otherYears = false;
  if (q && !view.rows.length && rp.period) {
    const all = surveyView(db, reader, null, { store: sp.store, link: sp.link, q });
    if (all.rows.length) {
      view = all;
      otherYears = true;
    }
  }
  const { basis, store, unnamed, counted } = view;
  // 担当の名前が未記入のはがき (シートの「ノーカウント」)。集計には入れず、一覧で確かめられるようにする
  let rows = sp.unnamed === "1" ? unnamed : view.rows;
  rows = [...rows].sort((a, b) => comparePostcardNo(a.postcardNo, b.postcardNo) || surveyKpiDate(b).localeCompare(surveyKpiDate(a)));
  const paged = paginate(rows, sp.page, 50);
  const counts = answerCounts(counted);
  // 集計表は年度の累計 (列 = 店舗)。月ごとの表は出さない (お客様のご要望 2026-12-25「年度単位・累計のみで大丈夫」)
  const tv = q ? null : surveyTallyView(db, reader, view, rp.period, "store");
  const csvQuery = new URLSearchParams([...(Object.entries(sp).filter(([k, v]) => v && !["tcol", "page", "msg", "err"].includes(k)) as [string, string][]), ["tcol", "store"]]).toString();
  const filtered = Boolean(sp.link || sp.unnamed);
  const stores = db.stores.filter((s) => s.kind === "store" && canReadStoreRecords(reader, s.id));
  const cmap = customers;
  // 年度ごとの比較: 経営の数字を全店舗見られない人は自店舗だけ (全社・ほかの店舗の数字を見せない)
  const compareStore = canSeeAllStoreFigures(reader) ? ((store || undefined) as typeof user.storeId | undefined) : user.storeId;
  const compareCols = surveyYearComparison(db, { storeId: compareStore, fiscalStartMonth: settings.fiscalStartMonth });
  const compareLabel = compareStore ? (db.stores.find((s) => s.id === compareStore)?.name ?? compareStore) : "全社";

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="アンケート集計" actions={<LinkButton href="/kpi/surveys/bulk" size="sm">アンケート読み込み</LinkButton>} />
      <KpiTabs current="/kpi/surveys" sp={sp} user={user} />
      <PeriodSelect
        action="/kpi/surveys"
        value={rp.value}
        startMonth={settings.fiscalStartMonth}
        today={today}
        extra={
          <>
            <label className="block"><span className="label">店舗</span><Select name="store" defaultValue={store} className="h-9 py-1 text-sm"><option value="">すべて</option>{db.stores.filter((s) => s.kind === "store" && canReadStoreRecords(reader, s.id)).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></label>
            <label className="block"><span className="label">はがき No.・担当者で探す</span><input name="q" type="search" defaultValue={sp.q ?? ""} className="field h-9 py-1 text-sm" placeholder="例: 14650" /></label>
            {filtered && sp.link && <input type="hidden" name="link" value={sp.link} />}
            {filtered && sp.unnamed && <input type="hidden" name="unnamed" value={sp.unnamed} />}
          </>
        }
      />

      {/* 探したときは、見つかったはがきだけをすぐ下に出す (集計の下までスクロールしなくてよいように) */}
      {!q && (
        <>
      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-3">
        <Card>
          <CardHeader title="返信率 (店舗別)" description={basis.denominator === "sheet" ? "はがきの枚数 ÷ 個人件数 (年間チラシ計画の本年度実績。値のない月はシステムの個人のお客様の案件数)" : "はがきの枚数 ÷ 個人のお客様の案件数"} />
          <ul className="space-y-1.5 text-sm">
            {[...stores.map((s) => ({ label: <StoreTag store={s} short />, k: storeKpi(db, rp.period, s.id, cmap, basis) })), { label: <span className="font-semibold">全社</span>, k: storeKpi(db, rp.period, undefined, cmap, basis) }].map((r, i) => (
              <li key={i} className="flex items-center justify-between gap-2"><span>{r.label}</span><span className="tnum">{r.k.surveys} 枚 / {r.k.individualOrders} 件 · <span className="font-semibold">{fmtRate(r.k.replyRate)}</span></span></li>
            ))}
          </ul>
          {unnamed.length > 0 && <p className="mt-3 text-xs text-warn-ink">担当の名前が未記入のため数えないはがき {unnamed.length} 枚 (<Link href={`/kpi/surveys?${new URLSearchParams({ ...(sp.p ? { p: sp.p } : {}), ...(store ? { store } : {}), unnamed: "1" }).toString()}`} className="underline">一覧</Link>)</p>}
        </Card>
        <Card>
          <CardHeader title="⑤ 重視されたこと" description={`回答 ${counts.respondents.priorities} 枚中の件数 (複数回答。選択肢にない回答は「その他」)`} />
          <Bars rows={counts.priorities} total={counts.respondents.priorities} />
          {counts.others.priorities.length > 0 && <p className="mt-2 text-[11px] text-ink-3">その他の内容: {counts.others.priorities.slice(0, 8).map(([t, n]) => `${t} (${n})`).join("・")}</p>}
        </Card>
        <Card>
          <CardHeader title="⑥ 依頼のきっかけ" description={`回答 ${counts.respondents.media} 枚中 · お客様ご自身の回答 (見積時の聞き取りとは別)。移行データの「R」は以前頼んだことがある`} />
          <Bars rows={counts.media} total={counts.respondents.media} />
          {counts.others.media.length > 0 && <p className="mt-2 text-[11px] text-ink-3">その他の内容: {counts.others.media.slice(0, 8).map(([t, n]) => `${t} (${n})`).join("・")}</p>}
          <p className="mt-3 text-xs text-ink-2">⑦ 次回も依頼したい: はい {counts.again.yes} / わからない {counts.again.unknown} / いいえ {counts.again.no} (回答 {counts.respondents.again} 枚)</p>
        </Card>
      </div>

          {tv && <SurveyTally tally={tv.tally} extraRows={tv.extraRows} scopeLabel={`${store ? (db.stores.find((x) => x.id === store)?.name ?? store) : "全店舗"} · ${rp.label}`} csvHref={`/api/kpi/survey-tally?${csvQuery}`} />}
      <SurveyYearCompare cols={compareCols} scopeLabel={compareLabel} />
        </>
      )}

      <Card className={q ? "" : "mt-4"} padded={false}>
        <div className="px-5 pt-5"><CardHeader title={q ? `「${q}」の検索結果 ${rows.length.toLocaleString("ja-JP")} 枚` : `アンケート一覧 (${rp.label})`} description={otherYears ? `${rp.label}にはないため、ほかの年度のはがきを表示しています` : q ? rp.label : `${rows.length.toLocaleString("ja-JP")} 枚`} action={q ? <LinkButton href={`/kpi/surveys?${new URLSearchParams({ ...(sp.p ? { p: sp.p } : {}), ...(store ? { store } : {}) }).toString()}`} variant="ghost" size="sm">検索をやめる</LinkButton> : undefined} /></div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1000px] text-sm">
            <thead>
              <tr className="bg-subtle text-xs text-ink-2">
                <th className="px-4 py-2 text-left font-medium">No.</th>
                {otherYears && <th className="px-2 py-2 text-left font-medium">年度</th>}
                <th className="px-2 py-2 text-left font-medium">店舗</th>
                <th className="px-2 py-2 text-left font-medium">案件</th>
                {SCORE_QUESTIONS.map((x) => <th key={x.key} className="px-1 py-2 text-right font-medium">{x.no}</th>)}
                <th className="px-2 py-2 text-left font-medium">営業 / 職人</th>
                <th className="px-2 py-2 text-left font-medium">⑦</th>
                <th className="px-2 py-2 text-left font-medium">⑧</th>
                <th className="px-4 py-2 text-left font-medium">登録日</th>
              </tr>
            </thead>
            <tbody>
              {paged.items.length === 0 && <tr><td colSpan={13} className="px-4 py-8 text-center text-ink-3">該当するアンケートはありません</td></tr>}
              {paged.items.map((s) => {
                const o = s.orderId ? orders.get(s.orderId) : undefined;
                return (
                  <tr key={s.id} className="group border-t border-line hover:bg-[#c3c8f6]">
                    <td className="px-4 py-2 text-sm tnum"><Link href={`/kpi/surveys/${s.id}`} className="font-medium text-accent group-hover:text-accent-strong hover:underline">{s.postcardNo ?? "番号なし"}</Link>{unnamedCard(s, basis) && <span className="ml-1 text-[10px] text-warn-ink">数えない</span>}</td>
                    {otherYears && <td className="px-2 py-2 text-xs tnum">{fiscalYearOfCountMonth(surveyKpiDate(s).slice(0, 7), settings.fiscalStartMonth)}年度</td>}
                    <td className="px-2 py-2"><StoreTag store={db.stores.find((x) => x.id === s.storeId)} short /></td>
                    <td className="px-2 py-2 text-xs">{o ? <Link href={`/orders/${o.id}`} className="text-accent group-hover:text-accent-strong hover:underline">{o.number} {customers.get(o.customerId)?.name}</Link> : <span className="text-warn-ink">未設定</span>}</td>
                    {SCORE_QUESTIONS.map((x) => <td key={x.key} className="px-1 py-2 text-right tnum">{s[x.key] ?? "-"}</td>)}
                    <td className="px-2 py-2 text-xs">{salesOf(s).map((id) => users.get(id)).filter(Boolean).join("・") || s.salesName || "-"} / {deliveryOf(s).map((id) => users.get(id)).filter(Boolean).join("・") || s.craftsmanName || "-"}</td>
                    <td className="px-2 py-2 text-xs">{s.wouldUseAgain ?? "-"}</td>
                    <td className="max-w-[16rem] truncate px-2 py-2 text-xs text-ink-2" title={s.comment}>{s.comment ?? ""}</td>
                    <td className="px-4 py-2 text-xs text-ink-3">{s.source && s.source !== "import" ? fmtDate(s.createdAt ?? s.receivedAt) : "移行"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="px-5 pb-4"><Pager paged={paged} path="/kpi/surveys" sp={sp} /></div>
      </Card>
    </div>
  );
}
