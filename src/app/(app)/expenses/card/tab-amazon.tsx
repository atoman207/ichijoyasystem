import Link from "@/components/ui/Link";
import type { Database, StoreId } from "@/lib/db/types";
import { EXPENSE_ACCOUNTS } from "@/lib/constants";
import { fmtDate, yen } from "@/lib/format";
import { cardLines, suggestCardLine, type CardLine } from "@/lib/company-card/card";
import { amazonProposals, type LineProposal } from "@/lib/company-card/amazon";
import { importAmazonOrders, registerAmazonLine, registerAmazonLines } from "@/lib/actions/company-card";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, Field, Input, Note, Select, Stat, Table, Td, Th, Tr } from "@/components/ui";

const HOW_LABEL: Record<LineProposal["how"], string> = { one: "1 回の請求", orders: "何回かの請求の合計", split: "1 回の請求を分けた行" };
const UNSURE_LABEL = { tax: "税率は推定", invoice: "インボイスの有無が不明", account: "科目は推定" } as const;

/**
 * Amazon の購入データと利用明細の照合 (src/lib/company-card/amazon.ts。お客様のご要望 2026-12-05)。
 * 取込 → 照合できた行の品目ごとの 科目・税率・インボイスの有無・店舗 の案 → 確かめて登録
 */
