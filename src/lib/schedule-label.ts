import type { Customer, Database, Inquiry, Order, Quote, ScheduleEvent } from "@/lib/db/types";
import { isPlaceText, normalizeAddress, sameAddressText } from "@/lib/maps/address";
import { stripKindWords } from "@/lib/work-summary";

/**
 * 予定表に出す件名「（町名）お客様」(お客様のご要望 2026-11-24「■1. 予定表の表示」「■3. 予定表からの顧客情報の確認」)
 * ------------------------------------------------------------
 * - 町名は現場 (施工場所) の町名。業者 (法人・施設) の案件も同じ
 *   決め方: この予定だけの場所 → 現場住所 (受注 → 見積 → 問い合わせ → 追加した先の案件) → 問い合わせで聞いた住所・地区 → 顧客住所・地区
 *   (現場住所の登録がなければ、業者も顧客住所を使う。お客様のご要望 2026-12-01「■1」)
 * - 予定表から移行した予定は件名の頭に地区がある (「(清水万石) 田中」)。その地区をそのまま使う
 * - 問い合わせのお名前 (カタカナの「ヤマダ」など) で登録した予定は、あとで既存の顧客にひも付けたら顧客のお名前 (「山田 太郎」) で出す
 * 件名 (ScheduleEvent.title) は書き換えない (表示だけ)。import なしの純粋関数 (画面・テストで共通)
 */

/** 住所 → 予定表に出す町名 (市・区を外す。町・村はそのまま): 熊本市中央区坪井5丁目 → 坪井 / 合志市須屋1234 → 須屋 / 菊池郡菊陽町曲手 → 菊陽町曲手 */
export function shortTown(address: string | undefined | null): string {
  const raw = (address ?? "").trim();
  // 印・記号だけ (手書き見積書の住所の欄の「㋜」など) は町名にしない (次の候補 = お客様の住所へ。2026-11-27「（ス）」)
  if (!raw || !isPlaceText(raw)) return "";
  const n = normalizeAddress(raw);
  // 番地のない住所 (建物名だけ・地区だけ) は空白の前まで
  let t = n.houseNumber ? n.town : normalizeAddress(raw.split(/[\s　]+/)[0]).town;
  if (!t) return "";
  const m = /^(.+?市)(.+?区)?(.*)$/.exec(t);
  if (m) {
    const rest = m[3];
    t = rest.length >= 2 ? rest : `${m[1]}${rest}`;
  }
  return t.slice(0, 14);
}

const AREA_HEAD = /^[(（]([^()（）]{1,20})[)）]\s*/;
const HOLD_HEAD = /^(\[仮[^\]]*\]\s*)/;

/**
 * 会社の種類の略号「(株)」「（有）」「(一社)」など。件名の頭にあっても地区ではない
 * (お客様のご連絡 2026-12-15「■5」: 「（株）KSライン」の「株」を地区として出し、業者様の案件の地域名が出ていなかった)
 */
const LEGAL_ABBR = /^(株|有|合|資|名|社|医|財|学|宗|福|特|協|組|監|税|司|弁|一社|一財|公社|公財|社福|医法|特非|学法|宗法|有限|合同|合資|合名|株式|NPO|ＮＰＯ)$/;

/** 件名の頭の地区「(清水万石) 田中」→ { area: 清水万石, rest: 田中 }。「(株)〇〇」は地区にしない */
export function splitAreaTitle(title: string): { area?: string; rest: string } {
  const m = AREA_HEAD.exec(title);
  if (!m || LEGAL_ABBR.test(m[1].normalize("NFKC").trim())) return { rest: title };
  return { area: m[1].trim(), rest: title.slice(m[0].length).trim() };
}

export interface EventPlaceSource {
  /** 予定の場所 (ScheduleEvent.location) */
  location?: string;
  /** 受注・見積の施工場所 */
  siteAddress?: string;
  /** 問い合わせで聞いた住所 (受付・AI 受付の intake.address)・地区 */
  inquiryAddress?: string;
  inquiryArea?: string;
  customer?: Pick<Customer, "address" | "area" | "type">;
}

/** 予定の現場の町名。分からなければ "" */
export function eventTown(s: EventPlaceSource): string {
  const corporate = s.customer?.type === "corporate";
  const own = s.customer?.address ?? "";
  // 顧客住所 (業者の所在地など) は、現場住所・聞いた住所のどれもないときだけ使う
  const notOwn = (a?: string) => Boolean(a?.trim()) && !(own && sameAddressText(a, own));
  const candidates: (string | undefined)[] = [
    notOwn(s.location) ? s.location : undefined,
    s.siteAddress,
    !corporate ? s.location : undefined,
    corporate ? (notOwn(s.inquiryAddress) ? s.inquiryAddress : undefined) : s.inquiryAddress,
    s.inquiryArea,
    own,
    s.customer?.area,
  ];
  for (const c of candidates) {
    const t = shortTown(c);
    if (t) return t;
  }
  return "";
}

