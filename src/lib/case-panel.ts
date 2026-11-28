import type { Database, Inquiry, Order, Quote, ScheduleEvent, SiteInfo, User } from "@/lib/db/types";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { caseChainOf, type CaseChain } from "@/lib/case-store";
import { buildCaseMap } from "@/lib/case-group";
import { completedCaseLock } from "@/lib/case-access";
import { mergeSiteInfo, paymentMethodsOf, sitePanelLines, toSiteInfo } from "@/lib/site-info";
import { caseAdditions, type CaseAddition } from "@/lib/case-additions";

/**
 * 予定表の小さな画面の案件の欄 (お客様のご要望 2026-11-28「■3」「■4」「■5」「■7」)
 * ------------------------------------------------------------
 * - 現場情報: 手書き見積書の備考欄以下 (荷物・1人で作業・かえ畳・何階・畳床・道具・紙カーテン・遠近・雨天・備考・欄外・支払方法)。
 *   案件の受注 > 見積 > 問い合わせ の順に項目ごとに読み (mergeSiteInfo)、直すと一番進んだ記録に保存する (actions/cases.ts の saveCaseSiteInfo)
 * - 支払方法: 最大 3 つ (予定表のチップは「現・カ・商」)
 * - 追加問い合わせ: 施工完了までに案件に追加した問い合わせ (日程の変更を除く。赤字。src/lib/case-additions.ts)
 * - 受注の状態: 受注済み / 未受注 (引取・納品の予定があるのに受注がなければ警告し、「受注登録する」を目立たせる)
 */

export interface CaseSiteRecords {
  order?: Order;
  quote?: Quote;
  inquiry?: Inquiry;
}

/** 案件の現場情報 (どの記録の ID からでも。案件のいちばん進んだ受注・見積・問い合わせの順) */
export function caseSiteRecords(db: Pick<Database, "inquiries" | "quotes" | "orders">, recordId: string | undefined): CaseSiteRecords & { chain?: CaseChain } {
  const chain = recordId ? caseChainOf(db, recordId) : undefined;
  if (!chain) return {};
  const map = buildCaseMap(db);
  const m = map.members(map.caseOf(chain.head.id) ?? chain.head.id);
  // 同じ案件のほかの記録 (追加の見積・受注) に現場情報があれば、つながりの記録がなくても使う
  const order = (chain.order?.status !== "cancelled" ? chain.order : undefined) ?? m?.orders.filter((o) => o.status !== "cancelled").at(-1);
  const quote = chain.quote ?? (order?.quoteId ? m?.quotes.find((q) => q.id === order.quoteId) : undefined) ?? m?.quotes.at(-1);
  const inquiry = chain.inquiry ?? m?.inquiries.find((i) => !i.caseId) ?? m?.inquiries[0];
  return { chain, order, quote, inquiry };
}

export const caseSiteInfo = (r: CaseSiteRecords): SiteInfo | undefined => mergeSiteInfo(r.order?.siteInfo, r.quote?.siteInfo, r.inquiry?.siteInfo);

/** 現場情報を保存する記録 (受注 → 見積 → 問い合わせ) */
export function siteTarget(r: CaseSiteRecords): { type: "order" | "quote" | "inquiry"; rec: Order | Quote | Inquiry } | undefined {
  if (r.order) return { type: "order", rec: r.order };
  if (r.quote) return { type: "quote", rec: r.quote };
  if (r.inquiry) return { type: "inquiry", rec: r.inquiry };
  return undefined;
}

export interface CasePanel {
  /** 保存先の記録の ID (actions/cases.ts の saveCaseSiteInfo に渡す) */
  recordId?: string;
  lines: { key: string; label: string; value: string; strong?: boolean }[];
  /** 編集の初期値 */
  values?: SiteInfo;
  payments: string[];
  canEdit: boolean;
  additions: CaseAddition[];
  /** 受注の状態 */
  order: { ordered: boolean; number?: string; href?: string; status?: string; warn?: string };
}

const HANDOVER_KINDS = new Set<ScheduleEvent["kind"]>(["pickup", "delivery"]);

