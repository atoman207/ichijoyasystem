import type { Customer, Database, Inquiry, User } from "@/lib/db/types";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { customerPhoneDigits, customerPhoneIncludes, notesPhones, phoneDigits } from "@/lib/customer-contacts";
import { bestPhoneRank, phoneQueryDigits, type PhoneRank } from "@/lib/phone-rank";
import { canLinkToCustomer, isPlaceholderCustomer } from "@/lib/customer-link";
import { addressMatch } from "@/lib/customer-match";
import { INQUIRY_STATUS } from "@/lib/constants";
import { brandsOf, companyKey, companyMatcher, isCompany } from "@/lib/company-name";
import { personsOf } from "@/lib/customer-contacts";

/**
 * 問い合わせと既存の顧客をひも付けるときの検索 (お客様のご要望 2026-11-24「■5」「■6」: 少ない操作で検索・選択してひも付ける)
 * - 問い合わせの画面: 既存の顧客を、お名前・フリガナ・住所・町名・電話番号・顧客コード・会社の事業名で探す (入力するたびに候補)
 * - 顧客の画面: このお客様にひも付けられる問い合わせ (お客様が未登録・予定表の取込の仮の顧客・見積の前) を、電話・お名前・地区の一致の順に出す
 * 顧客の候補は顧客の一覧で見られるお客様 (customer-link.ts の canLinkToCustomer)。問い合わせの候補はひも付けを変更できる店舗の記録だけ (canEditCaseStore)
 */

export interface CustomerHit {
  id: string;
  code: string;
  name: string;
  kana: string;
  phone: string;
  address: string;
  storeName: string;
  corporate: boolean;
  /** 予定表の取込で仮に作った顧客 */
  placeholder: boolean;
  /** 進行中の問い合わせ・受注の件数 */
  open: number;
}

const phonesOfCustomer = (c: Customer): string[] => [c.phone, ...(c.contacts ?? []).map((x) => x.phone), ...notesPhones(c.notes)].filter((p): p is string => Boolean(p));

const OPEN_INQ = new Set(["new", "in_progress", "quoted"]);
const OPEN_ORDER = new Set(["pending_approval", "returned", "confirmed", "scheduled", "in_progress"]);

const compact = (s: string | undefined) => (s ?? "").normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();

