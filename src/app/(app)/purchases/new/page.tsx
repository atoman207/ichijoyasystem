import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import type { BookAs, PurchaseAccountSplit, StoreId } from "@/lib/db/types";
import { canEditSuppliers, canRegisterPurchase } from "@/lib/auth/permissions";
import { createPurchase } from "@/lib/actions/purchases";
import { toDateKey } from "@/lib/format";
import { Card, Flash, Note, PageHeader } from "@/components/ui";
import { PurchaseForm } from "@/components/features/PurchaseForm";
import { billDuplicates, billFields, billMeta, canSeeBillDoc, matchSupplier, normRegistration } from "@/lib/bills/inbox";
import { storeOfAddressee, suggestFor, supplierUsualAccount } from "@/lib/bills/learn";
import { readingHabits } from "@/lib/bills/reading-habits";
import { HabitNote } from "@/components/bills/HabitNote";
import { fixedDraft, fixedRows } from "@/lib/payables/fixed-lines";
import { billNotices } from "@/lib/bills/inbox";
import { noticeAmountText, noticeInvoiceNo, readNoticeAmount } from "@/lib/bills/notice-amount";
import { billDueDate, supplierTermsOrDefault } from "@/lib/suppliers";
import { supplierDraftFromBill } from "@/lib/bills/new-supplier";
import { NewSupplierFromBill } from "@/components/bills/NewSupplierFromBill";
import { carryoverCheck, isCarryLine } from "@/lib/payables/carryover";
import { CarryOverBlock } from "@/components/bills/CarryOverBlock";
import { allocationOfDoc } from "@/lib/bills/auto";

