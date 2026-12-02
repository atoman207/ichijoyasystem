import type { Database, Inquiry, Order, Quote } from "@/lib/db/types";
import { hasOrderDate } from "@/lib/order-dates";

/**
 * 問い合わせ・見積が、そのあと実際に進んでいるか (お客様のご要望 2026-12-02 夜)
 *   ■2 TEL待ち一覧の自動消込: 受注済みで日程が確定している・施工が完了している見積は TEL待ち一覧から外す
 *   ■3 問い合わせの未対応の自動消込: 担当者への依頼が残っていても、見積登録・受注登録・施工完了まで進んでいれば未対応から外す
 * ------------------------------------------------------------
 * 2026-11-23〜12-02 の本番のデータでは、未対応に残っていた問い合わせの多くが「見積・受注を問い合わせの案件につなげずに登録した」ものだった
 * (予定表から撮影した見積が別の案件になった・同じお客様の問い合わせを 2 回登録した)。つながり (問い合わせ ← 見積 ← 受注) だけでは進み具合が分からないため、
 * 記録を書き換えずに、次の順で「進んでいる」と判定する (毎回の計算。受注を取り消す・削除すると元に戻る):
 *
 * 1. 同じ案件 (src/lib/case-group.ts と同じ決め方) の見積・受注
 *      案件の最初の問い合わせ = 案件のすべての見積・受注 / 案件に追加した問い合わせ = その問い合わせより後に登録した見積・受注、
 *      またはその問い合わせの日以降に施工完了した受注
 * 2. 同じお客様の、案件につながっていない見積・受注 (ほかの案件に追加した問い合わせには使わない)
 *      その問い合わせより後・90 日以内に登録した見積・受注。法人のお客様 (業者) は現場がいくつもあるので、現場住所が同じときだけ。
 *      見積・受注の登録より後にその問い合わせで依頼・日程の登録・日程未定をしていれば (別のご依頼として対応している) 進んだことにしない
 *      = 判定が違っていたときは、その問い合わせで対応を続ければ未対応に戻る
 * 移行した受注 (販売管理ソフトの過去の売上)・キャンセル・削除した記録は数えない。
 *
 * 見積 (TEL待ち) は、同じお客様にその見積より後・90 日以内に登録した受注があり、日程が決まっている (予定表に載っている) か施工完了していれば
 * 「受注済み」として外す (supersededBy。法人は現場住所が同じときだけ)。
 * import は型と src/lib/order-dates.ts だけ (画面・サーバー・テストで共通)
 */

export type ProgressStage = "quoted" | "ordered" | "completed";

export interface InquiryProgress {
  stage: ProgressStage;
  /** case = 同じ案件の記録 / customer = 同じお客様の、案件につながっていない記録 */
  via: "case" | "customer";
  quote?: Quote;
  order?: Order;
}

export interface ProgressIndex {
  /** 問い合わせのあとに進んだ記録 (なければ undefined) */
  of(inq: Inquiry): InquiryProgress | undefined;
  /** この見積のあとに同じお客様で登録された受注 (日程が決まっている・施工完了。なければ undefined) */
  supersededBy(q: Quote): Order | undefined;
}

type Db = Pick<Database, "inquiries" | "quotes" | "orders"> & Partial<Pick<Database, "customers" | "threads" | "schedule">>;

/** 同じお客様の記録で判定する期間 (日) */
export const PROGRESS_WINDOW_DAYS = 90;

const DONE = new Set<string>(["completed", "invoiced", "paid"]);
export const isDoneOrder = (o: Pick<Order, "status">): boolean => DONE.has(o.status);

const jstDay = (iso: string): string => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso.slice(0, 10) : new Date(t + 9 * 3_600_000).toISOString().slice(0, 10);
};
const within = (from: string, to: string): boolean => {
  const a = Date.parse(from);
  const b = Date.parse(to);
  return Number.isNaN(a) || Number.isNaN(b) ? true : b - a <= PROGRESS_WINDOW_DAYS * 86_400_000;
};
/** 住所の比べ方 (全角・空白・ハイフンのゆれと「熊本県」の省略をそろえる。法人のお客様の現場が同じか) */
const placeKey = (s: string | undefined): string =>
  (s ?? "")
    .normalize("NFKC")
    .replace(/[\s　]/g, "")
    .replace(/[‐‑‒–—―ーｰ−]/g, "-")
    .replace(/^熊本県/, "");
