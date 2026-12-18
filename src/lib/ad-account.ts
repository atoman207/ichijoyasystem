/**
 * 広告宣伝費の科目と、本部按分 / 店舗独自の印 (import なし。請求書の振り分け src/lib/bills/allocate.ts・税理士への資料 src/lib/accountant/* で共通)
 * お客様のご指示 2026-12-18「■3」: 広告宣伝費は原則すべて本部按分。請求書の明細に「店舗独自」と書かれた金額だけ、その店舗の独自経費
 */
/** 広告宣伝費 (販売促進費 = 販促品は別の科目なので含めない) */
export const AD_ACCOUNT_RE = /広告|宣伝/;
export const isAdAccount = (account: string | undefined): boolean => AD_ACCOUNT_RE.test(account ?? "");
/** 店舗独自の広告宣伝費の印 (請求書の明細に業者が書く) */
export const STORE_OWN_RE = /独自|店舗負担|店負担|店舗持ち/;
/** 本部按分の印 (明細の見出し) */
export const HQ_SHARE_RE = /本部按分|本部案分|本部負担|按分|案分/;
