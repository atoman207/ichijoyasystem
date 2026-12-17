import type { Customer, Database, Inquiry, Order, Quote, ScheduleEvent, Thread } from "@/lib/db/types";
import type { CaseMembers } from "@/lib/case-group";
import { buildCaseMap } from "@/lib/case-group";
import { isInquiryRequest, isOpenRequest } from "@/lib/inquiry-flow";
import { customerHasPhone, phoneDigits } from "@/lib/customer-contacts";
import { addressMatch, nameMatch } from "@/lib/customer-match";

/**
 * 案件の対応が済んだ依頼の「要対応」を自動で消す (お客様のご要望 2026-12-11「■3」:
 * 依頼のあと、ほかの人が日程を確定した・見積書を登録したなど、案件の対応が済んでいても要対応 (赤) のまま残っていた)。
 * ------------------------------------------------------------
 * 対象 = 問い合わせの担当への依頼 (業務依頼のスレッド kind = request・relatedType = inquiry。案件の画面からの依頼 caseRequest は除く) のうち、
 * まだ完了していないもの。依頼のあと (依頼の時刻 + 1 分より後) に、次のどれかがあれば「対応済み」として依頼を完了にする:
 *  1. 問い合わせが削除された、または依頼のあとに対応済み (問い合わせのみ)・失注・完了にした
 *  2. この問い合わせの見積・受注・予定が登録された。案件 (src/lib/case-group.ts) に問い合わせがいくつもあるとき
 *     (追加の問い合わせ) は、その問い合わせにつながる記録だけ (見積の inquiryId → その見積の受注 → それらの予定)。
 *     ほかの問い合わせの見積・受注・予定では消さない
 *  3. 同じお客様の、問い合わせにつながっていない見積・受注 (販売管理ソフトから移行した売上を含む)・予定が登録された
 *     (依頼から 90 日まで。問い合わせを決めずに撮影した見積・予定表からの予定など = src/lib/inquiry-progress.ts と同じ考え方)。
 *     ほかの問い合わせの案件の記録は数えない (予定表から移行したときに作った仮の問い合わせ sheet:case: は問い合わせとみなさない)。お客様を登録していない問い合わせは、電話番号が 1 人のお客様に当たるとき・
 *     番地までの住所とお名前 (名字) が 1 人に当たるときだけ。法人のお客様 (業者) は現場がいくつもあるので、現場の住所が同じときだけ
 * 「依頼のあと」= 依頼の時刻・差し戻し (reopen)・予定の登録で「完了にしない」を選んだ印 (keep) のうち一番新しい時刻 + 1 分より後。
 * 依頼より前の見積・予定では消えない。記録は書き換えない (依頼を完了にして、理由をスレッドに残す)。
 * import は型と純粋な関数だけ (テストから直接呼ぶ)
 */

export const AUTOCLOSE_GRACE_MS = 60_000;
export const AUTOCLOSE_WINDOW_DAYS = 90;

export interface HandledRequest {
  thread: Thread;
  inquiry: Inquiry;
  /** 依頼を完了にした理由 (スレッドのメッセージと変更履歴に残す) */
  reason: string;
}

type Db = Pick<Database, "threads" | "inquiries" | "quotes" | "orders" | "schedule" | "customers"> & Partial<Pick<Database, "messages">>;

