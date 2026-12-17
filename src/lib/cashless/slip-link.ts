import type { Database, Order, User } from "@/lib/db/types";
import { liveInvoicesOfOrder } from "@/lib/billing";
import { canRecordCardSlip } from "@/lib/auth/permissions";
import { HOLDABLE_ORDER } from "@/lib/cashless/match";

/**
 * 受注の「カードの控えを撮影して記録」の行き先 (お客様のご要望 2026-12-17「■3」: お客様のカード決済のレシートを取り込む箇所が見当たらない)。
 * 支払予定方法に関係なく、入金の済んでいない案件なら出す。請求書があれば請求書の入金、なければ受注の入金として予約 (src/app/(app)/finance/card-slip)。
 * 出せないとき (取消・削除・入金済み・権限なし) は undefined
 */
export function cardSlipHref(db: Pick<Database, "invoices">, user: User, o: Order, returnTo: string): string | undefined {
  if (o.deleted || o.status === "cancelled") return undefined;
  const back = `&returnTo=${encodeURIComponent(returnTo)}`;
  const invs = liveInvoicesOfOrder(db.invoices, o).filter((i) => i.status !== "void");
  const open = invs.find((i) => i.total > i.paidAmount);
  if (open) return canRecordCardSlip(user, open.storeId) ? `/finance/card-slip?invoice=${open.id}${back}` : undefined;
  if (invs.length) return undefined;
  return HOLDABLE_ORDER.has(o.status) && canRecordCardSlip(user, o.storeId) ? `/finance/card-slip?order=${o.id}${back}` : undefined;
}