/** 既存の顧客の検索 (問い合わせ → 顧客)。q が空なら [] */
export function searchCustomers(db: Pick<Database, "customers" | "stores" | "inquiries" | "orders" | "settings">, user: User, q: string, limit = 20): CustomerHit[] {
  const term = compact(q);
  if (term.length < 1) return [];
  const digits = phoneDigits(q);
  const scored: { c: Customer; score: number }[] = [];
  // 住所で探す (「○○町△△117」「北区○○5丁目9-17」: 県・市区郡の書き方が違っても同じ住所。src/lib/customer-match.ts)
  const addrQuery = /\d/.test(term) && /[^\d-]/.test(term) && digits.length < 9;
  // 会社名 ((株)・株式会社・字体のゆれ) と事業名 (「クレバリーホーム」のような屋号) でも探す
  const corpKey = companyKey(q);
  const corpHit = companyMatcher(q);
  // 電話番号らしい言葉: 完全一致 → 下 4 桁 → 途中の一致 の順 (途中の一致はお名前などの一致より下。お客様のご要望 2026-12-15「■4」)
  const pq = phoneQueryDigits(q);
  let rank: PhoneRank = 3;
  for (const c of db.customers) {
    // 顧客の一覧で見られるお客様 (ほかの店舗・本部で登録したお客様も。紐付けはお客様の記録を変えない)
    if (!canLinkToCustomer(db, user, c)) continue;
    const name = compact(c.name);
    const kana = compact(c.kana);
    let score = 0;
    if (name === term || kana === term) score = 100;
    else if (name.startsWith(term) || kana.startsWith(term)) score = 80;
    else if (name.includes(term) || kana.includes(term)) score = 60;
    else if (compact(c.code) === term) score = 90;
    else if (pq && (rank = bestPhoneRank(phonesOfCustomer(c), pq)) < 3) score = rank === 0 ? 98 : rank === 1 ? 92 : 30;
    else if (!pq && digits.length >= 3 && customerPhoneIncludes(c, digits)) score = digits.length >= 9 ? 95 : 55;
    else if (addrQuery && c.address && addressMatch(q, c.address) === "exact") score = 85;
    else if (addrQuery && c.address && (addressMatch(q, c.address) === "partial" || addressMatch(q, c.address) === "building")) score = 70;
    else if (corpKey.length >= 2 && isCompany(c) && (companyKey(c.name).includes(corpKey) || brandsOf(c).some((b) => b.words.some((w) => companyKey(w).includes(corpKey) || corpKey.includes(companyKey(w)))))) score = 75;
    else if (corpKey.length >= 4 && corpHit(c)) score = 65;
    else if (term.length >= 2 && personsOf(c).some((p) => compact(p.name).includes(term) || compact(p.kana).includes(term) || compact(p.email).includes(term))) score = 58;
    else if (compact(c.address).includes(term) || compact(c.area).includes(term)) score = 50;
    if (!score) continue;
    // 仮の顧客 (電話・住所なし) は後ろに
    if (isPlaceholderCustomer(c)) score -= 30;
    scored.push({ c, score });
  }
  // 同じ点数なら、変更できる店舗 (自店舗など) のお客様を先に
  const mine = (c: Customer) => (canEditCaseStore(user, c.storeId) ? 1 : 0);
  scored.sort((a, b) => b.score - a.score || mine(b.c) - mine(a.c) || b.c.updatedAt.localeCompare(a.c.updatedAt));
  const top = scored.slice(0, limit).map((x) => x.c);
  const ids = new Set(top.map((c) => c.id));
  const open = new Map<string, number>();
  for (const i of db.inquiries) if (i.customerId && ids.has(i.customerId) && OPEN_INQ.has(i.status)) open.set(i.customerId, (open.get(i.customerId) ?? 0) + 1);
  for (const o of db.orders) if (ids.has(o.customerId) && OPEN_ORDER.has(o.status)) open.set(o.customerId, (open.get(o.customerId) ?? 0) + 1);
  const storeName = new Map(db.stores.map((s) => [s.id, s.shortName || s.name]));
  return top.map((c) => ({
    id: c.id,
    code: c.code,
    name: c.name,
    kana: c.kana,
    phone: [c.phone, ...(c.contacts ?? []).map((x) => x.phone)].filter(Boolean).slice(0, 2).join(" / "),
    address: c.address || (c.area ? `地区 ${c.area}` : ""),
    storeName: storeName.get(c.storeId) ?? c.storeId,
    corporate: c.type === "corporate",
    placeholder: isPlaceholderCustomer(c),
    open: open.get(c.id) ?? 0,
  }));
}

export interface InquiryHit {
  id: string;
  number: string;
  date: string;
  contactName: string;
  phone: string;
  address: string;
  summary: string;
  statusLabel: string;
  storeName: string;
  /** 今ひも付いているお客様 (予定表の取込の仮の顧客など) */
  currentCustomer?: string;
  /** 候補にした理由 (電話が一致・同じ姓・同じ地区) */
  reason?: string;
  /** 予定の件数 */
  events: number;
}


