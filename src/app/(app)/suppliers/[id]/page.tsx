import Link from "@/components/ui/Link";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditSuppliers, canManageOrderRules, canManagePurchaseOrders, canPay, canViewPurchase, canViewSuppliers } from "@/lib/auth/permissions";
import { updateSupplier } from "@/lib/actions/suppliers";
import { saveSupplierSendMethod } from "@/lib/actions/order-rules";
import { PO_SEND_VIAS, PO_SEND_VIA_LABEL, inferSendVia, readSendMethods, sendMethodProblems } from "@/lib/po-send-method";
import { poLineTargets } from "@/lib/po-line";
import { fmtDate, toDateKey, yen } from "@/lib/format";
import { BILL_CYCLE_LABEL, BILL_VIA_LABEL, PURCHASE_PAY_METHOD_LABEL, PURCHASE_STATUS, SUPPLIER_KIND_LABEL } from "@/lib/constants";
import { bankLabel } from "@/lib/payables/zengin";
import { isOpenPurchase, payDateOf, supplierKindOf, termsLabel } from "@/lib/suppliers";
import { Badge, Button, Card, CardHeader, Dl, EmptyRow, Flash, LinkButton, PageHeader, StatusBadge, Table, Td, Th, Tr } from "@/components/ui";
import { SupplierFields } from "@/components/features/SupplierFields";
import { formalNameCandidates } from "@/lib/supplier-formal";
import { supplierFormalName, supplierPoName } from "@/lib/supplier-name";
import { ContactList, ContactLogForm } from "@/components/features/Contacts";
import { HistoryCard } from "@/components/features/History";
import { FaxHistoryCard, PurchaseOrderTable } from "@/components/fax/FaxParts";
import { SupplierPrepaidCard } from "@/components/finance/ApAdjustCards";

