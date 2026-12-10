import Link from "@/components/ui/Link";
import { CashExtras } from "@/components/finance/CashExtras";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { ArMatchPicker } from "@/components/finance/ArMatchPicker";
import { PayMatchPicker } from "@/components/finance/PayMatchPicker";
import { arCandidates, unlinkedCashReceipts } from "@/lib/cash-ar-match";
import { cancelPayment } from "@/lib/actions/payments";
import { CashEntryFields, type CashAccountChoice, type CashMarkChoice } from "@/components/finance/CashEntryFields";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canCorrectPayment, canEditCashEntry, canEditCashMarks, canExportAccounting, canManageCashAccounts, canSeeAllStores, canViewCashbook } from "@/lib/auth/permissions";
import { userName } from "@/lib/db/queries";
import { fmtDate, fmtMonth, toDateKey, yen } from "@/lib/format";
import { CASH_IN_ACCOUNTS, CASH_OUT_ACCOUNTS, CASH_SOURCE_LABEL } from "@/lib/constants";
import { accountChoices, cashAccountsOf, recentDescriptions, type CashAccountMaster, type CashDirection } from "@/lib/cash-accounts";
import { cashBalance, cashMonth } from "@/lib/cashbook";
import { burdenDefaults, cashMarksOf, isMarkAccount, isMarkEntry, storeNumbers } from "@/lib/cash-marks";
import { bankOfEntry } from "@/lib/cash-bank";
import { createCashEntry, deleteCashEntry, reconcileCashEntry, updateCashEntry, updateCashMarks } from "@/lib/actions/cashbook";
import type { CashEntry, StoreId } from "@/lib/db/types";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Flash, Input, LinkButton, Note, PageHeader, Select, Stat, Table, Td, Th, Tr } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

