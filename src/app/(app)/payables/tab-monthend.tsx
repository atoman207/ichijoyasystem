import Link from "@/components/ui/Link";
import type { Database, User } from "@/lib/db/types";
import { canPay } from "@/lib/auth/permissions";
import { fmtDate, fmtMonth, yen } from "@/lib/format";
import { monthEndPlan, PAY_METHOD_TEXT, prepareTargets, type MonthEndExcludedReason, type MonthEndSupplier } from "@/lib/payables/month-end";
import { allocPending } from "@/lib/payables/month-end-prepare";
import { earlyPayWarnings } from "@/lib/payables/early-pay";
import { markPaidByEarlierTransfer, prepareMonthEndPayments, setPayThisMonth } from "@/lib/actions/month-end";
import { withdrawCarryOnly } from "@/lib/actions/purchases";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, Field, Input, LinkButton, Note, Stat, Table, Td, Th, Tr } from "@/components/ui";

const EXCLUDED_TITLE: Record<MonthEndExcludedReason, string> = {
  paid: "支払済みのため外したもの (二重払いを防ぐ)",
  duplicate: "同じ請求書を 2 回取り込んだもの",
  debit: "口座振替・カードなど (振込はしません)",
  later: "支払日が来月以降のもの",
};

/** 今月末の支払一覧 (src/lib/payables/month-end.ts。お客様のご連絡 2026-12-19) */
export function MonthEndTab({ db, user, month, today }: { db: Database; user: User; month: string; today: string }) {
  const plan = monthEndPlan(db, month, today);
  const targets = prepareTargets(plan);
  const prepCount = new Set([...targets.bills, ...targets.carries]).size + targets.fixed.length + targets.approve.length + targets.dueFix.length;
  const blocks = plan.problems.filter((p) => p.level === "block");
  const checks = plan.problems.filter((p) => p.level === "check");
  const pending = allocPending(db.settings);
  const pendingList = Object.entries(pending).map(([id, m]) => ({ p: db.purchases.find((x) => x.id === id), m })).filter((x) => x.p);
  const carryBankUntil = plan.suppliers.flatMap((r) => r.items.flatMap((i) => i.notes)).find((n) => n.startsWith("銀行の明細は"));
  const missing = checks.filter((p) => /請求書がまだ取り込まれていません/.test(p.text));
  const early = earlyPayWarnings(db, plan.suppliers.map((r) => ({ supplierId: r.supplierId, name: r.name, invoices: r.items.map((i) => ({ invoiceDate: i.invoiceDate ?? today })) })), today);
  const back = `/payables?tab=monthend&month=${month}`;
  const pick = (key: string, on: boolean) => canPay(user) && (
    <form action={setPayThisMonth} className="mt-1 inline-block">
      <input type="hidden" name="month" value={month} /><input type="hidden" name="key" value={key} /><input type="hidden" name="on" value={on ? "1" : "0"} />
      <Button type="submit" size="sm" variant={on ? "secondary" : "ghost"} data-testid={on ? "pay-this-month" : "pay-this-month-undo"}>{on ? "今月末に支払う" : "今月末の支払から外す"}</Button>
    </form>
  );
  const table = (rows: MonthEndSupplier[], empty: string, amountLabel = "総合振込の振込金額") => rows.length === 0 ? <p className="text-sm text-ink-3">{empty}</p> : (
    <Table minWidth="min-w-[980px]">
      <thead><tr><Th>仕入先</Th><Th>支払サイト</Th><Th>内訳 (請求書)</Th><Th align="right">支払金額</Th><Th>手数料</Th><Th align="right">{amountLabel}</Th><Th>状態</Th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <Tr key={r.supplierId}>
            <Td>
              <Link href={`/suppliers/${r.supplierId}`} className="font-medium hover:text-accent">{r.name}</Link>
              <div className="text-[11px] text-ink-3">{PAY_METHOD_TEXT[r.method]}{!r.hasBank && !(r.method === "transfer" && r.bankText) && <span className="ml-1 text-critical">口座未登録</span>}</div>
              {r.method === "transfer" && r.bankText && <div className="text-[11px] text-ink-2">振込先: {r.bankText}</div>}
            </Td>
            <Td className="text-xs">{r.terms}</Td>
            <Td className="text-xs">
              <ul className="space-y-0.5">
                {r.items.map((i) => (
                  <li key={i.key}>
                    <Link href={i.href} className="text-accent hover:underline">{i.label}</Link>
                    <span className="ml-1 font-medium">{yen(i.amount)}</span>
                    <span className="ml-1 text-ink-3">支払日 {fmtDate(i.dueDate)}</span>
                    {i.notes.filter((n) => !n.startsWith("銀行の明細は")).map((n, k) => <span key={k} className="block text-[11px] text-warn-ink">{n}</span>)}
                    {i.pickedFrom && pick(i.key, false)}
                  </li>
                ))}
              </ul>
              {r.notes.map((n, k) => <span key={k} className="block text-[11px] text-ink-3">{n}</span>)}
            </Td>
            <Td align="right" className="font-semibold">{yen(r.payAmount)}</Td>
            <Td className="text-xs">{r.fee ? `${r.feeBearer === "theirs" ? "先方" : "当方"}負担 ${yen(r.fee)}` : r.feeBearer === "theirs" ? "先方負担" : "当方負担"}</Td>
            <Td align="right" className="font-semibold">{yen(r.transfer)}</Td>
            <Td className="text-xs">{r.ready || (r.method === "transfer" && r.items.every((i) => i.kind === "purchase" && i.status === "approved")) ? <Badge tone="good">支払承認済み</Badge> : r.method === "transfer" ? <Badge tone="neutral">個別に振り込めます</Badge> : <Badge tone="warn">支払の準備が必要</Badge>}</Td>
          </Tr>
        ))}
        {rows === plan.suppliers && (
          <Tr>
            <Td className="font-semibold">合計 ({plan.totals.suppliers} 社)</Td><Td /><Td />
            <Td align="right" className="font-semibold">{yen(plan.totals.payAmount)}</Td>
            <Td className="text-xs">当方負担 {yen(plan.totals.fee)}</Td>
            <Td align="right" className="font-semibold">{yen(plan.totals.transfer)}</Td><Td />
          </Tr>
        )}
      </tbody>
    </Table>
  );
  return (
    <div className="space-y-4" data-testid="monthend">
      <AutoApplyForm action="/payables" key={month} className="flex flex-wrap items-end gap-2" label="支払の月" testId="monthend-filter">
        <input type="hidden" name="tab" value="monthend" />
        <Field label="支払の月"><Input type="month" name="month" defaultValue={month} /></Field>
        <button type="submit" className="sr-only">表示</button>
        <span className="pb-2"><LinkButton href={`/api/payables/month-end?month=${month}`} variant="secondary" size="sm" download>この一覧を Excel で出力</LinkButton></span>
      </AutoApplyForm>

      <Note tone="accent">
        取り込んだ請求書 (登録済みの仕入請求書と、請求書の受信箱のまだ登録していない請求書) から、{fmtMonth(month)}末の総合振込が必要な仕入先と金額を出しています。
        支払サイト (締め日・翌月末・翌々月末) で支払日を決め、口座振替など自動で支払うもの・支払日が来月以降・支払済み (12/1 の総合振込で払った繰越など)・同じ請求書の二重の取り込みは外しています (外した理由は下の一覧)。
        「総合振込の振込金額」は、手数料の負担区分を反映した、銀行の総合振込で振り込む金額です (先方負担は手数料を差し引きます)。
        店舗・科目の振り分けが決まっていなくても、金額と支払日は決まります。{plan.monthEndDate !== plan.payDate && ` ${fmtDate(plan.monthEndDate)} は銀行の休業日のため、振込指定日は ${fmtDate(plan.payDate)} (前の営業日) です。`}
        {plan.bankUntil && ` 銀行の明細は ${fmtDate(plan.bankUntil)} まで取り込んでいます。`}
      </Note>

      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label={`総合振込の先 (${plan.totals.suppliers} 社)`} value={yen(plan.totals.payAmount)} sub="支払金額の合計 (請求額)" />
        <Stat label="総合振込の振込金額の合計" value={yen(plan.totals.transfer)} sub="先方負担の手数料を差し引いた額" />
        <Stat label="口座から出る額 (目安)" value={yen(plan.totals.outflow)} sub={`当方負担の手数料 ${yen(plan.totals.fee)} を含む`} />
        <Stat label="金額が決まらない請求書" value={`${blocks.length} 件`} sub={blocks.length ? `分かっている額 ${yen(plan.totals.blockedAmount)}` : "ありません"} tone={blocks.length ? "critical" : undefined} />
      </div>

      {blocks.length > 0 && (
        <Card>
          <CardHeader title={`先に確かめてください (${blocks.length} 件)`} description="このままでは支払の一覧に入りません。直すと、この画面の一覧と合計に入ります" />
          <ul className="space-y-1.5 text-sm" data-testid="monthend-blocks">
            {blocks.map((p, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                <Badge tone="critical">要対応</Badge>
                <span className="font-medium">{p.name}</span>
                {p.amount !== undefined && <span className="text-ink-2">{yen(p.amount)}</span>}
                <span className="text-xs text-ink-2">{p.text}</span>
                <Link href={p.href} className="text-xs text-accent underline">開く</Link>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {missing.length > 0 && (
        <Note tone="warn">
          前の月に振り込んだ仕入先のうち、{missing.map((p) => p.name).join("・")} の請求書がまだ取り込まれていません。取引がなかったか、請求書が届いていないかを確かめてください。
        </Note>
      )}

      {(early.stale || early.suppliers.length > 0 || carryBankUntil) && (
        <Note tone="warn">
          {early.stale && <span className="block">銀行の明細は {early.bankUntil ? `${fmtDate(early.bankUntil)} まで` : "まだ"}しか取り込まれていません。その後に個別に振り込んだ分は、まだ差し引かれていません。</span>}
          {early.suppliers.map((x) => (
            <span key={x.supplierId} className="block">{x.name}: まだ照合していない出金 {x.lines.map((l) => `${fmtDate(l.date)} ${yen(l.amount)}「${l.text}」`).join("・")} があります。個別に振り込んだ分なら、<Link href="/finance/bank" className="underline">銀行の明細</Link>で照合してください (二重払いを防ぐため)。</span>
          ))}
          {carryBankUntil && <span className="block">{carryBankUntil}。照合した支払は自動で差し引かれます。</span>}
        </Note>
      )}

      <Card>
        <CardHeader title={`${fmtMonth(month)}末の総合振込一覧 (振込指定日 ${fmtDate(plan.payDate)})`} description="「総合振込の振込金額」が、銀行の総合振込のファイルに入る金額です。インターネットバンキングで手入力するときは「支払金額」を入れてください (先方負担の仕入先は、受取人マスタの手数料区分で銀行が手数料を差し引きます)" />
        {table(plan.suppliers, "この月に総合振込する請求書はありません")}
      </Card>

      {(plan.spot.length > 0 || plan.unregistered.length > 0) && (
        <Note tone="accent">
          <span data-testid="monthend-all">今月末に支払うものすべて: {plan.all.count} 社・{yen(plan.all.payAmount)} (総合振込 {plan.totals.suppliers} 社 {yen(plan.totals.payAmount)}{plan.spot.length > 0 && ` + 都度振込 ${plan.spot.length} 社 ${yen(plan.spot.reduce((a, r) => a + r.payAmount, 0))}`}{plan.unregistered.length > 0 && ` + 仕入先が未登録の請求書 ${plan.unregistered.length} 通 ${yen(plan.unregistered.reduce((a, r) => a + r.amount, 0))}`})。</span>
          Excel の最初のシートに、振込先つきでまとめて出ます。
        </Note>
      )}

      {plan.spot.length > 0 && (
        <Card>
          <CardHeader title={`都度振込 (${plan.spot.length} 社)`} description="総合振込の対象ではないため、上の合計には入れていません。インターネットバンキングで個別に振り込みます" />
          {table(plan.spot, "", "振込金額")}
        </Card>
      )}

      {plan.unregistered.length > 0 && (
        <Card>
          <CardHeader title={`仕入先が未登録の請求書 (${plan.unregistered.length} 通)`} description="仕入先マスタに登録しなくても、このまま支払えます (インターネットバンキングで個別に振り込みます)。支払先・振込先は請求書から読み取ったものです。口座振替の請求書が入っていないかも確かめてください" />
          <Table minWidth="min-w-[820px]">
            <thead><tr><Th>支払先 (請求書から)</Th><Th>請求書</Th><Th>振込先 (請求書から)</Th><Th align="right">支払金額</Th></tr></thead>
            <tbody data-testid="monthend-unregistered">
              {plan.unregistered.map((u) => (
                <Tr key={u.key}>
                  <Td className="font-medium">{u.name}</Td>
                  <Td className="text-xs">
                    <Link href={u.href} className="text-accent hover:underline">{u.label}</Link>
                    <span className="ml-1 text-ink-3">支払日 {fmtDate(u.dueDate)}</span>
                    {u.notes.map((n, k) => <span key={k} className="block text-[11px] text-warn-ink">{n}</span>)}
                    {u.pickedFrom && pick(u.key, false)}
                  </Td>
                  <Td className="text-xs">{u.bankText ?? <span className="text-critical">読み取れません (請求書を見てください)</span>}</Td>
                  <Td align="right" className="font-semibold">{yen(u.amount)}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {checks.length > 0 && (
        <Card>
          <CardHeader title={`確かめてください (${checks.length} 件)`} description="金額は一覧に入っています。振込の前に確かめてください" />
          <ul className="space-y-1.5 text-sm" data-testid="monthend-checks">
            {checks.map((p, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                <Badge tone="warn">確認</Badge>
                <span className="font-medium">{p.name}</span>
                {p.amount ? <span className="text-ink-2">{yen(p.amount)}</span> : null}
                <span className="text-xs text-ink-2">{p.text}</span>
                <Link href={p.href} className="text-xs text-accent underline">開く</Link>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {canPay(user) && plan.suppliers.length > 0 && (
        <Card>
          <CardHeader title="支払の準備 (総合振込のファイルを作るとき)" description="一覧の請求書を、総合振込のファイルを作れる状態 (仕入請求書の登録・支払の承認) にします。手入力で振り込むときは押さなくても構いません" />
          {prepCount === 0 ? <p className="text-sm text-ink-3">準備することはありません。「総合振込」のタブでファイルを作れます。</p> : (
            <form action={prepareMonthEndPayments} className="space-y-2" data-testid="monthend-prepare">
              <NoEnterSubmit />
              <input type="hidden" name="month" value={month} />
              <ul className="list-disc pl-5 text-xs text-ink-2">
                {targets.bills.length > 0 && <li>受信箱の請求書 {targets.bills.length} 通を仕入請求書に登録します (当月分)。店舗・科目の決まらない明細は仮の内訳で登録し、「振り分け未確定」として下に残します (支払のあとでも直せます)</li>}
                {targets.carries.length > 0 && <li>繰越のうち未払いの分 {targets.carries.length} 件を「前月までの繰越」として登録します</li>}
                {targets.fixed.length > 0 && <li>毎月定額の支払 (請求書なし) {targets.fixed.length} 件を登録します</li>}
                {targets.approve.length > 0 && <li>受領・承認待ちの仕入請求書 {targets.approve.length} 件の支払を承認します</li>}
                {targets.dueFix.length > 0 && <li>前の月の締めの請求書 {targets.dueFix.length} 件の支払予定日を {fmtDate(plan.payDate)} にします</li>}
                <li>「先に確かめてください」の請求書は登録しません (直してからもう一度押してください)</li>
              </ul>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirm" value="1" required /> 内容を確かめました</label>
              <Button type="submit" size="sm">支払の準備をする</Button>
            </form>
          )}
          <p className="mt-2 text-xs text-ink-3">準備のあと、「総合振込」のタブで請求書を選んでファイル (全銀協の形式) を出力し、肥後銀行のインターネットバンキングに取り込みます。振り込んだら「まとめて支払完了にする」を押してください。</p>
        </Card>
      )}

      {(["paid", "duplicate", "debit", "later"] as MonthEndExcludedReason[]).map((reason) => {
        const list = plan.excluded.filter((e) => e.reason === reason);
        if (!list.length) return null;
        const sum = list.reduce((a, e) => a + (e.amount ?? 0), 0);
        return (
          <Card key={reason}>
            <details open={reason !== "debit"}>
              <summary className="cursor-pointer text-sm font-semibold">{EXCLUDED_TITLE[reason]} ({list.length} 件{sum ? ` · ${yen(sum)}` : ""})</summary>
              <ul className="mt-2 space-y-1.5 text-xs" data-testid={`monthend-excluded-${reason}`}>
                {list.map((e, i) => (
                  <li key={i}>
                    <span className="font-medium">{e.name}</span> <Link href={e.href} className="text-accent hover:underline">{e.label}</Link>
                    {e.amount !== undefined && <span className="ml-1">{yen(e.amount)}</span>}
                    <span className="block text-ink-2">{e.text}</span>
                    {canPay(user) && e.paidBy && (
                      <form action={markPaidByEarlierTransfer} className="mt-1 inline-block">
                        <input type="hidden" name="month" value={month} /><input type="hidden" name="purchaseId" value={e.paidBy.purchaseId} />
                        <Button type="submit" size="sm" variant="secondary">{fmtDate(e.paidBy.date)} の総合振込で支払済みにする</Button>
                      </form>
                    )}
                    {e.pickKey && pick(e.pickKey, true)}
                    {canPay(user) && e.withdraw && (
                      <form action={withdrawCarryOnly.bind(null, e.withdraw)} className="mt-1 inline-block">
                        <Button type="submit" size="sm" variant="secondary">取り下げる (支払予定から外す)</Button>
                      </form>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          </Card>
        );
      })}

      {pendingList.length > 0 && (
        <Card>
          <CardHeader title={`店舗・科目の振り分けが未確定の仕入請求書 (${pendingList.length} 件)`} description="支払のために仮の内訳で登録しました。仕入請求書の画面の「店舗・科目の内訳」で直して保存すると確定します (支払のあとでも直せます)" />
          <ul className="space-y-1 text-xs">
            {pendingList.map(({ p, m }) => (
              <li key={p!.id}><Link href={`/purchases/${p!.id}`} className="text-accent hover:underline">{p!.number} {db.suppliers.find((s) => s.id === p!.supplierId)?.name} {yen(p!.amount)}</Link> <span className="text-ink-3">{m.reason}</span></li>
            ))}
          </ul>
        </Card>
      )}
      <p className="text-[11px] text-ink-3">この画面は表示のたびに計算し直します。<Link href={back} className="underline">最新にする</Link></p>
    </div>
  );
}
