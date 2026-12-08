/**
 * 請求額のお知らせのメールの本文から、請求額・消費税・請求番号・請求年月・利用期間・振替日 (支払日) を読む
 * ------------------------------------------------------------
 * 口座振替の支払先 (電話・回線など) の「ご請求額のお知らせ」は、PDF の請求書がなくても本文に今回の請求額と振替日が書いてある。
 * 読めたら「取得が必要な請求書」の一覧に金額を出し、そのまま仕入請求書として登録できる (/purchases/new?notice=<ID>)。
 * 本文の後ろの「領収金額のお知らせ」(前回の引き落としの結果) は今回の請求ではないので、そこから先は読まない。
 * import なし (画面・サーバー・テストで共通)
 */

export interface NoticeAmount {
  /** 今回の請求額 (税込・円) */
  amount: number;
  /** うち消費税 */
  tax?: number;
  /** 請求番号 */
  billNo?: string;
  /** 請求年月 (YYYY-MM) */
  billMonth?: string;
  /** 利用期間 (書かれたまま) */
  period?: string;
  /** 振替日・お支払期限 (YYYY-MM-DD) */
  dueDate?: string;
}

const yen = (v: string | undefined) => {
  const n = Number((v ?? "").replace(/[,，\s]/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : undefined;
};
const pad = (n: number | string) => String(n).padStart(2, "0");
const validDate = (y: number, m: number, d: number) => m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 2000 && y <= 2100;

/** 前回の結果 (領収金額のお知らせ・前回のご請求) の見出しから先は読まない */
const STOP_RE = /[［\[【]?\s*(?:領収金額のお知らせ|前回のご請求|お支払いいただいた金額)/;

const AMOUNT_LABELS = ["次回振替額", "今回ご請求額", "今回ご請求金額", "ご請求金額", "ご請求額", "請求金額", "お支払金額", "お支払い金額", "ご利用金額", "振替予定額", "引落予定額", "お引落し金額"];
const DUE_LABELS = ["振替日", "口座振替日", "振替予定日", "引落日", "引落予定日", "お引落し日", "お支払期限", "お支払い期限", "支払期限", "お支払日"];

export function readNoticeAmount(text: string | undefined): NoticeAmount | undefined {
  if (!text) return undefined;
  let t = text.normalize("NFKC").replace(/\r\n?/g, "\n");
  const stop = STOP_RE.exec(t);
  if (stop) t = t.slice(0, stop.index);
  const label = (labels: string[]) => `(?:${labels.join("|")})`;
  // 「次回振替額 :9,269円」(行の頭の見出し → コロン → 金額)
  const am = new RegExp(`${label(AMOUNT_LABELS)}\\s*(?:\\(税込\\))?\\s*[:：]?\\s*([\\d,]+)\\s*円`).exec(t);
  const amount = yen(am?.[1]);
  if (amount === undefined || amount === 0) return undefined;
  const out: NoticeAmount = { amount };
  // 「(うち消費税分 : 842円)」= 金額のあと 120 文字のうち
  const after = t.slice((am?.index ?? 0) + (am?.[0].length ?? 0), (am?.index ?? 0) + (am?.[0].length ?? 0) + 120);
  const tx = /(?:うち)?消費税(?:分|等|相当額|等相当額)?\s*[:：]?\s*([\d,]+)\s*円/.exec(after) ?? /(?:うち)?消費税(?:分|等|相当額|等相当額)?\s*[:：]?\s*([\d,]+)\s*円/.exec(t);
  const tax = yen(tx?.[1]);
  if (tax !== undefined && tax < amount) out.tax = tax;
  const no = /ご?請求(?:書)?番号\s*[:：]\s*([0-9A-Za-z][0-9A-Za-z-]{2,30})/.exec(t);
  if (no) out.billNo = no[1];
  const ym = /ご?請求年月\s*[:：]\s*(\d{4})\s*年\s*(\d{1,2})\s*月/.exec(t);
  if (ym && Number(ym[2]) >= 1 && Number(ym[2]) <= 12) out.billMonth = `${ym[1]}-${pad(ym[2])}`;
  const pe = /ご?利用期間\s*[:：]\s*([^\n]{3,40})/.exec(t);
  if (pe) out.period = pe[1].replace(/\s+/g, "").trim();
  const due = new RegExp(`${label(DUE_LABELS)}\\s*[:：]\\s*(\\d{4})\\s*[年/.-]\\s*(\\d{1,2})\\s*[月/.-]\\s*(\\d{1,2})`).exec(t);
  if (due && validDate(+due[1], +due[2], +due[3])) out.dueDate = `${due[1]}-${pad(due[2])}-${pad(due[3])}`;
  return out;
}

/** 画面の 1 行 (例: 9,269 円 (うち消費税 842 円)・2026 年 9 月分・振替日 2026-10-05) */
export function noticeAmountText(a: NoticeAmount): string {
  return [
    `${a.amount.toLocaleString("ja-JP")} 円${a.tax !== undefined ? ` (うち消費税 ${a.tax.toLocaleString("ja-JP")} 円)` : ""}`,
    a.billMonth ? `${Number(a.billMonth.slice(0, 4))} 年 ${Number(a.billMonth.slice(5))} 月分` : "",
    a.period ? `ご利用 ${a.period}` : "",
    a.dueDate ? `振替日・支払日 ${a.dueDate}` : "",
  ]
    .filter(Boolean)
    .join("・");
}

/** 仕入請求書の請求書番号 (請求番号 + 請求年月。同じお知らせを二重に登録しないように) */
export function noticeInvoiceNo(a: NoticeAmount): string | undefined {
  if (!a.billNo && !a.billMonth) return undefined;
  return [a.billNo, a.billMonth].filter(Boolean).join(" ");
}
