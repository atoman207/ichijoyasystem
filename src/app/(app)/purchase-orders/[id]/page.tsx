import type { Metadata } from "next";
import { Fragment, type ReactNode } from "react";
import Link from "@/components/ui/Link";
import { notFound, redirect } from "next/navigation";
import { randomUUID } from "node:crypto";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditPurchaseOrder, canManagePurchaseOrders, canViewPurchaseOrder, canViewSuppliers } from "@/lib/auth/permissions";
import { fabricPoIdsOf, isFabricPo, sewingHref, sewingOrdersFor, sewingSupplierId } from "@/lib/curtain-sewing";
import { cancelPurchaseOrder, completePurchaseOrder, duplicatePurchaseOrder, issuePurchaseOrder, recordManualSend, removePurchaseOrderScan, reopenPurchaseOrder, sendPurchaseOrder, sendPurchaseOrderByLine, sendPurchaseOrderByMail } from "@/lib/actions/purchase-orders";
import { PO_FORM_LABEL, curtainProblems, formKindOf, isHandwrittenForm } from "@/lib/po-form";
import { poLineTargets } from "@/lib/po-line";
import { poMailSubject } from "@/lib/po-mail";
import { PO_SEND_VIA_LABEL, channelOrder, channelsOf, sendMethodOf, sendMethodProblems, type PoChannel } from "@/lib/po-send-method";
import { PoScanUploader } from "@/components/fax/PoScanUploader";
import { mockReceiveReply } from "@/lib/actions/fax";
import { PURCHASE_ORDER_STATUS } from "@/lib/constants";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { lineCategoryOf, poAmount, poFaxText, siteLabel } from "@/lib/purchase-orders";
import { SALES_CATEGORY_SHORT } from "@/lib/sales-category";
import { faxConnection } from "@/lib/fax/adapter";
import { fmtFax } from "@/lib/fax/numbers";
import { Badge, Button, Card, CardHeader, Dl, Flash, Input, LinkButton, buttonClass, Note, PageHeader, StatusBadge, StoreTag, Table, Td, Textarea, Th, Tr } from "@/components/ui";
import { HistoryCard } from "@/components/features/History";
import { FaxConnectionNote, FaxHistoryCard } from "@/components/fax/FaxParts";

export const metadata: Metadata = { title: "発注書" };

