import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canExportAccounting, canManageBank, canManageFinance, canSeeAllStores, canViewReceivables } from "@/lib/auth/permissions";
import { arMonthly } from "@/lib/ar-monthly";
import { RECEIPT_KIND_LABEL, arBasisOf, arLedger, receiptKinds } from "@/lib/ar-ledger";
import { arOpeningOf, openingBalance, openingLabel, openingWaiting } from "@/lib/ar-opening";
import { openingChecks } from "@/lib/ar-opening-plan";
import { salesSummary, summaryYear } from "@/lib/sales-summary";
import { CLOSE_GROUP_LABEL, closeMarks, monthClose, type CloseGroup } from "@/lib/accountant/month-close";
import { ACCOUNTANT_FILE_KINDS, accountantExports, accountantFiles, isPayrollLedger } from "@/lib/accountant/files";
import { addAccountantFile, importArOpening, markClose, recordArOpening, removeAccountantFile, savePriorSummary } from "@/lib/actions/accountant";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { UNCOLLECTED_LABEL } from "@/lib/payment-status";
import { userName } from "@/lib/db/queries";
import { fmtDate, fmtDateTime, fmtMonth, toDateKey, yen } from "@/lib/format";
import type { StoreId } from "@/lib/db/types";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { DepositsTab } from "./tab-deposits";
import { MaterialsTab } from "./tab-materials";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Flash, Input, LinkButton, LinkTabs, Note, PageHeader, Pager, Select, Stat, Table, Td, Th, Tr, paginate } from "@/components/ui";

/** 一式の書き出し・集計のため */
export const maxDuration = 60;

