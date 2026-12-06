import "server-only";
import type { Database, OrderAttribution, SalesAdjustment, StoreId, WorkKind } from "@/lib/db/types";
import { addAudit, newId, nextNumber } from "@/lib/db/store";
import { closedReason } from "@/lib/mgmt/close";
import { activeInternalOrder, attributionId, calcInternalOrder, orderAddress, reverseAdjustment, storeName, wantsInternalOrder } from "@/lib/mgmt/attribution";
import { matchArea } from "@/lib/mgmt/areas";
import { mainCategory, orderCategorySales } from "@/lib/mgmt/categories";
import { salesFacts } from "@/lib/assistant/facts";

/**
 * 受注の売上の帰属 (受注店舗・施工店舗・工事の種類・税区分) の保存と内部受注の計上 (mutate の中で呼ぶ)。
 * 管理会計 → 売上配分 の「売上の帰属」(actions/mgmt.ts の saveAttribution) と、開発担当の /api/cron/data-fix?task=internal-order が使う。
 * 受注店舗 ≠ 施工店舗 なら内部受注 (依頼元 + ・施工店舗 −) を計上し、前の計上と内容が違えば取り消して計上し直す。
 * 問題があれば error を返す (呼ぶ側が mutate を止める)
 */

export interface AttributionInput {
  orderId: string;
  receivedStoreId: StoreId;
  workStoreId: StoreId;
  workKind: WorkKind;
  hqSpecial?: boolean;
  taxCategory: NonNullable<OrderAttribution["taxCategory"]>;
  note?: string;
  /** 特例の配分率 (万分率。管理者だけ。呼ぶ側で確かめる) */
  overrideBp?: number;
  reason?: string;
}

export function saveOrderAttribution(db: Database, userId: string, input: AttributionInput, now: string, today: string): { error?: string; msg: string; adjustment?: SalesAdjustment; changed: boolean } {
  let msg = "売上の帰属を保存しました。";
  const o = db.orders.find((x) => x.id === input.orderId);
  if (!o) return { error: "受注が見つかりません。", msg, changed: false };
  const { receivedStoreId: received, workStoreId: work, workKind, overrideBp } = input;
  const reason = (input.reason ?? "").slice(0, 300);
  // 施工店舗・税区分などは確定した月の材料費・売上を変えるため、月次確定済みの月の受注は断る
  const closedAttr = closedReason(db, o.salesDate ?? today, "売上の帰属の変更");
  if (closedAttr) return { error: closedAttr, msg, changed: false };
  const facts = salesFacts(db).byId.get(o.id);
  const main = mainCategory(orderCategorySales(db, o, facts, o.salesDate ?? o.contractDate), "other");
  const area = matchArea(db, orderAddress(db, o), o.salesDate ?? o.contractDate);
  const id = attributionId(o.id);
  const prev = db.orderAttributions.find((a) => a.id === id);
  const row = { id, orderId: o.id, areaStoreId: area.storeId, areaKey: area.key, receivedStoreId: received, workStoreId: work, workKind, hqSpecial: input.hqSpecial || undefined, taxCategory: input.taxCategory, note: input.note?.slice(0, 300) || undefined, updatedBy: userId, updatedAt: now };
  const same0 = prev && prev.receivedStoreId === received && prev.workStoreId === work && prev.workKind === workKind && Boolean(prev.hqSpecial) === Boolean(row.hqSpecial) && (prev.taxCategory ?? "unset") === row.taxCategory && (prev.note ?? undefined) === row.note;
  if (prev) Object.assign(prev, row);
  else db.orderAttributions.push(row);
  // 内部受注: 受注店舗 ≠ 施工店舗 なら計上。前の計上と内容が違えば取り消して計上し直す。
  // ただし本部の売上で作業だけ店舗が行った案件 (本部の特殊配分) は、金額を指定した配分で店舗に移すため内部受注を計上しない
  const active = activeInternalOrder(db, o.id);
  const want = wantsInternalOrder(o, received, work, row.hqSpecial);
  const same = active && active.fromStoreId === received && active.toStoreId === work && active.workKind === workKind && (overrideBp === undefined ? active.rateSource !== "override" : active.rateBp === overrideBp);
  let changed = !same0;
  if (active && (!want || !same)) {
    const r = reverseAdjustment(db, active, { id: newId("adj"), number: nextNumber(db, "SA", db.salesAdjustments, today), userId, now, today, reason: reason || "売上の帰属の変更" });
    if (typeof r === "string") return { error: r, msg, changed: false };
    msg += " 前の内部受注を取り消しました。";
    changed = true;
  }
  let adjustment: SalesAdjustment | undefined;
  if (want && !same) {
    const closed = closedReason(db, o.salesDate, "内部受注の計上");
    if (closed) return { error: closed, msg, changed: false };
    const calc = calcInternalOrder(db, o, workKind, overrideBp);
    adjustment = {
      id: newId("adj"),
      number: nextNumber(db, "SA", db.salesAdjustments, today),
      kind: "internal_order",
      orderId: o.id,
      fromStoreId: received,
      toStoreId: work,
      workKind,
      base: calc.base,
      baseAmount: calc.baseAmount,
      rateBp: calc.rateBp,
      rateSource: calc.rateSource,
      ruleIds: calc.ruleIds,
      rounding: calc.rounding,
      amount: calc.amount,
      provisional: calc.provisional,
      status: "active",
      reason: reason || undefined,
      createdBy: userId,
      createdAt: now,
    };
    db.salesAdjustments.push(adjustment);
    msg += ` 内部受注 ${adjustment.number} を計上しました (${calc.explain})。`;
    changed = true;
    addAudit(db, { userId, action: "create", entity: "sales_adjustment", entityId: adjustment.id, entityLabel: adjustment.number, summary: `内部受注 ${storeName(db, received)} ← ${storeName(db, work)} ${calc.explain}${calc.provisional ? " (暫定の設定を含む)" : ""}${reason ? ` · ${reason}` : ""}`, storeId: work });
  }
  if (changed) addAudit(db, { userId, action: prev ? "update" : "create", entity: "order_attribution", entityId: id, entityLabel: o.number, summary: `売上の帰属: 受注店舗 ${storeName(db, received)} / 施工店舗 ${storeName(db, work)} / ${workKind === "reform" ? "リフォーム工事" : "通常工事"} (主な品目 ${main})`, storeId: o.storeId });
  return { msg, adjustment, changed };
}