/** 顧客の画面: このお客様にひも付けられる問い合わせ。q が空なら電話・お名前・地区が合う候補だけ */
export function linkableInquiries(db: Pick<Database, "inquiries" | "customers" | "stores" | "quotes" | "schedule">, user: User, customer: Customer, q: string, limit = 20): InquiryHit[] {
  const term = compact(q);
  const digits = phoneDigits(q);
  const pq = phoneQueryDigits(q);
  const myPhones = new Set(customerPhoneDigits(customer));
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const storeName = new Map(db.stores.map((s) => [s.id, s.shortName || s.name]));
  const eventCount = new Map<string, number>();
  for (const e of db.schedule) if (e.inquiryId) eventCount.set(e.inquiryId, (eventCount.get(e.inquiryId) ?? 0) + 1);
  const out: { inq: Inquiry; score: number; reason?: string }[] = [];
  for (const inq of db.inquiries) {
    if (inq.deleted || inq.customerId === customer.id) continue;
    if (!canEditCaseStore(user, inq.storeId)) continue;
    const cur = inq.customerId ? customers.get(inq.customerId) : undefined;
    // お客様が未登録か、予定表の取込で仮に作った顧客の問い合わせだけ (ほかのお客様の案件は付け替えない)。見積の後の案件は除く
    if (cur && !isPlaceholderCustomer(cur)) continue;
    if (inq.quoteId && db.quotes.some((q) => q.id === inq.quoteId)) continue;
    const phones = [inq.contactPhone, inq.intake?.phone, inq.intake?.callbackPhone].map(phoneDigits).filter((d) => d.length >= 9);
    let score = 0;
    let reason: string | undefined;
    if (term) {
      const hay = compact([inq.number, inq.contactName, inq.intake?.name, inq.intake?.kana, inq.summary, inq.detail, inq.intake?.address, inq.area, cur?.name].filter(Boolean).join(" "));
      const pr = pq ? bestPhoneRank(phones, pq) : 3;
      if (pr < 3) score = pr === 0 ? 95 : pr === 1 ? 90 : 40;
      else if (!pq && digits.length >= 3 && phones.some((p) => p.includes(digits))) score = 90;
      else if (hay.includes(term)) score = 60;
      if (!score) continue;
    }
    if (phones.some((p) => myPhones.has(p))) {
      score += 50;
      reason = "電話番号が一致";
    } else if (customer.address && [inq.intake?.address, inq.siteAddress].some((a) => Boolean(a?.trim()) && addressMatch(a, customer.address) === "exact")) {
      // 候補は電話番号か番地まで同じ住所の一致だけ (お客様のご要望 2026-12-04「■1」。名字・地区だけの一致は出さない。検索の言葉を入れたときは今までどおり)
      score += 45;
      reason = "住所 (番地まで) が一致";
    } else if (!term) continue;
    if (OPEN_INQ.has(inq.status)) score += 5;
    out.push({ inq, score, reason });
  }
  out.sort((a, b) => b.score - a.score || b.inq.receivedAt.localeCompare(a.inq.receivedAt));
  return out.slice(0, limit).map(({ inq, reason }) => {
    const cur = inq.customerId ? customers.get(inq.customerId) : undefined;
    return {
      id: inq.id,
      number: inq.number,
      date: inq.receivedAt.slice(0, 10),
      contactName: inq.contactName,
      phone: inq.contactPhone || inq.intake?.phone || "",
      address: inq.intake?.address || (inq.area ? `地区 ${inq.area}` : cur?.area ? `地区 ${cur.area}` : ""),
      summary: inq.summary,
      statusLabel: INQUIRY_STATUS[inq.status]?.label ?? inq.status,
      storeName: storeName.get(inq.storeId) ?? inq.storeId,
      currentCustomer: cur ? `${cur.name} (${cur.code}・仮の顧客)` : undefined,
      reason,
      events: eventCount.get(inq.id) ?? 0,
    };
  });
}

/** 一覧に出す問い合わせの電話・住所 (顧客にひも付いていれば顧客の情報、なければ受付で聞いた情報。名前と電話だけの受付は住所が空) */
export function inquiryContact(inq: Pick<Inquiry, "contactPhone" | "intake" | "area">, c: Pick<Customer, "phone" | "address" | "area" | "tags"> | undefined): { phone: string; address: string } {
  const placeholder = isPlaceholderCustomer(c);
  const phone = (!placeholder && c?.phone) || inq.contactPhone || inq.intake?.phone || "";
  const address = (!placeholder && c?.address) || inq.intake?.address || c?.address || (inq.area ? inq.area : "");
  return { phone, address };
}