export default async function NewPurchasePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canRegisterPurchase(user)) redirect("/?err=" + encodeURIComponent("仕入請求書の登録は店長・本部・管理者が行います。"));
  const db = getDb();
  const doc = db.documents.find((d) => d.id === sp.documentId && !d.linkedId);
  const ex = (doc?.extracted ?? {}) as { supplier?: string; invoiceNumber?: string; invoiceDate?: string; dueDate?: string; amount?: number; taxAmount?: number; note?: string; items?: { name: string; spec?: string; qty?: number; unit?: string; unitPrice?: number; amount?: number }[] };
  // 請求書の受信箱の請求書 (src/lib/bills/): 照合した仕入先・前回と同じ振り分け・二重の注意
  const inbox = doc && billMeta(doc) && doc.status !== "discarded" && canSeeBillDoc(user, doc) ? billMeta(doc) : undefined;
  const bill = inbox && doc ? billFields(doc) : undefined;
  // 仕入請求書として読み取った書類 (受信箱・書類取込): 宛名の店舗・繰越の内訳 (お客様のご要望 2026-12-13「■1」「■2」)
  const fields = doc && doc.kind === "supplier_invoice" ? billFields(doc) : undefined;
  const carry = fields?.carry;
  const addresseeStore = storeOfAddressee(db.stores, fields?.addressee);
  const inboxSupplier = inbox ? inbox.supplierId ?? matchSupplier(db, { registration: bill?.registration, text: inbox.text, fromAddress: inbox.spoofed ? undefined : inbox.fromAddress, senderKey: inbox.senderKey, supplierName: ex.supplier }).supplierId : undefined;
  const matched = inboxSupplier ? db.suppliers.find((s) => s.id === inboxSupplier) : ex.supplier ? db.suppliers.find((s) => s.name.includes(ex.supplier!) || ex.supplier!.includes(s.name)) : undefined;
  const supplierId = sp.supplierId ?? matched?.id;
  const sug = inbox ? suggestFor(db, supplierId, bill?.items?.filter((i) => !isCarryLine(i.name)), carry ? carry.current : bill?.amount) : undefined;
  // 請求日: 請求書に書かれた日 (読み取れなければ空欄 = 入力してもらう。以前は今日の日付を入れていた)
  const docInvoiceDate = doc ? ex.invoiceDate : undefined;
  // 店舗: 請求書の宛名の店舗 → 明細の店舗名・発注番号から決めた内訳 → その仕入先の前回 → 取り込んだ店舗
  // 受信箱の請求書: 明細ごとの店舗・科目 (明細の店舗名・発注番号・区分・前に選んだ店舗と科目・品名・仕入先の振り分けの行・宛名。src/lib/bills/allocate.ts)
  const alloc = inbox && doc && supplierId ? allocationOfDoc(db, doc, supplierId) : undefined;
  const storeInitBase: { storeId?: StoreId; account?: string; bookAs?: BookAs; splits?: PurchaseAccountSplit[] } = alloc && (alloc.complete || alloc.storeId)
    ? { storeId: alloc.storeId ?? addresseeStore ?? doc!.storeId, account: alloc.account ?? sug?.account, bookAs: sug?.bookAs, ...(alloc.complete && alloc.splits.length > 1 ? { splits: alloc.splits } : {}) }
    : addresseeStore && !sug?.byItems ? { storeId: addresseeStore, ...(sug ? { account: sug.account, bookAs: sug.bookAs } : {}) } : sug ? { storeId: sug.storeId, account: sug.account, bookAs: sug.bookAs, splits: sug.splits } : inbox && doc ? { storeId: doc.storeId } : {};
  const storeInit = { ...storeInitBase, account: storeInitBase.account ?? supplierUsualAccount(db.suppliers.find((s) => s.id === supplierId)) };
  const today = toDateKey(new Date());
  const carryCheck = carry && supplierId && docInvoiceDate ? carryoverCheck(db, { supplierId, closeDate: docInvoiceDate, carryover: carry.carryover, today, documentId: doc?.id }) : undefined;
  const dups = inbox && doc ? billDuplicates(db, doc, supplierId) : [];
  // この仕入先で前回までに読み取りを直した点 (受信箱・書類取込のどちらの請求書でも)
  const habits = doc && doc.kind === "supplier_invoice" && supplierId ? readingHabits(db, supplierId) : [];
  const regDiff = bill?.registration && matched?.registrationNumber && normRegistration(matched.registrationNumber) !== bill.registration;
  const original = inbox?.attachmentId;
  // 毎月定額の支払 (請求書なし。請求書の到着チェックの「定額分を登録」から ?fixed=<仕入先>&month=YYYY-MM)
  const fixedSupplier = !doc && sp.fixed ? db.suppliers.find((s) => s.id === sp.fixed) : undefined;
  const fixedMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month ?? "") ? sp.month! : toDateKey(new Date()).slice(0, 7);
  const fixed = fixedSupplier ? fixedDraft(fixedSupplier, fixedMonth, "hq") : undefined;
  const fixedDone = fixed ? fixedRows(db, fixedMonth).find((r) => r.supplier.id === fixedSupplier!.id)?.purchase : undefined;
  // 請求額のお知らせ (メールの本文に請求額・振替日。PDF の請求書がない口座振替の支払先。?notice=<お知らせ>)
  const notice = !doc && !fixed && sp.notice ? billNotices(db).find((n) => n.id === sp.notice && n.status === "open" && !n.spoofed) : undefined;
  const nAmt = notice ? readNoticeAmount(notice.text) : undefined;
  const nSupplier = notice?.supplierId ? db.suppliers.find((s) => s.id === notice.supplierId) : undefined;
  const nSug = notice && nAmt ? suggestFor(db, notice.supplierId, undefined, nAmt.amount) : undefined;
  const nInvoiceDate = notice ? toDateKey(new Date(notice.receivedAt)) : "";
  // 仕入先マスタにない請求元: 読み取った連絡先・振込先を初期値にして仕入先を新しく登録する (お客様のご要望 2026-12-09「■1」。本部・管理者)
  const newSupplier = doc && doc.kind === "supplier_invoice" && !supplierId && (!inbox || canSeeBillDoc(user, doc)) && canEditSuppliers(user) ? supplierDraftFromBill(db, doc) : undefined;

  return (
    <div className="max-w-4xl">
      <Flash err={sp.err} />
      <PageHeader title="仕入請求書を登録" back={{ href: "/purchases", label: "仕入・買掛" }} />
      <Note tone="accent">
        {inbox ? <>請求書の受信箱の「{doc!.fileName}」の読取結果を初期値にしています。{original && <> <a href={`/api/attachments/${original}`} target="_blank" rel="noopener noreferrer" className="underline">元の請求書を開く</a> ·</>} <a href="/payables/inbox" className="underline">受信箱に戻る</a>。</> : doc ? <>取込書類「{doc.fileName}」の読取結果を初期値にしています。内容を確認してください。</> : <>紙・PDF の請求書は <a href="/capture?kind=supplier_invoice" className="underline">撮影・取込</a> で AI が読み取れます。</>}{" "}
        「登録して支払依頼」で管理者へ支払の承認を申請します。承認後は「支払待ち」になり、本部が支払うと「支払完了」になります。
      </Note>
      {fixed && (
        <div className="mt-3" data-testid="fixed-draft">
          <Note tone={fixedDone ? "warn" : "accent"}>
            {fixedSupplier!.name}の毎月定額の支払 ({fixedMonth.replace("-", " 年 ")} 月分) を入れています。請求書のない分なので、請求書番号は「{fixed.supplierInvoiceNo}」にしています。
            {fixedDone && <> この月の定額分は <a href={`/purchases/${fixedDone.id}`} className="underline">{fixedDone.number}</a> で登録済みです。二重に登録しないでください。</>}
          </Note>
        </div>
      )}
      {notice && nAmt && (
        <div className="mt-3" data-testid="notice-draft">
          <Note tone="accent">
            「{notice.subject ?? "ご請求額のお知らせ"}」({notice.fromName ?? notice.fromAddress ?? ""}) の本文の請求額を入れています: {noticeAmountText(nAmt)}。請求日はメールを受け取った日、支払期限は振替日です。登録すると、お知らせは「取得済み」になります。
            {!nSupplier && " 仕入先が決まっていないので選んでください。"}
          </Note>
        </div>
      )}
      {alloc ? (
        <div className="mt-3" data-testid="purchase-alloc">
          <Note tone={alloc.complete ? "accent" : "warn"}>
            {alloc.reason}。{alloc.complete ? "違っていれば店舗・科目・内訳を直してください (直した振り分けが次の初期値になります)。" : <>受信箱の「店舗・科目の振り分け」で、決まらない明細の店舗・科目だけを選べます (<a href={`/payables/inbox?doc=${doc!.id}`} className="underline">受信箱で選ぶ</a>)。</>}
          </Note>
        </div>
      ) : sug && <div className="mt-3"><Note>{sug.reason}。違っていれば店舗・科目・内訳を直してください (直した振り分けが次の初期値になります)。</Note></div>}
      {addresseeStore && (alloc ? alloc.storeId === addresseeStore && alloc.lines.some((l) => l.storeWhy === "宛名の店舗") : !sug?.byItems) && (
        <div className="mt-3" data-testid="bill-addressee-store">
          <Note>請求書の宛名「{fields!.addressee}」から、店舗を「{db.stores.find((x) => x.id === addresseeStore)?.name ?? addresseeStore}」にしています。</Note>
        </div>
      )}
      {doc && doc.kind === "supplier_invoice" && !docInvoiceDate && (
        <div className="mt-3" data-testid="bill-no-date">
          <Note tone="warn">請求日を読み取れませんでした。請求書に書かれた日付 (請求日・締め日) を入れてください。</Note>
        </div>
      )}
      {inbox?.spoofed && (
        <div className="mt-3" data-testid="bill-spoofed">
          <Note tone="warn">差出人のメールアドレスから送られたことを確かめられなかった請求書です (なりすましの可能性があります)。請求書の内容・振込先が、いつもの仕入先のものかを確かめてから登録してください。</Note>
        </div>
      )}
      {habits.length > 0 && doc && <div className="mt-3"><HabitNote habits={habits} doc={doc} applied={inbox?.habitsApplied} /></div>}
      {regDiff && <div className="mt-3"><Note tone="warn">請求書の登録番号 ({bill!.registration}) が、仕入先「{matched!.name}」の登録番号と違います。仕入先が正しいか確かめてください。</Note></div>}
      {dups.length > 0 && (
        <div className="mt-3" data-testid="bill-duplicates">
          <Note tone="warn">
            二重に登録していないか確かめてください:{" "}
            {dups.map((x, i) => <span key={x.type + x.id}>{i > 0 && " / "}<a href={x.href} className="underline">{x.label}</a> ({x.kind === "number" ? "同じ請求書番号" : "同じ金額・近い請求日"})</span>)}
          </Note>
        </div>
      )}
      {newSupplier && <NewSupplierFromBill documentId={doc!.id} draft={newSupplier} />}
      <Card className="mt-4">
        <PurchaseForm
          db={db}
          user={user}
          mode="create"
          back={doc ? `/purchases/new?documentId=${doc.id}` : notice ? `/purchases/new?notice=${notice.id}` : "/purchases/new"}
          action={createPurchase}
          cancelHref="/purchases"
          initial={notice && nAmt ? {
            noticeId: notice.id,
            supplierId: nSupplier?.id,
            ...(nSug ? { storeId: nSug.storeId, account: nSug.account, bookAs: nSug.bookAs, splits: nSug.splits } : { storeId: notice.storeId, account: supplierUsualAccount(nSupplier) }),
            invoiceDate: nInvoiceDate,
            dueDate: nAmt.dueDate ?? (nSupplier ? billDueDate(nInvoiceDate, supplierTermsOrDefault(nSupplier)) : undefined),
            amount: nAmt.amount,
            taxAmount: nAmt.tax,
            supplierInvoiceNo: noticeInvoiceNo(nAmt),
            description: [notice.subject?.replace(/[【】]/g, "").trim(), nAmt.billMonth && `${Number(nAmt.billMonth.slice(5))}月分`, nAmt.period && `ご利用 ${nAmt.period}`].filter(Boolean).join(" ").slice(0, 200),
          } : fixed ? { supplierId: fixed.supplierId, storeId: fixed.storeId, account: fixed.account, splits: fixed.splits, invoiceDate: fixed.invoiceDate, amount: fixed.amount, supplierInvoiceNo: fixed.supplierInvoiceNo, description: fixed.description, items: fixed.items } : {
            documentId: doc?.id,
            supplierId,
            ...storeInit,
            newSupplierName: !supplierId && ex.supplier ? ex.supplier : undefined,
            invoiceDate: doc ? docInvoiceDate : today,
            dueDate: ex.dueDate,
            scheduledPayDate: inbox?.payDate,
            // 前回の繰越を含む請求書: 仕入請求書は当月分 (繰越は下の「繰越の照合」で支払予定に入れる)
            amount: carry ? carry.current : ex.amount,
            taxAmount: carry ? carry.currentTax : ex.taxAmount,
            supplierInvoiceNo: ex.invoiceNumber,
            description: carry ? [ex.note, `今回御請求額 ¥${carry.total.toLocaleString("ja-JP")} (繰越 ¥${carry.carryover.toLocaleString("ja-JP")} + 当月分 ¥${carry.current.toLocaleString("ja-JP")}) の当月分`].filter(Boolean).join(" / ").slice(0, 400) : ex.note,
            orderRef: sp.orderRef,
            items: ex.items?.filter((i) => i.name && !(carry && isCarryLine(i.name))).map((i) => ({ name: i.name, spec: i.spec, qty: i.qty ?? 1, unit: i.unit, unitPrice: i.unitPrice ?? (i.amount !== undefined && (i.qty ?? 1) > 0 ? Math.round(i.amount / (i.qty ?? 1)) : undefined) })),
          }}
        >
          {carry && <CarryOverBlock carry={carry} check={carryCheck} supplierName={db.suppliers.find((x) => x.id === supplierId)?.name} />}
        </PurchaseForm>
      </Card>
    </div>
  );
}