const ms = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN);
const md = (iso: string) => {
  const t = ms(iso);
  if (Number.isNaN(t)) return iso.slice(5, 10).replace("-", "/");
  const d = new Date(t + 9 * 3_600_000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
};
const KIND_WORD: Record<string, string> = { pickup: "引取", delivery: "納品", install: "施工", reform: "施工", survey: "見積り", site_survey: "現地調査", onsite_quote: "現場見積", measure: "採寸", visit: "訪問", site: "現場管理", inspection: "点検", store_visit: "来店", carry_in: "持込", pull_back: "引上げ", purchase: "発注" };
/** 予定のうち、案件の対応として数えない種類 (社内の予定) */
const INTERNAL_KINDS = new Set(["leave", "meeting", "gathering", "company", "event", "other"]);

const liveQuote = (q: Quote) => !q.deleted;
const liveOrder = (o: Order) => !o.deleted && o.status !== "cancelled";

/** お客様を登録していない問い合わせのお客様 (電話番号が 1 人 → 番地までの住所 + 名字が 1 人)。決まらなければ空 */
export function guessInquiryCustomers(customers: Customer[], inq: Inquiry): Customer[] {
  const intake = (inq.intake ?? {}) as { phone?: string; name?: string; kana?: string; address?: string };
  const phones = [...new Set([inq.contactPhone, intake.phone].map((p) => {
    let d = phoneDigits(p);
    if (d.startsWith("81") && d.length >= 11) d = `0${d.slice(2)}`;
    return d;
  }).filter((d) => d.length >= 9))];
  const live = customers;
  for (const d of phones) {
    const hit = live.filter((c) => customerHasPhone(c, d));
    if (hit.length === 1) return hit;
  }
  const name = inq.contactName || intake.name;
  const address = intake.address || inq.siteAddress;
  if (!name || !address) return [];
  const hit = live.filter((c) => addressMatch(address, c.address) === "exact" && Boolean(nameMatch({ name, kana: intake.kana }, c)));
  return hit.length === 1 ? hit : [];
}

/**
 * 予定表 (スプレッドシート) から移行したときに作った問い合わせ (sourceRef = sheet:case:…)。お客様の電話を受けて登録した問い合わせと
 * 同じ仕事の仮の問い合わせなので (2026-12-11 の本番: INQ-0618 と INQ-0720・INQ-0785 と INQ-0632)、その記録はどの問い合わせのものとも決めない
 */
const isSheetInquiry = (i: Pick<Inquiry, "sourceRef">) => (i.sourceRef ?? "").startsWith("sheet:case:");

/** 案件の記録のうち、どの問い合わせのものか (見積の inquiryId → 見積の受注 → それらの予定。決まらない記録は案件の最初の問い合わせ) */
function caseOwners(m: CaseMembers) {
  const inqIds = new Set(m.inquiries.filter((i) => !isSheetInquiry(i)).map((i) => i.id));
  const rootInq = m.kind === "inquiry" && inqIds.has(m.id) ? m.id : undefined;
  const quotes = new Map(m.quotes.map((q) => [q.id, q]));
  const orders = new Map(m.orders.map((o) => [o.id, o]));
  const ofQuote = (q: Quote) => (q.inquiryId && inqIds.has(q.inquiryId) ? q.inquiryId : rootInq);
  const ofOrder = (o: Order) => {
    const q = o.quoteId ? quotes.get(o.quoteId) : undefined;
    return q ? ofQuote(q) : rootInq;
  };
  const ofEvent = (e: ScheduleEvent) => {
    const o = e.orderId ? orders.get(e.orderId) : undefined;
    if (o) return ofOrder(o);
    const q = e.quoteId ? quotes.get(e.quoteId) : undefined;
    if (q) return ofQuote(q);
    return e.inquiryId && inqIds.has(e.inquiryId) ? e.inquiryId : rootInq;
  };
  /** この問い合わせの記録か (持ち主の決まらない記録は、問い合わせが 1 つだけの案件のとき) */
  const mine = (inqId: string, owner: string | undefined) => owner === inqId || (owner === undefined && inqIds.size <= 1);
  return { ofQuote, ofOrder, ofEvent, mine };
}

export function handledRequests(db: Db, now: Date = new Date()): HandledRequest[] {
  const open = db.threads.filter((t) => isInquiryRequest(t) && isOpenRequest(t) && !t.caseRequest && t.relatedId);
  if (!open.length) return [];
  const map = buildCaseMap(db);
  const inqById = new Map(db.inquiries.map((i) => [i.id, i]));
  const custById = new Map(db.customers.map((c) => [c.id, c]));
  const openIds = new Set(open.map((t) => t.id));
  // 差し戻し・「完了にしない」の印の一番新しい時刻 (そのあとの記録だけを見る)
  const restart = new Map<string, number>();
  for (const m of db.messages ?? []) {
    if (!openIds.has(m.threadId) || (m.event !== "reopen" && m.event !== "keep")) continue;
    const at = ms(m.at);
    if (!Number.isNaN(at) && at > (restart.get(m.threadId) ?? 0)) restart.set(m.threadId, at);
  }
  const caseOfEvent = (e: ScheduleEvent) => map.caseOf(e.orderId ?? e.quoteId ?? e.inquiryId);
  /** 問い合わせのない案件 (問い合わせを決めずに登録した見積・受注)。案件のない記録も */
  const noInquiryCase = (caseId: string | undefined) => !caseId || !map.members(caseId)?.inquiries.some((i) => !isSheetInquiry(i));
  const out: HandledRequest[] = [];
  for (const t of open) {
    const inq = inqById.get(t.relatedId!);
    if (!inq) continue;
    const since = Math.max(ms(t.createdAt), restart.get(t.id) ?? 0) + AUTOCLOSE_GRACE_MS;
    if (Number.isNaN(since) || since > now.getTime()) continue;
    const after = (iso: string | undefined, limitDays?: number) => {
      const x = ms(iso);
      if (Number.isNaN(x) || x <= since || x > now.getTime()) return false;
      return limitDays === undefined || x - since <= limitDays * 86_400_000;
    };
    // 1. 問い合わせそのもの
    if (inq.deleted) {
      out.push({ thread: t, inquiry: inq, reason: "問い合わせが削除されました" });
      continue;
    }
    if (inq.inquiryOnly?.at && after(inq.inquiryOnly.at)) {
      out.push({ thread: t, inquiry: inq, reason: inq.inquiryOnly.done ? "問い合わせが対応済みになりました" : "問い合わせのみ (次の対応なし) になりました" });
      continue;
    }
    // 完了・失注の問い合わせにあとから依頼したときは消さない (依頼のあとに完了・失注にしたときだけ)
    if ((inq.status === "lost" || inq.status === "closed") && !inq.inquiryOnly && after(inq.updatedAt)) {
      out.push({ thread: t, inquiry: inq, reason: inq.status === "lost" ? "問い合わせが失注になっています" : "問い合わせが完了になっています" });
      continue;
    }
    const root = map.caseOf(inq.id);
    const members = root ? map.members(root) : undefined;
    const reasonOf = (kind: "quote" | "order" | "event", rec: Quote | Order | ScheduleEvent, via: "case" | "customer"): string => {
      const who = via === "customer" ? "同じお客様の" : "この案件の";
      if (kind === "quote") return `${who}見積 ${(rec as Quote).number} が登録されました (${md((rec as Quote).createdAt)})`;
      if (kind === "order") {
        const o = rec as Order;
        return o.source === "import" ? `${who}売上 ${o.number} が計上されました (${md(o.salesDate ?? o.createdAt)})` : `${who}受注 ${o.number} が登録されました (${md(o.createdAt)})`;
      }
      const e = rec as ScheduleEvent;
      return `${who}予定 ${e.date.slice(5).replace("-", "/")} ${KIND_WORD[e.kind] ?? e.title ?? "予定"} が登録されました`;
    };
    // 2. この問い合わせの記録 (同じ案件の、この問い合わせにつながる見積・受注・予定)
    let reason = "";
    if (members && root) {
      const own = caseOwners(members);
      const q = members.quotes.find((x) => liveQuote(x) && after(x.createdAt) && own.mine(inq.id, own.ofQuote(x)));
      const o = members.orders.find((x) => liveOrder(x) && after(x.createdAt) && own.mine(inq.id, own.ofOrder(x)));
      const e = db.schedule.find((x) => !INTERNAL_KINDS.has(x.kind) && caseOfEvent(x) === root && after(x.createdAt) && own.mine(inq.id, own.ofEvent(x)));
      if (o) reason = reasonOf("order", o, "case");
      else if (q) reason = reasonOf("quote", q, "case");
      else if (e) reason = reasonOf("event", e, "case");
    }
    // 3. 同じお客様の、問い合わせにつながっていない記録
    if (!reason) {
      const custs = inq.customerId ? [custById.get(inq.customerId)].filter((c): c is Customer => Boolean(c)) : guessInquiryCustomers(db.customers, inq);
      const ids = new Set(custs.map((c) => c.id));
      const corporate = custs.some((c) => c.type === "corporate");
      const site = inq.siteAddress || ((inq.intake ?? {}) as { address?: string }).address;
      const samePlace = (addr: string | undefined) => !corporate || (Boolean(site) && Boolean(addr) && ["exact", "partial", "building"].includes(addressMatch(site, addr) ?? ""));
      if (ids.size) {
        const o = db.orders.find((x) => ids.has(x.customerId) && liveOrder(x) && after(x.source === "import" ? (x.salesDate ? `${x.salesDate}T09:00:00+09:00` : x.createdAt) : x.createdAt, AUTOCLOSE_WINDOW_DAYS) && samePlace(x.siteAddress) && noInquiryCase(map.caseOf(x.id)));
        const q = db.quotes.find((x) => ids.has(x.customerId) && liveQuote(x) && after(x.createdAt, AUTOCLOSE_WINDOW_DAYS) && samePlace(x.siteAddress) && noInquiryCase(map.caseOf(x.id)));
        const e = db.schedule.find((x) => Boolean(x.customerId && ids.has(x.customerId)) && !INTERNAL_KINDS.has(x.kind) && after(x.createdAt, AUTOCLOSE_WINDOW_DAYS) && samePlace(x.location) && noInquiryCase(caseOfEvent(x)));
        if (o) reason = reasonOf("order", o, "customer");
        else if (q) reason = reasonOf("quote", q, "customer");
        else if (e) reason = reasonOf("event", e, "customer");
      }
    }
    if (reason) out.push({ thread: t, inquiry: inq, reason });
  }
  return out;
}