/** お名前の置き換え: 件名がほかの名前 (問い合わせのお名前・以前の顧客) で始まるときだけ、ひも付いている顧客のお名前にする */
export function withCustomerName(text: string, customerName: string | undefined, oldNames: (string | undefined)[]): string {
  if (!customerName) return text;
  const compact = (x: string) => x.replace(/[\s　]+/g, "");
  if (compact(text).startsWith(compact(customerName))) return text;
  for (const old of oldNames) {
    const o = old?.trim();
    if (!o || compact(o) === compact(customerName)) continue;
    if (text.startsWith(o)) return `${customerName}${text.slice(o.length)}`;
  }
  return text;
}

export interface EventLabel {
  /** 現場の町名 (なければ undefined) */
  area?: string;
  /** 予定表に出す文字「（築地）村田」 */
  text: string;
  /** 予定の場所の住所 (現場住所 → 顧客住所。この予定だけの場所があればそれ) */
  place?: string;
  /** 町名を除いたお客様の名前 (日ごとの予定表の「現場」の欄。仮押さえは「[仮] 」つき) */
  name: string;
  /** 案件・予定にひも付いているお客様 (問い合わせ → 顧客にひも付けたあとは顧客) */
  customerId?: string;
}

/** 予定表の件名を作る関数 (一覧で何度も引くので索引を作ってから使う) */
export function eventLabeler(db: Pick<Database, "inquiries" | "quotes" | "orders" | "customers">) {
  const inquiries = new Map(db.inquiries.map((i) => [i.id, i]));
  const quotes = new Map(db.quotes.map((q) => [q.id, q]));
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const orderByQuote = new Map(db.orders.filter((o) => o.quoteId).map((o) => [o.quoteId, o]));
  const customers = new Map(db.customers.map((c) => [c.id, c]));

  function chain(e: Pick<ScheduleEvent, "orderId" | "quoteId" | "inquiryId">): { inq?: Inquiry; q?: Quote; o?: Order } {
    let o = e.orderId ? orders.get(e.orderId) : undefined;
    let q = e.quoteId ? quotes.get(e.quoteId) : o?.quoteId ? quotes.get(o.quoteId) : undefined;
    let inq = e.inquiryId ? inquiries.get(e.inquiryId) : q?.inquiryId ? inquiries.get(q.inquiryId) : undefined;
    if (!q && inq?.quoteId) q = quotes.get(inq.quoteId);
    if (!o && q) o = (q.orderId ? orders.get(q.orderId) : undefined) ?? orderByQuote.get(q.id);
    if (!inq && q?.inquiryId) inq = inquiries.get(q.inquiryId);
    return { inq, q, o };
  }

  /** 予定のお客様 (受注 → 見積 → 問い合わせ → 予定の順。問い合わせを顧客にひも付けたあとは、その顧客) */
  function customerOf(e: Pick<ScheduleEvent, "orderId" | "quoteId" | "inquiryId" | "customerId">): Customer | undefined {
    const { inq, q, o } = chain(e);
    const id = o?.customerId ?? q?.customerId ?? inq?.customerId ?? e.customerId;
    return id ? customers.get(id) : undefined;
  }

  /** 追加した先の案件 (進行中の案件に追加した問い合わせ・見積) の現場住所 */
  function rootSite(caseId: string | undefined): string | undefined {
    if (!caseId) return undefined;
    const inq = inquiries.get(caseId);
    const q = inq?.quoteId ? quotes.get(inq.quoteId) : quotes.get(caseId);
    const o = q ? ((q.orderId ? orders.get(q.orderId) : undefined) ?? orderByQuote.get(q.id)) : orders.get(caseId);
    return o?.siteAddress || q?.siteAddress || inq?.siteAddress || undefined;
  }

  function label(e: Pick<ScheduleEvent, "title" | "kind" | "location" | "orderId" | "quoteId" | "inquiryId" | "customerId">): EventLabel {
    const hold = HOLD_HEAD.exec(e.title)?.[1] ?? "";
    const body = stripKindWords(e.title.slice(hold.length), e.kind);
    const { area: sheetArea, rest } = splitAreaTitle(body);
    const { inq, q, o } = chain(e);
    const customer = customerOf(e);
    const stale = e.customerId && e.customerId !== customer?.id ? customers.get(e.customerId) : undefined;
    const name = withCustomerName(rest, customer?.name, [inq?.contactName, inq?.intake?.name, stale?.name]);
    const site = o?.siteAddress || q?.siteAddress || inq?.siteAddress || rootSite(inq?.caseId ?? q?.caseId);
    const own = customer?.address;
    const custom = e.location?.trim() && !(own && sameAddressText(e.location, own)) ? e.location.trim() : "";
    const place = custom || (isPlaceText(site) ? site : "") || e.location?.trim() || own || undefined;
    const area =
      sheetArea ||
      eventTown({ location: e.location, siteAddress: site, inquiryAddress: inq?.intake?.address, inquiryArea: inq?.area, customer }) ||
      undefined;
    const who = name || rest || e.title;
    return { area, text: `${hold}${area ? `（${area}）` : ""}${who}`, name: `${hold}${who}`, customerId: customer?.id, place };
  }

  return { label, customerOf, chain };
}
