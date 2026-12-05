import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageCompanyCard } from "@/lib/auth/permissions";
import { EXPENSE_ACCOUNTS } from "@/lib/constants";
import { fmtDate, yen } from "@/lib/format";
import { CARD_LINE_STATUS, cardConfig, cardLines, cardMonths, hasReceipt, matchingExpenses, suggestCardLine, takenExpenseIds } from "@/lib/company-card/card";
import { addCardReceipt, ignoreCardLine, importCardStatement, linkCardLine, registerCardLines, registerCardLineSplit, reopenCardLine, saveCardSettings } from "@/lib/actions/company-card";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { isAmazonMerchant } from "@/lib/company-card/amazon";
import { AmazonTab } from "./tab-amazon";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Flash, Input, LinkButton, LinkTabs, Note, PageHeader, Select, Stat, Table, Td, Textarea, Th, Tr } from "@/components/ui";

type Tab = "open" | "amazon" | "done" | "months" | "import" | "settings";

/** 会社のカードの利用明細の取込と、1 行ごとの店舗・科目の振り分け (src/lib/company-card/card.ts) */
export default async function CompanyCardPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canManageCompanyCard(user)) redirect("/expenses?err=" + encodeURIComponent("会社のカードの利用明細は本部スタッフ・管理者が扱います。"));
  const db = getDb();
  const tab: Tab = (["open", "amazon", "done", "months", "import", "settings"] as const).includes(sp.tab as Tab) ? (sp.tab as Tab) : "open";
  const all = cardLines(db);
  const month = sp.month && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : "";
  const lines = month ? all.filter((l) => l.date.startsWith(month)) : all;
  const open = lines.filter((l) => l.status === "open");
  const done = lines.filter((l) => l.status !== "open").sort((a, b) => (b.handledAt ?? "").localeCompare(a.handledAt ?? ""));
  const months = cardMonths(db);
  const stores = db.stores;
  const storeName = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.shortName || s.name]));
  const expenses = new Map(db.expenses.map((e) => [e.id, e]));
  const taken = takenExpenseIds(all);
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const cfg = cardConfig(db);
  const base = "/expenses/card";
  const q = (t: Tab) => `${base}?tab=${t}${month ? `&month=${month}` : ""}`;
  const back = q(tab);

  return (
    <div className="space-y-4">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="会社のカードの利用明細"
        description="カード会社の利用明細 (CSV・Excel) を取り込み、1 行ごとに店舗と勘定科目を決めて経費 (支払方法: 法人カード) として登録します。前に同じ利用先で決めた振り分けを候補に出し、レシートから登録済みの経費とは二重にならないように結びます"
        actions={<><LinkButton href="/expenses" variant="ghost">経費精算</LinkButton><LinkButton href="/finance/evidence?kind=card_statement" variant="secondary">証憑</LinkButton></>}
      />
      <div className="grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label="振り分け待ち" value={`${all.filter((l) => l.status === "open").length} 行`} sub={yen(all.filter((l) => l.status === "open").reduce((a, l) => a + l.amount, 0))} href={`${base}?tab=open`} tone={all.some((l) => l.status === "open") ? "warn" : undefined} />
        <Stat label="経費として登録" value={`${all.filter((l) => l.status === "registered").length} 行`} sub={yen(all.filter((l) => l.status === "registered").reduce((a, l) => a + l.amount, 0))} />
        <Stat label="登録済みの経費と同じ" value={`${all.filter((l) => l.status === "linked").length} 行`} sub="レシートから登録した経費など" />
        <Stat label="領収書のない登録" value={`${months.reduce((a, m) => a + m.noReceipt, 0)} 行`} sub="写真を足せます" href={`${base}?tab=done`} />
      </div>
      <LinkTabs
        current={q(tab)}
        items={[
          { href: q("open"), label: "振り分け待ち", count: open.length },
          { href: q("amazon"), label: "Amazon の照合", count: open.filter((l) => isAmazonMerchant(l.merchant) && l.amount > 0).length },
          { href: q("done"), label: "登録済み・対象外", count: done.length },
          { href: q("months"), label: "月ごとの確認" },
          { href: q("import"), label: "明細の取込" },
          { href: q("settings"), label: "カードの設定" },
        ]}
      />
      {months.length > 0 && tab !== "import" && tab !== "settings" && tab !== "amazon" && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-ink-2">利用した月:</span>
          <Link href={`${base}?tab=${tab}`} className={month ? "underline" : "font-semibold"}>すべて</Link>
          {months.slice(0, 12).map((m) => (
            <Link key={m.month} href={`${base}?tab=${tab}&month=${m.month}`} className={m.month === month ? "font-semibold" : "underline"}>
              {m.month.replace("-", "年")}月{m.openCount ? ` (${m.openCount})` : ""}
            </Link>
          ))}
        </div>
      )}

      {tab === "open" && (
        <Card>
          <CardHeader title="振り分け待ちの行" description="店舗と勘定科目を確かめて、選んだ行をまとめて経費として登録します。1 行を店舗・科目に分けるときは行の「分けて登録」から。同じ買い物がレシートから登録済みなら「この経費と同じ」で結びます (経費は作りません)" />
          {open.length === 0 ? (
            <p className="p-4 text-sm text-ink-2">振り分け待ちの行はありません。{all.length === 0 && <> まず <Link href={q("import")} className="underline">明細の取込</Link> から利用明細を取り込んでください。</>}</p>
          ) : (
            <form action={registerCardLines} data-testid="card-register-form">
              <NoEnterSubmit />
              <input type="hidden" name="returnTo" value={back} />
              <Table minWidth="min-w-[960px]">
                <thead>
                  <tr>
                    <Th>選ぶ</Th>
                    <Th>利用日</Th>
                    <Th>利用先</Th>
                    <Th align="right">金額</Th>
                    <Th>店舗</Th>
                    <Th>勘定科目</Th>
                    <Th>8%</Th>
                    <Th>候補・同じ経費</Th>
                  </tr>
                </thead>
                <tbody>
                  {open.map((l) => {
                    const s = suggestCardLine(db, l, all);
                    const same = matchingExpenses(db, l, taken).slice(0, 2);
                    return (
                      <Tr key={l.id}>
                        <Td>
                          <input type="checkbox" name="line" value={l.id} defaultChecked={Boolean(s.storeId && s.account && !same.length)} aria-label={`${l.merchant} を選ぶ`} />
                        </Td>
                        <Td className="whitespace-nowrap">{fmtDate(l.date)}</Td>
                        <Td>
                          <div className="font-medium">{l.merchant}</div>
                          <div className="text-xs text-ink-2">{[l.card, l.holder, l.payKind, l.note].filter(Boolean).join(" · ")}</div>
                        </Td>
                        <Td align="right" className={l.amount < 0 ? "text-critical-ink" : undefined}>{yen(l.amount)}</Td>
                        <Td>
                          <Select name={`store_${l.id}`} defaultValue={s.storeId ?? ""} aria-label="店舗">
                            <option value="">店舗を選ぶ</option>
                            {stores.map((x) => <option key={x.id} value={x.id}>{storeName.get(x.id)}</option>)}
                          </Select>
                        </Td>
                        <Td>
                          <Select name={`account_${l.id}`} defaultValue={s.account ?? ""} aria-label="勘定科目">
                            <option value="">科目を選ぶ</option>
                            {EXPENSE_ACCOUNTS.map((a) => <option key={a} value={a}>{a}</option>)}
                          </Select>
                        </Td>
                        <Td>
                          <input type="checkbox" name={`reduced_${l.id}`} value="1" aria-label="軽減税率 8%" />
                        </Td>
                        <Td className="text-xs">
                          {s.reason && <div className="text-ink-2">{s.reason}</div>}
                          {same.map((e) => (
                            <div key={e.id} className="mt-1 text-accent-ink">
                              同じ買い物かも: <Link href={`/expenses/${e.id}`} className="underline">{e.number}</Link> {e.vendor} {fmtDate(e.date)}{e.documentId ? " (レシートあり)" : ""}
                            </div>
                          ))}
                        </Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
              <div className="flex flex-wrap items-center gap-2 border-t border-line p-3">
                <Button type="submit" data-testid="card-register">選んだ行を経費として登録</Button>
                <span className="text-xs text-ink-2">消費税は内税として計算します (8% にチェックした行は軽減税率)。登録した経費は承認済み・精算済み (法人カード) になり、会計データに 借方 科目 / 貸方 未払金 で出ます</span>
              </div>
            </form>
          )}
        </Card>
      )}

      {tab === "open" && open.length > 0 && (
        <Card>
          <CardHeader title="1 行ずつの操作" description="店舗・科目に分けて登録・登録済みの経費と結ぶ・対象外にする" />
          <ul className="divide-y divide-line">
            {open.map((l) => {
              const s = suggestCardLine(db, l, all);
              const same = matchingExpenses(db, l, taken).slice(0, 3);
              return (
                <li key={l.id} className="p-3 text-sm" data-testid={`card-line-${l.id}`}>
                  <div className="font-medium">{fmtDate(l.date)} {l.merchant} <span className="ml-2">{yen(l.amount)}</span></div>
                  <div className="mt-2 grid grid-cols-1 gap-3 @3xl:grid-cols-3">
                    <details>
                      <summary className="cursor-pointer text-accent-ink">分けて登録 (4 つまで)</summary>
                      <form action={registerCardLineSplit.bind(null, l.id)} className="mt-2 space-y-2">
                        <NoEnterSubmit />
                        <input type="hidden" name="returnTo" value={back} />
                        {[1, 2, 3, 4].map((i) => (
                          <div key={i} className="grid grid-cols-1 gap-1 @xl:grid-cols-4">
                            <Select name={`p${i}_store`} defaultValue={i === 1 ? (s.storeId ?? "") : ""} aria-label={`${i} つ目の店舗`}>
                              <option value="">店舗</option>
                              {stores.map((x) => <option key={x.id} value={x.id}>{storeName.get(x.id)}</option>)}
                            </Select>
                            <Select name={`p${i}_account`} defaultValue={i === 1 ? (s.account ?? "") : ""} aria-label={`${i} つ目の科目`}>
                              <option value="">科目</option>
                              {EXPENSE_ACCOUNTS.map((a) => <option key={a} value={a}>{a}</option>)}
                            </Select>
                            <Input name={`p${i}_amount`} inputMode="numeric" placeholder="金額" defaultValue={i === 1 ? String(l.amount) : ""} aria-label={`${i} つ目の金額`} />
                            <label className="flex items-center gap-1 text-xs"><input type="checkbox" name={`p${i}_reduced`} value="1" /> 8%</label>
                          </div>
                        ))}
                        <Button type="submit" size="sm">分けて登録</Button>
                      </form>
                    </details>
                    {same.length > 0 ? (
                      <form action={linkCardLine.bind(null, l.id)} className="space-y-1">
                        <NoEnterSubmit />
                        <input type="hidden" name="returnTo" value={back} />
                        <Select name="expenseId" defaultValue={same[0].id} aria-label="同じ買い物の経費">
                          {same.map((e) => <option key={e.id} value={e.id}>{e.number} {e.vendor} {e.date}{e.documentId ? " (レシートあり)" : ""}</option>)}
                        </Select>
                        <Button type="submit" size="sm" variant="secondary">この経費と同じ (結ぶ)</Button>
                      </form>
                    ) : (
                      <p className="text-xs text-ink-2">同じ金額・前後 3 日の法人カードの経費はありません。</p>
                    )}
                    <form action={ignoreCardLine.bind(null, l.id)} className="space-y-1">
                      <NoEnterSubmit />
                      <input type="hidden" name="returnTo" value={back} />
                      <Input name="note" placeholder="対象外にする理由 (例: 年会費は別に仕訳)" aria-label="対象外にする理由" />
                      <Button type="submit" size="sm" variant="ghost">対象外にする</Button>
                    </form>
                  </div>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {tab === "done" && (
        <Card>
          <CardHeader title="登録済み・対象外の行" description="領収書のない行には写真を足せます (証憑として保存)。間違えたときは理由を書いて振り分け待ちに戻します (登録した経費は削除。月次確定した月は戻せません)" />
          <Table minWidth="min-w-[960px]">
            <thead>
              <tr>
                <Th>利用日</Th>
                <Th>利用先</Th>
                <Th align="right">金額</Th>
                <Th>状態</Th>
                <Th>経費・振り分け</Th>
                <Th>領収書</Th>
                <Th>戻す</Th>
              </tr>
            </thead>
            <tbody>
              {done.length === 0 && <EmptyRow colSpan={7} />}
              {done.map((l) => (
                <Tr key={l.id}>
                  <Td className="whitespace-nowrap">{fmtDate(l.date)}</Td>
                  <Td>
                    <div>{l.merchant}</div>
                    <div className="text-xs text-ink-2">{[l.card, l.handledBy ? users.get(l.handledBy) : "", l.handledAt ? fmtDate(l.handledAt.slice(0, 10)) : ""].filter(Boolean).join(" · ")}</div>
                  </Td>
                  <Td align="right">{yen(l.amount)}</Td>
                  <Td><Badge tone={CARD_LINE_STATUS[l.status].tone}>{CARD_LINE_STATUS[l.status].label}</Badge></Td>
                  <Td className="text-xs">
                    {l.status === "ignored" ? <span className="text-ink-2">{l.ignoreNote}</span> : (l.expenseIds ?? []).map((id) => {
                      const e = expenses.get(id);
                      return e ? <div key={id}><Link href={`/expenses/${id}`} className="underline">{e.number}</Link> {storeName.get(e.storeId)} · {e.account} · {yen(e.amount)}</div> : <div key={id} className="text-ink-2">削除された経費</div>;
                    })}
                  </Td>
                  <Td className="text-xs">
                    {l.status === "ignored" ? "—" : hasReceipt(l, expenses) ? (
                      <Badge tone="good">あり</Badge>
                    ) : (
                      <form action={addCardReceipt.bind(null, l.id)} className="space-y-1">
                        <input type="hidden" name="returnTo" value={back} />
                        <input type="file" name="file" accept="image/*,application/pdf" className="block w-44 text-xs" aria-label="領収書の写真" />
                        <Button type="submit" size="sm" variant="secondary">領収書を保存</Button>
                      </form>
                    )}
                  </Td>
                  <Td>
                    <details>
                      <summary className="cursor-pointer text-xs text-accent-ink">戻す</summary>
                      <form action={reopenCardLine.bind(null, l.id)} className="mt-1 space-y-1">
                        <NoEnterSubmit />
                        <input type="hidden" name="returnTo" value={back} />
                        <Input name="reason" placeholder="戻す理由" aria-label="戻す理由" />
                        <Button type="submit" size="sm" variant="ghost">振り分け待ちに戻す</Button>
                      </form>
                    </details>
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {tab === "months" && (
        <Card>
          <CardHeader title="月ごとの確認" description="明細の合計 = 経費として登録 + 登録済みの経費と同じ + 対象外 + 振り分け待ち。引き落としの額 (通帳) と明細の合計を比べてください" />
          <Table>
            <thead>
              <tr>
                <Th>利用した月</Th>
                <Th align="right">行</Th>
                <Th align="right">明細の合計</Th>
                <Th align="right">経費として登録</Th>
                <Th align="right">登録済みの経費と同じ</Th>
                <Th align="right">対象外</Th>
                <Th align="right">振り分け待ち</Th>
                <Th align="right">領収書なし</Th>
              </tr>
            </thead>
            <tbody>
              {months.length === 0 && <EmptyRow colSpan={8} />}
              {months.map((m) => (
                <Tr key={m.month}>
                  <Td><Link href={`${base}?tab=open&month=${m.month}`} className="underline">{m.month.replace("-", "年")}月</Link></Td>
                  <Td align="right">{m.count}</Td>
                  <Td align="right">{yen(m.total)}</Td>
                  <Td align="right">{yen(m.registered)}</Td>
                  <Td align="right">{yen(m.linked)}</Td>
                  <Td align="right">{yen(m.ignored)}</Td>
                  <Td align="right" className={m.openCount ? "text-warn-ink font-medium" : undefined}>{yen(m.open)}{m.openCount ? ` (${m.openCount} 行)` : ""}</Td>
                  <Td align="right">{m.noReceipt}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {tab === "amazon" && <AmazonTab db={db} lineId={sp.line} base={base} />}

      {tab === "import" && (
        <Card>
          <CardHeader title="利用明細の取込" description="カード会社の Web サイトから書き出した利用明細 (CSV・Excel) を選んでください (いくつでも)。同じ行は 2 回取り込みません。元のファイルは証憑として保存します" />
          <form action={importCardStatement} className="space-y-3 p-4" data-testid="card-import-form">
            <input type="hidden" name="returnTo" value={`${base}?tab=open`} />
            <Field label="利用明細のファイル" required>
              <input type="file" name="files" multiple accept=".csv,.tsv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="block text-sm" />
            </Field>
            <Field label="明細の月 (日付に年が書かれていないとき)" hint="例: 2026-11。空欄なら今日から決めます">
              <Input type="month" name="month" />
            </Field>
            <Button type="submit">取り込む</Button>
          </form>
          <Note>読み取る列: 利用日 (ご利用日)・利用先 (ご利用店名)・利用金額 は必ず、あれば 支払区分・利用者・カード番号 (下 4 桁だけを残します)・備考。合計・繰越の行は読みません。</Note>
        </Card>
      )}

      {tab === "settings" && (
        <Card>
          <CardHeader title="カードの設定" description="カードごとの呼び名・番号の下 4 桁・使う人・ふだんの店舗。初めての利用先の店舗の候補に使います (1 行 1 枚。カンマで区切る)" />
          <form action={saveCardSettings} className="space-y-3 p-4">
            <input type="hidden" name="returnTo" value={`${base}?tab=settings`} />
            <Field label="カード (呼び名, 下 4 桁, 使う人, 店舗)" hint="例: 本部のカード, 1234, , 本部">
              <Textarea name="cards" rows={5} defaultValue={cfg.cards.map((c) => [c.label, c.last4 ?? "", c.holder ?? "", c.storeId ? storeName.get(c.storeId) ?? c.storeId : ""].join(", ")).join("\n")} />
            </Field>
            <Button type="submit">保存する</Button>
          </form>
        </Card>
      )}
    </div>
  );
}