export default async function PurchaseOrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string; err?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const po = db.purchaseOrders.find((p) => p.id === id);
  if (!po) notFound();
  if (!canViewPurchaseOrder(user, po)) redirect("/purchase-orders?err=" + encodeURIComponent("この発注書を閲覧する権限がありません。"));
  const editable = canEditPurchaseOrder(user, po);
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  const store = db.stores.find((s) => s.id === po.storeId);
  const orders = po.orderIds.map((oid) => db.orders.find((o) => o.id === oid)).filter((o): o is NonNullable<typeof o> => Boolean(o));
  const faxes = db.faxMessages.filter((f) => f.purchaseOrderId === po.id);
  const outbound = faxes.filter((f) => f.direction === "outbound").sort((a, b) => b.at.localeCompare(a.at));
  const inFlight = outbound.find((f) => f.status === "queued" || f.status === "sending");
  const sentThisVersion = outbound.find((f) => (f.status === "sent" || f.status === "manual") && f.poVersion === po.version);
  const unknown = outbound.find((f) => f.status === "unknown" && f.poVersion === po.version);
  const toText = poFaxText(db, po);
  const conn = faxConnection();
  const canSend = editable && po.status !== "cancelled" && po.status !== "completed";
  const amount = poAmount(po);
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const pdf = `/api/pdf/purchase-orders/${po.id}`;
  // 様式 (お客様のご要望 2026-12-09): 手書きの様式は印刷用の用紙 (blank) と取り込んだ発注書
  const form = formKindOf(po.formSheet);
  const handwritten = isHandwrittenForm(form);
  const scans = po.formSheet?.scans ?? [];
  const formIssue = handwritten && !scans.length ? `${PO_FORM_LABEL[form]}は、印刷して手書きしたものを撮影・スキャンして取り込んでから送ってください (下の「手書きの発注書の取り込み」)。` : curtainProblems(po.formSheet)[0];
  const lineTargets = poLineTargets(db, po);
  const lineSent = db.deliveries.filter((d) => d.relatedType === "purchase_order" && d.relatedId === po.id && d.channel === "line").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const lineSentThisVersion = lineSent.some((d) => d.status === "sent" && d.subject === `発注書 ${po.number} 第${po.version}版`);
  const mailSent = db.deliveries.filter((d) => d.relatedType === "purchase_order" && d.relatedId === po.id && d.channel === "email").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const mailSentThisVersion = mailSent.some((d) => d.status === "sent" && d.subject === poMailSubject(db, po));
  // 送信フォームの 1 回の表示ごとのキー (二重送信の防止。同じキーの送信は 1 回だけ)
  const key = randomUUID();
  // 仕入先ごとの送り方 (登録 → 仕入先の FAX・メール・LINE から推定)
  const sendMethod = sendMethodOf(db, supplier, { hasLine: lineTargets.length > 0 });
  const sendProblems = supplier ? sendMethodProblems(sendMethod?.via, supplier, lineTargets.length > 0) : [];
  const usual = (c: PoChannel) => channelsOf(sendMethod?.via).includes(c);
  // カーテンの生地と縫製の発注 (お客様のご要望 2026-12-21「■5」)
  const fabricPo = isFabricPo(po);
  const sewing = fabricPo ? sewingOrdersFor(db, po) : [];
  const sewer = fabricPo ? db.suppliers.find((s) => s.id === sewingSupplierId(db)) : undefined;
  const fabricOf = fabricPoIdsOf(po).map((fid) => db.purchaseOrders.find((p) => p.id === fid)).filter((p): p is NonNullable<typeof p> => Boolean(p));

  // 送信の欄 (仕入先ごとの送り方の欄を先に出す。FAX 連携の第 1 段階「仕入先ごとの送り方の登録」)
  const sendCards: Record<PoChannel, ReactNode> = {
    line: (
      <Card id="line">
        <CardHeader title={<>{lineSentThisVersion ? "LINE でもう一度送る" : "LINE で送信する"}{usual("line") && <UsualBadge />}</>} description="LINE で発注している仕入先 (建具・大工など) へ、発注書の要点と PDF のリンク (30 日間開けます) を送ります" />
        {formIssue ? (
          <Note tone="warn">{formIssue}</Note>
        ) : lineTargets.length === 0 ? (
          <p className="text-xs text-ink-2">
            {supplier?.name ?? "仕入先"} の LINE が未登録です。仕入先様に会社の LINE 公式アカウントを友だち追加していただき、発注のトークの画面で発行する「連携番号」を公式アカウントに送っていただくと登録されます (連携番号の発行は店長・本部・管理者)。仕入先様との LINE グループに公式アカウントを招待して、設定 → 外部連携・AI でグループをこの仕入先にひも付ける方法もあります。
            {supplier && <Link href={`/purchase-orders/talk/${supplier.id}#line-link`} className="ml-1 text-accent underline">発注のトークを開く</Link>}
          </p>
        ) : (
          <form action={sendPurchaseOrderByLine.bind(null, po.id)} className="space-y-3">
            <label className="block">
              <span className="label">送り先</span>
              <select name="to" className="field" defaultValue={lineTargets[0].to}>
                {lineTargets.map((t) => <option key={t.to} value={t.to}>{t.label}</option>)}
              </select>
            </label>
            {lineSentThisVersion && (
              <label className="flex items-start gap-2 text-sm text-ink-2">
                <input type="checkbox" name="resend" className="mt-1" />
                <span>同じ内容をもう一度送る</span>
              </label>
            )}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="confirm" className="mt-1" required />
              <span>発注書の内容と LINE の送り先を確認しました</span>
            </label>
            <Button type="submit" variant="secondary" className="w-full">LINE で送信する</Button>
          </form>
        )}
        {lineSent.length > 0 && (
          <ul className="mt-3 space-y-1 border-t border-line pt-2 text-xs text-ink-2">
            {lineSent.slice(0, 5).map((d) => (
              <li key={d.id}>{fmtDateTime(d.createdAt)} · {d.recipientLabel ?? "LINE"} · {d.status === "sent" ? "送信済み" : d.status === "skipped" ? "設定なし" : `失敗 (${d.error ?? "-"})`} · {users.get(d.userId) ?? "-"}{d.subject ? ` · ${d.subject.replace(/^発注書 \S+ /, "")}` : ""}</li>
            ))}
          </ul>
        )}
      </Card>
    ),
    mail: (
      <Card id="mail">
        <CardHeader title={<>{mailSentThisVersion ? "メールでもう一度送る" : "メールで送信する"}{usual("mail") && <UsualBadge />}</>} description="発注書の PDF を添付して、会社のメールから送ります。件名に発注番号が入り、仕入先様のご返信は発注のトークに残って、発注した社員に届きます" />
        {formIssue ? (
          <Note tone="warn">{formIssue}</Note>
        ) : (
          <form action={sendPurchaseOrderByMail.bind(null, po.id)} className="space-y-3">
            <label className="block">
              <span className="label">送り先のメールアドレス</span>
              <input name="to" type="email" className="field" defaultValue={supplier?.email ?? ""} placeholder="仕入先のメールアドレス" required />
              {!supplier?.email && <span className="mt-1 block text-[11px] text-ink-3">仕入先のメールアドレスが未登録です。仕入先の画面に登録しておくと、ご返信が自動で発注のトークに入ります。</span>}
            </label>
            <label className="block">
              <span className="label">ひとこと (任意)</span>
              <textarea name="note" rows={2} className="field" placeholder="例: 急ぎのため、納期のご回答をお願いいたします" />
            </label>
            {mailSentThisVersion && (
              <label className="flex items-start gap-2 text-sm text-ink-2">
                <input type="checkbox" name="resend" className="mt-1" />
                <span>同じ内容をもう一度送る</span>
              </label>
            )}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="confirm" className="mt-1" required />
              <span>発注書の内容と送り先のメールアドレスを確認しました</span>
            </label>
            <Button type="submit" variant="secondary" className="w-full">メールで送信する</Button>
          </form>
        )}
        {mailSent.length > 0 && (
          <ul className="mt-3 space-y-1 border-t border-line pt-2 text-xs text-ink-2">
            {mailSent.slice(0, 5).map((d) => (
              <li key={d.id}>{fmtDateTime(d.createdAt)} · {d.recipient} · {d.status === "sent" ? "送信済み" : d.status === "skipped" ? "設定なし" : `失敗 (${d.error ?? "-"})`} · {users.get(d.userId) ?? "-"}</li>
            ))}
          </ul>
        )}
      </Card>
    ),
    fax: (
      <Card id="send">
        <CardHeader title={<>{sentThisVersion ? "FAX で再送する" : "FAX で送信する"}{usual("fax") && <UsualBadge />}</>} description="PDF の内容と送信先の FAX 番号を確かめてから送信してください" />
        <div className="mb-3"><FaxConnectionNote /></div>
        {formIssue && <div className="mb-3"><Note tone="warn">{formIssue}</Note></div>}
        {inFlight ? (
          <Note tone="accent">送信を処理中です ({inFlight.number}・{inFlight.status === "queued" ? "受付済み" : "処理中"})。結果が出るまでお待ちください。<Link href={`/fax/${inFlight.id}`} className="ml-1 text-accent underline">送信の記録を見る</Link></Note>
        ) : conn.mode === "mock" || conn.mode === "live" ? (
          <form action={sendPurchaseOrder.bind(null, po.id)} className="space-y-3">
            <input type="hidden" name="key" value={key} />
            <label className="block">
              <span className="label">送信先の FAX 番号</span>
              <Input name="to" defaultValue={toText} inputMode="tel" required />
              <span className="mt-1 block text-[11px] text-ink-3">{supplier?.name ?? ""}{supplier?.fax ? ` の登録: ${fmtFax(supplier.fax)}` : " (仕入先の FAX 番号が未登録です)"}</span>
            </label>
            {(sentThisVersion || unknown) && (
              <label className="flex items-start gap-2 text-sm text-ink-2">
                <input type="checkbox" name="resend" className="mt-1" />
                <span>同じ内容を再送する{unknown && <span className="block text-[11px] text-serious-ink">前回の送信 ({unknown.number}) が届いていないことを FAX サービスで確かめてください</span>}</span>
              </label>
            )}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="confirm" className="mt-1" required />
              <span>PDF の内容 (仕入先・明細・数量・納期・納品先) と送信先の FAX 番号を確認しました</span>
            </label>
            <Button type="submit" className="w-full">{sentThisVersion ? "再送する" : "FAX を送信する"}</Button>
          </form>
        ) : (
          <form action={recordManualSend.bind(null, po.id)} className="space-y-3">
            <input type="hidden" name="key" value={key} />
            <p className="text-xs text-ink-2">FAX サービスにつながるまでは、PDF を印刷して FAX 機で送り、ここで送信の記録を残します (返信 FAX は「FAX 送受信」で PDF を登録すると、この発注書にひも付きます)。</p>
            <label className="block">
              <span className="label">送信先の FAX 番号</span>
              <Input name="to" defaultValue={toText} inputMode="tel" required />
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="confirm" className="mt-1" required />
              <span>この内容を FAX 機で送信しました</span>
            </label>
            <Button type="submit" variant="secondary" className="w-full">FAX 機で送信したことを記録</Button>
          </form>
        )}
        {editable && po.status === "draft" && (
          <form action={issuePurchaseOrder.bind(null, po.id)} className="mt-3 border-t border-line pt-3">
            <Button type="submit" variant="ghost" size="sm">送信せずに発行だけする (印刷用)</Button>
          </form>
        )}
      </Card>
    ),
  };

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title={`発注書 ${po.number}`}
        badge={<><StatusBadge value={po.status} map={PURCHASE_ORDER_STATUS} />{form !== "standard" && <Badge tone="accent" dot={false}>{PO_FORM_LABEL[form]}</Badge>}{po.version > 1 && <Badge tone="serious" dot={false}>第{po.version}版 (訂正)</Badge>}</>}
        description={<span className="inline-flex flex-wrap items-center gap-2">{supplier?.name ?? "-"} 御中 · <StoreTag store={store} /> · 発注日 {fmtDate(po.issuedOn)}{po.desiredDate ? ` · 希望納期 ${fmtDate(po.desiredDate)}` : ""}</span>}
        back={{ href: "/purchase-orders", label: "発注書" }}
        actions={
          <>
            {handwritten && <LinkButton href={`${pdf}?blank=1`} variant="primary" target="_blank">手書き用の用紙を印刷</LinkButton>}
            <LinkButton href={pdf} variant="secondary" target="_blank">{handwritten && scans.length ? "取り込んだ発注書を開く" : "PDF を開く"}</LinkButton>
            {supplier && <LinkButton href={`/purchase-orders/talk/${supplier.id}`} variant="secondary">発注のトーク</LinkButton>}
            <LinkButton href={`${pdf}?download=1`} variant="ghost" download>PDF を保存</LinkButton>
            {editable && ["draft", "issued", "sent"].includes(po.status) && <LinkButton href={`/purchase-orders/${po.id}/edit`} variant="secondary">編集</LinkButton>}
            {editable && <form action={duplicatePurchaseOrder.bind(null, po.id)}><Button type="submit" variant="ghost">複製</Button></form>}
          </>
        }
      />
      {po.status === "cancelled" && <div className="mb-4"><Note tone="warn">この発注書は取り消しました ({fmtDateTime(po.cancelledAt)} · 理由: {po.cancelReason ?? "-"})。</Note></div>}

      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-3">
        <div className="space-y-4 @4xl:col-span-2">
          <Card padded={false}>
            <div className="p-5 pb-3"><CardHeader title={handwritten ? (scans.length ? "取り込んだ手書きの発注書" : "手書き用の用紙") : "発注書の PDF"} description={handwritten ? (scans.length ? "仕入先に送る内容 (取り込んだ順に 1 つの PDF) です。送った PDF は送信の記録に残ります" : "発注先・FAX 番号・現場名・担当者・発注番号・納品先を印字した用紙です。「手書き用の用紙を印刷」で印刷して手書きし、撮影・スキャンして取り込んでください") : po.status === "draft" ? "下書きの PDF には「下書き」の透かしが入ります。送信すると透かしのない PDF を送ります" : "仕入先に送る内容です。送った PDF は FAX の記録に残ります"} /></div>
            <iframe src={pdf} title={`発注書 ${po.number} の PDF`} className="h-[70vh] min-h-[420px] w-full rounded-b-2xl border-t border-line bg-subtle" />
          </Card>

          <Card padded={false}>
            <div className="p-5 pb-0"><CardHeader title="明細" description={`${po.lines.length} 行 · 案件 ${orders.length} 件${amount !== undefined ? ` · 参考金額 ${yen(amount)} (税抜)` : ""}`} /></div>
            <div className="px-2 pb-2">
              <Table minWidth="min-w-[720px]">
                <thead><tr><Th>No</Th><Th>区分</Th><Th>品名・品番・仕様</Th><Th align="right">数量</Th><Th>現場名・案件</Th><Th>着日</Th><Th>備考</Th></tr></thead>
                <tbody>
                  {po.lines.map((l, i) => (
                    <Tr key={l.id}>
                      <Td className="text-xs tnum">{i + 1}</Td>
                      <Td className="whitespace-nowrap text-xs">{(() => { const c = lineCategoryOf(db, l); return c ? <>{SALES_CATEGORY_SHORT[c] ?? c}{!l.itemCategory && <div className="text-[10px] text-ink-3">自動</div>}</> : <span className="text-critical-ink">未選択</span>; })()}</Td>
                      <Td><div className="text-sm">{l.name}</div><div className="text-xs text-ink-3">{[l.code && `品番 ${l.code}`, l.spec].filter(Boolean).join(" · ")}</div></Td>
                      <Td align="right" className="whitespace-nowrap tnum">{l.qty} {l.unit}{typeof l.unitPrice === "number" && <div className="text-xs text-ink-3">@{yen(l.unitPrice)}</div>}</Td>
                      <Td className="text-xs">{l.orderId ? (() => { const o = db.orders.find((x) => x.id === l.orderId); return <>{o ? siteLabel(db, o, Boolean(po.showCustomer)) : ""}<div><Link href={`/orders/${l.orderId}`} className="font-mono text-accent hover:underline">{l.orderNumber ?? "-"}</Link></div></>; })() : "-"}</Td>
                      <Td className="text-xs tnum">{fmtDate(l.dueDate || po.desiredDate) || "-"}</Td>
                      <Td className="text-xs">{l.notes ?? ""}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </Card>

          <FaxHistoryCard db={db} user={user} faxes={faxes} title="この発注書の FAX (送信・返信)" />
        </div>

        <div className="space-y-4">
          {fabricPo && (
            <Card id="sewing">
              <CardHeader title="カーテンの縫製の発注" description="生地の発注と同じ案件で、縫製原票 (寸法・縫製の仕様) を作って送ります。採寸がまだのときは、あとから受注の画面・材料発注からも作れます" />
              {sewing.length > 0 ? (
                <ul className="mb-2 space-y-1 text-sm" data-testid="po-sewing-list">
                  {sewing.map((p) => (
                    <li key={p.id}>
                      <Link href={`/purchase-orders/${p.id}`} className="font-mono text-accent hover:underline">{p.number}</Link> · {db.suppliers.find((s) => s.id === p.supplierId)?.name ?? "-"} · <StatusBadge value={p.status} map={PURCHASE_ORDER_STATUS} />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mb-2 text-xs text-warn-ink" data-testid="po-sewing-pending">縫製の発注はまだです。</p>
              )}
              {canManagePurchaseOrders(user) && po.status !== "cancelled" && (
                <Link href={sewingHref(po.id)} className={buttonClass(sewing.length ? "secondary" : "primary", "md", "w-full")} data-testid="po-sewing-create">
                  {sewing.length ? "縫製の発注書をもう 1 枚作る" : `続けて${sewer ? `${sewer.name}へ` : ""}縫製を発注する`}
                </Link>
              )}
              {!sewer && <p className="mt-2 text-[11px] text-ink-3">縫製の発注先は、材料発注の設定の「カーテンの縫製の発注先」で決めておくと自動で入ります。</p>}
            </Card>
          )}
          {fabricOf.length > 0 && (
            <Note tone="neutral">
              <span data-testid="po-fabric-link">
                生地の発注書: {fabricOf.map((f, i) => <Fragment key={f.id}>{i > 0 && "・"}<Link href={`/purchase-orders/${f.id}`} className="font-mono text-accent hover:underline">{f.number}</Link> ({db.suppliers.find((s) => s.id === f.supplierId)?.name ?? "-"})</Fragment>)}
              </span>
            </Note>
          )}
          {handwritten && editable && po.status !== "cancelled" && po.status !== "completed" && (
            <Card id="scans">
              <CardHeader title="手書きの発注書の取り込み" description="① 「手書き用の用紙を印刷」で印刷 → ② 手書き → ③ 撮影・スキャンして取り込み → ④ FAX・LINE で送信。何枚でも取り込めます (取り込んだ順に送ります)" />
              {scans.length > 0 && (
                <ul className="mb-3 space-y-1.5 text-sm">
                  {scans.map((sc, i) => (
                    <li key={sc.key} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-2.5 py-1.5">
                      <span className="min-w-0">
                        {i + 1}. {sc.name} <span className="text-xs text-ink-3">{sc.pages} ページ · {users.get(sc.by) ?? "-"} · {fmtDateTime(sc.at)}</span>
                      </span>
                      <form action={removePurchaseOrderScan.bind(null, po.id)}>
                        <input type="hidden" name="key" value={sc.key} />
                        <Button type="submit" variant="ghost" size="sm" className="text-critical hover:bg-critical-soft">外す</Button>
                      </form>
                    </li>
                  ))}
                </ul>
              )}
              <PoScanUploader poId={po.id} />
            </Card>
          )}

          {canSend && (
            <Note tone={sendMethod && !sendProblems.length ? "neutral" : "warn"}>
              <span data-testid="po-send-method">
                {sendMethod ? <>この仕入先の送り方: <b>{PO_SEND_VIA_LABEL[sendMethod.via]}</b>{sendMethod.source === "auto" ? " (登録から推定)" : ""}</> : "この仕入先の送り方は未設定です (FAX 番号・メールアドレス・LINE が未登録)"}
                {sendProblems.length > 0 && <> · {sendProblems.join("・")}</>}
                {supplier && canViewSuppliers(user) && <Link href={`/suppliers/${supplier.id}#send-method`} className="ml-1 text-accent underline">送り方・連絡先を変える</Link>}
              </span>
            </Note>
          )}
          {canSend && channelOrder(sendMethod?.via).map((c) => <Fragment key={c}>{sendCards[c]}</Fragment>)}

          <Card>
            <CardHeader title="発注の内容" />
            <Dl
              columns={1}
              items={[
                ["仕入先", supplier ? <Link href={`/suppliers/${supplier.id}`} className="text-accent hover:underline">{supplier.name}</Link> : "-"],
                ["送信先 FAX", toText || <span className="text-critical-ink">未登録</span>],
                ["納品先", `${po.deliveryPlace}${po.deliveryAddress ? ` (${po.deliveryAddress})` : ""}`],
                ["お客様の情報", po.showCustomer ? "発注書に載せる (氏名・住所・電話)" : "現場名は「〇〇邸」と案件番号だけ"],
                ["作成", `${users.get(po.createdBy) ?? "-"} · ${fmtDateTime(po.createdAt)}`],
                ["送信", po.sentAt ? fmtDateTime(po.sentAt) : "-"],
                ["備考", po.notes ?? "-"],
              ]}
            />
            {po.copiedFrom && <p className="mt-2 text-xs text-ink-3">複製元: <Link href={`/purchase-orders/${po.copiedFrom}`} className="text-accent hover:underline">{db.purchaseOrders.find((p) => p.id === po.copiedFrom)?.number ?? "-"}</Link></p>}
          </Card>

          <Card>
            <CardHeader title="案件" description="明細の案件 (受注)。発注書と FAX の記録は各案件の画面にも表示されます" />
            {orders.length === 0 && <p className="text-xs text-ink-3">案件のない発注です</p>}
            <ul className="space-y-2">
              {orders.map((o) => (
                <li key={o.id} className="text-sm">
                  <Link href={`/orders/${o.id}`} className="font-mono text-xs text-accent hover:underline">{o.number}</Link> {siteLabel(db, o, true)}
                  <div className="text-xs text-ink-3">施工予定 {fmtDate(o.scheduledStart) || "未定"}</div>
                </li>
              ))}
            </ul>
          </Card>

          {editable && (
            <Card>
              <CardHeader title="発注の完了・取消" />
              <div className="space-y-3">
                {(po.status === "sent" || po.status === "issued") && (
                  <form action={completePurchaseOrder.bind(null, po.id)}>
                    <Button type="submit" variant="secondary" size="sm">完了にする (納品・回答まで済み)</Button>
                    <p className="mt-1 text-[11px] text-ink-3">完了にすると、返信 FAX のひも付けの候補から外れます</p>
                  </form>
                )}
                {po.status === "completed" && (
                  <form action={reopenPurchaseOrder.bind(null, po.id)}>
                    <Button type="submit" variant="ghost" size="sm">完了を取り消す</Button>
                  </form>
                )}
                {po.status !== "cancelled" && (
                  <form action={cancelPurchaseOrder.bind(null, po.id)} className="space-y-2 border-t border-line pt-3">
                    <Textarea name="reason" placeholder="取消の理由 (必須)" className="min-h-[60px]" required maxLength={300} />
                    <Button type="submit" variant="danger" size="sm">発注書を取り消す</Button>
                  </form>
                )}
              </div>
            </Card>
          )}

          {conn.mode === "mock" && editable && po.status !== "draft" && po.status !== "cancelled" && (
            <Card>
              <CardHeader title="模擬の返信 (検証環境)" description="仕入先がこの発注書に受注確認を書き込んで FAX で返信した想定で、受信を試せます" />
              <form action={mockReceiveReply.bind(null, po.id)}><Button type="submit" variant="soft" size="sm">返信 FAX を受信する (模擬)</Button></form>
            </Card>
          )}

          <HistoryCard db={db} user={user} targets={[{ entity: "purchase_order", id: po.id }]} />
        </div>
      </div>
    </div>
  );
}

function UsualBadge() {
  return (
    <Badge tone="accent" dot={false} className="ml-2 align-middle">
      いつもの送り方
    </Badge>
  );
}
