import type { Customer, Database, StoreId, User } from "@/lib/db/types";
import { canAccessStore, canEditCaseStore, canOutputDocument } from "@/lib/auth/permissions";
import { invoiceAccess, orderAccess, quoteAccess } from "@/lib/case-access";
import { casePersonOf } from "@/lib/case-person";
import { personName } from "@/lib/customer-contacts";
import { customerFaxOf } from "@/lib/customer-fax";
import { deliveryPdfData, invoicePdfData, pdfCompany, quotePdfData, receiptRecordPdfData } from "@/lib/pdf/data";
import { fmtFax } from "@/lib/fax/numbers";
import { lineOfStore } from "@/lib/fax/lines";
import { isEmail } from "@/lib/notify/channels";
import { toDateKey } from "@/lib/format";
import { prepayInvoice } from "@/lib/prepay";
import { docSendTexts, SEND_DOC_LABEL, type DocTexts, type SendDocKind } from "@/lib/doc-send-text";

/**
 * 帳票の送信 (お客様のご要望 2026-12-13「■3」「■4」): 見積書・請求書・納品書・領収書を FAX・メール・LINE で送る画面 (/docs/send) の材料
 * ------------------------------------------------------------
 * - 帳票の指定は「q:<見積>」「i:<請求書>」「d:<受注 = 納品書>」「r:<領収書>」(FAX のまとめての送信 parseDocTargets と同じ書き方)
 * - 送信先は顧客情報から自動: FAX = 顧客の FAX 番号 (src/lib/customer-fax.ts) / メール = 案件の先方の担当者のメール → 顧客のメール
 *   (まとめ請求は請求の送り先のメール) / LINE = 顧客の LINE のユーザー ID (U で始まる 33 文字)
 * - 文面は帳票の種類と内容から (src/lib/doc-send-text.ts)。署名・送付状の送信元は帳票の会社の情報と担当店舗 (TEL・店舗の FAX 番号)
 * - 送ってよいか (sendBlock): 見積は登録 (確定) した見積だけ・請求書は担当店舗の社員・取り消した帳票は送らない
 */

export interface SendDocTarget {
  kind: SendDocKind;
  id: string;
}

const PREFIX: Record<SendDocKind, string> = { quote: "q", invoice: "i", delivery: "d", receipt: "r" };

export const sendDocRef = (t: SendDocTarget) => `${PREFIX[t.kind]}:${t.id}`;

export function parseSendDoc(ref: string | undefined | null): SendDocTarget | null {
  const m = String(ref ?? "").trim().match(/^([qidr]):([A-Za-z0-9_-]{1,80})$/);
  if (!m) return null;
  const kind: SendDocKind = m[1] === "q" ? "quote" : m[1] === "i" ? "invoice" : m[1] === "d" ? "delivery" : "receipt";
  return { kind, id: m[2] };
}

export interface SendRecipient {
  value: string;
  /** どこから入れたか (画面に出す) */
  from: string;
}

export interface SendDocInfo {
  target: SendDocTarget;
  ref: string;
  kind: SendDocKind;
  label: string;
  number: string;
  title: string;
  total: number;
  storeId: StoreId;
  customer?: Customer;
  /** 受注 (案件) */
  orderId?: string;
  /** 案件の記録の ID (案件の画面・担当者) */
  recordId?: string;
  /** 帳票の画面 */
  backHref: string;
  /** 帳票の PDF */
  pdfHref: string;
  /** 宛名 (敬称つき) */
  addressee: string;
  /** 送ってはいけない理由 (なければ undefined) */
  sendBlock?: string;
  /** 送付の状況 (例: 「12/12 メールで送付済み」) */
  sentNote?: string;
  recipients: { fax?: SendRecipient; email?: SendRecipient; line?: SendRecipient; lineNote?: string };
  texts: DocTexts;
}

const LINE_ID = /^U[0-9a-f]{32}$/;
const md = (iso?: string) => (iso ? `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}` : "");

/** 送信先 (顧客情報から) */
function recipientsOf(db: Database, customer: Customer | undefined, recordId: string | undefined, batchSendTo?: string): SendDocInfo["recipients"] {
  const out: SendDocInfo["recipients"] = {};
  if (!customer) return out;
  const fax = customerFaxOf(customer);
  if (fax) out.fax = { value: fax.fax, from: fax.from === "fax" ? "顧客情報の FAX 番号" : "顧客情報 (ほかの電話番号の「FAX」)" };
  else {
    const reg = db.faxNumbers.find((n) => n.kind === "customer" && n.customerId === customer.id);
    if (reg) out.fax = { value: fmtFax(reg.number), from: "FAX 番号の台帳" };
  }
  const person = recordId ? casePersonOf(db, recordId).person : undefined;
  if (batchSendTo && isEmail(batchSendTo)) out.email = { value: batchSendTo.trim(), from: "請求の送り先 (顧客情報の請求の締め)" };
  else if (person?.email && isEmail(person.email)) out.email = { value: person.email.trim(), from: `案件の先方の担当者 (${personName(person)})` };
  else if (customer.email && isEmail(customer.email)) out.email = { value: customer.email.trim(), from: "顧客情報のメールアドレス" };
  const lineId = (customer.lineId ?? "").trim();
  if (LINE_ID.test(lineId)) out.line = { value: lineId, from: "顧客情報の LINE ユーザー ID" };
  else if (lineId) out.lineNote = `顧客情報の LINE の欄に「${lineId.slice(0, 30)}」と登録されています。LINE で送るには、お客様が会社の LINE 公式アカウントを友だち追加したときのユーザー ID (U で始まる 33 文字) が必要です。`;
  return out;
}

