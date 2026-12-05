import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditSuppliers, canPay, canTakeOverPayables } from "@/lib/auth/permissions";
import { applyTakeover, discardTakeover, readTakeoverFiles, saveTakeoverFixes, undoTakeover } from "@/lib/actions/takeover";
import { BOOK_AS_LABEL, PAY_PLAN_SECTION_LABEL, PURCHASE_STATUS } from "@/lib/constants";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { latestBilledMonth, planTakeover } from "@/lib/payables/takeover";
import { readTakeoverBatch } from "@/lib/payables/takeover-batch";
import { readPurchaseImport, readStatementImport } from "@/lib/payables/import-store";
import { fmtDate, fmtMonth, toDateKey, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Flash, LinkButton, Note, PageHeader, Select, Stat, Table, Td, Textarea, Th, Tr } from "@/components/ui";
import { PurchaseImportSection, StatementSection } from "./november";

const ACTION = { create: { label: "新しく登録", tone: "accent" }, fill: { label: "空の項目を入れる", tone: "warn" }, same: { label: "登録済み", tone: "neutral" } } as const;

/** 仕入先と以前の買掛残高の引き継ぎ (従来の「買掛一覧」+「支払予定表」、または「買掛支払管理」の Excel から。確かめてから取り込む) */
export default async function TakeoverPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canEditSuppliers(user)) redirect("/payables?err=" + encodeURIComponent("仕入先と買掛残高の引き継ぎは本部スタッフ・管理者が行います。"));
  const db = getDb();
  const today = toDateKey(new Date());
  const admin = canTakeOverPayables(user);
  const batch = await readTakeoverBatch(sp.batch);
  const latest = batch ? latestBilledMonth(batch.file) : undefined;
  const months = batch ? batch.file.months.filter((m) => batch.file.lines.some((l) => l.months[m]?.bill || l.months[m]?.balance) && m < today.slice(0, 7)).slice(-6) : [];
  const month = batch && sp.month && batch.file.months.includes(sp.month) ? sp.month : (latest && latest < today.slice(0, 7) ? latest : months.at(-1)) ?? "";
  const plan = batch && month ? planTakeover(db, batch.file, month, today, batch.overrides ?? []) : undefined;
  const [purchaseBatch, statementBatch] = await Promise.all([readPurchaseImport(sp.pi), readStatementImport(sp.st)]);
  const fixes = plan?.checks.filter((c) => c.fixed) ?? [];
  const fixText = (batch?.overrides ?? []).map((o) => [o.supplier, o.amount, o.reason, o.store, o.account].filter((v) => v != null && v !== "").join(", ")).join("\n");
  const stores = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.shortName || s.name]));
  const taken = db.purchases.filter(isOpeningPurchase).sort((a, b) => a.invoiceDate.localeCompare(b.invoiceDate) || a.number.localeCompare(b.number));
  const supplierName = new Map(db.suppliers.map((s) => [s.id, s.name]));
  const count = (a: keyof typeof ACTION) => plan?.suppliers.filter((s) => s.action === a).length ?? 0;
  const fresh = plan?.openings.filter((o) => !o.exists) ?? [];
  const diffs = plan?.checks.filter((c) => c.diff) ?? [];

  return (
    <div className="space-y-4">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="仕入先と以前の買掛残高の引き継ぎ" description="従来の「買掛一覧」と「支払予定表」の Excel から、仕入先 (支払条件・手数料) と、まだ払っていない請求の残高を取り込みます。続けて、その翌月の仕入の一覧と、銀行の総合振込の明細も取り込めます。読み込んだだけでは何も登録しません" back={{ href: "/payables", label: "支払の管理" }} actions={<LinkButton href="/suppliers" variant="secondary">仕入先の一覧</LinkButton>} />

      <Card>
        <CardHeader title="① Excel を読み込む" description="従来の「買掛一覧」(月のシート「8.11」など。一番新しい月のシートを読みます) と「支払予定表」(月のシート「2026.12」など。振込手数料一覧と欄の並び) を一緒に選んでください。「買掛支払管理」(取引先マスター・月別買掛入力) も読めます" />
        {batch ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="min-w-0 flex-1">{batch.files.join("・")} <span className="text-xs text-ink-3">({batch.file.kind === "ledger" ? `買掛一覧「${batch.file.ledgerSheet}」のシート・` : ""}仕入先 {batch.file.suppliers.length} 社・月別の行 {batch.file.lines.length} 行{batch.file.planSheet ? `・支払予定表 ${batch.file.planSheet} の名前 ${batch.file.plan.length} 件` : ""})</span></span>
            <form action={discardTakeover}><input type="hidden" name="batch" value={batch.id} /><Button type="submit" size="sm" variant="ghost">読み込んだ表を消す</Button></form>
          </div>
        ) : (
          <form action={readTakeoverFiles} className="flex flex-wrap items-end gap-2" data-testid="takeover-upload">
            <NoEnterSubmit />
            <Field label="Excel (.xlsx。1 つ 4.2 MB まで・合わせて 4.3 MB まで)"><input type="file" name="files" accept=".xlsx" multiple required className="field" /></Field>
            <Button type="submit" size="sm">読み込んで確かめる</Button>
          </form>
        )}
      </Card>

      {batch && plan && (
        <>
          <AutoApplyForm action="/payables/takeover" key={month} className="flex flex-wrap items-end gap-2" label="引き継ぐ月" testId="takeover-month">
            <input type="hidden" name="batch" value={batch.id} />
            <Field label="以前の買掛残高の月末" hint={batch.file.kind === "ledger" ? "買掛一覧のこの月の「残」を、請求の月ごとの支払待ちの請求書にします" : "この月末にまだ払っていない請求を引き継ぎます"}>
              <Select name="month" defaultValue={month}>{[...new Set([...months, month])].filter(Boolean).sort().map((m) => <option key={m} value={m}>{fmtMonth(m)}末</option>)}</Select>
            </Field>
            <button type="submit" className="sr-only">表示</button>
          </AutoApplyForm>
          <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
            <Stat label="仕入先" value={`${plan.suppliers.length} 社`} sub={`新しく登録 ${count("create")} · 空の項目を入れる ${count("fill")} · 登録済み ${count("same")}`} />
            <Stat label={`${fmtMonth(month)}末の買掛残高 (表)`} value={yen(plan.totals.workbook)} sub={`${plan.checks.length} 社`} />
            <Stat label="引き継ぐ請求の合計" value={yen(plan.totals.opening)} sub={`${plan.openings.length} 件${fresh.length !== plan.openings.length ? ` (うち登録済み ${plan.openings.length - fresh.length} 件)` : ""}`} />
            <Stat label="差" value={yen(plan.totals.diff)} tone={plan.totals.diff || diffs.length ? "critical" : undefined} sub={diffs.length ? `${diffs.length} 社で違います` : "すべての仕入先で一致"} />
          </div>
          {plan.blocked && <Note tone="warn">買掛残高は取り込めません: {plan.blocked}。</Note>}
          {plan.problems.length > 0 && (
            <Card>
              <CardHeader title={`確かめること (${plan.problems.length} 件)`} />
              <ul className="list-disc space-y-1 pl-5 text-sm text-ink-2" data-testid="takeover-problems">{plan.problems.slice(0, 60).map((p) => <li key={p}>{p}</li>)}</ul>
            </Card>
          )}
          {diffs.length > 0 && (
            <Table minWidth="min-w-[560px]">
              <thead><tr><Th>コード</Th><Th>残高の違う仕入先</Th><Th align="right">表の残高</Th><Th align="right">引き継ぐ請求</Th><Th align="right">差</Th></tr></thead>
              <tbody>{diffs.map((c) => <Tr key={c.code}><Td>{c.code}</Td><Td>{c.name}</Td><Td align="right">{yen(c.fixed?.amount ?? c.workbook)}</Td><Td align="right">{yen(c.opening)}</Td><Td align="right" className="text-critical">{yen(c.diff)}</Td></Tr>)}</tbody>
            </Table>
          )}
          {fixes.length > 0 && (
            <Table minWidth="min-w-[640px]">
              <thead><tr><Th>コード</Th><Th>残高を手直しする仕入先</Th><Th align="right">表の残高</Th><Th align="right">引き継ぐ残高</Th><Th>理由</Th></tr></thead>
              <tbody>{fixes.map((c) => <Tr key={c.code}><Td>{c.code}</Td><Td>{c.name}</Td><Td align="right">{yen(c.workbook)}</Td><Td align="right" className="font-medium">{yen(c.fixed?.amount ?? 0)}</Td><Td className="text-xs text-ink-2">{c.fixed?.reason}</Td></Tr>)}</tbody>
            </Table>
          )}
          <Card>
            <CardHeader title="② 仕入先" description="登録済みの仕入先 (同じ取引先コード・同じ名前) は、空の項目だけを入れます。名前・口座・連絡先は変えません" />
            <div className="max-h-[28rem] overflow-y-auto">
              <Table minWidth="min-w-[900px]">
                <thead><tr><Th>コード</Th><Th>仕入先</Th><Th>取り込み</Th><Th>支払条件</Th><Th>手数料</Th><Th>取扱品目・区分</Th><Th>支払予定表の欄</Th></tr></thead>
                <tbody>
                  {plan.suppliers.map((s) => (
                    <Tr key={s.code}>
                      <Td>{s.code}</Td>
                      <Td>{s.supplierId ? <Link href={`/suppliers/${s.supplierId}`} className="text-accent hover:underline">{s.registeredAs ?? s.name}</Link> : s.name}{s.registeredAs && <span className="block text-xs text-ink-3">表の名前: {s.name}</span>}{s.values.payProfile.nonInvoice && <span className="ml-1 text-xs text-warn-ink">非インボイス</span>}</Td>
                      <Td><Badge tone={ACTION[s.action].tone} dot={false}>{ACTION[s.action].label}</Badge>{s.fills.length > 0 && <span className="mt-0.5 block text-xs text-ink-3">{s.fills.join("・")}</span>}</Td>
                      <Td>{s.values.paymentTerms || "-"}</Td>
                      <Td>{s.values.payProfile.fee != null ? `${yen(s.values.payProfile.fee)} ${s.values.payProfile.feeBearer === "theirs" ? "先方" : s.values.payProfile.feeBearer === "ours" ? "当方" : ""}` : "-"}</Td>
                      <Td>{s.values.category === "未分類" ? "-" : s.values.category}{s.values.payProfile.bookAs && <span className="block text-xs text-ink-3">{BOOK_AS_LABEL[s.values.payProfile.bookAs]}</span>}</Td>
                      <Td>{s.values.payProfile.planGroup ? `${PAY_PLAN_SECTION_LABEL[s.values.payProfile.planGroup]} ${s.values.payProfile.planOrder ?? ""}` : "自動"}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </div>
            <form action={applyTakeover} className="mt-3 flex flex-wrap items-center gap-3" data-testid="takeover-suppliers">
              <NoEnterSubmit />
              <input type="hidden" name="batch" value={batch.id} />
              <input type="hidden" name="month" value={month} />
              <input type="hidden" name="what" value="suppliers" />
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirm" className="h-4 w-4" /> 仕入先の内容を確かめました</label>
              <Button type="submit" variant="secondary">仕入先だけを登録する</Button>
            </form>
          </Card>
          <Card id="openings">
            <CardHeader title={`③ ${fmtMonth(month)}末の買掛残高 (${plan.openings.length} 件・${yen(plan.totals.opening)})`} description="仕入先 × 請求の月 × 区分ごとに、支払承認済み (支払待ち) の仕入請求書にします。買掛一覧・支払予定表・総合振込に入り、仕入・経費の計上 (会計データ・経営ダッシュボード・管理会計) には数えません" />
            <div className="max-h-[28rem] overflow-y-auto">
              <Table minWidth="min-w-[860px]">
                <thead><tr><Th>コード</Th><Th>仕入先</Th><Th>請求の月</Th><Th>支払予定日</Th><Th>区分</Th><Th>店舗・科目</Th><Th align="right">金額</Th></tr></thead>
                <tbody>
                  {plan.openings.length === 0 && <EmptyRow colSpan={7}>この月末に残っている請求はありません</EmptyRow>}
                  {plan.openings.map((o) => <Tr key={o.id}><Td>{o.code}</Td><Td>{o.name}{o.exists && <span className="ml-1 text-xs text-ink-3">(登録済み)</span>}</Td><Td>{fmtMonth(o.billed)}</Td><Td className={o.dueDate < today ? "text-critical" : ""}>{fmtDate(o.dueDate)}</Td><Td>{BOOK_AS_LABEL[o.book]}</Td><Td className="text-xs text-ink-2">{o.splits.map((x) => `${stores.get(x.storeId) ?? x.storeId} ${x.account} ${yen(x.amount)}`).join(" / ")}</Td><Td align="right" className="font-medium">{yen(o.amount)}{o.fixed && <span className="block text-[11px] font-normal text-warn-ink">表 {yen(o.fixed.table)} から手直し</span>}</Td></Tr>)}
                </tbody>
              </Table>
            </div>
            {admin && (
              <details className="mt-3" open={fixes.length > 0 || undefined}>
                <summary className="cursor-pointer text-xs text-accent">表の残高を手直しする{fixes.length ? ` (${fixes.length} 件)` : ""}</summary>
                <form action={saveTakeoverFixes} className="mt-2 space-y-2" data-testid="takeover-fixes">
                  <NoEnterSubmit />
                  <input type="hidden" name="batch" value={batch.id} />
                  <input type="hidden" name="month" value={month} />
                  <Field label="手直しする仕入先" hint="1 行に「取引先コードか名前, 正しい月末の残高, 理由」。行が 2 つ以上ある仕入先は「, 店舗, 科目」も。理由は変更履歴と請求書の摘要に残ります。空にすると手直しを外します"><Textarea name="fixes" rows={3} defaultValue={fixText} /></Field>
                  <Button type="submit" size="sm" variant="secondary">手直しを入れて確かめ直す</Button>
                </form>
              </details>
            )}
            {admin ? (
              <form action={applyTakeover} className="mt-3 flex flex-wrap items-center gap-3" data-testid="takeover-openings">
                <NoEnterSubmit />
                <input type="hidden" name="batch" value={batch.id} />
                <input type="hidden" name="month" value={month} />
                <input type="hidden" name="what" value="openings" />
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirm" className="h-4 w-4" /> 仕入先と買掛残高の内容を確かめました (表の残高との差 {yen(plan.totals.diff)})</label>
                <Button type="submit" disabled={Boolean(plan.blocked) || !fresh.length}>仕入先と買掛残高を引き継ぐ</Button>
              </form>
            ) : <p className="mt-3 text-sm text-ink-3">買掛残高の引き継ぎ (支払待ちの請求書の登録) は管理者が行います。</p>}
          </Card>
        </>
      )}

      <PurchaseImportSection db={db} admin={admin} batch={purchaseBatch} today={today} />
      <StatementSection db={db} can={canPay(user) && canEditSuppliers(user)} batch={statementBatch} />

      {taken.length > 0 && (
        <Card>
          <CardHeader title={`引き継いだ買掛残高 (${taken.length} 件・${yen(taken.reduce((a, p) => a + p.amount, 0))})`} description={`未払い ${yen(taken.filter((p) => p.status !== "paid").reduce((a, p) => a + p.amount, 0))} · 支払済み ${yen(taken.filter((p) => p.status === "paid").reduce((a, p) => a + p.amount, 0))}`} />
          <div className="max-h-80 overflow-y-auto">
            <Table minWidth="min-w-[640px]">
              <thead><tr><Th>番号</Th><Th>仕入先</Th><Th>請求日</Th><Th>支払予定日</Th><Th>状態</Th><Th align="right">金額</Th></tr></thead>
              <tbody>{taken.map((p) => <Tr key={p.id}><Td><Link href={`/purchases/${p.id}`} className="text-accent hover:underline">{p.number}</Link></Td><Td>{supplierName.get(p.supplierId)}</Td><Td>{fmtDate(p.invoiceDate)}</Td><Td>{fmtDate(p.scheduledPayDate ?? p.dueDate)}</Td><Td><Badge tone={PURCHASE_STATUS[p.status].tone}>{PURCHASE_STATUS[p.status].label}</Badge></Td><Td align="right">{yen(p.amount)}</Td></Tr>)}</tbody>
            </Table>
          </div>
          {admin && (
            <form action={undoTakeover} className="mt-3 flex flex-wrap items-center gap-3" data-testid="takeover-undo">
              <NoEnterSubmit />
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirm" className="h-4 w-4" /> 引き継いだ買掛残高 (未払い) を取り消します</label>
              <Button type="submit" variant="ghost" size="sm" className="text-critical">取り消す</Button>
            </form>
          )}
        </Card>
      )}
    </div>
  );
}
