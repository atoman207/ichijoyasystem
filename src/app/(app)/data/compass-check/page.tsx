import { redirect } from "next/navigation";
import { Download, Scale } from "lucide-react";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canSeeAllStoreFigures, canViewReports } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { yen } from "@/lib/format";
import { readCompassData } from "@/lib/compass-store";
import { COMPASS_REASONS, COMPASS_REASON_LABEL, COMPASS_REASON_NOTE, compassCheck, fiscalYearOfMonth, type CompassCell, type CompassReason } from "@/lib/compass-check";
import { Card, CardHeader, Note, PageHeader, StoreTag, Table, Td, Th, Tr } from "@/components/ui";

/**
 * コンパス (以前の販売管理ソフト) と新システムの売上の照合 (お客様のご要望 2026-12-04): 年度別・月別・店舗別に、
 * コンパスの売上と新システムの売上を並べ、差を理由ごとに分けて、どの売上の差かまで出す。計算は src/lib/compass-check.ts
 */
export const maxDuration = 60;

const diffCls = (d: number) => (d === 0 ? "text-good-ink" : "text-critical-ink");
const fmtDiff = (d: number) => (d === 0 ? "一致" : `${d > 0 ? "+" : ""}${yen(d)}`);
const signed = (v: number) => (v === 0 ? "-" : `${v > 0 ? "+" : ""}${yen(v)}`);

