import type { Customer, Database, Invoice, Receipt as ReceiptRow, User } from "@/lib/db/types";
import { PdfLink } from "@/components/features/PdfLink";
import { ReissuePrintLink } from "@/components/finance/ReissuePrintLink";
import { Card, CardHeader, Note, buttonClass } from "@/components/ui";
import { canAccessStore, canCorrectPayment, canIssueReceipt, canVoidReceipt } from "@/lib/auth/permissions";
import { invoiceAccessInfo } from "@/lib/case-access";
import { activeReceipts, addresseeLooksPartial, canFixReceiptPayments, partLabel, receiptChecks, receiptDraft, receiptHeading, receiptLinkedPayments, receiptWanted, RECEIPT_TO_PAYMENT, pendingReceiptCash, pendingReceiptVoucher, unrecordedByMethod } from "@/lib/receipts";
import Link from "@/components/ui/Link";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { DOC_OUTPUT_VIA_LABEL, outputLabel, outputSummary, outputsOf } from "@/lib/doc-outputs";
import { recordReceiptPayments, voidReceipt } from "@/lib/actions/receipts";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import { fmtDate, fmtDateTime, toDateKey, yen } from "@/lib/format";
import { ReceiptForm } from "./ReceiptForm";
import { ReceiptEditForm, type ReceiptEditProps } from "./ReceiptEditForm";
import { Printer, Receipt } from "lucide-react";

/** 発行した領収書の修正の欄の材料 (お客様のご要望 2026-11-30。領収書の画面・請求書の画面で共通) */
export function receiptEditProps(db: Database, user: User, inv: Invoice, r: ReceiptRow, returnTo: string, customer?: Customer): Omit<ReceiptEditProps, "defaultOpen"> {
  const others = activeReceipts(db, inv.id)
    .filter((x) => x.id !== r.id)
    .reduce((a, x) => a + x.amount, 0);
  const links = receiptLinkedPayments(db, r);
  const manager = canCorrectPayment(user, inv.storeId);
  const fixSame = canFixReceiptPayments(links, { userId: user.id, manager, amountChanged: false, cashEntries: db.cashEntries });
  const fixChanged = canFixReceiptPayments(links, { userId: user.id, manager, amountChanged: true, cashEntries: db.cashEntries });
  return {
    receiptId: r.id,
    number: r.number,
    returnTo,
    addressee: r.addressee,
    honorific: r.honorific,
    purpose: r.purpose,
    issueDate: r.issueDate,
    amount: r.amount,
    parts: r.parts,
    note: r.note,
    max: Math.max(0, inv.total - others),
    printed: outputsOf(db, "receipt", r.id).length,
    links: links.length ? { total: links.reduce((a, x) => a + x.amount, 0), text: links.map((x) => `${PAYMENT_METHOD_LABEL[x.method]} ${yen(x.amount)} (${x.date})`).join("・"), methods: [...new Set(links.map((x) => x.method))] } : undefined,
    fix: links.length ? { same: fixSame.ok, changed: fixChanged.ok, reason: fixSame.ok ? fixChanged.reason : fixSame.reason } : undefined,
    nameHint: addresseeLooksPartial(r.addressee, customer),
    customerHref: customer ? `/customers/${customer.id}` : undefined,
  };
}

/**
 * 請求書の領収書 (発行した領収書・印刷・修正・取り消し・入金の記録との突き合わせ) と帳票の出力記録
 * (お客様のご要望 2026-11-25「⑥」「⑧」・2026-11-30 の修正)。請求書の画面と領収書の画面 (/orders/<ID>/receipt) に出す。editId = 修正の欄を開いておく領収書
 */