/** 送る社員・担当店舗の情報 (文面の名乗り・署名) */
function senderOf(db: Database, user: User, storeId: StoreId) {
  const company = pdfCompany(db, storeId);
  const store = db.stores.find((s) => s.id === storeId);
  const shop = store && store.kind !== "hq" ? store : undefined;
  const storeFax = lineOfStore(db, storeId);
  return {
    companyName: company.name || "株式会社一畳屋",
    storeName: shop?.name,
    staffName: user.name,
    postalCode: shop?.postalCode || company.postalCode,
    address: shop?.address || company.address,
    tel: shop?.phone || company.tel,
    fax: storeFax ? fmtFax(storeFax) : company.fax,
    email: company.email,
  };
}

/** 帳票の送信の材料。見られない帳票・見つからない帳票は error */
export function sendDocInfo(db: Database, user: User, t: SendDocTarget, now = new Date()): SendDocInfo | { error: string } {
  const ref = sendDocRef(t);
  const label = SEND_DOC_LABEL[t.kind];
  if (t.kind === "quote") {
    const q = db.quotes.find((x) => x.id === t.id && !x.deleted);
    if (!q) return { error: "見積が見つかりません。" };
    if (!canOutputDocument(user, quoteAccess(db, user, q))) return { error: "この見積を見る権限がありません。" };
    const data = quotePdfData(db, q);
    if (!data) return { error: "見積書を作成できませんでした。" };
    const customer = db.customers.find((c) => c.id === q.customerId);
    const order = db.orders.find((o) => o.quoteId === q.id && o.status !== "cancelled");
    const person = casePersonOf(db, q.id).person;
    const addressee = `${data.customerName} ${data.honorific}`;
    const sendBlock = !canEditCaseStore(user, q.storeId) ? "この見積を送る権限がありません。" : q.status !== "approved" && q.status !== "sent" && q.status !== "accepted" ? "登録 (確定) した見積だけ送れます。下書きの見積は、見積の画面で登録してから送ってください。" : undefined;
    return {
      target: t,
      ref,
      kind: t.kind,
      label,
      number: q.number,
      title: q.title,
      total: q.total,
      storeId: q.storeId,
      customer,
      orderId: order?.id,
      recordId: q.id,
      backHref: `/quotes/${q.id}`,
      pdfHref: `/api/pdf/quotes/${q.id}`,
      addressee,
      sendBlock,
      sentNote: q.status === "sent" || q.sentVia ? `送付済み${q.sentVia ? ` (${q.sentVia === "fax" ? "FAX" : q.sentVia === "email" ? "メール" : q.sentVia === "line" ? "LINE" : q.sentVia === "visit" ? "手渡し" : q.sentVia === "mail" ? "郵送" : "送付"})` : ""}` : undefined,
      recipients: recipientsOf(db, customer, q.id),
      texts: docSendTexts({ kind: t.kind, number: q.number, title: q.title, total: q.total, addressee, personName: customer?.type === "corporate" && person ? personName(person) : undefined, validUntil: data.validUntil, ...senderOf(db, user, q.storeId) }),
    };
  }
  if (t.kind === "invoice") {
    const inv = db.invoices.find((x) => x.id === t.id);
    if (!inv) return { error: "請求書が見つかりません。" };
    if (!canOutputDocument(user, invoiceAccess(db, user, inv))) return { error: "この請求書を見る権限がありません。" };
    const data = invoicePdfData(db, inv);
    const customer = db.customers.find((c) => c.id === inv.customerId);
    const batch = (inv.orderIds?.length ?? 0) > 1;
    const person = batch ? undefined : casePersonOf(db, inv.orderId).person;
    const addressee = `${data.customerName} ${data.honorific}`;
    const sendBlock = !canAccessStore(user, inv.storeId) ? "請求書を送れるのは、担当店舗の社員・本部・管理者です。" : inv.status === "void" ? "無効にした請求書は送れません。" : undefined;
    return {
      target: t,
      ref,
      kind: t.kind,
      label,
      number: inv.number,
      title: inv.title ?? data.title,
      total: inv.total,
      storeId: inv.storeId,
      customer,
      orderId: inv.orderId,
      recordId: batch ? undefined : inv.orderId,
      backHref: `/invoices/${inv.id}`,
      pdfHref: `/api/pdf/invoices/${inv.id}`,
      addressee,
      sendBlock,
      sentNote: inv.sentAt ? `${md(inv.sentAt)} 送付済み${inv.sentVia === "fax" ? " (FAX)" : inv.sentVia === "email" ? " (メール)" : inv.sentVia === "line" ? " (LINE)" : ""}` : undefined,
      recipients: recipientsOf(db, customer, batch ? undefined : inv.orderId, batch ? customer?.billingTerms?.sendTo : undefined),
      texts: docSendTexts({ kind: t.kind, number: inv.number, title: inv.title, total: inv.total, addressee, personName: customer?.type === "corporate" && person ? personName(person) : undefined, dueDate: data.dueDate, prepay: prepayInvoice(db, inv), ...senderOf(db, user, inv.storeId) }),
    };
  }
  if (t.kind === "delivery") {
    const o = db.orders.find((x) => x.id === t.id && x.status !== "cancelled" && !x.deleted);
    if (!o) return { error: "受注が見つかりません。" };
    if (!canOutputDocument(user, orderAccess(db, user, o))) return { error: "この受注の納品書を見る権限がありません。" };
    const data = deliveryPdfData(db, o, toDateKey(now));
    const customer = db.customers.find((c) => c.id === o.customerId);
    const person = casePersonOf(db, o.id).person;
    const addressee = `${data.customerName} ${data.honorific}`;
    return {
      target: t,
      ref,
      kind: t.kind,
      label,
      number: o.number,
      title: data.title,
      total: data.total,
      storeId: o.storeId,
      customer,
      orderId: o.id,
      recordId: o.id,
      backHref: `/orders/${o.id}`,
      pdfHref: `/api/pdf/delivery/${o.id}`,
      addressee,
      sendBlock: canEditCaseStore(user, o.storeId) ? undefined : "この納品書を送る権限がありません。",
      recipients: recipientsOf(db, customer, o.id),
      texts: docSendTexts({ kind: t.kind, number: o.number, title: data.title, total: data.total, addressee, personName: customer?.type === "corporate" && person ? personName(person) : undefined, ...senderOf(db, user, o.storeId) }),
    };
  }
  const r = (db.receipts ?? []).find((x) => x.id === t.id);
  if (!r) return { error: "領収書が見つかりません。" };
  const inv = db.invoices.find((x) => x.id === r.invoiceId);
  if (!inv || !canOutputDocument(user, invoiceAccess(db, user, inv))) return { error: "この領収書を見る権限がありません。" };
  const data = receiptRecordPdfData(db, r, false);
  const customer = db.customers.find((c) => c.id === r.customerId);
  const addressee = `${data.customerName} ${data.honorific}`;
  return {
    target: t,
    ref,
    kind: t.kind,
    label,
    number: r.number,
    title: data.purpose,
    total: r.amount,
    storeId: r.storeId,
    customer,
    orderId: r.orderId,
    recordId: r.orderId,
    backHref: r.orderId ? `/orders/${r.orderId}/receipt` : `/invoices/${r.invoiceId}#receipts`,
    pdfHref: `/api/pdf/receipts/${r.id}`,
    addressee,
    sendBlock: r.status === "void" ? "取り消した領収書は送れません。" : canEditCaseStore(user, r.storeId) ? undefined : "この領収書を送る権限がありません。",
    recipients: recipientsOf(db, customer, r.orderId),
    texts: docSendTexts({ kind: t.kind, number: r.number, title: data.purpose, total: r.amount, addressee, ...senderOf(db, user, r.storeId) }),
  };
}

/** 帳票の送信の画面 (/docs/send) へのリンク */
export function docSendHref(t: SendDocTarget, via?: "fax" | "email" | "line", back?: string): string {
  const p = new URLSearchParams({ doc: sendDocRef(t) });
  if (via) p.set("via", via);
  if (back) p.set("back", back);
  return `/docs/send?${p.toString()}`;
}

/** 初めに開くタブ: 顧客の希望する連絡手段 (FAX・メール・LINE) → 送信先の登録があるもの (メール → FAX → LINE) → FAX */
export function defaultVia(info: Pick<SendDocInfo, "customer" | "recipients">): "fax" | "email" | "line" {
  const pref = info.customer?.preferredChannel;
  if (pref === "fax" && info.recipients.fax) return "fax";
  if (pref === "email" && info.recipients.email) return "email";
  if (pref === "line" && info.recipients.line) return "line";
  if (info.recipients.email) return "email";
  if (info.recipients.fax) return "fax";
  if (info.recipients.line) return "line";
  return "fax";
}