/** 月末の確認と月次の資料 (経理の第 1 段階): 月末の確認・売掛一覧・月別売上集計表・入金の種類ごと・税理士への一括出力・以前の売掛残高 */
export default async function MonthPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canViewReceivables(user)) redirect("/?err=" + encodeURIComponent("月次の資料は店長・本部スタッフ・管理者が閲覧できます。"));
  const db = getDb();
  const all = canSeeAllStores(user);
  const manage = canManageFinance(user);
  const today = toDateKey(new Date());
  // 既定の月: 10 日までは前の月 (月末の締めの作業)、それより後は今月
  const prevMonth = toDateKey(new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).slice(0, 7);
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month ?? "") ? sp.month! : Number(today.slice(8)) <= 10 ? prevMonth : today.slice(0, 7);
  const store = all && db.stores.some((s) => s.id === sp.store) ? (sp.store as StoreId) : undefined;
  const inScope = (id: StoreId) => canAccessStore(user, id) && (!store || id === store);
  const VIEWS = ["close", "ar", "sales", "receipts", "deposits", "materials", ...(canExportAccounting(user) ? ["bundle"] : []), ...(manage ? ["opening"] : [])];
  const view = VIEWS.includes(sp.view ?? "") ? sp.view! : "close";
  const qs = (extra: Record<string, string>) => new URLSearchParams({ month, ...(store ? { store } : {}), ...extra }).toString();
  const here = `/finance/month?${qs({ view })}`;
  const dl = (doc: string, extra: Record<string, string> = {}) => `/api/finance/month?${new URLSearchParams({ doc, month, ...(store ? { store } : {}), ...extra })}`;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="月末の確認と月次の資料" description="日々の記録から、税理士事務所へ渡す資料 (売掛一覧・月別売上集計表・買掛一覧・現金出納帳など) を自動で作ります。月末の確認で問題を直してから、一式を出力してください" back={{ href: "/finance", label: "入出金の予定" }} actions={<>{canManageBank(user) && <LinkButton href="/finance/bank" variant="secondary">銀行の入出金明細</LinkButton>}<LinkButton href="/payables" variant="secondary">支払の管理</LinkButton></>} />
      <AutoApplyForm action="/finance/month" key={`${month}:${store ?? ""}:${view}`} className="mb-4 flex flex-wrap items-end gap-2" label="月次の資料の月と店舗" testId="month-filter">
        <input type="hidden" name="view" value={view} />
        <Field label="月"><Input type="month" name="month" defaultValue={month} /></Field>
        {all && (
          <Field label="店舗">
            <Select name="store" defaultValue={store ?? ""}>
              <option value="">全店舗</option>
              {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
        )}
        <button type="submit" className="sr-only">表示</button>
      </AutoApplyForm>
      <LinkTabs
        current={here}
        items={[
          { href: `/finance/month?${qs({ view: "close" })}`, label: "月末の確認" },
          { href: `/finance/month?${qs({ view: "ar" })}`, label: "売掛一覧" },
          { href: `/finance/month?${qs({ view: "sales" })}`, label: "月別売上集計表" },
          { href: `/finance/month?${qs({ view: "receipts" })}`, label: "入金の種類ごと" },
          { href: `/finance/month?${qs({ view: "deposits" })}`, label: "入金の内訳" },
          { href: `/finance/month?${qs({ view: "materials" })}`, label: "材料移動" },
          ...(canExportAccounting(user) ? [{ href: `/finance/month?${qs({ view: "bundle" })}`, label: "税理士への一括出力" }] : []),
          ...(manage ? [{ href: `/finance/month?${qs({ view: "opening" })}`, label: "以前の売掛残高" }] : []),
        ]}
      />

      {view === "close" && (() => {
        const checks = monthClose(db, user, month, today, store);
        const marks = closeMarks(db.settings, month);
        const todo = checks.filter((c) => c.state === "todo" && !marks[c.id]);
        return (
          <div className="space-y-4">
            <div className={`rounded-xl border px-4 py-3 text-sm font-semibold ${todo.length ? "border-warn/50 bg-warn-soft text-warn-ink" : "border-good/50 bg-good-soft text-good-ink"}`} data-testid="close-verdict">
              {todo.length ? `${fmtMonth(month)}: 要確認の項目が ${todo.length} 件あります。直すか、確かめて「確認済み」にしてください` : `${fmtMonth(month)}: 要確認の項目はありません。税理士への一括出力に進めます`}
            </div>
            {(Object.keys(CLOSE_GROUP_LABEL) as CloseGroup[]).map((g) => (
              <Card key={g}>
                <CardHeader title={CLOSE_GROUP_LABEL[g]} />
                <ul className="divide-y divide-line">
                  {checks.filter((c) => c.group === g).map((c) => {
                    const mark = marks[c.id];
                    return (
                      <li key={c.id} className="py-2.5 text-sm" data-testid={`close-${c.id}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={c.state === "ok" ? "good" : mark ? "info" : c.state === "info" ? "neutral" : "warn"}>{c.state === "ok" ? "問題なし" : mark ? "確認済み" : c.state === "info" ? "確認" : "要確認"}</Badge>
                          <Link href={c.href} className="min-w-0 flex-1 font-medium hover:text-accent">{c.label}</Link>
                          {c.count > 0 && <span className="text-xs text-ink-2">{c.count} 件</span>}
                          {c.amount !== undefined && c.amount !== 0 && <span className="font-medium tnum">{yen(c.amount)}</span>}
                          {manage && c.state !== "ok" && (
                            <form action={markClose} className="flex items-center gap-1">
                              <NoEnterSubmit />
                              <input type="hidden" name="month" value={month} />
                              <input type="hidden" name="id" value={c.id} />
                              <input type="hidden" name="label" value={c.label} />
                              <input type="hidden" name="returnTo" value={here} />
                              {mark ? <button type="submit" name="off" value="1" className="text-[11px] text-ink-3 hover:underline">確認前に戻す</button> : <button type="submit" className="rounded border border-line px-2 py-0.5 text-xs hover:bg-subtle">確認済みにする</button>}
                            </form>
                          )}
                        </div>
                        <div className="mt-0.5 text-xs text-ink-2">{c.detail}{mark ? ` · 確認 ${userName(mark.by)} ${fmtDateTime(mark.at)}` : ""}</div>
                        {c.items.length > 0 && c.state !== "ok" && (
                          <details className="mt-1 text-xs"><summary className="cursor-pointer text-accent">内訳{c.count > c.items.length ? ` (先頭の ${c.items.length} 件)` : ""}</summary><ul className="mt-1 space-y-0.5">{c.items.map((x, i) => <li key={i}><Link href={x.href} className="hover:text-accent">{x.label}</Link></li>)}</ul></details>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Card>
            ))}
            {canExportAccounting(user) && <LinkButton href={`/finance/month?${qs({ view: "bundle" })}`}>税理士への一括出力へ</LinkButton>}
          </div>
        );
      })()}

      {view === "ar" && (() => {
        const basis = arBasisOf(sp.basis);
        const m = arMonthly(db, month, inScope);
        const { rows, totals } = arLedger(db, m, basis, arOpeningOf(db.settings), inScope);
        const q = (sp.q ?? "").trim();
        const shown = q ? rows.filter((r) => `${r.code} ${r.name} ${r.kana}`.includes(q)) : rows;
        const paged = paginate(shown, sp.page);
        const doc = basis === "settle" ? "ar_ledger" : "ar_ledger_bank";
        const waiting = openingWaiting(arOpeningOf(db.settings), month, inScope).reduce((a, x) => a + x.amount, 0);
        return (
          <div className="space-y-4">
            <div className={`grid grid-cols-2 gap-3 ${basis === "settle" ? "@3xl:grid-cols-5" : "@3xl:grid-cols-4"}`}>
              <Stat label="前残" value={yen(totals.opening)} />
              <Stat label="当月売上" value={yen(totals.sales)} />
              <Stat label="当月入金" value={yen(totals.receipts)} />
              <Stat label="当残" value={yen(totals.closing)} sub={totals.carried ? `うち以前の売掛残高 ${yen(totals.carried)}` : undefined} />
              {basis === "settle" && <Stat label="未収入金 (別に管理)" value={yen(m.closing.uncollected + waiting)} sub="月末の銀行への入金待ち" href={`/finance?tab=monthly&month=${month}${store ? `&store=${store}` : ""}`} />}
            </div>
            {m.diff !== 0 || m.mismatches.length ? <Note tone="warn">計算した残高と一覧の残高が合わないお客様が {m.mismatches.length} 件あります。<Link href={`/finance?tab=monthly&month=${month}`} className="text-accent hover:underline">月次の売掛・未収入金</Link>で確かめてください。</Note> : null}
            <div className="flex flex-wrap items-end gap-2">
              <AutoApplyForm action="/finance/month" key={`${basis}:${q}`} className="flex flex-wrap items-end gap-2" label="売掛一覧の数え方" testId="ar-basis">
                <input type="hidden" name="view" value="ar" />
                <input type="hidden" name="month" value={month} />
                {store && <input type="hidden" name="store" value={store} />}
                <Field label="カード・PayPay などの数え方">
                  <Select name="basis" defaultValue={basis}>
                    <option value="settle">決済した日に減らす (未収入金は別。税理士に渡す形)</option>
                    <option value="bank">銀行に入金された日に減らす (以前のコンパスの数え方)</option>
                  </Select>
                </Field>
                <Field label="得意先"><Input name="q" defaultValue={q} placeholder="名前・コード" /></Field>
                <button type="submit" className="sr-only">表示</button>
              </AutoApplyForm>
              <span className="flex gap-2 pb-2">
                <LinkButton href={dl(doc)} size="sm" download>Excel</LinkButton>
                <LinkButton href={dl(doc, { format: "csv" })} variant="secondary" size="sm" download>CSV (UTF-8)</LinkButton>
                <LinkButton href={dl(doc, { format: "csv", encoding: "sjis" })} variant="secondary" size="sm" download>CSV (Shift_JIS)</LinkButton>
              </span>
            </div>
            <Table minWidth="min-w-[820px]">
              <thead><tr><Th>区分</Th><Th>コード</Th><Th>得意先</Th><Th align="right">前残</Th><Th align="right">当月入金</Th><Th align="right">当月売上</Th><Th align="right">当残</Th></tr></thead>
              <tbody>
                {shown.length === 0 && <EmptyRow colSpan={7}>この月の売掛の動きはありません</EmptyRow>}
                {paged.items.map((r, i) => (
                  <Tr key={r.customerId ?? `o${i}`}>
                    <Td className="text-xs">{r.segment}</Td>
                    <Td className="text-xs tnum">{r.code}</Td>
                    <Td>{r.customerId ? <Link href={`/customers/${r.customerId}#billing`} className="hover:text-accent">{r.name}</Link> : r.name}{r.carried ? <div className="text-[11px] text-ink-3">うち以前の残高 {yen(r.carried)}</div> : null}</Td>
                    <Td align="right">{yen(r.opening)}</Td>
                    <Td align="right">{yen(r.receipts)}</Td>
                    <Td align="right">{yen(r.sales)}</Td>
                    <Td align="right" className="font-medium">{yen(r.closing)}</Td>
                  </Tr>
                ))}
                <Tr><Td /><Td /><Td className="font-semibold">合計 ({rows.length} 件)</Td><Td align="right" className="font-semibold">{yen(totals.opening)}</Td><Td align="right" className="font-semibold">{yen(totals.receipts)}</Td><Td align="right" className="font-semibold">{yen(totals.sales)}</Td><Td align="right" className="font-semibold">{yen(totals.closing)}</Td></Tr>
              </tbody>
            </Table>
            <Pager paged={paged} path="/finance/month" sp={sp} />
            <Note>列と並びはコンパスの売掛一覧と同じです。カード・PayPay・商品券などは{basis === "settle" ? "、お客様が決済した日に売掛金から減らし、銀行に入金されるまでは「未収入金」として別に管理します" : "、銀行に入金された日に減らします (税理士に渡す一式は、決済した日に減らす形です)"}。前残・当月入金・当月売上・当残は、月の動きから計算しています (前受金は売上計上日に入金として数えます)。</Note>
          </div>
        );
      })()}

      {view === "sales" && (() => {
        const s = salesSummary(db, month, inScope);
        const year = summaryYear(db, month, inScope);
        const m = arMonthly(db, month, inScope);
        // 移行した受注 (売掛はコンパスで管理) は売掛一覧にないので、それを除いた額で比べる (sales-summary.ts の arGross)
        const same = s.arGross === m.sales;
        const migrated = s.migrated.gross || s.migratedInvoiceGross;
        return (
          <div className="space-y-4">
            <div className={`rounded-xl border px-4 py-2.5 text-sm font-semibold ${same ? "border-good/50 bg-good-soft text-good-ink" : "border-critical/50 bg-critical-soft text-critical-ink"}`} data-testid="sales-verdict">
              {same ? `売掛一覧の当月売上 ${yen(m.sales)} と一致しています${migrated ? " (移行した売上を除く)" : ""}` : `不一致: 集計表${migrated ? " (移行した売上を除く)" : ""} ${yen(s.arGross)} / 売掛一覧の当月売上 ${yen(m.sales)}`}
              {migrated ? <div className="mt-0.5 text-xs font-normal">集計表の税込合計 {yen(s.total.gross)} = 売掛一覧の当月売上の対象 {yen(s.arGross - s.migratedInvoiceGross)} + 売上台帳・販売管理ソフトから移行した売上 {yen(s.migrated.gross)} ({s.migrated.orders} 件。売掛はコンパスで管理){s.migratedInvoiceGross ? ` (移行した受注の請求書 ${yen(s.migratedInvoiceGross)} は受注の売上で数えています)` : ""}</div> : null}
            </div>
            <div className="flex gap-2"><LinkButton href={dl("sales_summary")} size="sm" download>Excel (月別売上集計表)</LinkButton><LinkButton href={dl("sales_summary", { format: "csv" })} variant="secondary" size="sm" download>CSV</LinkButton></div>
            <Card>
              <CardHeader title={`${fmtMonth(month)} 売上集計表`} description={`売上計上日がこの月の売上 ${s.orders} 件${s.migrated.orders ? ` (うち売上台帳・販売管理ソフトから移行した売上 ${s.migrated.orders} 件)` : ""}。店舗は施工店舗、店舗の列は税別です`} />
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px] text-sm" data-testid="sales-summary">
                  <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-2 py-1.5 text-left">品目</th>{s.stores.map((x) => <th key={x.id} className="px-2 py-1.5 text-right">{x.name}</th>)}<th className="px-2 py-1.5 text-right">税別合計</th><th className="px-2 py-1.5 text-right">消費税</th><th className="px-2 py-1.5 text-right">税込合計</th></tr></thead>
                  <tbody>
                    {s.rows.map((r) => <tr key={r.id} className="border-t border-line"><td className="px-2 py-1.5">{r.label}</td>{s.stores.map((x) => <td key={x.id} className="px-2 py-1.5 text-right tnum">{yen(r.byStore[x.id]?.net ?? 0)}</td>)}<td className="px-2 py-1.5 text-right tnum">{yen(r.net)}</td><td className="px-2 py-1.5 text-right tnum">{yen(r.tax)}</td><td className="px-2 py-1.5 text-right font-medium tnum">{yen(r.gross)}</td></tr>)}
                    <tr className="border-t border-line bg-subtle font-semibold"><td className="px-2 py-1.5">合計</td>{s.stores.map((x) => <td key={x.id} className="px-2 py-1.5 text-right tnum">{yen(s.total.byStore[x.id]?.net ?? 0)}</td>)}<td className="px-2 py-1.5 text-right tnum">{yen(s.total.net)}</td><td className="px-2 py-1.5 text-right tnum">{yen(s.total.tax)}</td><td className="px-2 py-1.5 text-right tnum">{yen(s.total.gross)}</td></tr>
                  </tbody>
                </table>
              </div>
            </Card>
            <Card>
              <CardHeader title="年度の表 (7 月〜翌 6 月・税別)" description="このシステムより前の月は、これまでの集計表の数字を下の欄から入れられます" />
              <div className="overflow-x-auto">
              <table className="w-full min-w-[480px] text-sm">
                <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-2 py-1.5 text-left">月</th><th className="px-2 py-1.5 text-right">合計</th><th className="px-2 py-1.5 text-right">畳</th><th className="px-2 py-1.5 text-right">襖</th><th className="px-2 py-1.5 text-right">その他</th><th className="px-2 py-1.5 text-left" /></tr></thead>
                <tbody>{year.map((r) => <tr key={r.month} className="border-t border-line"><td className="px-2 py-1.5">{fmtMonth(r.month)}</td>{r.source === "none" ? <td colSpan={4} className="px-2 py-1.5 text-center text-xs text-ink-3">-</td> : [r.total, r.tatami, r.fusuma, r.other].map((v, i) => <td key={i} className="px-2 py-1.5 text-right tnum">{yen(v)}</td>)}<td className="px-2 py-1.5 text-[11px] text-ink-3">{r.source === "prior" ? "手入力" : ""}</td></tr>)}</tbody>
              </table>
              </div>
              {manage && (
                <form action={savePriorSummary} className="mt-3 flex flex-wrap items-end gap-2">
                  <NoEnterSubmit />
                  <input type="hidden" name="returnTo" value={here} />
                  <Field label="月"><Input type="month" name="priorMonth" required /></Field>
                  <Field label="畳 (税別)"><Input name="tatami" inputMode="numeric" className="w-32" /></Field>
                  <Field label="襖 (税別)"><Input name="fusuma" inputMode="numeric" className="w-32" /></Field>
                  <Field label="その他 (税別)"><Input name="other" inputMode="numeric" className="w-32" /></Field>
                  <Button type="submit" size="sm" variant="secondary" name="intent" value="save">登録する</Button>
                  <Button type="submit" size="sm" variant="ghost" name="intent" value="clear">手入力をやめる</Button>
                </form>
              )}
            </Card>
          </div>
        );
      })()}

      {view === "receipts" && (() => {
        const r = receiptKinds(db, month, inScope);
        const stores = db.stores.filter((s) => inScope(s.id));
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
              <Stat label="お客様から受け取った額" value={yen(r.total)} />
              <Stat label="当月に銀行へ入金 (対象額)" value={yen(r.gross)} sub="カード・PayPay・商品券" />
              <Stat label="支払手数料など" value={yen(r.fee)} />
              <Stat label="実際の銀行入金額" value={yen(r.deposit)} />
            </div>
            <div className="flex gap-2"><LinkButton href={dl("receipt_kinds")} size="sm" download>Excel</LinkButton><LinkButton href={dl("receipt_kinds", { format: "csv" })} variant="secondary" size="sm" download>CSV</LinkButton></div>
            <Table minWidth="min-w-[760px]">
              <thead><tr><Th>種類</Th><Th align="right">件数</Th>{stores.map((s) => <Th key={s.id} align="right">{s.shortName}</Th>)}<Th align="right">合計</Th><Th align="right">当月に銀行へ入金</Th></tr></thead>
              <tbody>
                {r.rows.map((x) => <Tr key={x.kind}><Td>{RECEIPT_KIND_LABEL[x.kind]}</Td><Td align="right">{x.count}</Td>{stores.map((s) => <Td key={s.id} align="right">{yen(x.byStore[s.id] ?? 0)}</Td>)}<Td align="right" className="font-medium">{yen(x.total)}</Td><Td align="right">{x.settledGross ? yen(x.settledGross) : "-"}</Td></Tr>)}
                <Tr><Td className="font-semibold">合計</Td><Td align="right" className="font-semibold">{r.rows.reduce((a, x) => a + x.count, 0)}</Td>{stores.map((s) => <Td key={s.id} align="right" className="font-semibold">{yen(r.rows.reduce((a, x) => a + (x.byStore[s.id] ?? 0), 0))}</Td>)}<Td align="right" className="font-semibold">{yen(r.total)}</Td><Td align="right" className="font-semibold">{yen(r.rows.reduce((a, x) => a + x.settledGross, 0))}</Td></Tr>
                {r.deductions.filter((x) => x.count).map((x) => <Tr key={x.kind}><Td className="text-ink-2">差し引かれた額: {RECEIPT_KIND_LABEL[x.kind]}</Td><Td align="right">{x.count}</Td>{stores.map((s) => <Td key={s.id} align="right">{yen(x.byStore[s.id] ?? 0)}</Td>)}<Td align="right">{yen(x.total)}</Td><Td align="right">-</Td></Tr>)}
              </tbody>
            </Table>
          </div>
        );
      })()}

      {view === "deposits" && <DepositsTab db={db} month={month} inScope={inScope} kind={sp.kind} href={(x) => `/finance/month?${qs({ view: "deposits", ...x })}`} xlsx={dl("deposits")} csv={dl("deposits", { format: "csv" })} />}

      {view === "materials" && <MaterialsTab db={db} user={user} month={month} inScope={inScope} here={here} xlsx={dl("transfers")} csv={dl("transfers", { format: "csv" })} />}

      {view === "bundle" && canExportAccounting(user) && (() => {
        const files = accountantFiles(db.settings, month);
        const exportsList = accountantExports(db.settings).filter((e) => e.month === month).slice(0, 5);
        const open = monthClose(db, user, month, today).filter((c) => c.state === "todo" && !closeMarks(db.settings, month)[c.id]);
        const docs: [string, string][] = [["ar_ledger", "売掛一覧 (コンパスと同じ形。カードなどは決済した日に減らす)"], ["ar_monthly", "売掛金・未収入金の月次の表"], ["uncollected", "未収入金の明細"], ["sales_summary", "月別売上集計表"], ["receipt_kinds", "入金の種類ごとの集計"], ["deposits", "入金の内訳 (通帳の入金ごとのお客様・案件・手数料)"], ["ap_monthly", "買掛一覧 (総合振込。集計・明細・区分ごと)"], ["ap_all", "買掛金・未払金の一覧"], ["pay_plan", "支払予定表"], ["transfer_detail", "総合振込の内訳 (仕入先・店舗・科目・手数料)"], ["cashbook", "現金出納帳 (店舗ごとのシート)"], ["transfer_slips", "振替伝票 (自動で作成。様式と明細)"], ["transfers", "材料移動"], ["card_purchases", "会社のカードの購入明細 (品目ごとの科目・店番・税率・非インボイス)"], ["ad_split", "広告宣伝費の内訳 (仕入先ごとの本部按分・店舗独自)"]];
        return (
          <div className="space-y-4">
            {open.length > 0 && <Note tone="warn">月末の確認に要確認の項目が {open.length} 件残っています ({open.slice(0, 3).map((c) => c.label).join("・")}{open.length > 3 ? " ほか" : ""})。<Link href={`/finance/month?${qs({ view: "close" })}`} className="text-accent hover:underline">月末の確認</Link>を済ませてから出力してください。</Note>}
            <Card>
              <CardHeader title={`${fmtMonth(month)} の資料一式`} description="全店舗の資料を 1 つの ZIP にまとめます (Excel と、下の添付の資料・月末の確認の結果)" />
              <LinkButton href={`/api/finance/month?doc=bundle&month=${month}`} download>資料一式を出力する (ZIP)</LinkButton>
              {exportsList.length > 0 && <p className="mt-2 text-xs text-ink-3">出力の記録: {exportsList.map((e) => `${fmtDateTime(e.at)} ${userName(e.by)} (${e.files} ファイル)`).join(" / ")}</p>}
              <h3 className="mb-1 mt-4 text-xs font-semibold text-ink-2">資料ごとに出力</h3>
              <ul className="grid grid-cols-1 gap-1 @2xl:grid-cols-2">
                {docs.map(([doc, label]) => <li key={doc} className="flex items-center gap-2 text-sm"><span className="min-w-0 flex-1">{label}</span><a href={`/api/finance/month?doc=${doc}&month=${month}`} download className="text-xs text-accent hover:underline">Excel</a><a href={`/api/finance/month?doc=${doc}&month=${month}&format=csv`} download className="text-xs text-accent hover:underline">CSV</a></li>)}
              </ul>
            </Card>
            <Card>
              <CardHeader title={`添付の資料 (${files.length} 件)`} description="金融機関の明細の PDF など、システムの外の資料を置くと、一式の ZIP に入ります。見られるのは本部スタッフ・管理者だけです。給与台帳は登録せず、税理士事務所へ個別にメールで送ります" />
              <ul className="mb-3 divide-y divide-line rounded-lg border border-line text-sm">
                {files.length === 0 && <li className="px-3 py-3 text-center text-xs text-ink-3">まだ資料はありません</li>}
                {files.map((f) => (
                  <li key={f.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                    <Badge tone="neutral" dot={false}>{f.kind}</Badge>
                    {isPayrollLedger(f) && <Badge tone="warn" dot={false}>一式に入りません</Badge>}
                    <a href={`/api/finance/files?month=${month}&id=${f.id}`} className="min-w-0 flex-1 truncate text-accent hover:underline">{f.name}</a>
                    <span className="text-xs text-ink-3">{Math.ceil(f.size / 1024).toLocaleString("ja-JP")} KB · {userName(f.by)} {fmtDateTime(f.at)}</span>
                    <form action={removeAccountantFile}><input type="hidden" name="month" value={month} /><input type="hidden" name="id" value={f.id} /><input type="hidden" name="returnTo" value={here} /><button type="submit" className="text-xs text-critical hover:underline">削除</button></form>
                  </li>
                ))}
              </ul>
              <form action={addAccountantFile} className="flex flex-wrap items-end gap-2">
                <input type="hidden" name="month" value={month} />
                <input type="hidden" name="returnTo" value={here} />
                <Field label="種類"><Select name="kind">{ACCOUNTANT_FILE_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}</Select></Field>
                <Field label="ファイル (1 回 4 MB まで)"><input type="file" name="files" multiple required className="field" accept=".pdf,.xlsx,.xls,.csv,.jpg,.jpeg,.png,.zip,.txt,.docx" /></Field>
                <Button type="submit" size="sm" variant="secondary">資料を置く</Button>
              </form>
            </Card>
          </div>
        );
      })()}

      {view === "opening" && manage && (() => {
        const o = arOpeningOf(db.settings);
        const rows = (o?.rows ?? []).filter((r) => sp.done === "1" || openingBalance(r) !== 0).sort((a, b) => openingBalance(b) - openingBalance(a));
        const left = (o?.rows ?? []).reduce((a, r) => a + openingBalance(r), 0);
        const paged = paginate(rows, sp.page);
        return (
          <div className="space-y-4">
            <Note>コンパスに残っている売掛金 (このシステムの請求書がないもの) を、売掛一覧の前残に入れるための残高です。コンパスの「売掛一覧」の CSV を取り込み、そのあとの入金をここに記録します。このシステムの請求書・入金・会計データは変わりません。取込のときに、お客様ごとにコンパスの当残から、このシステムで請求書・入金を管理している売上の分 (月末の売掛金・未収入金) を差し引き、二重にならないようにします。コンパスの残高に入っているカード・PayPay のお支払い済み・銀行への入金待ちの分 (以前の売上の決済) は未収入金の行に分け、売掛一覧ではなく未収入金の明細に出します (決済会社からの入金を消し込むと自動で減ります)。ほかの行も「種類」で未収入金にできます。</Note>
            <Card>
              <CardHeader title="コンパスの売掛一覧 (CSV) の取込" description={o ? `取込済み: ${fmtMonth(o.month)}末 ${o.rows.length} 件 · ${userName(o.by)} ${fmtDateTime(o.at)}。取り込み直すと残高を置き換えます (回収の記録は残ります)` : "まだ取り込んでいません"} />
              <form action={importArOpening} className="flex flex-wrap items-end gap-2">
                <NoEnterSubmit />
                <input type="hidden" name="returnTo" value={here} />
                <Field label="ファイル (CSV)"><input type="file" name="file" accept=".csv" required className="field" /></Field>
                <Field label="残高の時点の月 (空欄はファイルの対象年月)"><Input type="month" name="month" /></Field>
                <Button type="submit" size="sm">取り込む</Button>
              </form>
            </Card>
            {o && (
              <>
                {(() => {
                  const ck = openingChecks(db, o);
                  const storeName = (id?: string) => (id ? (db.stores.find((x) => x.id === id)?.shortName ?? id) : "");
                  return (
                    <>
                      {ck.totals.compass !== 0 && (
                        <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3">
                          <Stat label={`コンパスの${fmtMonth(o.month)}末の当残`} value={yen(ck.totals.compass)} />
                          <Stat label="うち このシステムで管理する分 (差し引いた額)" value={yen(ck.totals.systemShare)} sub="このシステムの請求書・入金の残高" />
                          <Stat label="引き継いだ残高" value={yen(ck.totals.opening)} sub={ck.totals.compass - ck.totals.systemShare === ck.totals.opening ? "当残 − 差し引いた額 と一致" : `当残 − 差し引いた額 との差 ${yen(ck.totals.opening - (ck.totals.compass - ck.totals.systemShare))}`} />
                        </div>
                      )}
                      {(ck.changed.length > 0 || ck.unassigned.length > 0) && (
                        <Card>
                          <CardHeader title="確かめること" description="取込のあとに変わったこと (毎回計算しています)" />
                          {ck.changed.length > 0 && (
                            <div className="text-sm">
                              <p className="font-medium">取込のあとに、このシステムの{fmtMonth(o.month)}末までの売上・入金が変わったお客様 ({ck.changed.length} 件)。コンパスの売掛一覧を取り込み直すと、差し引く額を計算し直します。</p>
                              <ul className="mt-1 list-disc pl-5 text-xs">{ck.changed.map((x) => <li key={x.row.id}>{openingLabel(x.row)}: 差し引いた額 {yen(x.saved)} → いまの計算 {yen(x.now)}</li>)}</ul>
                            </div>
                          )}
                          {ck.unassigned.length > 0 && (
                            <div className="mt-2 text-sm">
                              <p className="font-medium">{fmtMonth(o.month)}末に銀行への入金待ちで、未収入金の行に分けていない以前の売上の決済 ({ck.unassigned.length} 件 · {yen(ck.unassigned.reduce((a, t) => a + t.amount, 0))})</p>
                              <p className="text-xs text-ink-3">お客様のコンパスの残高がない (月末までに入金済み) か、お客様を決められなかった決済です。どのお客様の決済か分かれば、その行の「種類」を未収入金にしてください。</p>
                              <ul className="mt-1 list-disc pl-5 text-xs">{ck.unassigned.map((t) => <li key={t.id}>{fmtDate(t.date)} {t.provider === "paypay" ? "PayPay" : "カード"} {yen(t.amount)} {storeName(t.storeId)}</li>)}</ul>
                            </div>
                          )}
                        </Card>
                      )}
                    </>
                  );
                })()}
                <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4"><Stat label={`${fmtMonth(o.month)}末の残高`} value={yen(o.rows.reduce((a, r) => a + r.amount, 0))} /><Stat label="回収した額" value={yen(o.rows.reduce((a, r) => a + r.amount, 0) - left)} /><Stat label="残り" value={yen(left)} sub={`${o.rows.filter((r) => openingBalance(r) !== 0).length} 件`} /><Stat label="うち未収入金 (銀行への入金待ち)" value={yen(o.rows.filter((r) => r.waiting).reduce((a, r) => a + openingBalance(r), 0))} sub={`${o.rows.filter((r) => r.waiting && openingBalance(r) !== 0).length} 件`} /></div>
                <Table minWidth="min-w-[1000px]">
                  <thead><tr><Th>コード</Th><Th>得意先</Th><Th>種類</Th><Th>店舗</Th><Th align="right">コンパスの当残</Th><Th align="right">残高</Th><Th align="right">残り</Th><Th>回収の記録</Th></tr></thead>
                  <tbody>
                    {rows.length === 0 && <EmptyRow colSpan={8}>残っている残高はありません</EmptyRow>}
                    {paged.items.map((r) => (
                      <Tr key={r.id}>
                        <Td className="text-xs tnum">{r.code}</Td>
                        <Td>
                          {r.customerId ? <Link href={`/customers/${r.customerId}`} className="hover:text-accent">{openingLabel(r)}</Link> : <>{openingLabel(r)} <span className="text-[11px] text-ink-3">(お客様の登録とつながっていません)</span></>}
                          {r.txns?.length ? <div className="text-[11px] text-ink-3">以前の売上の決済 {r.txns.map((t) => `${fmtDate(t.date)} ${yen(t.amount)}`).join("・")}</div> : null}
                          {r.note ? <div className="text-[11px] text-ink-3">メモ: {r.note}</div> : null}
                        </Td>
                        <Td>
                          <form action={recordArOpening} className="flex items-center gap-1"><NoEnterSubmit /><input type="hidden" name="id" value={r.id} /><input type="hidden" name="intent" value="waiting" /><input type="hidden" name="returnTo" value={here} /><select name="waiting" defaultValue={r.waiting ?? ""} className="field h-7 w-auto py-0.5 text-xs" aria-label="種類"><option value="">売掛金</option>{Object.entries(UNCOLLECTED_LABEL).map(([k, v]) => <option key={k} value={k}>未収入金: {v}</option>)}</select><button type="submit" className="text-[11px] text-accent hover:underline">変更</button></form>
                        </Td>
                        <Td>
                          <form action={recordArOpening} className="flex items-center gap-1"><NoEnterSubmit /><input type="hidden" name="id" value={r.id} /><input type="hidden" name="intent" value="store" /><input type="hidden" name="returnTo" value={here} /><select name="storeId" defaultValue={r.storeId ?? ""} className="field h-7 w-auto py-0.5 text-xs" aria-label="店舗"><option value="">(未設定)</option>{db.stores.map((s) => <option key={s.id} value={s.id}>{s.shortName}</option>)}</select><button type="submit" className="text-[11px] text-accent hover:underline">変更</button></form>
                        </Td>
                        <Td align="right" className="text-xs">{r.compass ? <>{yen(r.compass.balance)}{r.systemShare ? <div className="text-[11px] text-ink-3">このシステムで管理 {yen(r.systemShare)}</div> : null}</> : r.txns?.length ? <span className="text-[11px] text-ink-3">(当残から分けた入金待ち)</span> : ""}</Td>
                        <Td align="right">{yen(r.amount)}</Td>
                        <Td align="right" className="font-medium">{yen(openingBalance(r))}</Td>
                        <Td className="text-xs">
                          {r.receipts.map((x) => <div key={x.id} className="flex items-center gap-2"><span>{fmtDate(x.date)} {x.method === "writeoff" ? "訂正・値引き" : PAYMENT_METHOD_LABEL[x.method]} {yen(x.amount)} {x.memo ?? ""}</span>{x.settleId ? <span className="text-[11px] text-ink-3">(入金の消込から)</span> : <form action={recordArOpening}><input type="hidden" name="id" value={r.id} /><input type="hidden" name="remove" value={x.id} /><input type="hidden" name="returnTo" value={here} /><button type="submit" className="text-[11px] text-critical hover:underline">取消</button></form>}</div>)}
                          {openingBalance(r) > 0 && (
                            <details><summary className="cursor-pointer text-accent">入金を記録</summary>
                              <form action={recordArOpening} className="mt-1 flex flex-wrap items-center gap-1">
                                <NoEnterSubmit />
                                <input type="hidden" name="id" value={r.id} /><input type="hidden" name="returnTo" value={here} />
                                <input type="date" name="date" defaultValue={today} max={today} className="field h-7 w-auto py-0.5 text-xs" aria-label="入金日" />
                                <input name="amount" defaultValue={openingBalance(r)} inputMode="numeric" className="field h-7 w-24 py-0.5 text-right text-xs" aria-label="金額" />
                                <select name="method" defaultValue="transfer" className="field h-7 w-auto py-0.5 text-xs" aria-label="方法">{Object.entries(PAYMENT_METHOD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}<option value="writeoff">訂正・値引き</option></select>
                                <input name="memo" placeholder="メモ" className="field h-7 w-28 py-0.5 text-xs" aria-label="メモ" />
                                <button type="submit" className="rounded border border-line px-2 py-0.5 hover:bg-subtle">記録</button>
                              </form>
                            </details>
                          )}
                        </Td>
                      </Tr>
                    ))}
                  </tbody>
                </Table>
                <Pager paged={paged} path="/finance/month" sp={sp} />
                <p className="text-xs"><Link href={`${here}${sp.done === "1" ? "" : "&done=1"}`} className="text-accent hover:underline">{sp.done === "1" ? "残っているものだけを表示" : "回収の済んだものも表示"}</Link></p>
                <Note>現金で受け取ったときは、現金出納帳にも「請求書のない売掛金の回収」として記帳してください (ここは残高の管理だけで、現金出納帳には記帳しません)。</Note>
              </>
            )}
          </div>
        );
      })()}
    </div>
  );
}
