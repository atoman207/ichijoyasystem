import "server-only";
import type { Customer, Database, Invoice, Order, Quote, QuoteItem, Receipt, StoreId } from "@/lib/db/types";
import { isBatchInvoice, liveInvoicesOfOrder } from "@/lib/billing";
import { partLabel } from "@/lib/receipts";
import { addresseeName, nameIndex, type NameIndex } from "@/lib/person-name";
import { addressForDoc, postalForDoc } from "@/lib/address-save";

/**
 * お名前の名字と名前の一覧 (スペースつきで登録されたお客様のお名前から。src/lib/person-name.ts)。
 * 帳票のたびに作り直さないよう、顧客の件数が変わるまで使い回す
 */
let nameCache: { list: unknown; size: number; index: NameIndex } | undefined;
export function customerNameIndex(db: Pick<Database, "customers">): NameIndex {
  if (nameCache && nameCache.list === db.customers && nameCache.size === db.customers.length) return nameCache.index;
  const index = nameIndex(db.customers.filter((c) => c.type !== "corporate").map((c) => c.name));
  nameCache = { list: db.customers, size: db.customers.length, index };
  return index;
}

/** 帳票の宛名 (個人は名字と名前の間にスペース。お客様のご要望 2026-11-25「②」) */
const docName = (db: Pick<Database, "customers">, name: string, h: "様" | "御中") => addresseeName(name, h, customerNameIndex(db));
import { documentSettings } from "@/lib/doc-settings";
import { tatamiCareNotes, type TatamiCareSettings } from "@/lib/tatami-care";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";
import type { InvoicePdfData, PdfCompany, PdfLine, QuotePdfData, ReceiptPdfData } from "./types";
import { caseBrandOf, siteWithBrand } from "@/lib/customer-brands";

/**
 * 帳票 PDF に渡すデータを、見積・請求書・会社情報 (設定 → 帳票) から組み立てる
 */

export function pdfCompany(db: Database, storeId: StoreId): PdfCompany {
  const s = documentSettings(db);
  const store = db.stores.find((x) => x.id === storeId);
  return {
    name: s.companyName,
    postalCode: s.postalCode || undefined,
    address: s.address || undefined,
    tel: s.tel || undefined,
    fax: s.fax || undefined,
    email: s.email || undefined,
    website: s.website || undefined,
    registrationNumber: s.registrationNumber || undefined,
    store: s.showStore && store && store.kind !== "hq" ? { name: store.name, postalCode: store.postalCode, address: store.address, phone: store.phone } : undefined,
    bankAccounts: s.bankAccounts,
  };
}

/**
 * 帳票に印字するお客様の住所・郵便番号・施工場所 (お客様のご要望 2026-12-01「■3」: 熊本県内は市・郡から、県外は県名から、郵便番号つき。
 * 登録が古い書き方のままでもそろえて印字する)。施工場所はお客様の住所と同じなら載せない
 * brand = 案件の事業名 (屋号)。「現場」に「○○の現場」と明記する (お客様のご要望 2026-12-03「■1」。src/lib/customer-brands.ts)
 */
export function docAddresses(db: Pick<Database, "customers">, customer: Customer | undefined, site: string | undefined, brand?: string): { customerAddress?: string; customerPostal?: string; siteAddress?: string } {
  const customerAddress = addressForDoc(db, customer?.address, { storeId: customer?.storeId, postalCode: customer?.postalCode });
  const siteText = site && site !== customer?.address ? addressForDoc(db, site, { storeId: customer?.storeId }) : undefined;
  return { customerAddress, customerPostal: customerAddress ? postalForDoc(customer?.postalCode, customerAddress) : undefined, siteAddress: siteWithBrand(brand, siteText && siteText !== customerAddress ? siteText : undefined) };
}

const honorific = (c: Customer | undefined): "様" | "御中" => (c?.type === "corporate" ? "御中" : "様");

/**
 * 領収書の宛名 (受注の receiptName。空のときは顧客名)。宛名の最後に「御中」「様」と書かれていればその敬称を使い、
 * なければ顧客名と同じ敬称 (会社名義なら「御中」と書いてもらう)
 */