const samePlace = (a: string | undefined, b: string | undefined): boolean => {
  const x = placeKey(a);
  const y = placeKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 6 && long.includes(short);
};

const kindOf = (id: string): "order" | "quote" | "inquiry" | undefined => (id.startsWith("o_") ? "order" : id.startsWith("q_") ? "quote" : id.startsWith("inq_") ? "inquiry" : undefined);

export function progressIndex(db: Db): ProgressIndex {
  const inqById = new Map(db.inquiries.map((i) => [i.id, i]));
  const quoteById = new Map(db.quotes.map((q) => [q.id, q]));
  // 新しいシステムで登録した受注 (移行した過去の売上は進み具合に数えない)
  const sysOrders = db.orders.filter((o) => o.source !== "import");
  const orderById = new Map(sysOrders.map((o) => [o.id, o]));
  // 移行した受注の ID (案件に追加した先が移行した受注のとき。要るときだけ作る)
  let importIds: Set<string> | undefined;
  const isImportOrder = (id: string) => (importIds ??= new Set(db.orders.filter((o) => o.source === "import").map((o) => o.id))).has(id);
  const exists = (id: string) => inqById.has(id) || quoteById.has(id) || orderById.has(id) || (id.startsWith("o_") && isImportOrder(id));

  // 記録の案件 (src/lib/case-group.ts の buildCaseMap と同じ決め方: caseId → 受注 ← 見積 → 見積 ← 問い合わせ → 自分)
  const memo = new Map<string, string>();
  const root = (id: string, depth = 0): string => {
    const hit = memo.get(id);
    if (hit) return hit;
    let r = id;
    if (depth < 10) {
      const k = kindOf(id);
      const rec = k === "order" ? orderById.get(id) : k === "quote" ? quoteById.get(id) : k === "inquiry" ? inqById.get(id) : undefined;
      const viaCase = rec?.caseId && rec.caseId !== id && exists(rec.caseId) ? rec.caseId : undefined;
      if (viaCase) r = root(viaCase, depth + 1);
      else if (k === "order" && (rec as Order | undefined)?.quoteId && quoteById.has((rec as Order).quoteId!)) r = root((rec as Order).quoteId!, depth + 1);
      else if (k === "quote" && (rec as Quote | undefined)?.inquiryId && inqById.has((rec as Quote).inquiryId!)) r = root((rec as Quote).inquiryId!, depth + 1);
    }
    memo.set(id, r);
    return r;
  };

  const liveQuotes = db.quotes.filter((q) => !q.deleted);
  const liveOrders = sysOrders.filter((o) => !o.deleted && o.status !== "cancelled");
  const push = <T,>(m: Map<string, T[]>, key: string, v: T) => {
    const list = m.get(key);
    if (list) list.push(v);
    else m.set(key, [v]);
  };
  const caseQuotes = new Map<string, Quote[]>();
  const caseOrders = new Map<string, Order[]>();
  const custQuotes = new Map<string, Quote[]>();
  const custOrders = new Map<string, Order[]>();
  for (const q of liveQuotes) {
    push(caseQuotes, root(q.id), q);
    push(custQuotes, q.customerId, q);
  }
  for (const o of liveOrders) {
    push(caseOrders, root(o.id), o);
    push(custOrders, o.customerId, o);
  }

  // 問い合わせでの最後の対応 (依頼・日程の登録・日程未定)。これより前に登録した見積・受注は「進んだ」に数えない
  const activity = new Map<string, string>();
  const bump = (id: string, at: string | undefined) => {
    if (at && at > (activity.get(id) ?? "")) activity.set(id, at);
  };
  for (const t of db.threads ?? []) if (t.kind === "request" && t.relatedType === "inquiry" && t.relatedId) bump(t.relatedId, t.createdAt);
  for (const e of db.schedule ?? []) if (e.inquiryId) bump(e.inquiryId, e.createdAt);

  let corporate: Set<string> | undefined;
  const isCorporate = (customerId: string) => (corporate ??= new Set((db.customers ?? []).filter((c) => c.type === "corporate").map((c) => c.id))).has(customerId);

  const pickOrder = (list: Order[]) => {
    const byNew = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return byNew.find((o) => !isDoneOrder(o)) ?? byNew[0];
  };
  const pickQuote = (list: Quote[]) => {
    const byNew = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return byNew.find((q) => q.status !== "rejected" && q.status !== "expired") ?? byNew[0];
  };
  const result = (via: InquiryProgress["via"], orders: Order[], quotes: Quote[]): InquiryProgress | undefined => {
    if (orders.length) {
      const order = pickOrder(orders);
      return { stage: isDoneOrder(order) ? "completed" : "ordered", via, order };
    }
    if (quotes.length) return { stage: "quoted", via, quote: pickQuote(quotes) };
    return undefined;
  };

  const cache = new Map<string, InquiryProgress | null>();
  const compute = (inq: Inquiry): InquiryProgress | undefined => {
    if (inq.deleted) return undefined;
    const received = inq.receivedAt;
    const receivedDay = jstDay(received);
    const caseId = root(inq.id);
    const first = caseId === inq.id;
    const after = (createdAt: string) => first || createdAt >= received;

    // 1. 同じ案件 (案件の予定・依頼は案件のどの記録にも付くので、問い合わせでの対応の新しさは見ない)
    const inQuotes = (caseQuotes.get(caseId) ?? []).filter((q) => after(q.createdAt));
    const inOrders = (caseOrders.get(caseId) ?? []).filter((o) => after(o.createdAt) || (isDoneOrder(o) && Boolean(o.completedAt) && o.completedAt! >= receivedDay));
    const inCase = result("case", inOrders, inQuotes);
    if (inCase) return inCase;

    // 2. 同じお客様の、案件につながっていない見積・受注 (ほかの案件に追加した問い合わせは、その案件の記録だけで決める)
    if (!inq.customerId || !first) return undefined;
    // 見積・受注の登録より後に、この問い合わせで対応 (依頼・日程の登録・日程未定) していれば数えない
    const last = bumpHold(inq, activity.get(inq.id) ?? "");
    const fresh = (createdAt: string) => createdAt >= last;
    const corp = isCorporate(inq.customerId);
    const near = (rec: { createdAt: string; siteAddress?: string }) => rec.createdAt >= received && within(received, rec.createdAt) && fresh(rec.createdAt) && (!corp || samePlace(inq.siteAddress, rec.siteAddress));
    const outQuotes = (custQuotes.get(inq.customerId) ?? []).filter((q) => root(q.id) !== caseId && near(q));
    const outOrders = (custOrders.get(inq.customerId) ?? []).filter((o) => root(o.id) !== caseId && near(o));
    return result("customer", outOrders, outQuotes);
  };

  return {
    of(inq) {
      const hit = cache.get(inq.id);
      if (hit !== undefined) return hit ?? undefined;
      const r = compute(inq);
      cache.set(inq.id, r ?? null);
      return r;
    },
    supersededBy(q) {
      if (q.deleted || q.orderId) return undefined;
      const corp = isCorporate(q.customerId);
      const list = (custOrders.get(q.customerId) ?? []).filter(
        (o) => o.quoteId !== q.id && o.createdAt >= q.createdAt && within(q.createdAt, o.createdAt) && (isDoneOrder(o) || hasOrderDate(o)) && (!corp || samePlace(q.siteAddress, o.siteAddress)),
      );
      return list.length ? pickOrder(list) : undefined;
    },
  };
}

/** 日程未定にした日時も「問い合わせでの対応」に数える */
function bumpHold(inq: Inquiry, last: string): string {
  const at = inq.scheduleHold?.at;
  return at && at > last ? at : last;
}
