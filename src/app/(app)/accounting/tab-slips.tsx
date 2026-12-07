import Link from "@/components/ui/Link";
import type { Database, StoreId } from "@/lib/db/types";
import { SLIP_KIND_LABEL, accountingSettings } from "@/lib/accounting";
import { accountMoves, openAdvances, slipChanges, slipChecks, slipExports, slipMonth, slipTotals, transferSlips } from "@/lib/transfer-slips";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { fmtDate, fmtDateTime, fmtMonth, toDateKey, yen } from "@/lib/format";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Input, LinkButton, Note, Select, Table, Td, Th, Tr } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { manualSlipsOf } from "@/lib/manual-slips";
import { addManualSlip, deleteManualSlip } from "@/lib/actions/manual-slips";

const KIND_TONE = { voucher: "accent", advance: "info", card: "neutral", prepaid: "warn", deduction: "warn" } as const;
const CHANGE_LABEL = { added: "追加", removed: "なくなった", changed: "変更" } as const;

/**
 * 振替伝票 (お客様のご質問・ご要望 2026-12-03: 商品券の使用・前受金の充当の振替伝票を手で作らず、税理士への月次提出資料にも自動で反映)。
 * 仕訳 (会計データ) から毎回作る (src/lib/transfer-slips.ts)。人が作る・保存する操作はない
 */