export function receiptAddressee(customer: Customer | undefined, receiptName?: string): { name: string; honorific: "様" | "御中" } {
  const raw = (receiptName ?? "").trim();
  if (!raw) return { name: customer?.name ?? "お客様", honorific: honorific(customer) };
  const m = raw.match(/^(.*?)[\s　]*(御中|様)$/);
  if (m && m[1].trim()) return { name: m[1].trim(), honorific: m[2] as "様" | "御中" };
  return { name: raw, honorific: /(株式会社|有限会社|合同会社|合資会社|一般社団|社団法人|財団法人|医療法人|社会福祉法人|学校法人|NPO|組合|\(株\)|（株）|\(有\)|（有）)/.test(raw) ? "御中" : "様" };
}
const lines = (items: QuoteItem[]): PdfLine[] => items.map((i) => ({ name: i.name, spec: i.spec, qty: i.qty, unit: i.unit, unitPrice: i.unitPrice, amount: i.amount }));
const day = (iso?: string) => iso?.slice(0, 10);
const joinNotes = (...xs: (string | undefined)[]) => xs.map((x) => x?.trim()).filter(Boolean).join("\n") || undefined;

/** 見積書。version を指定すると、その版 (改訂前の版を含む) の内容で出す */
export function quotePdfData(db: Database, q: Quote, version?: number): QuotePdfData | null {
  const customer = db.customers.find((c) => c.id === q.customerId);
  const order = db.orders.find((o) => o.quoteId === q.id && o.status !== "cancelled");
  const settings = documentSettings(db);
  const staff = db.users.find((u) => u.id === (q.estimatorId ?? q.createdBy))?.name;
  const base = {
    number: q.number,
    customerName: docName(db, customer?.name ?? "お客様", honorific(customer)),
    honorific: honorific(customer),
    // 施工場所: 見積に書いた施工場所 → 受注の現場住所 (お客様の住所と同じときは載せない)
    ...docAddresses(db, customer, [q.siteAddress, order?.siteAddress].find((a) => a && a !== customer?.address) || undefined, caseBrandOf(db, q.id, customer).brand),
    staffName: staff,
    company: pdfCompany(db, q.storeId),
  };
  if (version === undefined || version === q.version) {
    return {
      ...base,
      version: q.version,
      issuedOn: q.issuedAt ?? day(q.approvedAt) ?? day(q.createdAt)!,
      validUntil: q.validUntil,
      title: q.title,
      workDetails: q.workDetails,
      items: lines(q.items),
      subtotal: q.subtotal,
      discount: q.discount,
      tax: q.tax,
      total: q.total,
      notes: joinNotes(q.notes, settings.quoteNote),
      taxIncluded: q.taxIncluded,
      taxExempt: q.taxExempt,
      revisionLabel: q.version > 1 ? `第${q.version}版${q.approvedAt ? ` (${day(q.approvedAt)} 改訂)` : ""}` : undefined,
      draft: q.status === "draft" || q.status === "pending_approval",
    };
  }
  const r = (q.revisions ?? []).find((x) => x.version === version);
  if (!r) return null;
  return {
    ...base,
    version: r.version,
    issuedOn: day(r.approvedAt) ?? day(q.issuedAt) ?? day(q.createdAt)!,
    validUntil: r.validUntil,
    title: r.title,
    workDetails: r.workDetails,
    items: lines(r.items),
    subtotal: r.subtotal,
    discount: r.discount,
    tax: r.tax,
    total: r.total,
    notes: joinNotes(r.notes, settings.quoteNote),
    taxIncluded: r.taxIncluded,
    taxExempt: r.taxExempt,
    revisionLabel: `第${r.version}版 (${day(r.replacedAt)} に第${r.version + 1}版へ改訂済み)`,
    draft: false,
  };
}

/** まとめ請求の案件の行の現場 (事業名を明記する。お客様のご要望 2026-12-03「■1」) */
export const lineSite = (db: Parameters<typeof caseBrandOf>[0], l: { orderId: string; site?: string }): string | undefined => siteWithBrand(caseBrandOf(db, l.orderId).brand, l.site);

/** 請求書の明細 (発行時の明細。古い請求書は見積・受注から組み立てる)。明細の合計 − 請求書の小計 = 値引き */
function invoiceLines(db: Database, inv: Invoice): PdfLine[] {
  // まとめ請求: 案件ごとに 1 行 (受注番号・件名 / 現場・施工完了日 / 税込の金額)
  if (inv.orderLines?.length) return inv.orderLines.map((l) => ({ name: `${l.number} ${l.title}`, spec: [lineSite(db, l) ? `現場: ${lineSite(db, l)}` : "", l.salesDate || l.completedAt ? `施工完了 ${(l.salesDate ?? l.completedAt)!.replace(/-/g, "/")}` : "", l.noTax ? "消費税対象外" : ""].filter(Boolean).join(" / ") || undefined, qty: 1, unit: "式", unitPrice: l.amount, amount: l.amount }));
  if (inv.items?.length) return lines(inv.items);
  const order = db.orders.find((o) => o.id === inv.orderId);
  const quote = order?.quoteId ? db.quotes.find((q) => q.id === order.quoteId) : undefined;
  if (quote && quote.total === inv.total) return lines(quote.items);
  // 税込の見積から作った請求書は、明細も税込
  return [{ name: inv.title ?? order?.title ?? "工事代金", qty: 1, unit: "式", unitPrice: inv.subtotal, amount: inv.subtotal }];
}

