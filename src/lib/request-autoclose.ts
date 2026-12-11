import type { Customer, Database, Inquiry, Order, Quote, ScheduleEvent, Thread } from "@/lib/db/types";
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
 *  1. 問い合わせが削除・失注・完了になっている、または依頼のあとに対応済み (問い合わせのみ) にした
 *  2. 同じ案件 (src/lib/case-group.ts) に見積・受注・予定が登録された
 *  3. 同じお客様の見積・受注 (販売管理ソフトから移行した売上を含む)・予定が登録された (依頼から 90 日まで)。
 *     お客様を登録していない問い合わせは、電話番号が 1 人のお客様に当たるとき・番地までの住所とお名前 (名字) が 1 人に当たるときだけ。
 *     法人のお客様 (業者) は現場がいくつもあるので、現場の住所が同じときだけ。ほかの依頼が開いている案件の記録は、その依頼のものなので数えない
 * 依頼のあとの記録だけを見るので、依頼より前の見積・予定では消えない。記録は書き換えない (依頼を完了にして、理由をスレッドに残す)。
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

type Db = Pick<Database, "threads" | "inquiries" | "quotes" | "orders" | "schedule" | "customers">;

const ms = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN);
const md = (iso: string) => {
  const t = ms(iso);
  if (Number.isNaN(t)) return iso.slice(5, 10).replace("-", "/");
  const d = new Date(t + 9 * 3_600_000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
};
const KIND_WORD: Record<string, string> = { pickup: "引取", delivery: "納品", install: "施工", reform: "施工", survey: "見積り", site_survey: "現地調査", onsite_quote: "現場見積", measure: "採寸", visit: "訪問", site: "現場管理", inspection: "点検", store_visit: "来店", purchase: "発注" };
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

export function handledRequests(db: Db, now: Date = new Date()): HandledRequest[] {
  const open = db.threads.filter((t) => isInquiryRequest(t) && isOpenRequest(t) && !t.caseRequest && t.relatedId);
  if (!open.length) return [];
  const map = buildCaseMap(db);
  const inqById = new Map(db.inquiries.map((i) => [i.id, i]));
  const custById = new Map(db.customers.map((c) => [c.id, c]));
  // ほかの依頼が開いている案件 (その案件の記録は、その依頼の対応として数える)
  const openCases = new Map<string, Set<string>>();
  for (const t of open) {
    const root = map.caseOf(t.relatedId);
    if (!root) continue;
    const s = openCases.get(root) ?? new Set<string>();
    s.add(t.id);
    openCases.set(root, s);
  }
  const caseOfEvent = (e: ScheduleEvent) => map.caseOf(e.orderId ?? e.quoteId ?? e.inquiryId);
  const out: HandledRequest[] = [];
  for (const t of open) {
    const inq = inqById.get(t.relatedId!);
    if (!inq) continue;
    const since = ms(t.createdAt) + AUTOCLOSE_GRACE_MS;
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
    if (inq.status === "lost" || inq.status === "closed") {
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
    // 2. 同じ案件
    let reason = "";
    if (members) {
      const q = members.quotes.find((x) => liveQuote(x) && after(x.createdAt));
      const o = members.orders.find((x) => liveOrder(x) && after(x.createdAt));
      const e = db.schedule.find((x) => !INTERNAL_KINDS.has(x.kind) && caseOfEvent(x) === root && after(x.createdAt));
      if (o) reason = reasonOf("order", o, "case");
      else if (q) reason = reasonOf("quote", q, "case");
      else if (e) reason = reasonOf("event", e, "case");
    }
    // 3. 同じお客様 (案件につながっていない記録・ほかの案件の記録)
    if (!reason) {
      const custs = inq.customerId ? [custById.get(inq.customerId)].filter((c): c is Customer => Boolean(c)) : guessInquiryCustomers(db.customers, inq);
      const ids = new Set(custs.map((c) => c.id));
      const corporate = custs.some((c) => c.type === "corporate");
      const site = inq.siteAddress || ((inq.intake ?? {}) as { address?: string }).address;
      const samePlace = (addr: string | undefined) => !corporate || (Boolean(site) && Boolean(addr) && ["exact", "partial", "building"].includes(addressMatch(site, addr) ?? ""));
      // ほかの依頼が開いている案件の記録は、その依頼の対応 (この依頼のものではない)
      const othersOpen = (recCase: string | undefined) => Boolean(recCase && recCase !== root && [...(openCases.get(recCase) ?? [])].some((id) => id !== t.id));
      if (ids.size) {
        const o = db.orders.find((x) => ids.has(x.customerId) && liveOrder(x) && after(x.source === "import" ? (x.salesDate ? `${x.salesDate}T09:00:00+09:00` : x.createdAt) : x.createdAt, AUTOCLOSE_WINDOW_DAYS) && samePlace(x.siteAddress) && !othersOpen(map.caseOf(x.id)));
        const q = db.quotes.find((x) => ids.has(x.customerId) && liveQuote(x) && after(x.createdAt, AUTOCLOSE_WINDOW_DAYS) && samePlace(x.siteAddress) && !othersOpen(map.caseOf(x.id)));
        const e = db.schedule.find((x) => Boolean(x.customerId && ids.has(x.customerId)) && !INTERNAL_KINDS.has(x.kind) && after(x.createdAt, AUTOCLOSE_WINDOW_DAYS) && samePlace(x.location) && !othersOpen(caseOfEvent(x)));
        if (o) reason = reasonOf("order", o, "customer");
        else if (q) reason = reasonOf("quote", q, "customer");
        else if (e) reason = reasonOf("event", e, "customer");
      }
    }
    if (reason) out.push({ thread: t, inquiry: inq, reason });
  }
  return out;
}
