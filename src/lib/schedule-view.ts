import type { Database, ScheduleEvent, ScheduleKind, StoreId } from "@/lib/db/types";

/**
 * 予定をどの店舗の予定表に出すか (お客様のご連絡 2026-12-09「■9」・2026-12-10「■3」)
 * ------------------------------------------------------------
 * 平島さん (本部に所属する社員) の予定は、本部の予定表にだけ出す。案件の担当店舗・売上・施工は施工エリアの店舗のまま
 * (予定の storeId は変えない。予定表に出す場所だけをここで決める)。決め方:
 * - 担当者がいて、全員が本部に所属する社員 → 本部の予定表だけ
 * - 担当者に本部の社員と店舗の社員がいる (店舗の方と一緒に行く予定) → 店舗の予定表と本部の予定表の両方
 *   (店舗の方の予定でもあるため、店舗の予定表からも外さない)
 * - 担当者がいない見積系の予定 (見積・現調・現見・採寸・訪問) で、案件の見積担当が本部の社員 → 本部の予定表だけ
 * - それ以外 → 予定の店舗 (今までどおり)。全社共通の予定はどの店舗の予定表にも出る (呼ぶ側で扱う)
 * 本部の社員 = 店舗の種類が本部 (kind = hq) に所属する有効な社員 (社員の名前・ID をコードに書かない。所属は 設定 → ユーザーと権限)。
 * 作業日報・人日・売上・案件の店舗はこれを使わない (予定の店舗 = 施工店舗のまま)
 */

/** 担当者がいないときに案件の見積担当で決める予定の種類 (見積系の訪問) */
const ESTIMATE_KINDS: ReadonlySet<ScheduleKind> = new Set<ScheduleKind>(["survey", "site_survey", "onsite_quote", "measure", "visit"]);

type ViewEvent = Pick<ScheduleEvent, "storeId" | "assigneeIds" | "kind" | "quoteId" | "orderId" | "inquiryId"> & { companyWide?: boolean };

export interface ScheduleViewIndex {
  /** 本部の店舗 (なければ undefined = 振り分けない) */
  hqId?: StoreId;
  /** 本部に所属する有効な社員 */
  hqUsers: ReadonlySet<string>;
  /** 予定を出す店舗 (先頭 = 主の店舗。全社共通の予定は予定の店舗だけを返す) */
  storesOf(e: ViewEvent): StoreId[];
  /** その店舗の予定表に出すか (全社共通の予定は呼ぶ側で扱う) */
  onStore(e: ViewEvent, storeId: StoreId): boolean;
  /** 主の店舗 (予定表のリンクの店舗) */
  primaryOf(e: ViewEvent): StoreId;
}

export function scheduleViewIndex(db: Pick<Database, "stores" | "users" | "quotes" | "orders" | "inquiries">): ScheduleViewIndex {
  const hqId = db.stores.find((s) => s.kind === "hq")?.id;
  const hqUsers = new Set(hqId ? db.users.filter((u) => u.active && u.storeId === hqId).map((u) => u.id) : []);
  let maps: { quotes: Map<string, string | undefined>; orderQuote: Map<string, string | undefined>; inquiries: Map<string, { quoteId?: string; assignedUserId?: string }> } | undefined;
  const lookup = () =>
    (maps ??= {
      quotes: new Map(db.quotes.map((q) => [q.id, q.estimatorId])),
      orderQuote: new Map(db.orders.map((o) => [o.id, o.quoteId])),
      inquiries: new Map(db.inquiries.map((i) => [i.id, { quoteId: i.quoteId, assignedUserId: i.assignedUserId }])),
    });
  /** 案件の見積担当 (見積の担当者 → 受注の見積 → 問い合わせの見積 → 問い合わせの担当) */
  const estimatorOf = (e: ViewEvent): string | undefined => {
    const m = lookup();
    const q = (id?: string) => (id ? m.quotes.get(id) : undefined);
    const inq = e.inquiryId ? m.inquiries.get(e.inquiryId) : undefined;
    return q(e.quoteId) ?? q(e.orderId ? m.orderQuote.get(e.orderId) : undefined) ?? q(inq?.quoteId) ?? inq?.assignedUserId;
  };
  const storesOf = (e: ViewEvent): StoreId[] => {
    if (!hqId || !hqUsers.size || e.companyWide || e.storeId === hqId) return [e.storeId];
    const a = e.assigneeIds ?? [];
    if (a.length) {
      const hq = a.filter((id) => hqUsers.has(id)).length;
      if (!hq) return [e.storeId];
      return hq === a.length ? [hqId] : [e.storeId, hqId];
    }
    if (ESTIMATE_KINDS.has(e.kind)) {
      const est = estimatorOf(e);
      if (est && hqUsers.has(est)) return [hqId];
    }
    return [e.storeId];
  };
  return {
    hqId,
    hqUsers,
    storesOf,
    onStore: (e, storeId) => storesOf(e).includes(storeId),
    primaryOf: (e) => storesOf(e)[0],
  };
}
