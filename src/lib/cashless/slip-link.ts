import type { Database, Order, Payment, User } from "@/lib/db/types";
import { liveInvoicesOfOrder } from "@/lib/billing";
import { canRecordCardSlip } from "@/lib/auth/permissions";
import { HOLDABLE_ORDER } from "@/lib/cashless/match";
import { cashlessSlips } from "@/lib/cashless/model";

/**
 * 控えの写真がまだないカードの入金 (領収書の内訳・請求書の「入金を登録」で記録したカードの入金など)。
 * お客様のご連絡 2026-12-17 夜「■7」: 領収書から先にカードの入金を記録した案件は請求書が入金済みになり、控えを撮影するボタンが出なかった。
 * あとから控えを撮影して、記録済みの入金に付けられるようにする (入金は増やさない)
 */
export function slipLessCardPayments(db: Pick<Database, "payments" | "settings">, invoiceIds: string[]): Payment[] {
  const ids = new Set(invoiceIds);
  const slipped = new Set(cashlessSlips(db).map((x) => x.paymentId));
  return db.payments.filter((p) => ids.has(p.invoiceId) && p.method === "card" && p.amount > 0 && !slipped.has(p.id));
}

/** 受注の控えの記録先: 入金の残っている請求書 → 控えのないカードの入金のある請求書 → 請求書のまだない受注 (権限・状態で出せなければ undefined) */
export function cardSlipTarget(db: Pick<Database, "invoices" | "payments" | "settings">, user: User, o: Order): { invoiceId?: string; orderId?: string } | undefined {
  if (o.deleted || o.status === "cancelled") return undefined;
  const invs = liveInvoicesOfOrder(db.invoices, o).filter((i) => i.status !== "void" && i.status !== "draft");
  const open = invs.find((i) => i.total > i.paidAmount);
  if (open) return canRecordCardSlip(user, open.storeId) ? { invoiceId: open.id } : undefined;
  const withCard = invs.find((i) => slipLessCardPayments(db, [i.id]).length > 0);
  if (withCard) return canRecordCardSlip(user, withCard.storeId) ? { invoiceId: withCard.id } : undefined;
  if (liveInvoicesOfOrder(db.invoices, o).length) return undefined;
  return HOLDABLE_ORDER.has(o.status) && canRecordCardSlip(user, o.storeId) ? { orderId: o.id } : undefined;
}

/**
 * 受注の「カードの控えを撮影して記録」の行き先 (お客様のご要望 2026-12-17「■3」: お客様のカード決済のレシートを取り込む箇所が見当たらない)。
 * 支払予定方法に関係なく、入金の済んでいない案件なら出す。請求書があれば請求書の入金、なければ受注の入金として予約 (src/app/(app)/finance/card-slip)。
 * 入金済みでも、控えの写真のないカードの入金があれば出す (記録済みの入金に控えを付ける。2026-12-17 夜「■7」)。
 * 出せないとき (取消・削除・カード以外で入金済み・権限なし) は undefined
 */
export function cardSlipHref(db: Pick<Database, "invoices" | "payments" | "settings">, user: User, o: Order, returnTo: string): string | undefined {
  const t = cardSlipTarget(db, user, o);
  if (!t) return undefined;
  const back = `&returnTo=${encodeURIComponent(returnTo)}`;
  return t.invoiceId ? `/finance/card-slip?invoice=${t.invoiceId}${back}` : `/finance/card-slip?order=${t.orderId}${back}`;
}