export function ReceiptsCard({ db, user, inv, returnTo, editId }: { db: Database; user: User; inv: Invoice; returnTo: string; editId?: string }) {
  const access = invoiceAccessInfo(db, user, inv).access;
  const order = db.orders.find((o) => o.id === inv.orderId);
  const customer = db.customers.find((c) => c.id === inv.customerId);
  const list = (db.receipts ?? []).filter((r) => r.invoiceId === inv.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const draft = receiptDraft(db, inv, order);
  const head = receiptHeading(customer, inv, order);
  const checks = receiptChecks(db, inv, order);
  const wanted = receiptWanted(order);
  const name = (id?: string) => db.users.find((u) => u.id === id)?.name ?? "-";
  const outputs = (db.docOutputs ?? []).filter((o) => o.refId === inv.id || list.some((r) => r.id === o.refId) || (o.doc === "delivery" && o.refId === inv.orderId)).sort((a, b) => b.at.localeCompare(a.at));
  const canIssue = canIssueReceipt(user, access) && inv.status !== "void";
  const pendingByMethod = unrecordedByMethod(db, inv.id);
  const pendingCash = pendingReceiptCash(db, inv);
  const pendingVoucher = pendingReceiptVoucher(db, inv);
  return (
    <Card id="receipts">
      <CardHeader title="領収書" icon={<Receipt />} description={`支払方法ごとの内訳つきで発行します。印刷のし直し・修正では「再発行」と印字しません (お渡し済みの領収書を再発行するときだけ選べます)。発行・修正・出力の記録を残します · ${wanted.reason}`} />
      {checks.length > 0 && (
        <div className="mb-3 space-y-1.5">
          {checks.map((c) => (
            <Note key={c.text} tone={c.tone === "warn" ? "warn" : "accent"}>
              {c.text}
            </Note>
          ))}
        </div>
      )}
      {(pendingCash > 0 || pendingVoucher > 0) && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-warn/40 bg-warn-soft px-3 py-2 text-xs text-warn-ink" data-testid="receipt-cash-pending">
          <span>
            {pendingCash > 0 && (
              <>
                現金 <span className="font-semibold tnum">{yen(pendingCash)}</span>
              </>
            )}
            {pendingCash > 0 && pendingVoucher > 0 ? "・" : ""}
            {pendingVoucher > 0 && (
              <>
                商品券 <span className="font-semibold tnum">{yen(pendingVoucher)}</span>
              </>
            )}{" "}
            は入金予定 (現金出納帳への記帳待ち)
          </span>
          <Link href={`/cashbook?store=${inv.storeId}#cash-expected`} className={buttonClass("secondary", "sm", "ml-auto")}>
            現金出納帳で記帳する
          </Link>
        </div>
      )}
      {list.length > 0 && (
        <ul className="mb-3 divide-y divide-line rounded-xl border border-line text-xs" data-testid="receipt-list">
          {list.map((r) => {
            const out = outputSummary(db, "receipt", r.id);
            // カード・電子決済・振込などで、まだ入金に記録していない内訳がある (現金・商品券は現金出納帳への記帳で確定するので、ここでは記録しない)
            const unrecorded = r.status === "issued" && inv.paidAmount < inv.total && r.parts.some((p) => p.method !== "cash" && p.method !== "voucher" && (pendingByMethod.get(RECEIPT_TO_PAYMENT[p.method]) ?? 0) > 0);
            return (
              <li key={r.id} id={`rc-${r.id}`} className="space-y-1 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium text-ink">{r.number}</span>
                  <span className={r.status === "void" ? "rounded bg-critical-soft px-1.5 text-[10px] text-critical-ink" : "rounded bg-good-soft px-1.5 text-[10px] text-good-ink"}>{r.status === "void" ? "取り消し" : "発行済み"}</span>
                  <span className="text-ink-2">{fmtDate(r.issueDate)}</span>
                  <span className="font-semibold text-ink tnum">{yen(r.amount)}</span>
                  <span className="text-ink-2">{r.parts.map((p) => `${partLabel(p)} ${yen(p.amount)}`).join(" · ")}</span>
                  {r.status === "issued" && (
                    <PdfLink href={`/api/pdf/receipts/${r.id}`} className={buttonClass(out.count ? "secondary" : "primary", "sm", "ml-auto")}>
                      <Printer />
                      {out.count ? "もう一度印刷 (PDF)" : "印刷 (PDF)"}
                    </PdfLink>
                  )}
                </div>
                <div className="text-[11px] text-ink-3">
                  宛名 {r.addressee} {r.honorific}
                  {r.status === "issued" && addresseeLooksPartial(r.addressee, customer) && <span className="ml-1 rounded bg-warn-soft px-1 text-warn-ink">名字だけ?</span>} · 但し {r.purpose} · 発行 {name(r.createdBy)} {fmtDateTime(r.createdAt)}
                  {out.count > 0 && ` · 出力 ${out.count} 回 (最後 ${out.lastBy ?? "-"} ${fmtDateTime(out.last!.at)})`}
                  {r.status === "void" && ` · 取り消し ${name(r.voidedBy)} ${fmtDateTime(r.voidedAt ?? r.updatedAt)} (理由: ${r.voidReason ?? "-"})`}
                </div>
                {r.status === "issued" && <ReissuePrintLink receiptId={r.id} />}
                {r.status === "issued" && (unrecorded || canVoidReceipt(user, r)) && (
                  <div className="flex flex-wrap items-start gap-3">
                    {unrecorded && canAccessStore(user, r.storeId) && (
                      <form action={recordReceiptPayments.bind(null, r.id)} className="flex flex-wrap items-center gap-1.5">
                        <NoEnterSubmit />
                        <input type="hidden" name="returnTo" value={returnTo} />
                        <input type="date" name="date" defaultValue={toDateKey(new Date())} className="field w-auto" aria-label="入金日" />
                        <button type="submit" className="rounded-lg border border-accent/40 px-2 py-1 text-[11px] font-medium text-accent hover:bg-accent-soft">
                          カード・電子決済・振込などの入金を記録
                        </button>
                      </form>
                    )}
                    {canVoidReceipt(user, r) && <ReceiptEditForm {...receiptEditProps(db, user, inv, r, `${returnTo}#receipts`, customer)} defaultOpen={editId === r.id} />}
                    {canVoidReceipt(user, r) && (
                      <details className="text-[11px]">
                        <summary className="cursor-pointer text-critical-ink">取り消す (書き損じ・作り直し)</summary>
                        <form action={voidReceipt.bind(null, r.id)} className="mt-1 flex flex-wrap items-center gap-1.5">
                          <NoEnterSubmit />
                          <input type="hidden" name="returnTo" value={returnTo} />
                          <input name="reason" required maxLength={200} placeholder="理由 (例: 内訳の誤り)" className="field w-56" aria-label="取り消しの理由" />
                          <button type="submit" className="rounded-lg border border-critical/40 px-2 py-1 font-medium text-critical-ink hover:bg-critical-soft">
                            取り消す
                          </button>
                        </form>
                      </details>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {canIssue ? (
        <ReceiptForm
          invoiceId={inv.id}
          invoiceNumber={inv.number}
          returnTo={`${returnTo}#receipts`}
          total={inv.total}
          paidAmount={inv.paidAmount}
          remaining={draft.remaining}
          amount={draft.amount}
          parts={draft.parts}
          beforePayment={draft.beforePayment}
          addressee={head.addressee}
          honorific={head.honorific}
          purpose={head.purpose}
          today={toDateKey(new Date())}
          canRecord={canAccessStore(user, inv.storeId)}
          nameHint={addresseeLooksPartial(head.addressee, customer)}
          customerHref={customer ? `/customers/${customer.id}` : undefined}
        />
      ) : (
        inv.status !== "void" && <p className="text-xs text-ink-3">この請求書の領収書は発行できません。</p>
      )}
      {outputs.length > 0 && (
        <details className="mt-3 border-t border-line pt-2 text-xs">
          <summary className="cursor-pointer font-medium text-ink-2">帳票の出力記録 ({outputs.length} 件)</summary>
          <ul className="mt-1 space-y-0.5 text-ink-2">
            {outputs.slice(0, 40).map((o) => (
              <li key={o.id}>
                {fmtDateTime(o.at)} · {name(o.userId)} · {outputLabel(o)} {o.number} · {o.reissue ? `${o.reissue + 1} 回目の出力` : "最初の出力"}{o.reissueMark ? " ·「再発行」と印字" : ""} · {DOC_OUTPUT_VIA_LABEL[o.via]}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}