export function invoicePdfData(db: Database, inv: Invoice): InvoicePdfData {
  const customer = db.customers.find((c) => c.id === inv.customerId);
  const order = db.orders.find((o) => o.id === inv.orderId);
  const settings = documentSettings(db);
  const items = invoiceLines(db, inv);
  const sum = items.reduce((a, i) => a + i.amount, 0);
  const quote = order?.quoteId ? db.quotes.find((q) => q.id === order.quoteId) : undefined;
  const taxIncluded = inv.taxIncluded ?? (!inv.items?.length && quote && quote.total === inv.total ? quote.taxIncluded : undefined);
  const batch = Boolean(inv.orderLines?.length);
  const taxExempt = Boolean(inv.taxExempt ?? (!inv.items?.length && quote && quote.total === inv.total ? quote.taxExempt : undefined)) || undefined;
  return {
    number: inv.number,
    issuedOn: inv.issueDate,
    dueDate: inv.dueDate,
    // 取引年月日 = 売上計上日 (施工完了日)。まとめ請求は締めの期間 (案件ごとの施工完了日は明細に)
    transactionDate: batch ? undefined : order?.salesDate ?? day(order?.completedAt),
    transactionPeriod: batch && inv.periodTo ? { from: inv.periodFrom, to: inv.periodTo } : undefined,
    customerName: docName(db, customer?.name ?? "お客様", honorific(customer)),
    honorific: honorific(customer),
    ...docAddresses(db, customer, batch ? undefined : order?.siteAddress, batch ? undefined : caseBrandOf(db, order?.id, customer).brand),
    title: inv.title ?? order?.title ?? "工事代金",
    orderNumber: batch ? `${inv.orderLines!.length} 件 (明細のとおり)` : order?.number,
    items,
    subtotal: sum,
    // 値引き = 明細の合計 − (税抜: 請求の税抜額 / 税込: 請求の合計)
    discount: Math.max(0, sum - (taxIncluded ? inv.total : inv.subtotal)),
    taxIncluded: taxIncluded || undefined,
    taxExempt,
    tax: inv.tax,
    total: inv.total,
    paidAmount: inv.paidAmount > 0 ? inv.paidAmount : undefined,
    notes: joinNotes(inv.notes, settings.invoiceNote),
    company: pdfCompany(db, inv.storeId),
    voided: inv.status === "void",
    ...careNotesOf(inv, items, quote, batch, settings.tatamiCare),
  };
}

/** 畳のお手入れ方法 (まとめ請求は案件が多いので載せない。明細が 1 行にまとめてある古い請求書は見積の明細で見分ける) */
function careNotesOf(inv: Invoice, items: PdfLine[], quote: Quote | undefined, batch: boolean, care: TatamiCareSettings): { careNotes?: { label: string; body: string }[] } {
  if (batch || inv.status === "void") return {};
  const lines = inv.items?.length ? inv.items : quote?.items?.length ? quote.items : items;
  const notes = tatamiCareNotes(lines, care);
  return notes.length ? { careNotes: notes } : {};
}

/**
 * 納品書 (受注 1 件。お客様のご要望 2026-11-25「請求書と同じ書式・内容で、表題を納品書に」)。
 * 受注の請求書があればその請求書と同じ内容 (まとめ請求の請求書は除く)、なければ受注・見積から請求書を発行するときと同じ作り方で作る
 * (発行日は issuedOn、お支払期限は載せない)。納品番号は受注番号
 */