export default async function SupplierDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string; err?: string }> }) {
  const { id } = await params;
  const { msg, err } = await searchParams;
  const user = await requireUser();
  if (!canViewSuppliers(user)) redirect("/?err=" + encodeURIComponent("仕入先・協力業者の台帳は店長・本部・管理者が閲覧できます。"));
  const db = getDb();
  const s = db.suppliers.find((x) => x.id === id);
  if (!s) notFound();
  const purchases = db.purchases.filter((p) => p.supplierId === s.id && canViewPurchase(user, p)).sort((a, b) => b.invoiceDate.localeCompare(a.invoiceDate));
  const open = purchases.filter(isOpenPurchase);
  const logs = db.commLogs.filter((c) => c.supplierId === s.id);
  const pos = db.purchaseOrders.filter((p) => p.supplierId === s.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const faxes = db.faxMessages.filter((f) => f.supplierId === s.id);
  const returnTo = `/suppliers/${id}`;
  const kind = supplierKindOf(s);
  // 発注書の送り方 (登録 → 仕入先の FAX・メール・LINE から推定)
  const hasLine = poLineTargets(db, { supplierId: s.id }).length > 0;
  const setVia = readSendMethods(db)[s.id]?.via;
  const autoVia = inferSendVia(s, hasLine);
  const via = setVia ?? autoVia;
  const viaProblems = sendMethodProblems(via, s, hasLine);

  return (
    <div>
      <Flash msg={msg} err={err} />
      <PageHeader
        title={s.name}
        badge={<><Badge tone={kind === "partner" ? "accent" : "neutral"} dot={false}>{SUPPLIER_KIND_LABEL[kind]}</Badge>{s.active === false && <Badge tone="neutral">取引終了</Badge>}</>}
        description={`${supplierFormalName(s) !== s.name ? `正式名称: ${supplierFormalName(s)} (発注書の宛名: ${supplierPoName(s)}) · ` : s.kind !== "partner" ? `正式名称: 未登録 (発注書には呼び名「${supplierPoName(s)}」を印字) · ` : ""}${s.category} · ${termsLabel(s)}`}
        back={{ href: "/suppliers", label: "仕入先・協力業者" }}
        actions={<>{canManagePurchaseOrders(user) && s.active !== false && <LinkButton href={`/purchase-orders/new?supplierId=${s.id}`} size="sm" variant="secondary">発注書を作成</LinkButton>}<LinkButton href={`/purchase-orders/talk/${s.id}`} size="sm" variant="secondary">発注のトーク</LinkButton>{s.fax && s.active !== false && <LinkButton href={`/fax/send?supplier=${s.id}`} size="sm" variant="ghost">FAX を送る</LinkButton>}<LinkButton href={`/purchases/new?supplierId=${s.id}`} size="sm">この取引先の請求書を登録</LinkButton></>}
      />
      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-3">
        <div className="space-y-4 @4xl:col-span-2">
          <Card>
            <CardHeader title="取引先の情報" />
            <Dl columns={2} items={[["担当者", s.contactName ?? "-"], ["電話", s.phone ?? "-"], ["FAX", s.fax ?? "-"], ["メール", s.email ?? "-"], ["住所", s.address ? `${s.postalCode ? `〒${s.postalCode} ` : ""}${s.address}` : "-"], ["支払条件", termsLabel(s)], ["振込先", s.bankInfo ?? "-"], ["総合振込の口座", s.payProfile?.bank ? bankLabel(s.payProfile.bank) : "-"], ["登録番号", `${s.registrationNumber ?? "-"}${s.payProfile?.nonInvoice ? " (非インボイス)" : ""}`], ["いつもの支払方法", s.payMethod ? PURCHASE_PAY_METHOD_LABEL[s.payMethod] : "未設定"], ["請求書", s.payProfile?.cycle || s.payProfile?.via ? [s.payProfile.cycle ? BILL_CYCLE_LABEL[s.payProfile.cycle] : "", s.payProfile.via ? BILL_VIA_LABEL[s.payProfile.via] : "", s.payProfile.viaNote ?? ""].filter(Boolean).join(" · ") : "-"], ["請求書の送信元のアドレス", s.payProfile?.billSenders?.length ? s.payProfile.billSenders.join("・") : "-"], ["請求書の取得先", s.payProfile?.billUrl ? <a href={s.payProfile.billUrl} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline break-all">{s.payProfile.billUrl}</a> : "-"], ["振込手数料", s.payProfile?.fee !== undefined || s.payProfile?.feeBearer ? `${s.payProfile.feeBearer === "theirs" ? "先方負担" : "当方負担"}${s.payProfile.fee !== undefined ? ` ${yen(s.payProfile.fee)}` : ""}` : "-"], ["LINE", s.lineId ? "登録あり (公式アカウントとの 1 対 1)" : <Link key="ll" href={`/purchase-orders/talk/${s.id}#line-link`} className="text-accent hover:underline">未登録 (連携番号で登録)</Link>], ["Chatwork ルーム", s.chatworkRoomId ?? "-"], ["メモ", s.notes ?? "-"]]} />
          </Card>
          <Card>
            <CardHeader title="仕入請求書" description={`未払 ${open.length} 件 ${yen(open.reduce((a, p) => a + p.amount, 0))}`} action={<LinkButton href={`/payables?tab=ledger&state=all&supplier=${s.id}`} variant="ghost" size="sm">支払の履歴</LinkButton>} />
            <Table minWidth="min-w-[560px]">
              <thead><tr><Th>番号</Th><Th>請求日</Th><Th>支払予定日</Th><Th align="right">金額</Th><Th>状態</Th></tr></thead>
              <tbody>
                {purchases.length === 0 && <EmptyRow colSpan={5} />}
                {purchases.slice(0, 30).map((p) => (
                  <Tr key={p.id}>
                    <Td className="font-mono text-xs"><Link href={`/purchases/${p.id}`} className="text-accent hover:underline">{p.number}</Link><div className="font-sans text-[11px] text-ink-3">{p.description}</div></Td>
                    <Td className="text-xs tnum">{fmtDate(p.invoiceDate)}</Td>
                    <Td className="text-xs tnum">{fmtDate(payDateOf(p))}</Td>
                    <Td align="right">{yen(p.amount)}</Td>
                    <Td><StatusBadge value={p.status} map={PURCHASE_STATUS} /></Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </Card>
          <SupplierPrepaidCard db={db} s={s} canEdit={canPay(user)} today={toDateKey(new Date())} />
          <Card padded={false}>
            <div className="p-5 pb-0"><CardHeader title="発注書" description={`${pos.length} 件 · 複数の案件をまとめた発注書を含みます`} action={<LinkButton href={`/purchase-orders?status=all&supplier=${s.id}`} variant="ghost" size="sm">一覧で見る</LinkButton>} /></div>
            <div className="px-2 pb-2"><PurchaseOrderTable db={db} user={user} rows={pos.slice(0, 20)} /></div>
          </Card>
          <FaxHistoryCard db={db} user={user} faxes={faxes} title="FAX の送受信" />
          <Card>
            <CardHeader title="やりとりの記録" description="電話・メール・LINE・Chatwork・対面のやりとりを、案件 (受注番号など) に紐付けて残します。LINE ID・Chatwork ルーム・メールを登録すると、ここから送信もできます" />
            <ContactLogForm returnTo={returnTo} supplierId={s.id} defaultChannel={s.chatworkRoomId ? "chatwork" : "phone"} canSend />
            <div className="mt-4 border-t border-line pt-3">
              <ContactList db={db} logs={logs} showParty={false} returnTo={returnTo} linkable />
            </div>
          </Card>
        </div>
        <div className="space-y-4">
          <Card id="send-method">
            <CardHeader title="発注書の送り方" description="発注書の画面で、この送り方の欄を先に出します (ほかの送り方でも送れます)" />
            <p className="text-sm" data-testid="supplier-send-method">
              {via ? <span className="font-medium">{PO_SEND_VIA_LABEL[via]}</span> : <span className="text-ink-3">未設定 (FAX 番号・メールアドレス・LINE が未登録)</span>}
              {via && !setVia && <span className="ml-1 text-xs text-ink-3">(登録から推定)</span>}
            </p>
            {viaProblems.map((p) => <p key={p} className="mt-1 text-xs text-critical-ink">{p}</p>)}
            {canManageOrderRules(user) && s.active !== false && (
              <form action={saveSupplierSendMethod} className="mt-3 space-y-2">
                <input type="hidden" name="supplierId" value={s.id} />
                <input type="hidden" name="returnTo" value={`${returnTo}#send-method`} />
                <select name="via" className="field" defaultValue={setVia ?? ""} aria-label="発注書の送り方">
                  <option value="">自動 (登録から推定{autoVia ? `: ${PO_SEND_VIA_LABEL[autoVia]}` : ""})</option>
                  {PO_SEND_VIAS.map((v) => <option key={v} value={v}>{PO_SEND_VIA_LABEL[v]}</option>)}
                </select>
                <Button type="submit" size="sm" variant="secondary">送り方を保存</Button>
              </form>
            )}
          </Card>
          {canEditSuppliers(user) && (
            <Card>
              <CardHeader title="情報を変更" />
              <form action={updateSupplier.bind(null, s.id)} className="space-y-3">
                <SupplierFields s={s} formalCandidates={formalNameCandidates(db, s.id)} />
                <Button type="submit" size="sm" variant="secondary">変更する</Button>
              </form>
            </Card>
          )}
          <HistoryCard db={db} user={user} targets={[{ entity: "supplier", id: s.id }]} />
        </div>
      </div>
    </div>
  );
}
