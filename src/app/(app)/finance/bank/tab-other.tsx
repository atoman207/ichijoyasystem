import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { fmtDate, fmtDateTime, fmtMonth, yen } from "@/lib/format";
import { userName } from "@/lib/db/queries";
import { accountLabel, BANK_ACCOUNT_TYPE_LABEL, bankImports, bankLines, bankMonthSummary, linkedRefs, type BankAccount } from "@/lib/bank/lines";
import { depositReport } from "@/lib/accountant/deposits";
import { importBankFiles, saveBankAccount, undoBankImport } from "@/lib/actions/bank";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Input, Note, Select, Stat, Table, Td, Th, Tr } from "@/components/ui";
import { LineHead } from "./parts";

/** 明細の取込 (ファイル・取込の記録・取り消し) */
export function ImportTab({ db, accounts, accountId }: { db: Database; accounts: BankAccount[]; accountId?: string }) {
  const active = accounts.filter((a) => a.active);
  const imports = bankImports(db.settings).slice(0, 50);
  const label = new Map(accounts.map((a) => [a.id, accountLabel(a)]));
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title="入出金明細のファイルを取り込む" description="インターネットバンキングの画面で保存した入出金明細 (CSV・Excel・全銀協の形式・PDF) か、明細・通帳の写真 (JPEG・PNG) を選びます。文字の読めない PDF と写真は AI が読み取り、残高のつながり・件数・合計が合うときだけ取り込みます (1 ページずつ読むため、少し時間がかかります)。1 つのファイルに複数の口座の明細があれば、登録した口座に振り分けます。何回取り込んでも、取込済みの明細は二重になりません。元のファイルは証憑として保存します" />
        {active.length ? (
          <form action={importBankFiles} className="grid grid-cols-1 gap-3 @3xl:grid-cols-3" data-testid="bank-import-form">
            <Field label="口座" required>
              <Select name="accountId" defaultValue={accountId && active.some((a) => a.id === accountId) ? accountId : active[0].id}>
                {active.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
              </Select>
            </Field>
            <Field label="ファイル・写真 (複数可・合わせて 4.2 MB まで。写真は 1 枚 3.7 MB まで)" required className="@3xl:col-span-2">
              <Input type="file" name="files" multiple accept=".csv,.txt,.tsv,.xlsx,.xls,.dat,.zen,.fb,.pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" required />
            </Field>
            <div><Button type="submit">取り込む</Button></div>
          </form>
        ) : (
          <Note tone="warn">先に「口座」のタブで銀行の口座を登録してください。</Note>
        )}
      </Card>
      <Card padded={false}>
        <div className="p-4 pb-0"><CardHeader title="取込の記録" description="照合していない明細だけの取込は取り消せます (照合済みの明細があるときは、先に照合を取り消します)" /></div>
        <Table minWidth="min-w-[860px]">
          <thead><tr><Th>取り込んだ日時</Th><Th>口座</Th><Th>ファイル</Th><Th>期間</Th><Th align="right">新しい明細</Th><Th align="right">取込済み</Th><Th>注意</Th><Th>操作</Th></tr></thead>
          <tbody>
            {imports.length === 0 && <EmptyRow colSpan={8}>まだ取り込んでいません</EmptyRow>}
            {imports.map((r) => (
              <Tr key={r.id}>
                <Td className="whitespace-nowrap text-xs">{fmtDateTime(r.at)}<span className="block text-ink-3">{userName(r.by)}</span></Td>
                <Td className="text-xs">{label.get(r.accountId) ?? "-"}</Td>
                <Td className="text-xs">{r.fileName}{r.evidenceId && <Link href={`/finance/evidence/${r.evidenceId}`} className="ml-1 text-xs underline">(証憑)</Link>}</Td>
                <Td className="whitespace-nowrap text-xs">{r.from ? `${fmtDate(r.from)}〜${fmtDate(r.to ?? r.from)}` : "-"}</Td>
                <Td align="right">{r.added}</Td>
                <Td align="right">{r.duplicates}</Td>
                <Td className="text-xs">{r.warnings.length ? <details><summary className="cursor-pointer text-warn-ink">{r.warnings.length} 件</summary><ul className="mt-1 space-y-0.5">{r.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul></details> : "-"}</Td>
                <Td className="text-xs">
                  {r.undone ? (
                    <Badge tone="neutral">取り消し済み ({r.undone.removed} 行)</Badge>
                  ) : (
                    <details>
                      <summary className="cursor-pointer text-ink-3 hover:text-ink">取り消す</summary>
                      <form action={undoBankImport} className="mt-1 flex flex-wrap gap-1">
                        <NoEnterSubmit />
                        <input type="hidden" name="id" value={r.id} />
                        <Input name="reason" placeholder="理由" className="w-40" required />
                        <Button type="submit" size="sm" variant="secondary">取り消す</Button>
                      </form>
                    </details>
                  )}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}

/** 月の確認: 口座ごとの残高・入出金・照合の数と、入金の記録と通帳の突き合わせ */
export function MonthTab({ db, accounts, month }: { db: Database; accounts: BankAccount[]; month: string }) {
  const sums = accounts.map((a) => ({ a, s: bankMonthSummary(db.settings, a.id, month) })).filter((x) => x.s.count || x.a.active);
  const linked = linkedRefs(db.settings);
  const report = depositReport(db, month, () => true);
  const refOf = (id: string, kind: string): [string, string] | undefined => (kind === "transfer" ? ["payment", id] : kind === "settle" && !id.startsWith("s:") ? ["settlement", id] : kind === "cash" ? ["cash", id] : undefined);
  const expected = report.list.filter((d) => {
    const r = refOf(d.id, d.kind);
    return !r || !linked.has(`${r[0]}:${r[1]}`);
  });
  const lines = bankLines(db.settings, { month });
  const notExpected = lines.filter((l) => l.dir === "in" && !l.match);
  const any = lines.length > 0;
  return (
    <div className="space-y-4">
      {sums.map(({ a, s }) => (
        <Card key={a.id}>
          <CardHeader title={accountLabel(a)} description={`${fmtMonth(month)}の明細 ${s.count} 行`} />
          <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-6">
            <Stat label="月初の残高" value={s.opening !== undefined ? yen(s.opening) : "-"} />
            <Stat label="入金" value={yen(s.totalIn)} />
            <Stat label="出金" value={yen(s.totalOut)} />
            <Stat label="月末の残高" value={s.closing !== undefined ? yen(s.closing) : "-"} />
            <Stat label="照合済み" value={`${s.matched} 行`} tone="good" />
            <Stat label="合わない明細" value={`${s.unmatched} 行`} sub={`入金 ${s.unmatchedIn} · 出金 ${s.unmatchedOut}`} tone={s.unmatched ? "warn" : undefined} href={`/finance/bank?tab=unmatched&account=${a.id}`} />
          </div>
          {s.breaks.length > 0 && (
            <div className="mt-3"><Note tone="warn">残高のつながりが切れているところがあります: {s.breaks.map((b) => `${fmtDate(b.date)} (計算 ${yen(b.expected)} / 明細 ${yen(b.actual)})`).join("、")}。抜けている明細がないか確かめ、足りない期間のファイルを取り込んでください。</Note></div>
          )}
        </Card>
      ))}
      <Card padded={false}>
        <div className="p-4 pb-0"><CardHeader title="入金の記録があるのに通帳の明細と結び付いていないもの" description="振込の入金・決済会社などの入金の消込・現金の預け入れのうち、銀行の明細で照合していないもの (入金の内訳と同じ記録)" /></div>
        {!any && <div className="px-4 pb-2 text-xs text-ink-3">この月の明細を取り込むと突き合わせができます。</div>}
        <Table minWidth="min-w-[720px]">
          <thead><tr><Th>入金日</Th><Th>種類</Th><Th>内容</Th><Th align="right">通帳に入るはずの額</Th></tr></thead>
          <tbody data-testid="expected-unlinked">
            {expected.length === 0 && <EmptyRow colSpan={4}>ありません</EmptyRow>}
            {expected.map((d) => (
              <Tr key={d.id}>
                <Td className="whitespace-nowrap">{fmtDate(d.date)}</Td>
                <Td><Badge tone="neutral" dot={false}>{d.label}</Badge></Td>
                <Td className="text-xs">{d.details.slice(0, 3).map((x) => `${x.customer}${x.invoiceNumber ? ` ${x.invoiceNumber}` : ""}`).join("、")}{d.details.length > 3 ? ` ほか ${d.details.length - 3} 件` : ""}{d.id.startsWith("o:") ? " (以前の売掛残高)" : ""}</Td>
                <Td align="right" className="font-medium">{yen(d.deposit)}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card>
        <CardHeader title="通帳の入金のうち、記録のないもの" description="お客様の入金・決済会社の入金などにまだ照合していない通帳の入金" />
        <ul className="divide-y divide-line" data-testid="bank-not-expected">
          {notExpected.length === 0 && <li className="py-2 text-xs text-ink-3">ありません</li>}
          {notExpected.map((l) => (
            <li key={l.id} className="py-2">
              <LineHead l={l} />
              <Link href={`/finance/bank?tab=in&month=${month}&account=${l.accountId}&line=${l.id}#line-${l.id}`} className="text-xs text-accent hover:underline">照合する</Link>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

/** 口座の登録 (口座番号は下 4 桁だけ) */
export function AccountsTab({ db, accounts, edit }: { db: Database; accounts: BankAccount[]; edit?: string }) {
  const cur = accounts.find((a) => a.id === edit);
  return (
    <div className="space-y-4">
      <Card padded={false}>
        <div className="p-4 pb-0"><CardHeader title="登録した口座" /></div>
        <Table minWidth="min-w-[720px]">
          <thead><tr><Th>口座</Th><Th>銀行コード・支店コード</Th><Th>店舗</Th><Th>状態</Th><Th>操作</Th></tr></thead>
          <tbody>
            {accounts.length === 0 && <EmptyRow colSpan={5}>まだ登録していません</EmptyRow>}
            {accounts.map((a) => (
              <Tr key={a.id}>
                <Td>{accountLabel(a)}{a.note && <span className="block text-xs text-ink-3">{a.note}</span>}</Td>
                <Td className="text-xs">{a.bankCode ?? "-"} / {a.branchCode ?? "-"}</Td>
                <Td className="text-xs">{a.storeId ? (db.stores.find((s) => s.id === a.storeId)?.name ?? "-") : "-"}</Td>
                <Td>{a.active ? <Badge tone="good">使う</Badge> : <Badge tone="neutral">使わない</Badge>}</Td>
                <Td><Link href={`/finance/bank?tab=accounts&edit=${a.id}`} className="text-xs text-accent hover:underline">変更</Link></Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card>
        <CardHeader title={cur ? `口座を変更: ${accountLabel(cur)}` : "口座を登録"} description="口座番号は下 4 桁だけを登録します (全部の番号は保存しません)。取り込んだ明細に書いてある銀行・支店 (コード)・口座番号の下 4 桁で、どの口座の明細かを見分けます (1 つのファイルに複数の口座の明細があれば、口座ごとに振り分けます)" />
        <form action={saveBankAccount} key={cur?.id ?? "new"} className="grid grid-cols-1 gap-3 @xl:grid-cols-2 @4xl:grid-cols-4">
          {cur && <input type="hidden" name="id" value={cur.id} />}
          <Field label="銀行" required><Input name="bank" defaultValue={cur?.bank} required /></Field>
          <Field label="支店"><Input name="branch" defaultValue={cur?.branch} /></Field>
          <Field label="種類">
            <Select name="type" defaultValue={cur?.type ?? "ordinary"}>
              {Object.entries(BANK_ACCOUNT_TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </Select>
          </Field>
          <Field label="口座番号の下 4 桁"><Input name="last4" defaultValue={cur?.last4} inputMode="numeric" maxLength={4} /></Field>
          <Field label="呼び名 (任意)"><Input name="nickname" defaultValue={cur?.nickname} placeholder="例: メインの口座" /></Field>
          <Field label="銀行コード (4 桁・任意)"><Input name="bankCode" defaultValue={cur?.bankCode} inputMode="numeric" maxLength={4} /></Field>
          <Field label="支店コード (3 桁・任意)"><Input name="branchCode" defaultValue={cur?.branchCode} inputMode="numeric" maxLength={3} /></Field>
          <Field label="店舗 (任意)">
            <Select name="storeId" defaultValue={cur?.storeId ?? ""}>
              <option value="">会社全体</option>
              {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="メモ" className="@xl:col-span-2"><Input name="note" defaultValue={cur?.note} /></Field>
          {cur && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="active" defaultChecked={cur.active} /> 使う (外すと取込の口座に出しません)</label>}
          <div className="flex items-end gap-2">
            <Button type="submit">{cur ? "変更を保存" : "登録する"}</Button>
            {cur && <Link href="/finance/bank?tab=accounts" className="text-xs text-ink-3 hover:underline">やめる</Link>}
          </div>
        </form>
      </Card>
    </div>
  );
}
