import type { Order, OrderHandover } from "@/lib/db/types";

/**
 * 受注の日程 (引取・納品・施工) が決まっているか
 * (お客様のご要望 2026-12-02 夜「■1 日程未定案件の区別」: 受注済みだが引取・納品・施工の日程が未定の案件を、受注一覧で一目で分かるように。
 *  問い合わせの段階の日程未定 = src/lib/inquiry-flow.ts の UNDATED_STATES とは別に数える)
 * ------------------------------------------------------------
 * - 品目ごとの日程 (Order.handovers) のある受注: 行ごとに見る
 *     リフォーム・工事 (施工期間) = 施工開始日がなければ未定
 *     畳・襖・障子・網戸など = 引取日も納品日もなければ未定 / 引取日だけで納品日がなければ「納品日 未定」(納品日だけの行 = 新調などは決まっている)
 * - 品目ごとの日程のない受注 (施工期間だけの受注): 施工予定日 (scheduledStart) がなければ未定
 * - undecided = どの日程も決まっていない / partial = 一部が決まっていない / fixed = すべて決まっている
 * 対象は進行中の受注 (契約承認待ち〜施工中)。施工完了・請求済・入金済・キャンセルは数えない (isActiveOrder)
 * import は型だけ (画面・サーバー・テストで共通)
 */

export type OrderDateState = "fixed" | "partial" | "undecided";

export interface OrderDates {
  state: OrderDateState;
  /** 決まっていないもの (画面の札の文。例: 「日程未定」「納品日 未定」「一部の品目が日程未定」) */
  label: string;
  /** 日程のまったくない品目の数・納品日だけがない品目の数 */
  noDate: number;
  noDelivery: number;
}

const ACTIVE = new Set<string>(["pending_approval", "returned", "confirmed", "scheduled", "in_progress"]);

/** 進行中の受注 (契約承認待ち〜施工中。削除した案件の受注は除く) */
export const isActiveOrder = (o: Pick<Order, "status" | "deleted">): boolean => !o.deleted && ACTIVE.has(o.status);

const isInstallRow = (r: Pick<OrderHandover, "item">) => r.item === "reform";

export function orderDates(o: Pick<Order, "handovers" | "scheduledStart">): OrderDates {
  const rows = o.handovers ?? [];
  if (!rows.length) {
    return o.scheduledStart ? { state: "fixed", label: "", noDate: 0, noDelivery: 0 } : { state: "undecided", label: "日程未定", noDate: 0, noDelivery: 0 };
  }
  let noDate = 0;
  let noDelivery = 0;
  for (const r of rows) {
    if (isInstallRow(r)) {
      if (!r.pickupDate) noDate++;
    } else if (!r.pickupDate && !r.deliveryDate) noDate++;
    else if (r.pickupDate && !r.deliveryDate) noDelivery++;
  }
  if (noDate === rows.length) return { state: "undecided", label: "日程未定", noDate, noDelivery };
  if (!noDate && !noDelivery) return { state: "fixed", label: "", noDate, noDelivery };
  const label = noDate ? (noDelivery ? "一部の品目が日程未定・納品日 未定" : "一部の品目が日程未定") : "納品日 未定";
  return { state: "partial", label, noDate, noDelivery };
}

/** 日程が決まっていない進行中の受注か (受注一覧の「日程未定」) */
export function isUndatedOrder(o: Pick<Order, "status" | "deleted" | "handovers" | "scheduledStart">): boolean {
  return isActiveOrder(o) && orderDates(o).state !== "fixed";
}

/** 日程が 1 つでも決まっている (予定表に載っている) 受注か。TEL待ちの自動の消し込みに使う (src/lib/inquiry-progress.ts) */
export function hasOrderDate(o: Pick<Order, "handovers" | "scheduledStart">): boolean {
  if (o.scheduledStart) return true;
  return (o.handovers ?? []).some((r) => Boolean(r.pickupDate || r.deliveryDate));
}
