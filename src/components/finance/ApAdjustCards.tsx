import Link from "@/components/ui/Link";
import type { Database, PurchaseInvoice, Supplier } from "@/lib/db/types";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { userName } from "@/lib/db/queries";
import { PURCHASE_PAY_METHOD_LABEL, PURCHASE_STATUS } from "@/lib/constants";
import { payDateOf } from "@/lib/suppliers";
import { PARTIAL_SOURCE_LABEL, partialView } from "@/lib/payables/partial";
import { PREPAID_KIND_LABEL, openPrepaids, prepaidAll, prepaidOpen, type ApPrepaid } from "@/lib/payables/prepaid";
import { liveTransferOf } from "@/lib/payables/transfer";
import { applySupplierPrepaid, payPurchasePart, recordSupplierPrepaid, unapplySupplierPrepaid, undoPurchasePart, voidSupplierPrepaid } from "@/lib/actions/ap-adjust";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { Badge, Button, Card, CardHeader, Field, Input, Note, Select, StatusBadge } from "@/components/ui";

/**
 * 仕入の一部支払・前払金の画面の部品 (仕入請求書の画面・仕入先の画面・支払予定表)。書き込みは src/lib/actions/ap-adjust.ts
 */

/** 一部支払のつながり (この請求書を分けた / この請求書は残り) と取り消し */
export function PartialLinkCard({ db, p, canEdit }: { db: Database; p: PurchaseInvoice; canEdit: boolean }) {
  const v = partialView(db, p.id);
  const linkOf = v.from ?? v.split;
  if (!linkOf || !v.root) return null;
  const orig = db.purchases.find((x) => x.id === linkOf.purchaseId);
  return (
    <Card className="border-accent/30" id="partial">
      <CardHeader title="一部支払" description={v.from ? `この請求書は ${orig?.number ?? ""} を一部だけ払ったときの残りです (仕入先・店舗・科目・請求日は同じ)` : "請求額の一部を払ったため、残りを別の請求書に分けました。請求日の計上 (仕入・買掛金) は分けた請求書の合計のままです"} />
      <ul className="space-y-1 text-sm" data-testid="partial-parts">
        {v.parts.map((x) => (
          <li key={x.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {x.id === p.id ? <span className="font-mono text-xs font-semibold">{x.number} (この請求書)</span> : <Link href={`/purchases/${x.id}`} className="font-mono text-xs text-accent hover:underline">{x.number}</Link>}
            <span className="tnum">{yen(x.amount)}</span>
            <StatusBadge value={x.status} map={PURCHASE_STATUS} />
            {x.paidAt && <span className="text-xs text-ink-3">{fmtDate(x.paidAt)} {x.payMethod ? PURCHASE_PAY_METHOD_LABEL[x.payMethod] : ""}</span>}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-ink-3">分ける前 {yen(linkOf.before.amount)} · {PARTIAL_SOURCE_LABEL[linkOf.source]} · {userName(linkOf.by)} {fmtDateTime(linkOf.at)} · 理由: {linkOf.reason}</p>
      {canEdit && v.split && (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer text-ink-2 hover:text-ink">一部支払を取り消す</summary>
          <form action={undoPurchasePart.bind(null, p.id)} className="mt-2 flex flex-wrap items-end gap-2">
            <NoEnterSubmit />
            <Field label="取り消す理由" className="min-w-0 flex-1"><Input name="reason" required maxLength={200} placeholder="例: 支払う額を間違えた" /></Field>
            <Button type="submit" size="sm" variant="secondary">取り消す</Button>
            <span className="w-full text-xs text-ink-3">この請求書の支払完了を取り消し、残りの請求書がまだ支払待ちなら 1 枚に戻します (残りを払ったあとは分けたまま)。銀行の明細の照合で払ったときは「銀行の明細」で、現金で払ったときは現金出納帳の行を消してから取り消します。</span>
          </form>
        </details>
      )}
    </Card>
  );
}

/** 一部支払の登録 (請求額より少なく払う) */
export function PartialPayCard({ p, supplier, today }: { p: PurchaseInvoice; supplier?: Supplier; today: string }) {
  return (
    <Card id="pay-part">
      <CardHeader title="一部支払 (請求額より少なく払う)" description="仕入先と話して請求額の一部だけを払うときに使います。この請求書を「支払う分」と「残り」の 2 枚に分け、残りは支払待ちのまま残します (残りの番号は元の番号 + -2)。訂正の請求書が届いた・請求額が誤っているときは「金額・内容の訂正」を使います" />
      <form action={payPurchasePart.bind(null, p.id)} className="grid grid-cols-1 gap-3 @xl:grid-cols-4">
        <NoEnterSubmit />
        <Field label="今回支払う額 (税込・円)"><Input name="partAmount" inputMode="numeric" required placeholder={`${yen(p.amount)} より少ない額`} /></Field>
        <Field label="一部支払の理由" className="@xl:col-span-3"><Input name="reason" required maxLength={200} placeholder="例: 残りは工事の完了後に支払う約束" /></Field>
        <Field label="支払日"><Input type="date" name="paidAt" defaultValue={today} /></Field>
        <Field label="支払方法">
          <Select name="payMethod" defaultValue={supplier?.payMethod && supplier.payMethod !== "bulk_transfer" ? supplier.payMethod : "transfer"}>
            {(Object.keys(PURCHASE_PAY_METHOD_LABEL) as (keyof typeof PURCHASE_PAY_METHOD_LABEL)[]).filter((m) => m !== "bulk_transfer").map((m) => <option key={m} value={m}>{PURCHASE_PAY_METHOD_LABEL[m]}</option>)}
          </Select>
        </Field>
        <Field label="記録 (任意)" className="@xl:col-span-2"><Input name="payReference" placeholder="例: 肥後銀行から振込" /></Field>
        <label className="flex items-center gap-2 text-sm @xl:col-span-4"><input type="checkbox" name="payNow" value="1" defaultChecked /> 支払う分をいま支払完了にする (外すと分けるだけ。どちらも支払待ちのまま)</label>
        <div className="@xl:col-span-4"><Button type="submit" variant="secondary">分けて支払う</Button></div>
      </form>
    </Card>
  );
}

/** 前払金の充当 (仕入請求書の画面: この仕入先の残りのある前払金) */
export function PrepaidApplyCard({ db, p, today }: { db: Database; p: PurchaseInvoice; today: string }) {
  const open = openPrepaids(db.settings, p.supplierId);
  if (!open.length) return null;
  const total = open.reduce((a, x) => a + prepaidOpen(x), 0);
  return (
    <Card id="prepaid-apply" className="border-good/40">
      <CardHeader title="前払金を充当する" description={`この仕入先には前払金の残りが ${open.length} 件 ${yen(total)} あります。充当すると、この請求書を支払完了にします (前払金が請求額より少ないときは、充当した分だけを払い、残りは支払待ちの請求書に分けます)`} />
      <PrepaidApplyForm prepaids={open} purchases={[p]} back={`/purchases/${p.id}`} today={today < p.invoiceDate ? p.invoiceDate : today} />
    </Card>
  );
}

function PrepaidApplyForm({ prepaids, purchases, back, today }: { prepaids: ApPrepaid[]; purchases: PurchaseInvoice[]; back: string; today: string }) {
  return (
    <form action={applySupplierPrepaid} className="grid grid-cols-1 gap-3 @xl:grid-cols-4">
      <NoEnterSubmit />
      <input type="hidden" name="returnTo" value={back} />
      <Field label="前払金" className="@xl:col-span-2">
        <Select name="prepaid" required>
          {prepaids.map((x) => <option key={x.id} value={x.id}>{x.number} · {fmtDate(x.date)} · 残り {yen(prepaidOpen(x))}</option>)}
        </Select>
      </Field>
      {purchases.length === 1 ? (
        <input type="hidden" name="purchase" value={purchases[0].id} />
      ) : (
        <Field label="充当する請求書" className="@xl:col-span-2">
          <Select name="purchase" required>
            {purchases.map((x) => <option key={x.id} value={x.id}>{x.number} · 請求日 {fmtDate(x.invoiceDate)} · {yen(x.amount)} · 支払予定日 {fmtDate(payDateOf(x))}</option>)}
          </Select>
        </Field>
      )}
      <Field label="充当する額 (空欄 = 請求額と前払金の残りの少ないほう)"><Input name="amount" inputMode="numeric" /></Field>
      <Field label="充当日"><Input type="date" name="date" defaultValue={today} /></Field>
      <div className="flex items-end"><Button type="submit">充当する</Button></div>
    </form>
  );
}

/** 仕入先の画面の「前払金」: 一覧・記録・充当・取り消し */
export function SupplierPrepaidCard({ db, s, canEdit, today }: { db: Database; s: Supplier; canEdit: boolean; today: string }) {
  const all = prepaidAll(db.settings).filter((x) => x.supplierId === s.id).sort((a, b) => b.date.localeCompare(a.date) || b.number.localeCompare(a.number));
  const live = all.filter((x) => !x.voided);
  const open = openPrepaids(db.settings, s.id);
  const back = `/suppliers/${s.id}#prepaid`;
  const transfer = liveTransferOf(db.settings);
  const payable = db.purchases.filter((p) => p.supplierId === s.id && p.status === "approved" && !transfer.has(p.id)).sort((a, b) => payDateOf(a).localeCompare(payDateOf(b)));
  const purchaseNo = new Map(db.purchases.map((p) => [p.id, p.number]));
  // 本部・管理者だけ (店舗の仕入請求書の画面とは違い、仕入先全体のお金のため)
  if (!canEdit) return null;
  return (
    <Card id="prepaid">
      <CardHeader title="前払金" description={`請求書が届く前に払ったお金・請求額より多く払った分。残り ${yen(open.reduce((a, x) => a + prepaidOpen(x), 0))}${open.length ? ` (${open.length} 件)` : ""}。請求書が届いたら充当します`} />
      {live.length > 0 ? (
        <ul className="space-y-3 text-sm" data-testid="prepaid-list">
          {live.map((x) => (
            <li key={x.id} className="rounded-lg border border-line px-3 py-2">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-mono text-xs font-semibold">{x.number}</span>
                <span>{fmtDate(x.date)}</span>
                <Badge tone={x.kind === "over" ? "warn" : "info"} dot={false}>{PREPAID_KIND_LABEL[x.kind]}</Badge>
                <span className="text-xs text-ink-3">{PURCHASE_PAY_METHOD_LABEL[x.method]} · {db.stores.find((v) => v.id === x.storeId)?.name ?? x.storeId}{x.lineId ? " · 銀行の明細から" : ""}</span>
                <span className="ml-auto tnum">{yen(x.amount)}</span>
                <Badge tone={prepaidOpen(x) > 0 ? "accent" : "good"}>{prepaidOpen(x) > 0 ? `残り ${yen(prepaidOpen(x))}` : "充当済み"}</Badge>
              </div>
              {x.memo && <div className="mt-0.5 text-xs text-ink-2">{x.memo}</div>}
              {x.applied.length > 0 && (
                <ul className="mt-1 space-y-1 text-xs">
                  {x.applied.map((u) => (
                    <li key={u.id} className="flex flex-wrap items-center gap-2">
                      <span>{fmtDate(u.date)} 充当</span>
                      <Link href={`/purchases/${u.purchaseId}`} className="font-mono text-accent hover:underline">{purchaseNo.get(u.purchaseId) ?? u.purchaseId}</Link>
                      <span className="tnum">{yen(u.amount)}</span>
                      <span className="text-ink-3">{userName(u.by)}</span>
                      {canEdit && (
                        <details>
                          <summary className="cursor-pointer text-ink-3 hover:text-ink">充当を取り消す</summary>
                          <form action={unapplySupplierPrepaid} className="mt-1 flex flex-wrap items-end gap-2">
                            <NoEnterSubmit />
                            <input type="hidden" name="returnTo" value={back} />
                            <input type="hidden" name="prepaid" value={x.id} />
                            <input type="hidden" name="use" value={u.id} />
                            <Input name="reason" required maxLength={200} placeholder="取り消す理由" className="w-56 max-w-full" />
                            <Button type="submit" size="sm" variant="secondary">取り消す</Button>
                          </form>
                        </details>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {canEdit && !x.applied.length && (
                <details className="mt-1 text-xs">
                  <summary className="cursor-pointer text-ink-3 hover:text-ink">この前払金の記録を取り消す</summary>
                  {x.lineId ? (
                    <p className="mt-1 text-ink-3">銀行の明細の照合で記録しました。「銀行の明細」でその行の照合を取り消してください。</p>
                  ) : x.cashEntryId && db.cashEntries.some((c) => c.id === x.cashEntryId) ? (
                    <p className="mt-1 text-ink-3">現金で払い、現金出納帳に記帳しています。現金出納帳のその行を削除すると取り消せます。</p>
                  ) : (
                    <form action={voidSupplierPrepaid.bind(null, x.id)} className="mt-1 flex flex-wrap items-end gap-2">
                      <NoEnterSubmit />
                      <input type="hidden" name="returnTo" value={back} />
                      <Input name="reason" required maxLength={200} placeholder="取り消す理由" className="w-56 max-w-full" />
                      <Button type="submit" size="sm" variant="secondary">取り消す</Button>
                    </form>
                  )}
                </details>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-ink-3">前払金の記録はありません。</p>
      )}
      {canEdit && open.length > 0 && payable.length > 0 && (
        <div className="mt-4 border-t border-line pt-3">
          <div className="mb-2 text-sm font-medium">請求書に充当する</div>
          <PrepaidApplyForm prepaids={open} purchases={payable} back={back} today={today} />
        </div>
      )}
      {canEdit && open.length > 0 && !payable.length && <Note>支払待ちの請求書が届いたら、ここか仕入請求書の画面で充当します。</Note>}
      {canEdit && (
        <details className="mt-4 border-t border-line pt-3 text-sm">
          <summary className="cursor-pointer font-medium text-ink-2 hover:text-ink">前払金を記録する</summary>
          <form action={recordSupplierPrepaid.bind(null, s.id)} className="mt-2 grid grid-cols-1 gap-3 @xl:grid-cols-4">
            <NoEnterSubmit />
            <input type="hidden" name="returnTo" value={back} />
            <Field label="払った日"><Input type="date" name="date" defaultValue={today} required /></Field>
            <Field label="金額 (円)"><Input name="amount" inputMode="numeric" required /></Field>
            <Field label="支払方法">
              <Select name="method" defaultValue="transfer">
                {(Object.keys(PURCHASE_PAY_METHOD_LABEL) as (keyof typeof PURCHASE_PAY_METHOD_LABEL)[]).filter((m) => m !== "bulk_transfer").map((m) => <option key={m} value={m}>{PURCHASE_PAY_METHOD_LABEL[m]}</option>)}
              </Select>
            </Field>
            <Field label="店舗 (現金で払った店舗・会計データの部門)">
              <Select name="storeId" defaultValue={db.stores.find((v) => v.kind === "hq")?.id ?? db.stores[0]?.id}>
                {db.stores.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </Select>
            </Field>
            <Field label="種類">
              <Select name="kind" defaultValue="prepaid">
                <option value="prepaid">{PREPAID_KIND_LABEL.prepaid}</option>
                <option value="over">{PREPAID_KIND_LABEL.over}</option>
              </Select>
            </Field>
            <Field label="内容 (何のための支払か)" className="@xl:col-span-3"><Input name="memo" required maxLength={200} placeholder="例: 工事の着手金" /></Field>
            <div className="@xl:col-span-4"><Button type="submit" variant="secondary">前払金を記録する</Button> <span className="ml-2 text-xs text-ink-3">現金で払ったときは店舗の現金出納帳に出金として記帳します。銀行から払ったときは「銀行の明細」の照合で記録すると、通帳の行とつながります。</span></div>
          </form>
        </details>
      )}
    </Card>
  );
}

/** 支払予定表の「前払金の残り」(仕入先ごと) */
export function OpenPrepaidsCard({ db }: { db: Database }) {
  const open = openPrepaids(db.settings);
  if (!open.length) return null;
  const names = new Map(db.suppliers.map((s) => [s.id, s.name]));
  const by = new Map<string, ApPrepaid[]>();
  for (const x of open) by.set(x.supplierId, [...(by.get(x.supplierId) ?? []), x]);
  return (
    <Card id="prepaid">
      <CardHeader title="前払金の残り (仕入先ごと)" description="請求書の前に払ったお金・多く払った分のうち、まだ請求書に充当していないもの。支払予定の請求書に充当すると、その請求書は支払完了になり、振込額から外れます" />
      <ul className="space-y-1 text-sm" data-testid="open-prepaids">
        {[...by].sort((a, b) => (names.get(a[0]) ?? "").localeCompare(names.get(b[0]) ?? "", "ja")).map(([sid, xs]) => (
          <li key={sid} className="flex flex-wrap items-center gap-x-3">
            <Link href={`/suppliers/${sid}#prepaid`} className="text-accent hover:underline">{names.get(sid) ?? sid}</Link>
            <span className="tnum">{yen(xs.reduce((a, x) => a + prepaidOpen(x), 0))}</span>
            <span className="text-xs text-ink-3">{xs.map((x) => `${x.number} (${fmtDate(x.date)})`).join("・")}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}