export function casePanel(db: Database, user: User, e: ScheduleEvent): CasePanel | undefined {
  const r = caseSiteRecords(db, e.orderId ?? e.quoteId ?? e.inquiryId);
  if (!r.chain) return undefined;
  const si = caseSiteInfo(r);
  const target = siteTarget(r);
  const lock = r.order ? completedCaseLock(db, user, r.order) : undefined;
  const canEdit = Boolean(target) && canEditCaseStore(user, target!.rec.storeId) && !lock?.locked;
  // 引取・納品の予定があるのに受注がない (受注の登録漏れ。お客様のご要望 2026-11-28「■7」)
  const ids = new Set([r.chain.inquiry?.id, r.chain.quote?.id, r.chain.order?.id].filter(Boolean) as string[]);
  const handovers = db.schedule.filter((x) => HANDOVER_KINDS.has(x.kind) && ((x.orderId && ids.has(x.orderId)) || (x.quoteId && ids.has(x.quoteId)) || (x.inquiryId && ids.has(x.inquiryId))));
  const ordered = Boolean(r.order);
  return {
    recordId: target?.rec.id,
    lines: sitePanelLines(si),
    values: si ? toSiteInfo(si as Record<string, unknown>) : undefined,
    payments: paymentMethodsOf(si),
    canEdit,
    additions: caseAdditions(db, r.chain.head.id),
    order: ordered
      ? { ordered: true, number: r.order!.number, href: `/orders/${r.order!.id}`, status: r.order!.status }
      : { ordered: false, warn: handovers.length || HANDOVER_KINDS.has(e.kind) ? `引取・納品の予定 (${handovers.length || 1} 件) がありますが、受注が登録されていません。` : undefined },
  };
}

/**
 * 予定表の画面用: 予定 → 案件の支払方法と受注の有無 (案件ごとに 1 回だけ計算。予定表のチップの「現・カ」と「未受注」の印・登録漏れの一覧)
 */
export function scheduleCaseIndex(db: Pick<Database, "inquiries" | "quotes" | "orders">) {
  const map = buildCaseMap(db);
  const cache = new Map<string, { payments: string[]; ordered: boolean; caseId: string }>();
  return (e: Pick<ScheduleEvent, "orderId" | "quoteId" | "inquiryId">) => {
    const rid = e.orderId ?? e.quoteId ?? e.inquiryId;
    const caseId = rid ? map.caseOf(rid) : undefined;
    if (!caseId) return undefined;
    const hit = cache.get(caseId);
    if (hit) return hit;
    const m = map.members(caseId);
    const order = m?.orders.filter((o) => o.status !== "cancelled").at(-1);
    const quote = (order?.quoteId ? m?.quotes.find((q) => q.id === order.quoteId) : undefined) ?? m?.quotes.at(-1);
    const inquiry = m?.inquiries.find((i) => !i.caseId) ?? m?.inquiries[0];
    const v = { payments: paymentMethodsOf(mergeSiteInfo(order?.siteInfo, quote?.siteInfo, inquiry?.siteInfo)), ordered: Boolean(order), caseId };
    cache.set(caseId, v);
    return v;
  };
}

/** 受注の登録漏れ: 今日から先の引取・納品の予定で、案件に受注がないもの (予定表の上の警告。お客様のご要望 2026-11-28「■7」) */
export function unorderedHandovers(db: Pick<Database, "inquiries" | "quotes" | "orders" | "schedule">, opts: { from: string; to: string; storeId?: string; index?: ReturnType<typeof scheduleCaseIndex> }): ScheduleEvent[] {
  const ix = opts.index ?? scheduleCaseIndex(db);
  return db.schedule
    .filter((e) => HANDOVER_KINDS.has(e.kind) && !e.id.startsWith("hold:") && e.date >= opts.from && e.date <= opts.to && (!opts.storeId || e.storeId === opts.storeId))
    .filter((e) => (e.orderId || e.quoteId || e.inquiryId || e.customerId) && !ix(e)?.ordered)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.startTime ?? "").localeCompare(b.startTime ?? ""));
}