export function AmazonTab({ db, lineId, base }: { db: Database; lineId?: string; base: string }) {
  const hq = (db.stores.find((s) => s.kind === "hq")?.id ?? db.stores[0]?.id ?? "hq") as StoreId;
  const defaults = (l: CardLine) => {
    const s = suggestCardLine(db, l);
    return { storeId: (s.storeId && db.stores.some((x) => x.id === s.storeId) ? s.storeId : hq) as StoreId };
  };
  const { proposals, unmatched, orders } = amazonProposals(db, defaults);
  const lines = new Map(proposals.map((p) => [p.lineId, p]));
  const storeName = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.shortName || s.name]));
  const byId = new Map(cardLines(db).map((l) => [l.id, l]));
  const cardLine = (id: string) => byId.get(id);
  const back = `${base}?tab=amazon`;
  const sure = (p: LineProposal) => !p.approx && p.items.every((i) => !i.unsure.includes("tax") && !i.unsure.includes("invoice"));
  const detail = lineId ? lines.get(lineId) : undefined;
  const dl = detail ? cardLine(detail.lineId) : undefined;
  const span = orders.length ? `${fmtDate(orders[0].date)}〜${fmtDate(orders[orders.length - 1].date)}` : "-";

  return (
    <div className="space-y-4" data-testid="amazon-tab">
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3">
        <Stat label="取り込んだ Amazon の注文" value={`${orders.length} 件`} sub={span} />
        <Stat label="照合できた利用明細の行" value={`${proposals.length} 行`} sub={yen(proposals.reduce((a, p) => a + p.items.reduce((x, i) => x + i.amount, 0), 0))} />
        <Stat label="照合できない Amazon の行" value={`${unmatched.length} 行`} sub={yen(unmatched.reduce((a, l) => a + l.amount, 0))} tone={unmatched.length ? "warn" : undefined} />
      </div>

      {detail && dl && (
        <Card>
          <CardHeader title={`品目を確かめて登録: ${fmtDate(dl.date)} ${dl.merchant} ${yen(dl.amount)}`} description={`照合: ${HOW_LABEL[detail.how]} (注文 ${detail.orders.map((o) => o.id).join("・")})。品目ごとに 勘定科目・店舗・税率・インボイスの有無 を確かめてください。金額の合計は利用金額と同じにします`} />
          <form action={registerAmazonLine.bind(null, detail.lineId)} data-testid="amazon-line-form">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={back} />
            <input type="hidden" name="orders" value={detail.orders.map((o) => o.id).join(",")} />
            <input type="hidden" name="count" value={detail.items.length} />
            {detail.approx && <Note tone="warn">請求の額とちょうどになる商品の組み合わせがなかったため、金額の割合で分けました (送料・割引・ポイントの差はいちばん大きい品目に入れています)。分かれば金額を直してください。</Note>}
            <Table minWidth="min-w-[1000px]">
              <thead><tr><Th>品名</Th><Th align="right">金額 (税込)</Th><Th>勘定科目</Th><Th>店舗</Th><Th>税率</Th><Th>非インボイス</Th><Th>根拠</Th></tr></thead>
              <tbody>
                {detail.items.map((i, k) => (
                  <Tr key={k}>
                    <Td className="text-xs">
                      <input type="hidden" name={`i${k}_name`} value={i.name} />
                      <input type="hidden" name={`i${k}_order`} value={i.orderId ?? ""} />
                      <input type="hidden" name={`i${k}_asin`} value={i.asin ?? ""} />
                      <div className="max-w-[22rem]">{i.name}</div>
                      <div className="text-[11px] text-ink-3">{[i.orderId ? `注文 ${i.orderId}` : "", i.asin ? `ASIN ${i.asin}` : ""].filter(Boolean).join(" · ")}</div>
                    </Td>
                    <Td align="right"><Input name={`i${k}_amount`} defaultValue={i.amount} inputMode="numeric" className="w-24 text-right" aria-label="金額" /></Td>
                    <Td>
                      <Select name={`i${k}_account`} defaultValue={i.account} aria-label="勘定科目">
                        {EXPENSE_ACCOUNTS.map((a) => <option key={a} value={a}>{a}</option>)}
                      </Select>
                    </Td>
                    <Td>
                      <Select name={`i${k}_store`} defaultValue={i.storeId} aria-label="店舗">
                        {db.stores.map((s) => <option key={s.id} value={s.id}>{storeName.get(s.id)}</option>)}
                      </Select>
                    </Td>
                    <Td>
                      <Select name={`i${k}_rate`} defaultValue={i.reduced ? "8" : "10"} aria-label="税率">
                        <option value="10">10%</option>
                        <option value="8">8% (軽減)</option>
                      </Select>
                    </Td>
                    <Td><input type="checkbox" name={`i${k}_non`} defaultChecked={Boolean(i.nonInvoice)} aria-label="非インボイス" /></Td>
                    <Td className="text-[11px] text-ink-2">{i.reason}{i.unsure.length > 0 && <div className="text-warn-ink">{i.unsure.map((u) => UNSURE_LABEL[u]).join("・")}</div>}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
            <div className="flex flex-wrap items-center gap-2 border-t border-line p-3">
              <Button type="submit" data-testid="amazon-line-register">この内容で経費として登録</Button>
              <Link href={back} className="text-sm text-ink-2 underline">閉じる</Link>
              <span className="text-xs text-ink-3">店舗・科目・税率・インボイスの有無が同じ品目は 1 件の経費にまとめます。次から同じ商品は、ここで決めた内容を候補にします</span>
            </div>
          </form>
        </Card>
      )}

      <Card>
        <CardHeader title="照合できた行" description="Amazon の注文 (発送ごとの請求) と利用明細の行を、金額と日付 (前後 7 日) で結びました。案のとおりでよい行を選んで登録するか、「品目を確かめる」で直して登録してください。税率とインボイスの有無が購入データで分かり、金額の割合で分けていない行は、はじめから選んでいます" />
        {proposals.length === 0 ? (
          <p className="p-4 text-sm text-ink-2">照合できた行はありません。{orders.length === 0 ? "下の「Amazon の購入データの取込」から取り込んでください。" : "利用明細の Amazon の行と、購入データの注文の金額・日付が合いません。"}</p>
        ) : (
          <form action={registerAmazonLines} data-testid="amazon-bulk-form">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={back} />
            <Table minWidth="min-w-[960px]">
              <thead><tr><Th>選ぶ</Th><Th>利用日</Th><Th align="right">金額</Th><Th>照合</Th><Th>品目の案 (科目・税率・非インボイス・店舗)</Th><Th>確かめること</Th></tr></thead>
              <tbody>
                {proposals.map((p) => {
                  const l = cardLine(p.lineId);
                  if (!l) return null;
                  const unsure = [...new Set(p.items.flatMap((i) => i.unsure))];
                  return (
                    <Tr key={p.lineId}>
                      <Td>
                        <input type="checkbox" name="line" value={p.lineId} defaultChecked={sure(p)} aria-label={`${l.merchant} ${l.date} を選ぶ`} />
                        <input type="hidden" name={`orders_${p.lineId}`} value={p.orders.map((o) => o.id).join(",")} />
                      </Td>
                      <Td className="whitespace-nowrap text-xs">{fmtDate(l.date)}<div className="text-[11px] text-ink-3">{l.card ?? ""}</div></Td>
                      <Td align="right">{yen(l.amount)}</Td>
                      <Td className="text-xs">{HOW_LABEL[p.how]}<div className="text-[11px] text-ink-3">{p.orders.map((o) => `${o.id} (${fmtDate(o.date)})`).join("・")}</div></Td>
                      <Td className="text-xs">
                        {p.items.slice(0, 6).map((i, k) => (
                          <div key={k} className="flex flex-wrap gap-x-2">
                            <span className="max-w-[18rem] truncate">{i.name}</span>
                            <span className="text-ink-2">{yen(i.amount)} · {i.account}{i.reduced ? " · 8%" : ""}{i.nonInvoice ? " · 非" : ""} · {storeName.get(i.storeId)}</span>
                          </div>
                        ))}
                        {p.items.length > 6 && <div className="text-ink-3">ほか {p.items.length - 6} 点</div>}
                      </Td>
                      <Td className="text-xs">
                        {p.approx && <div><Badge tone="warn">割合で按分</Badge></div>}
                        {unsure.map((u) => <div key={u} className="text-warn-ink">{UNSURE_LABEL[u]}</div>)}
                        <Link href={`${back}&line=${p.lineId}`} className="text-accent underline" data-testid="amazon-open-line">品目を確かめる</Link>
                      </Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
            <div className="flex flex-wrap items-center gap-2 border-t border-line p-3">
              <Button type="submit" data-testid="amazon-bulk-register">選んだ行を案のとおりに登録</Button>
            </div>
          </form>
        )}
      </Card>

      {unmatched.length > 0 && (
        <Card>
          <CardHeader title="照合できない Amazon の行" description="購入データの注文と金額・日付 (前後 7 日) が合わない行、合う組み合わせが 2 つ以上ある行です。注文の期間の購入データを取り込むと合うことがあります。合わない行は「振り分け待ち」のタブで、ふつうの行と同じように登録できます" />
          <ul className="divide-y divide-line text-sm">
            {unmatched.slice(0, 50).map((l) => (
              <li key={l.id} className="flex flex-wrap gap-x-3 px-4 py-2"><span className="tnum">{fmtDate(l.date)}</span><span>{l.merchant}</span><span className="tnum ml-auto">{yen(l.amount)}</span></li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <CardHeader title="Amazon の購入データの取込" description="Amazon ビジネスの「購買分析」(レポート) などで、注文・支払い・商品の明細を CSV か Excel でダウンロードして選んでください (いくつでも)。同じ注文は新しい内容で置き換えます。元のファイルは証憑として保存します" />
        <form action={importAmazonOrders} className="space-y-3 p-4" data-testid="amazon-import-form">
          <input type="hidden" name="returnTo" value={back} />
          <Field label="購入データのファイル" required>
            <input type="file" name="files" multiple accept=".csv,.tsv,.txt,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="block text-sm" />
          </Field>
          <Button type="submit">取り込む</Button>
        </form>
        <Note>読み取る列: 注文日・注文番号と、商品の小計 (または 価格 × 数量)・注文の合計 は必ず。あれば 商品名・ASIN・数量・税率・出品者・出品者の登録番号・支払い日 と 支払い金額 (カードへの請求の額)。カードの請求は発送ごとのため、支払い金額の列があると照合できる行が増えます。出品者の登録番号の列があれば、インボイスの有無を自動で決めます。</Note>
      </Card>
    </div>
  );
}