export function SlipsTab({ db, month: monthParam, store }: { db: Database; month?: string; store?: StoreId }) {
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(monthParam ?? "") ? monthParam! : toDateKey(new Date()).slice(0, 7);
  const { from, to } = slipMonth(month);
  const q = { from, to, storeId: store };
  const s = accountingSettings(db);
  const slips = transferSlips(db, q);
  const totals = slipTotals(slips).filter((t) => t.kind !== "card" || s.slipCards);
  const moves = accountMoves(db, q);
  const advances = openAdvances(db, to, store);
  const checks = slipChecks(db, q);
  const storeName = (id: StoreId) => db.stores.find((x) => x.id === id)?.shortName ?? id;
  // 提出用に出力したあとに変わった伝票 (全店舗の表示のとき)
  const last = store ? undefined : slipExports(db.settings)[month];
  const changes = slipChanges(last, slips);
  const qs = new URLSearchParams({ kind: "slips", from, to, ...(store ? { store } : {}) }).toString();
  const printQs = new URLSearchParams({ month, ...(store ? { store } : {}) }).toString();
  const total = slips.reduce((a, x) => a + x.amount, 0);

  return (
    <div className="space-y-4" data-testid="transfer-slips">
      <AutoApplyForm action="/accounting" key={`${month}:${store ?? ""}`} className="flex flex-wrap items-end gap-2" label="振替伝票の月と店舗" testId="slips-filter">
        <input type="hidden" name="tab" value="slips" />
        <Field label="月"><Input type="month" name="month" defaultValue={month} /></Field>
        <Field label="店舗 (部門)">
          <Select name="store" defaultValue={store ?? ""}>
            <option value="">全店舗</option>
            {db.stores.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </Select>
        </Field>
        <button type="submit" className="sr-only">表示</button>
        <span className="flex flex-wrap gap-2 pb-2">
          <LinkButton href={`/api/accounting?${qs}`} size="sm" download>振替伝票 (Excel)</LinkButton>
          <LinkButton href={`/print/transfer-slips?${printQs}`} variant="secondary" size="sm">印刷 / PDF</LinkButton>
        </span>
      </AutoApplyForm>

      <Note>
        振替伝票は、入金と売上確定の記録から自動で作られます (書く・保存する操作はありません)。現金出納帳にも通帳にも出ない仕訳だけを載せています。
        <b className="font-medium"> 商品券</b>: 使った日に {s.voucherOwn} (額面) / {s.receivable}。販売の代金は現金出納帳、プレミアム分の入金は通帳に出るので、ここには入りません。
        <b className="font-medium"> 前受金</b>: 売上計上日に {s.advance} / {s.receivable}。{s.advanceAcrossMonths ? `受け取った月のうちに売上になった入金は、はじめから${s.receivable}の回収として扱うため、振替伝票は作りません。` : ""}
      </Note>

      {changes.length > 0 && (
        <Card className="border-warn/50 bg-warn-soft/40" data-testid="slips-changed">
          <CardHeader title={`出力のあとに変わった振替伝票 (${changes.length} 件)`} description={`${fmtDateTime(last!.at)} に ${db.users.find((u) => u.id === last!.by)?.name ?? "-"} さんが Excel を出力しました。そのあとに入金・売上日の訂正がありました。税理士に提出済みなら、出力し直してお知らせください`} />
          <ul className="space-y-1 text-sm">
            {changes.slice(0, 30).map((c) => {
              const r = c.after ?? c.before!;
              return (
                <li key={`${c.type}:${r.key}`}>
                  <Badge tone={c.type === "removed" ? "critical" : "warn"}>{CHANGE_LABEL[c.type]}</Badge> {c.type === "changed" ? `${fmtDate(c.before!.date)} ${c.before!.debit} / ${c.before!.credit} ${yen(c.before!.amount)} → ` : ""}
                  {fmtDate(r.date)} {r.debit} / {r.credit} {yen(r.amount)} <span className="text-xs text-ink-2">{r.memo}</span>
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      {last && changes.length === 0 && <p className="text-xs text-ink-3">{fmtDateTime(last.at)} に {db.users.find((u) => u.id === last.by)?.name ?? "-"} さんが Excel を出力しました。そのあとの変更はありません。</p>}

      {checks.length > 0 && (
        <Card className="border-warn/50" data-testid="slips-checks">
          <CardHeader title={`確かめること (${checks.length} 件)`} description="このままでは振替伝票ができない・残高が合わない入金です" />
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {checks.map((c) => (
              <li key={c.text}>{c.text} {c.href && <Link href={c.href} className="whitespace-nowrap text-accent hover:underline">開く</Link>}</li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <CardHeader title={`振替伝票 ${fmtMonth(month)}分`} description={`${slips.length} 件 ${yen(total)}${store ? ` · ${db.stores.find((x) => x.id === store)?.name}` : " · 全店舗"} · ${totals.map((t) => `${t.label} ${t.count} 件 ${yen(t.amount)}`).join(" / ")}`} />
        <Table minWidth="min-w-[820px]">
          <thead><tr><Th>No.</Th><Th>日付</Th><Th>借方</Th><Th>貸方</Th><Th align="right">金額</Th><Th>摘要</Th><Th>店舗</Th><Th>区分</Th></tr></thead>
          <tbody>
            {slips.length === 0 && <EmptyRow colSpan={8}>この月の振替伝票はありません</EmptyRow>}
            {slips.map((x) => (
              <Tr key={x.key}>
                <Td className="tnum text-ink-3">{x.no}</Td>
                <Td className="whitespace-nowrap tnum">{fmtDate(x.date)}</Td>
                <Td className="whitespace-nowrap font-medium">{x.debit}</Td>
                <Td className="whitespace-nowrap font-medium">{x.credit}</Td>
                <Td align="right" className="font-semibold">{yen(x.amount)}</Td>
                <Td className="text-xs text-ink-2">{x.invoiceId ? <Link href={`/invoices/${x.invoiceId}`} className="hover:underline">{x.memo}</Link> : x.memo}</Td>
                <Td className="whitespace-nowrap text-xs">{x.dept ?? ""}</Td>
                <Td className="whitespace-nowrap"><Badge tone={KIND_TONE[x.kind]}>{SLIP_KIND_LABEL[x.kind]}</Badge></Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>

      {(() => {
        const manual = manualSlipsOf(db.settings, month).filter((x) => !store || x.storeId === store);
        const here = `/accounting?${new URLSearchParams({ tab: "slips", month, ...(store ? { store } : {}) }).toString()}`;
        return (
          <Card data-testid="manual-slips">
            <CardHeader title={`手で登録した振替伝票 (${manual.length} 件)`} description="このシステムに入金を記録した商品券は自動で振替伝票になります。ここには、以前のシステム (コンパス・従来の現金出納帳) で入金処理した商品券の使用だけを登録してください (上の一覧と税理士への提出資料に入ります)" />
            {manual.length > 0 && (
              <Table minWidth="min-w-[680px]">
                <thead><tr><Th>日付</Th><Th>お客様</Th><Th>商品券</Th><Th align="right">額面</Th><Th align="right">販売した額</Th><Th>店舗</Th><Th>メモ</Th><Th>{""}</Th></tr></thead>
                <tbody>
                  {manual.map((x) => (
                    <Tr key={x.id}>
                      <Td className="whitespace-nowrap tnum">{fmtDate(x.date)}</Td>
                      <Td>{x.customer} 様</Td>
                      <Td className="text-xs">{x.voucher === "own" ? `自社${x.premiumWait ? " (プレミアム分は入金待ち)" : ""}` : "自治体など"}</Td>
                      <Td align="right">{yen(x.face)}</Td>
                      <Td align="right" className="text-xs">{x.voucher === "own" ? yen(x.sold ?? x.face) : ""}</Td>
                      <Td className="text-xs">{storeName(x.storeId)}</Td>
                      <Td className="text-xs text-ink-2">{x.memo ?? ""}</Td>
                      <Td><form action={deleteManualSlip}><input type="hidden" name="id" value={x.id} /><input type="hidden" name="month" value={month} /><input type="hidden" name="returnTo" value={here} /><button type="submit" className="text-[11px] text-critical hover:underline">削除</button></form></Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            )}
            <details className="mt-2">
              <summary className="cursor-pointer text-sm text-accent">商品券の使用を登録する</summary>
              <form action={addManualSlip} className="mt-2 grid grid-cols-1 gap-2 @xl:grid-cols-2 @3xl:grid-cols-4" data-testid="manual-slip-form">
                <NoEnterSubmit />
                <input type="hidden" name="returnTo" value={here} />
                <Field label="使用した日"><Input type="date" name="date" defaultValue={`${month}-01` > toDateKey(new Date()) ? toDateKey(new Date()) : `${month}-01`} max={toDateKey(new Date())} required /></Field>
                <Field label="店舗"><Select name="storeId" defaultValue={store ?? ""} required><option value="">選んでください</option>{db.stores.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</Select></Field>
                <Field label="お客様のお名前"><Input name="customer" required maxLength={60} /></Field>
                <Field label="商品券"><Select name="voucher" defaultValue="own"><option value="own">自社の商品券</option><option value="external">自治体などの商品券</option></Select></Field>
                <Field label="額面 (使用した額)"><Input name="face" inputMode="numeric" required /></Field>
                <Field label="販売した額 (自社。空欄 = 額面と同じ)"><Input name="sold" inputMode="numeric" /></Field>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="premiumWait" value="1" />プレミアム分はあとで銀行に入金 (未収入金)</label>
                <Field label="メモ"><Input name="memo" maxLength={60} /></Field>
                <div><Button type="submit" size="sm">登録する</Button></div>
              </form>
            </details>
          </Card>
        );
      })()}

      <Card>
        <CardHeader title="残高の確認" description={`振替伝票・現金出納帳・通帳を合わせた ${fmtDate(to)} の残高と、一覧の残高が合っているか (この業務システムに記録した入金だけ。以前のシステムの前受金・商品券と、手で登録した振替伝票は含みません)`} />
        <Table minWidth="min-w-[760px]">
          <thead><tr><Th>勘定科目</Th><Th align="right">前月末</Th><Th align="right">当月 借方</Th><Th align="right">当月 貸方</Th><Th align="right">当月末</Th><Th>残高の内容</Th><Th>確認</Th></tr></thead>
          <tbody>
            {moves.map((m) => (
              <Tr key={m.account}>
                <Td className="font-medium">{m.account}</Td>
                <Td align="right">{yen(m.opening)}</Td>
                <Td align="right">{yen(m.debit)}</Td>
                <Td align="right">{yen(m.credit)}</Td>
                <Td align="right" className="font-semibold">{yen(m.closing)}</Td>
                <Td className="text-xs text-ink-2">{m.listLabel} {yen(m.list)}</Td>
                <Td>{m.diff === 0 ? <Badge tone="good">一致</Badge> : <span><Badge tone="warn">差 {yen(m.diff)}</Badge></span>}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        {moves.some((m) => m.diff !== 0) && <p className="mt-2 text-[11px] text-ink-3">差があるとき: 以前に販売した商品券を使った・販売した額が登録されていない商品券がある・現金出納帳に手で記帳した商品券がある、などを確かめてください。</p>}
      </Card>

      <Card>
        <CardHeader title={`まだ売上になっていない前受金 (${fmtDate(to)} の時点 · ${advances.length} 件 ${yen(advances.reduce((a, x) => a + x.amount, 0))})`} description="売上確定をすると、売上日の振替伝票が自動でできます (充当の漏れの確認用)" />
        <Table minWidth="min-w-[640px]">
          <thead><tr><Th>受け取った日</Th><Th>お客様</Th><Th>請求書</Th><Th align="right">金額</Th><Th>支払方法</Th><Th>店舗</Th><Th>売上日</Th></tr></thead>
          <tbody>
            {advances.length === 0 && <EmptyRow colSpan={7}>残っている前受金はありません</EmptyRow>}
            {advances.map((a, i) => (
              <Tr key={`${a.invoiceId}:${i}`}>
                <Td className="whitespace-nowrap tnum">{fmtDate(a.date)}</Td>
                <Td>{a.customer} 様</Td>
                <Td>{a.caseRecordId ? <Link href={`/cases/${a.caseRecordId}`} className="text-accent hover:underline">{a.number} (請求書の発行前)</Link> : <Link href={`/invoices/${a.invoiceId}`} className="text-accent hover:underline">{a.number}</Link>}</Td>
                <Td align="right">{yen(a.amount)}</Td>
                <Td className="text-xs">{PAYMENT_METHOD_LABEL[a.method]}</Td>
                <Td className="text-xs">{storeName(a.storeId)}</Td>
                <Td className="text-xs">{a.saleDate ? fmtDate(a.saleDate) : "まだ"}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}
