import type { PurchaseInvoice } from "@/lib/db/types";

/**
 * 以前の買掛残高として引き継いだ仕入請求書 (src/lib/payables/takeover.ts)
 * ------------------------------------------------------------
 * 買掛一覧・支払予定表・総合振込・支払の仕訳には入る。計上は引き継ぐ前の帳簿で済んでいるため、
 * 仕入・経費の計上の仕訳・経営ダッシュボード・管理会計・AI の集計の仕入には数えない (二重に数えない)
 */
export const OPENING_PURCHASE_PREFIX = "ap_open_";
export const isOpeningPurchase = (p: Pick<PurchaseInvoice, "id">): boolean => p.id.startsWith(OPENING_PURCHASE_PREFIX);