export function deliveryPdfData(db: Database, o: Order, issuedOn: string): InvoicePdfData {
  const inv = liveInvoicesOfOrder(db.invoices, o).find((i) => !isBatchInvoice(i));
  if (inv) return { ...invoicePdfData(db, inv), number: o.number, delivery: true };
  const q = db.quotes.find((x) => x.id === o.quoteId);
  const sameQuote = Boolean(q && q.total === o.total);
  const subtotal = q && sameQuote ? q.total - q.tax : Math.round(o.total / 1.1);
  const virtual: Invoice = {
    id: `dn_${o.id}`,
    number: o.number,
    orderId: o.id,
    customerId: o.customerId,
    storeId: o.storeId,
    issueDate: issuedOn,
    dueDate: "",
    subtotal,
    tax: o.total - subtotal,
    total: o.total,
    paidAmount: 0,
    status: "issued",
    title: o.title,
    items: q && sameQuote ? q.items : [{ id: "dn_line", name: o.title, qty: 1, unit: "式", unitPrice: subtotal, amount: subtotal }],
    taxIncluded: sameQuote ? q!.taxIncluded : undefined,
    taxExempt: sameQuote ? q!.taxExempt : undefined,
    createdBy: o.createdBy,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
  return { ...invoicePdfData(db, virtual), dueDate: undefined, delivery: true };
}

/** 領収書 (入金済みの金額)。全額入金なら請求書の税額、一部入金なら 10% の内税で計算する */
export function receiptPdfData(db: Database, inv: Invoice): ReceiptPdfData | null {
  if (inv.paidAmount <= 0 || inv.status === "void") return null;
  const customer = db.customers.find((c) => c.id === inv.customerId);
  const order = db.orders.find((o) => o.id === inv.orderId);
  const payments = db.payments.filter((p) => p.invoiceId === inv.id).sort((a, b) => a.date.localeCompare(b.date));
  const full = inv.paidAmount === inv.total;
  // 非課税の請求書は消費税なし
  const tax = inv.taxExempt ? 0 : full ? inv.tax : Math.floor((inv.paidAmount * 10) / 110);
  const methods = [...new Set(payments.map((p) => PAYMENT_METHOD_LABEL[p.method]))];
  return {
    number: inv.number.replace(/^INV/, "RCPT"),
    issuedOn: payments.at(-1)?.date ?? inv.issueDate,
    // 領収書の宛名は案件ごとに変えられる (個人のお客様の依頼で会社名義の領収書など)
    // まとめ請求は案件ごとの宛名ではなく、お客様名
    ...(({ name, honorific: h }) => ({ customerName: docName(db, name, h), honorific: h }))(receiptAddressee(customer, inv.orderLines?.length ? undefined : order?.receiptName)),
    amount: inv.paidAmount,
    taxable: inv.paidAmount - tax,
    tax,
    purpose: inv.orderLines?.length ? `工事代 (${inv.periodTo ? `${inv.periodTo.slice(5, 7).replace(/^0/, "")}月${inv.periodTo.slice(8, 10).replace(/^0/, "")}日締め · ` : ""}${inv.orderLines.length} 件) として` : `${(inv.title ?? order?.title ?? "工事").replace(/代$/, "")}代として`,
    paymentMethod: methods.join("・") || undefined,
    invoiceNumber: inv.number,
    company: pdfCompany(db, inv.storeId),
    taxExempt: inv.taxExempt || undefined,
  };
}

/**
 * 領収書の台帳の 1 枚 (お客様のご要望 2026-11-25「⑧」: 支払方法ごとの内訳つき)。
 * mark = 「再発行」と印字する (お客様にお渡しした領収書の再発行のとき、人が選んだときだけ。印刷の回数・内容の修正では付けない。お客様のご要望 2026-11-30)
 */
export function receiptRecordPdfData(db: Database, r: Receipt, mark: boolean): ReceiptPdfData {
  const inv = db.invoices.find((i) => i.id === r.invoiceId);
  const parts = r.parts.filter((p) => p.amount > 0).map((p) => ({ label: partLabel(p), amount: p.amount }));
  return {
    number: r.number,
    issuedOn: r.issueDate,
    customerName: docName(db, r.addressee, r.honorific),
    honorific: r.honorific,
    amount: r.amount,
    taxable: r.amount - r.tax,
    tax: r.tax,
    purpose: r.purpose,
    paymentMethod: parts.map((p) => p.label).join("・") || undefined,
    parts,
    invoiceNumber: inv?.number,
    company: pdfCompany(db, r.storeId),
    reissue: mark || undefined,
    taxExempt: r.taxExempt || undefined,
  };
}

/** ダウンロード時のファイル名 (日本語は RFC 5987 の形で渡す) */
export function pdfHeaders(fileName: string, download: boolean): HeadersInit {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_");
  return {
    "Content-Type": "application/pdf",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
}