export default async function CashbookPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const all = canSeeAllStores(user);
  // 管理者・本部の初期表示は店舗の並びの最初の店舗 (= 合志店。お客様のご要望 2026-12-02「■1」。以前は本部)。店舗を選ぶとすぐ切り替わる
  const firstStore = db.stores.find((s) => s.kind !== "hq")?.id ?? "hq";
  const storeId = (all && db.stores.some((s) => s.id === sp.store) ? sp.store : all ? firstStore : user.storeId) as StoreId;
  const today = toDateKey(new Date());
  const month = /^\d{4}-\d{2}$/.test(sp.month ?? "") ? sp.month! : today.slice(0, 7);
  const book = cashMonth(db.cashEntries, storeId, month);
  const store = db.stores.find((s) => s.id === storeId);
  const hasOpening = db.cashEntries.some((c) => c.storeId === storeId && c.source === "opening");
  const editId = sp.edit;
  const returnTo = `/cashbook?store=${storeId}&month=${month}`;
  // 勘定科目・摘要のマスター (お客様のご要望 2026-12-01「■2」): 科目を選ぶと摘要の候補が出る
  const master = cashAccountsOf(db.settings);
  const choicesOf = (d: CashDirection, current?: string) => accountOptions(master, db.cashEntries, storeId, d, current);
  const canFix = canCorrectPayment(user, storeId);
  const paymentIds = new Set(db.payments.map((p) => p.id));
  // 売掛金に反映されていない入金 (手で記帳した「売掛金回収」で、請求書の入金になっていない行。お客様のご要望 2026-12-02「■3」)
  const unlinked = unlinkedCashReceipts(db, storeId);
  const canBook = canViewCashbook(user, storeId);
  // 店番・税率・インボイス (税理士に渡す現金出納帳の欄。2026-12-04)
  const numbers = storeNumbers(db);
  const marksOf = cashMarksOf(db);
  const markStores = [...db.stores].filter((s) => !s.closedOn).sort((a, b) => (numbers.get(a.id) ?? 0) - (numbers.get(b.id) ?? 0)).map((s) => ({ id: s.id as string, label: `${numbers.get(s.id)} ${s.kind === "hq" ? "本部" : s.name}` }));
  const markChoice = (accounts: CashAccountChoice[]): CashMarkChoice => {
    const names = accounts.map((a) => a.name);
    return { stores: markStores, accounts: names.filter(isMarkAccount), defaults: burdenDefaults(db.cashEntries, storeId, names) };
  };
  const outChoices = choicesOf("out");
  // 銀行への預け入れ・引き出しの科目と、これまでに書いた口座の名前
  const bankAccounts: string[] = [CASH_OUT_ACCOUNTS[0], CASH_IN_ACCOUNTS[2]];
  const banks = [...new Set(db.cashEntries.filter((c) => c.source === "manual" && bankAccounts.includes(c.account)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((c) => bankOfEntry(c).bank).filter((x): x is string => Boolean(x)))].slice(0, 12);

  return (
    // key = 店舗: 店舗の切り替えは画面の中の移動 (AutoApplyForm の router.push) なので、入力欄の状態 (金種表の枚数・記帳の科目や店番) が
    // 前の店舗のまま残らないように、店舗が変わったら画面の欄をすべて作り直す (お客様のご連絡 2026-12-10)
    <div key={storeId}>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="現金出納帳"
        description="店舗の手元現金の入出金。お客様からの現金は、ここに記帳したときに入金が確定し、売掛金が消し込まれます (下の「現金の入金予定」から記帳)。現金の経費の精算、仕入の現金払いは自動で記帳されます。銀行への預け入れ・小口現金の補充などもここで記帳します"
        actions={
          <>
            <LinkButton href={`/cashbook/accounts?returnTo=${encodeURIComponent(returnTo)}`} variant="secondary" size="sm">
              {canManageCashAccounts(user) ? "勘定科目・摘要の登録" : "勘定科目・摘要の一覧"}
            </LinkButton>
            {canExportAccounting(user) && <LinkButton href={`/api/accounting?kind=cashbook&store=${storeId}&from=${month}-01&to=${month}-31`} variant="secondary" size="sm" download>この月の出納帳 (CSV)</LinkButton>}
          </>
        }
      />
      {/* 店舗・月は選んだらすぐ表示する (「表示」を押さない。お客様のご要望 2026-12-02「■1」) */}
      <AutoApplyForm action="/cashbook" key={`${storeId}:${month}`} className="mb-4 flex flex-wrap items-end gap-2" label="現金出納帳の店舗と月" testId="cashbook-filter">
        {all ? (
          <Field label="店舗">
            <Select name="store" defaultValue={storeId}>
              {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
        ) : (
          <input type="hidden" name="store" value={storeId} />
        )}
        <Field label="月"><Input type="month" name="month" defaultValue={month} /></Field>
        {/* Enter キー・読み上げのために残す (画面には出さない) */}
        <button type="submit" className="sr-only">表示</button>
        <span className="ml-2 flex gap-2 pb-2 text-xs">
          <Link href={`/cashbook?store=${storeId}&month=${shiftMonth(month, -1)}`} className="text-accent hover:underline">← 前月</Link>
          <Link href={`/cashbook?store=${storeId}&month=${shiftMonth(month, 1)}`} className="text-accent hover:underline">翌月 →</Link>
        </span>
      </AutoApplyForm>
      {!hasOpening && <Note tone="warn">{store?.name} の残高の起点 (繰越) が未登録です。帳簿を始める日の手元現金の額を「繰越」で登録すると、残高が実際の現金と合います。</Note>}
      {book.start && book.rows.some((r) => r.beforeStart) && (
        <Note>{store?.name} の帳簿は {fmtDate(book.start)} の繰越から始まります。それより前の日付の記帳 (灰色の行) は繰越の額に含まれているため、残高・合計に数えていません。</Note>
      )}
      <div className="my-4 grid grid-cols-2 gap-3 @3xl:grid-cols-5">
        <Stat label="前月からの繰越" value={yen(book.opening)} />
        <Stat label={`${fmtMonth(month)}の入金`} value={yen(book.totalIn)} />
        <Stat label={`${fmtMonth(month)}の出金`} value={yen(book.totalOut)} />
        <Stat label="月末の残高" value={yen(book.closing)} tone={book.closing < 0 ? "critical" : undefined} />
        <Stat label="今日の残高" value={yen(cashBalance(db.cashEntries, storeId, today))} />
      </div>
      {unlinked.length > 0 && (
        <Card id="cash-unlinked" className="mb-4 border-critical/40">
          <CardHeader title={`売掛金に反映されていない入金 (${unlinked.length} 件 ${yen(unlinked.reduce((a, c) => a + c.amount, 0))})`} description="現金出納帳に「売掛金回収」として手で記帳した入金のうち、請求書の入金になっていないもの (売掛金が残ったままです)。請求書を選んで「消し込む」と、この行が請求書の入金になります (行は増えません)" />
          <ul className="divide-y divide-line rounded-lg border border-line text-sm">
            {unlinked.map((c) => {
              const found = arCandidates(db, storeId, { name: c.counterparty ?? c.description, amount: c.amount });
              return (
                <li key={c.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="cash-unlinked-row">
                  <span className="text-xs tnum text-ink-2">{fmtDate(c.date)}</span>
                  <span className="font-mono text-[11px] text-ink-3">{c.number}</span>
                  <span className="min-w-0 flex-1">{c.counterparty ?? "(相手先なし)"} <span className="text-xs text-ink-3">{c.description}</span></span>
                  <span className="font-semibold tnum">{yen(c.amount)}</span>
                  {canBook && (
                    <form action={reconcileCashEntry.bind(null, c.id)} className="flex w-full flex-wrap items-center gap-1.5 @3xl:w-auto">
                      <input type="hidden" name="returnTo" value={returnTo} />
                      <select name="invoiceId" defaultValue={found.length === 1 || found[0]?.amountMatch ? found[0].invoiceId : ""} className="field h-8 w-auto max-w-full py-1 text-xs" aria-label="消し込む請求書">
                        <option value="">{found.length ? "請求書を選ぶ" : "候補の請求書がありません"}</option>
                        {found.map((f) => <option key={f.invoiceId} value={f.invoiceId}>{f.customer} 様 {f.number} 残り {yen(f.remaining)}{f.amountMatch ? " (金額が一致)" : ""}</option>)}
                      </select>
                      <button type="submit" className="rounded-lg border border-accent/40 px-2 py-1 text-xs font-medium text-accent hover:bg-accent-soft">消し込む</button>
                      <button type="submit" name="none" value="1" className="rounded-lg border border-line px-2 py-1 text-xs text-ink-2 hover:bg-subtle">請求書なし (以前の売掛金)</button>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      {/* 現金の入金予定 (記帳すると入金確定。お客様のご要望 2026-12-02「■2」)・金種表 (2026-11-29「■1」) */}
      <CashExtras db={db} user={user} storeId={storeId} today={today} returnTo={returnTo} />
      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-3">
        <div className="@4xl:col-span-2">
          <Table minWidth="min-w-[720px]">
            <thead>
              <tr>
                <Th>日付</Th>
                <Th>科目・摘要</Th>
                <Th align="right">入金</Th>
                <Th align="right">出金</Th>
                <Th align="right">残高</Th>
                <Th>記帳</Th>
              </tr>
            </thead>
            <tbody>
              <Tr>
                <Td className="text-xs text-ink-3">{fmtDate(`${month}-01`)}</Td>
                <Td className="text-xs text-ink-3">前月からの繰越</Td>
                <Td />
                <Td />
                <Td align="right" className="font-medium">{yen(book.opening)}</Td>
                <Td />
              </Tr>
              {book.rows.length === 0 && <EmptyRow colSpan={6}>この月の記帳はありません</EmptyRow>}
              {book.rows.map(({ entry: c, balance, beforeStart }) => (
                <Tr key={c.id} className={beforeStart ? "bg-subtle text-ink-3" : undefined}>
                  <Td className="text-xs tnum">{fmtDate(c.date)}<div className="font-mono text-[10px] text-ink-3">{c.number}</div></Td>
                  <Td>
                    <div className={`text-sm ${beforeStart ? "text-ink-3" : "text-ink"}`}>{c.account}{c.counterparty ? <span className="text-xs text-ink-3"> · {c.counterparty}</span> : null}</div>
                    <div className="text-xs text-ink-3">{c.description}</div>
                    {isMarkEntry(c) && <MarkTags marks={marksOf(c)} numbers={numbers} />}
                  </Td>
                  <Td align="right" className={beforeStart ? "text-ink-3" : "text-good-ink"}>{c.direction === "in" ? yen(c.amount) : ""}</Td>
                  <Td align="right" className={beforeStart ? "text-ink-3" : "text-critical-ink"}>{c.direction === "out" ? yen(c.amount) : ""}</Td>
                  <Td align="right" className={beforeStart ? "text-xs text-ink-3" : `font-medium ${balance < 0 ? "text-critical" : ""}`}>{beforeStart ? "繰越より前 (数えない)" : yen(balance)}</Td>
                  <Td className="text-xs">
                    <Badge tone={c.source === "manual" ? "neutral" : c.source === "opening" ? "accent" : "info"} dot={false}>{CASH_SOURCE_LABEL[c.source]}</Badge>
                    <div className="text-[11px] text-ink-3">{userName(c.recordedBy)}</div>
                    {/* 入金から記帳した行の訂正 (お客様のご要望 2026-12-02「■3」: 誤って記帳した・金額や支払方法が違った)。
                        入金を取り消し、売掛金の消込も戻す (打ち消しの行を入れる)。「現金の入金予定」に戻るので、正しい内容で記帳し直す */}
                    {c.source === "payment" && c.sourceId && canFix && paymentIds.has(c.sourceId) && (
                      <details className="mt-1 text-[11px]">
                        <summary className="cursor-pointer text-accent">訂正 (取り消してやり直す)</summary>
                        <form action={cancelPayment.bind(null, c.sourceId)} className="mt-1 space-y-1">
                          <NoEnterSubmit />
                          <input type="hidden" name="returnTo" value={`${returnTo}#cash-expected`} />
                          <input name="reason" required maxLength={200} placeholder="理由 (例: 金額の誤り)" className="field h-7 py-0.5 text-[11px]" aria-label="取り消す理由" />
                          <button type="submit" className="rounded border border-critical/40 px-1.5 py-0.5 text-critical-ink hover:bg-critical-soft">入金を取り消す</button>
                        </form>
                      </details>
                    )}
                    {isMarkEntry(c) && c.source !== "manual" && canEditCashMarks(user, c) && (() => {
                      const m = marksOf(c);
                      return (
                        <details className="mt-1 text-[11px]">
                          <summary className="cursor-pointer text-accent">店番・税率・インボイス</summary>
                          <form action={updateCashMarks.bind(null, c.id)} className="mt-1 space-y-1">
                            <NoEnterSubmit />
                            <input type="hidden" name="returnTo" value={returnTo} />
                            <input type="hidden" name="marksSent" value="1" />
                            <select name="burdenStoreId" defaultValue={m.burden.length === 1 ? m.burden[0] : ""} className="field h-7 py-0.5 text-[11px]" aria-label="店番">
                              <option value="">元の記録のとおり</option>
                              {markStores.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
                            </select>
                            <label className="flex items-center gap-1"><input type="checkbox" name="reducedTax" value="1" defaultChecked={m.reduced} />軽減税率 8%</label>
                            <label className="flex items-center gap-1"><input type="checkbox" name="nonInvoice" value="1" defaultChecked={m.nonInvoice} />非インボイス</label>
                            <button type="submit" className="rounded border border-accent/40 px-1.5 py-0.5 text-accent hover:bg-accent-soft">保存</button>
                          </form>
                        </details>
                      );
                    })()}
                    {canEditCashEntry(user, c) && (
                      <div className="mt-1 flex gap-2">
                        {(c.source === "manual" || c.source === "opening") && <Link href={`${returnTo}&edit=${c.id}`} className="text-[11px] text-accent hover:underline">修正</Link>}
                        <form action={deleteCashEntry.bind(null, c.id)}>
                          <input type="hidden" name="returnTo" value={returnTo} />
                          <button type="submit" className="text-[11px] text-critical hover:underline">削除</button>
                        </form>
                      </div>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
          {book.byAccount.length > 0 && (
            <Card className="mt-4">
              <CardHeader title="科目別の集計" description={`${fmtMonth(month)} · ${store?.name}`} />
              <table className="w-full text-sm">
                <thead><tr className="bg-subtle text-xs text-ink-2"><th className="px-3 py-1.5 text-left font-medium">科目</th><th className="px-3 py-1.5 text-right font-medium">入金</th><th className="px-3 py-1.5 text-right font-medium">出金</th></tr></thead>
                <tbody>
                  {book.byAccount.map((a) => (
                    <tr key={a.account} className="border-t border-line"><td className="px-3 py-1.5">{a.account}</td><td className="px-3 py-1.5 text-right tnum">{a.in ? yen(a.in) : "-"}</td><td className="px-3 py-1.5 text-right tnum">{a.out ? yen(a.out) : "-"}</td></tr>
                  ))}
                  <tr className="border-t border-line font-medium"><td className="px-3 py-1.5">合計</td><td className="px-3 py-1.5 text-right tnum">{yen(book.totalIn)}</td><td className="px-3 py-1.5 text-right tnum">{yen(book.totalOut)}</td></tr>
                </tbody>
              </table>
            </Card>
          )}
        </div>
        <div className="space-y-4">
          {(() => {
            const editing = editId ? db.cashEntries.find((c) => c.id === editId && c.storeId === storeId) : undefined;
            if (editing && canEditCashEntry(user, editing) && (editing.source === "manual" || editing.source === "opening")) {
              return (
                <Card>
                  <CardHeader title={`${editing.number} を修正`} action={<Link href={returnTo} className="text-xs text-ink-3 hover:underline">閉じる</Link>} />
                  <form action={updateCashEntry.bind(null, editing.id)} className="space-y-2">
                    <NoEnterSubmit />
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <CashEntryFields direction={editing.direction} opening={editing.source === "opening"} editing values={editing} accounts={choicesOf(editing.direction, editing.account)} today={today} marks={markChoice(choicesOf(editing.direction, editing.account))} bankAccounts={bankAccounts} banks={banks} />
                    <Button type="submit" size="sm">修正する</Button>
                  </form>
                </Card>
              );
            }
            return null;
          })()}
          <Card>
            <CardHeader title="入金を記帳" description="例: 小口現金の補充・銀行からの引き出し。請求書のあるお客様からの現金は、上の「現金の入金予定」から記帳します (売掛金が消し込まれます)" />
            <form action={createCashEntry} className="space-y-2">
              <NoEnterSubmit />
              <input type="hidden" name="storeId" value={storeId} />
              <input type="hidden" name="direction" value="in" />
              <input type="hidden" name="returnTo" value={returnTo} />
              <CashEntryFields direction="in" accounts={choicesOf("in")} today={today} placeholder="例: 本部から小口現金を補充" bankAccounts={bankAccounts} banks={banks} />
              {/* 相手先・金額から未入金の請求書の候補 (売掛金の消込。お客様のご要望 2026-12-02「■3」) */}
              <ArMatchPicker storeId={storeId} />
              <Button type="submit" size="sm">入金を記帳</Button>
            </form>
          </Card>
          <Card>
            <CardHeader title="出金を記帳" description="例: 銀行への預け入れ・現金での少額の支払 (経費の申請が必要なものは経費精算から)" />
            <form action={createCashEntry} className="space-y-2">
              <NoEnterSubmit />
              <input type="hidden" name="storeId" value={storeId} />
              <input type="hidden" name="direction" value="out" />
              <input type="hidden" name="returnTo" value={returnTo} />
              <CashEntryFields direction="out" accounts={outChoices} today={today} placeholder="例: 売上金を銀行へ預け入れ" marks={markChoice(outChoices)} bankAccounts={bankAccounts} banks={banks} />
              {/* 相手先・金額から未払いの仕入請求書の候補 (店舗の現金での支払。経理の第 1 段階) */}
              <PayMatchPicker storeId={storeId} />
              <Button type="submit" size="sm" variant="secondary">出金を記帳</Button>
            </form>
          </Card>
          {!hasOpening && (
            <Card>
              <CardHeader title="繰越 (残高の起点) を登録" description="帳簿を始める日の朝の手元現金の額 (店舗ごとに 1 回)。この日より前の日付の記帳は繰越の額に含まれるものとして、残高に数えません" />
              <form action={createCashEntry} className="space-y-2">
                <NoEnterSubmit />
                <input type="hidden" name="storeId" value={storeId} />
                <input type="hidden" name="kind" value="opening" />
                <input type="hidden" name="returnTo" value={returnTo} />
                <div className="grid grid-cols-2 gap-2">
                  <Field label="日付"><Input type="date" name="date" defaultValue={`${month}-01`} required /></Field>
                  <Field label="金額"><Input type="number" name="amount" min={0} required /></Field>
                </div>
                <Field label="摘要"><Input name="description" defaultValue="帳簿の開始時の手元現金" /></Field>
                <Button type="submit" size="sm" variant="secondary">繰越を登録</Button>
              </form>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

/** 店番・税率・インボイスの札 (税理士に渡す現金出納帳の欄) */
function MarkTags({ marks, numbers }: { marks: { burden: StoreId[]; reduced: boolean; nonInvoice: boolean }; numbers: Map<StoreId, number> }) {
  const tags = [...(marks.burden.length ? [`店番 ${marks.burden.map((id) => numbers.get(id)).join("・")}`] : []), ...(marks.reduced ? ["8%"] : []), ...(marks.nonInvoice ? ["非インボイス"] : [])];
  if (!tags.length) return null;
  return <div className="mt-0.5 flex flex-wrap gap-1" data-testid="cash-mark-tags">{tags.map((t) => <span key={t} className="rounded bg-subtle px-1.5 py-0.5 text-[10px] text-ink-2">{t}</span>)}</div>;
}

/** 記帳の科目の選択肢と、科目ごとの摘要の候補 (マスター + この店舗で最近使った摘要) */
function accountOptions(master: CashAccountMaster, entries: CashEntry[], storeId: StoreId, d: CashDirection, current?: string): CashAccountChoice[] {
  const recent = recentDescriptions(entries, storeId, d, master);
  return accountChoices(master, d, current).map((a) => ({ name: a.name, descriptions: a.descriptions, recent: recent[a.name] ?? [] }));
}