export default async function CompassCheckPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const db = getDb();
  const sessionUser = await requireUser();
  const user = policyReader(db, sessionUser);
  if (!canViewReports(user) || !canSeeAllStoreFigures(user)) redirect("/data/sales-check?err=" + encodeURIComponent("コンパスとの照合は、全店舗の売上を見られる方が閲覧できます。"));
  const data = await readCompassData();
  const storeMap = new Map(db.stores.map((s) => [s.id, s]));
  const storeName = (id: string) => (id ? (storeMap.get(id)?.name ?? id) : "店舗不明");

  if (!data) {
    return (
      <div>
        <PageHeader title="コンパスとの売上の照合" icon={<Scale />} back={{ href: "/data/sales-check", label: "売上の照合" }} />
        <Note>コンパスの売上のデータがまだ登録されていません。</Note>
      </div>
    );
  }

  const check = compassCheck(db, data);
  const years = check.years.filter((y) => y.compass || y.system);
  const fy = sp.fy && /^\d{4}$/.test(sp.fy) ? Number(sp.fy) : undefined;
  const yearRow = fy !== undefined ? check.years.find((y) => y.key === `FY${fy}`) : undefined;
  const months = yearRow ? check.months.filter((m) => fiscalYearOfMonth(m.key) === fy) : [];
  const scope = yearRow ?? check.totals;
  // 表に出す理由 = 全期間でどこかに差のある理由
  const used = COMPASS_REASONS.filter((r) => check.years.some((y) => y.reasons[r] !== 0));
  const storeUsed = used.filter((r) => r !== "summary");
  const showRounding = sp.rounding === "1";
  const details = check.details.filter((d) => (yearRow ? fiscalYearOfMonth(d.month) === fy : true) && (showRounding || d.reason !== "rounding"));
  const shown = details.slice(0, 400);
  const link = (over: Record<string, string | undefined>) => {
    const q = new URLSearchParams(Object.entries({ fy: fy !== undefined ? String(fy) : undefined, rounding: showRounding ? "1" : undefined, ...over }).filter((e): e is [string, string] => Boolean(e[1]))).toString();
    return `/data/compass-check${q ? `?${q}` : ""}`;
  };
  const reasonCells = (c: CompassCell, list: CompassReason[]) => list.map((r) => <Td key={r} align="right" className={c.reasons[r] ? "tnum" : "tnum text-ink-3"}>{signed(c.reasons[r])}</Td>);
  const slipCount = check.months.reduce((a, m) => a + m.compassCount, 0);

  return (
    <div>
      <PageHeader
        title="コンパスとの売上の照合"
        icon={<Scale />}
        back={{ href: "/data/sales-check", label: "売上の照合" }}
        description="コンパス (以前の販売管理ソフト) の売上と新システムの売上を、年度別・月別・店舗別に並べ、差を理由ごとに分けて表示します。金額は税込、年度は7月〜翌年6月です"
        actions={
          <a href="/api/compass-check" download className="inline-flex items-center gap-1 rounded-md border border-line px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-subtle hover:text-ink">
            <Download className="h-3.5 w-3.5" aria-hidden /> Excel (照合の表と差の明細)
          </a>
        }
      />

      <Card className="mb-4">
        <div className="grid grid-cols-1 gap-3 @3xl:grid-cols-3">
          <div>
            <p className="text-xs text-ink-2">コンパス{yearRow ? ` (${yearRow.label})` : " (全期間)"}</p>
            <p className="text-xl font-semibold tnum">{yen(scope.compass)}</p>
          </div>
          <div>
            <p className="text-xs text-ink-2">新システム</p>
            <p className="text-xl font-semibold tnum">{yen(scope.system)}</p>
          </div>
          <div>
            <p className="text-xs text-ink-2">差 (新システム − コンパス)</p>
            <p className={`text-xl font-semibold tnum ${diffCls(scope.diff)}`}>{fmtDiff(scope.diff)}</p>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-1 gap-2 @3xl:grid-cols-2">
          {used.map((r) => (
            <div key={r} className="rounded-lg border border-line px-3 py-2">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-medium">{COMPASS_REASON_LABEL[r]}</span>
                <span className={`tnum text-sm ${scope.reasons[r] ? "font-semibold" : "text-ink-3"}`}>{signed(scope.reasons[r])}</span>
              </div>
              <p className="mt-0.5 text-[11px] text-ink-3">{COMPASS_REASON_NOTE[r]}</p>
            </div>
          ))}
        </div>
        <p className="mt-3 text-[11px] text-ink-3">
          コンパスの売上明細: {check.period.from} 〜 {check.period.to} の伝票 {slipCount.toLocaleString("ja-JP")} 枚{data.source ? ` (${data.source})` : ""}。
          コンパスには店舗の区分がないため、コンパスの伝票の店舗は、その伝票を持っている新システムの売上の店舗で数えています (売上台帳と同じ売上は売上台帳の店舗)。
          消費税の扱いが明細から決まらない伝票 {check.taxGuessed.count.toLocaleString("ja-JP")} 枚は、税抜として消費税を足しています。差の理由の合計 = 差です。
        </p>
      </Card>

      <Card padded={false} className="mb-4">
        <div className="px-5 pt-5">
          <CardHeader title="年度別" description="年度を押すと、その年度の月別・店舗別・差の明細を表示します。会社全体のコンパスの金額は、集計表 (月間合計売上実績) のある月は集計表の金額です" />
        </div>
        <Table className="rounded-none rounded-b-2xl border-0 shadow-none" minWidth="min-w-[1180px]">
          <thead>
            <tr>
              <Th className="pl-5">年度</Th>
              <Th align="right">コンパス</Th>
              <Th align="right">新システム</Th>
              <Th align="right">差</Th>
              {used.map((r) => <Th key={r} align="right">{COMPASS_REASON_LABEL[r]}</Th>)}
            </tr>
          </thead>
          <tbody>
            {years.map((y) => {
              const n = Number(y.key.slice(2));
              return (
                <Tr key={y.key} className={n === fy ? "bg-accent-soft/40" : undefined}>
                  <Td className="pl-5"><Link href={link({ fy: String(n) })} className="text-accent hover:underline">{y.label}</Link></Td>
                  <Td align="right" className="tnum">{yen(y.compass)}</Td>
                  <Td align="right" className="tnum">{yen(y.system)}</Td>
                  <Td align="right" className={`tnum font-medium ${diffCls(y.diff)}`}>{fmtDiff(y.diff)}</Td>
                  {reasonCells(y, used)}
                </Tr>
              );
            })}
            <Tr className="bg-subtle/60">
              <Td className="pl-5 font-semibold"><Link href={link({ fy: undefined })} className="hover:underline">合計</Link></Td>
              <Td align="right" className="tnum font-semibold">{yen(check.totals.compass)}</Td>
              <Td align="right" className="tnum font-semibold">{yen(check.totals.system)}</Td>
              <Td align="right" className={`tnum font-semibold ${diffCls(check.totals.diff)}`}>{fmtDiff(check.totals.diff)}</Td>
              {reasonCells(check.totals, used)}
            </Tr>
          </tbody>
        </Table>
      </Card>

      <Card padded={false} className="mb-4">
        <div className="px-5 pt-5">
          <CardHeader title={`店舗別${yearRow ? ` (${yearRow.label})` : " (全期間)"}`} description="店舗の分からないコンパスの伝票 (新システムにない伝票) は「店舗不明」です" />
        </div>
        <Table className="rounded-none rounded-b-2xl border-0 shadow-none" minWidth="min-w-[1080px]">
          <thead>
            <tr>
              <Th className="pl-5">店舗</Th>
              <Th align="right">コンパス</Th>
              <Th align="right">新システム</Th>
              <Th align="right">差</Th>
              {storeUsed.map((r) => <Th key={r} align="right">{COMPASS_REASON_LABEL[r]}</Th>)}
            </tr>
          </thead>
          <tbody>
            {check.stores.filter((s) => scope.byStore[s]).map((s) => {
              const c = scope.byStore[s];
              return (
                <Tr key={s || "none"}>
                  <Td className="pl-5">{s ? <StoreTag store={storeMap.get(s)} short /> : <span className="text-ink-3">店舗不明</span>}</Td>
                  <Td align="right" className="tnum">{yen(c.compass)}</Td>
                  <Td align="right" className="tnum">{yen(c.system)}</Td>
                  <Td align="right" className={`tnum font-medium ${diffCls(c.diff)}`}>{fmtDiff(c.diff)}</Td>
                  {reasonCells(c, storeUsed)}
                </Tr>
              );
            })}
          </tbody>
        </Table>
      </Card>

      {yearRow && (
        <Card padded={false} className="mb-4">
          <div className="px-5 pt-5">
            <CardHeader title={`月別 (${yearRow.label})`} />
          </div>
          <Table className="rounded-none rounded-b-2xl border-0 shadow-none" minWidth="min-w-[1180px]">
            <thead>
              <tr>
                <Th className="pl-5">月</Th>
                <Th align="right">コンパス</Th>
                <Th align="right">新システム</Th>
                <Th align="right">差</Th>
                {used.map((r) => <Th key={r} align="right">{COMPASS_REASON_LABEL[r]}</Th>)}
              </tr>
            </thead>
            <tbody>
              {months.map((m) => (
                <Tr key={m.key}>
                  <Td className="pl-5 tnum">{m.key.replace("-", "/")}</Td>
                  <Td align="right" className="tnum">{yen(m.compass)}</Td>
                  <Td align="right" className="tnum">{yen(m.system)}</Td>
                  <Td align="right" className={`tnum font-medium ${diffCls(m.diff)}`}>{fmtDiff(m.diff)}</Td>
                  {reasonCells(m, used)}
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      <Card padded={false} className="mb-4">
        <div className="px-5 pt-5">
          <CardHeader
            title={`差の明細${yearRow ? ` (${yearRow.label})` : " (全期間)"}: ${details.length.toLocaleString("ja-JP")} 件`}
            description={showRounding ? "1件100円以下の端数の違いも表示しています" : "1件100円以下の端数の違いは表示していません (Excel にはすべて入っています)"}
            action={<Link href={link({ rounding: showRounding ? undefined : "1" })} className="rounded-md border border-line px-2 py-1 text-xs hover:bg-subtle">{showRounding ? "端数の違いを隠す" : "端数の違いも表示"}</Link>}
          />
        </div>
        <Table className="rounded-none rounded-b-2xl border-0 shadow-none" minWidth="min-w-[1080px]">
          <thead>
            <tr><Th className="pl-5">理由</Th><Th>月</Th><Th>店舗</Th><Th>売上</Th><Th>お客様</Th><Th>コンパスの伝票</Th><Th align="right">コンパス</Th><Th align="right">新システム</Th><Th align="right" className="pr-5">差</Th></tr>
          </thead>
          <tbody>
            {shown.length === 0 && <Tr><Td colSpan={9} className="pl-5 text-ink-3">ありません</Td></Tr>}
            {shown.map((d, i) => (
              <Tr key={`${d.reason}-${d.orderNumber ?? d.slipNos.join("+")}-${i}`}>
                <Td className="pl-5 text-xs">{COMPASS_REASON_LABEL[d.reason]}{d.note && <span className="block text-[11px] text-ink-3">{d.note}</span>}</Td>
                <Td className="tnum text-xs">{d.month.replace("-", "/")}</Td>
                <Td>{d.storeId ? <StoreTag store={storeMap.get(d.storeId)} short /> : <span className="text-xs text-ink-3">{storeName(d.storeId)}</span>}</Td>
                <Td className="text-xs">{d.orderId ? <Link href={`/orders/${encodeURIComponent(d.orderId)}`} className="text-accent hover:underline">{d.orderNumber}</Link> : "-"}{d.salesDate && <span className="block text-[11px] text-ink-3">{d.salesDate}</span>}</Td>
                <Td className="text-xs">{d.customer ?? ""}</Td>
                <Td className="text-xs">{d.slipNos.length ? `№${d.slipNos.join("・")}` : "-"}{d.compassDate && <span className="block text-[11px] text-ink-3">{d.compassDate}</span>}</Td>
                <Td align="right" className="tnum text-xs">{d.compassAmount ? yen(d.compassAmount) : "-"}</Td>
                <Td align="right" className="tnum text-xs">{d.systemAmount ? yen(d.systemAmount) : "-"}</Td>
                <Td align="right" className={`pr-5 tnum text-xs ${d.reason === "date" ? "text-ink-3" : diffCls(d.diff)}`}>{d.reason === "date" ? "月のずれ" : signed(d.diff)}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {details.length > shown.length && <p className="px-5 py-3 text-[11px] text-ink-3">先頭の {shown.length} 件を表示しています。すべては Excel でご確認ください。</p>}
      </Card>
    </div>
  );
}
