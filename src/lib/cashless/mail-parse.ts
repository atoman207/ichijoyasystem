import type { FinanceMailLike } from "@/lib/finance-mail";
import { parseDate, parseDateTime, parseYen } from "@/lib/statements/read";

/**
 * PayPay のお知らせのメールの見分け方と読み取り (import は型と statements/read.ts だけ。テストで使う)
 * ------------------------------------------------------------
 * 見分け方: 差出人が PayPay のドメイン (paypay.ne.jp・paypay-corp.co.jp とそのサブドメイン)、または件名に「PayPay」と 決済・支払・入金・振込 の言葉。
 * キャンペーン・お知らせ (件名に決済・入金の言葉がない) と、管理画面の操作のお知らせ (入金データのダウンロード完了・ログインなど) は取り込まない。
 * 読み取り: 「項目名: 値」「【項目名】値」「項目名 (改行) 値」の形を、項目名の言葉で探す。読めない項目は推測せず、要確認にする
 */

const PAYPAY_DOMAIN = /(^|\.)(paypay\.ne\.jp|paypay-corp\.co\.jp)$/i;
const PAY_WORDS = /(決済|支払|支払い|入金|振込|振り込み|売上|返金|取消|取り消し|キャンセル)/;
const DEAL_WORDS = /(決済(完了|通知|のお知らせ|が完了)|取引(完了|が完了)|支払(い)?(完了|を受け付け|がありました|通知)|入金|振込|売上金|返金|取消|取り消し|キャンセル)/;
const PROMO_WORDS = /(キャンペーン|還元|お得|クーポン|セミナー|アンケート|新機能|メンテナンス|利用規約|規約の改定|プレゼント|ご紹介|メールマガジン|ニュース)/;
/**
 * 管理画面の操作のお知らせ (「【PayPay】入金データダウンロード完了のご連絡」= 入金データをダウンロードした、のお知らせ。入金・決済の内容はない)。
 * 件名に「入金」があっても取り込まない (取り込むと、入金額・入金日の読めないメールとして取込の記録に残っていた。2026-12-07)。
 * 入金の内容はダウンロードしたファイル (サービスの内訳・取引の明細) を「取込」で取り込む
 */
const DASHBOARD_WORDS = /(ダウンロード|ログイン|パスワード|認証コード|確認コード|登録情報の変更|メールアドレスの変更)/;

const domainOf = (addr?: string) => (addr ?? "").trim().toLowerCase().split("@")[1] ?? "";

/** 差出人が PayPay のアドレス (転送されたメール・件名だけ PayPay のメールは違う) */
export const isPayPaySender = (addr?: string): boolean => PAYPAY_DOMAIN.test(domainOf(addr));

/** PayPay の決済・入金のお知らせのメールか */
export function isPayPayMailLike(m: FinanceMailLike): boolean {
  const subject = (m.subject ?? "").normalize("NFKC");
  const fromPayPay = isPayPaySender(m.fromAddress);
  const named = /paypay|ペイペイ/i.test(subject) || /paypay|ペイペイ/i.test(m.fromName ?? "");
  if (!fromPayPay && !(named && /paypay|ペイペイ/i.test(subject) && PAY_WORDS.test(subject))) return false;
  if (DASHBOARD_WORDS.test(subject)) return false;
  // キャンペーン・お知らせ: 件名に取引の言葉がなければ取り込まない
  if (!DEAL_WORDS.test(subject)) {
    if (PROMO_WORDS.test(subject)) return false;
    if (!fromPayPay) return false;
    // PayPay のドメインからで件名に取引の言葉がない: 本文に金額の項目があるときだけ
    const body = (m.text ?? "").normalize("NFKC");
    return /(決済金額|支払金額|お支払い金額|入金金額|振込金額|入金額|返金金額|取引金額|決済が完了しました)/.test(body);
  }
  return true;
}

/**
 * タイムズペイ (カード決済) の振込・明細のお知らせ (お客様のご連絡 2026-12-07: 差出人「タイムズペイ <noreply@timespay.jp>」)。
 * 本文の形はまだ分からないため読み取らず、証憑に保存するだけ (明細は「取込」で取り込む)。
 * 差出人が timespay.jp (とそのサブドメイン) で、件名に振込・入金・明細などの言葉があるもの。キャンペーン・管理画面の操作のお知らせは除く
 */
const TIMESPAY_DOMAIN = /(^|\.)timespay\.jp$/i;
const TIMESPAY_WORDS = /(振込|振り込み|入金|支払|明細|売上|精算|決済|利用)/;
export const isTimesPaySender = (addr?: string): boolean => TIMESPAY_DOMAIN.test(domainOf(addr));
export function isTimesPayMailLike(m: FinanceMailLike): boolean {
  if (!isTimesPaySender(m.fromAddress)) return false;
  const subject = (m.subject ?? "").normalize("NFKC");
  if (DASHBOARD_WORDS.test(subject) || PROMO_WORDS.test(subject)) return false;
  return TIMESPAY_WORDS.test(subject);
}

export type PayPayMailKind = "sale" | "refund" | "payout" | "unknown";

export interface PayPayMailRead {
  kind: PayPayMailKind;
  /** 決済・返金 */
  date?: string;
  time?: string;
  amount?: number;
  txnNo?: string;
  storeName?: string;
  terminal?: string;
  payDetail?: string;
  /** 入金 (振込) */
  payoutDate?: string;
  deposit?: number;
  gross?: number;
  fee?: number;
  transferFee?: number;
  periodFrom?: string;
  periodTo?: string;
  count?: number;
  /** 読めなかった項目 (要確認) */
  missing: string[];
}

/** 本文から「項目名 → 値」を取り出す (最初に見つかった値) */
function labeled(lines: string[], labels: RegExp): string | undefined {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = labels.exec(line);
    if (!m) continue;
    const rest = line.slice(m.index + m[0].length).replace(/^[\s】\]」』)）]*[:：=＝]?\s*/, "").replace(/^[】\]」』)）]\s*/, "").trim();
    if (rest) return rest;
    // 項目名だけの行: 次の空でない行が値
    for (let j = i + 1; j < Math.min(lines.length, i + 3); j++) if (lines[j].trim()) return lines[j].trim();
  }
  return undefined;
}

const yenOf = (v?: string) => {
  if (!v) return undefined;
  const m = /([△▲-]?\s*[¥￥]?\s*[\d,，]+)\s*円?/.exec(v.normalize("NFKC"));
  return m ? parseYen(m[1]) : undefined;
};

const countOf = (v?: string) => {
  const m = v ? /(\d+)\s*件?/.exec(v.normalize("NFKC")) : null;
  return m ? Number(m[1]) : undefined;
};

/** 「2026年12月01日17時08分」→「2026年12月01日 17:08」(日付と時刻の間に区切りのない書き方。parseDateTime が時刻を読めるように) */
const jaTime = (v?: string) => v?.normalize("NFKC").replace(/日\s*(\d{1,2})\s*時\s*(\d{1,2})\s*分?/, (_, h: string, m: string) => `日 ${h}:${m.padStart(2, "0")}`);

/** 取引番号 (数字・英字・ハイフン。8 文字以上) */
const idOf = (v?: string) => {
  const m = v ? /([0-9A-Za-z][0-9A-Za-z\-]{7,})/.exec(v.normalize("NFKC")) : null;
  return m ? m[1] : undefined;
};

/** 期間 (「2026/11/01 〜 2026/11/15」「11月1日〜11月15日」) */
function periodOf(v: string | undefined, refDate?: string): { from?: string; to?: string } {
  if (!v) return {};
  const parts = v.normalize("NFKC").split(/\s*(?:〜|~|～|から|至|\s[-－]\s)\s*/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return {};
  const from = parseDate(parts[0], { refDate });
  const to = parseDate(parts[1], { refDate: from ?? refDate });
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

/**
 * メールを読む。receivedAt は年のない日付を決めるための基準 (値には使わない)。
 * 決済・返金は 金額 と 日時、入金 (振込) は 入金額 と 入金日 がないと要確認
 */
export function readPayPayMail(m: { subject?: string; text?: string; receivedAt?: string }): PayPayMailRead {
  const subject = (m.subject ?? "").normalize("NFKC");
  const text = (m.text ?? "").normalize("NFKC").replace(/\r/g, "");
  const lines = text.split("\n").map((l) => l.replace(/^[\s>*・●■◆◇□-]+/, "").trimEnd());
  const refDate = m.receivedAt?.slice(0, 10);
  const all = `${subject}\n${text}`;

  const depositText = labeled(lines, /(お?振込金額|入金金額|入金額|お?振込額|お支払金額\(振込\)|振込予定金額|入金予定金額)/);
  const payoutDateText = labeled(lines, /(入金日|振込日|入金予定日|振込予定日|お振込日|入金処理日)/);
  const isPayout = /(入金|振込|振り込み)/.test(subject) || (Boolean(depositText) && !/(決済完了|支払完了|お支払いが完了)/.test(subject));
  const isRefund = /(返金|取消|取り消し|キャンセル)/.test(subject) || (!isPayout && /(返金金額|取消金額|キャンセル金額)/.test(text));

  if (isPayout) {
    const deposit = yenOf(depositText);
    const pd = parseDate(payoutDateText ?? "", { refDate });
    const gross = yenOf(labeled(lines, /(売上金額|決済金額合計|決済金額|取引金額合計|売上合計|対象金額)/));
    const fee = yenOf(labeled(lines, /(決済システム利用料|決済手数料|手数料(?!.*振込))/));
    const transferFee = yenOf(labeled(lines, /(振込手数料|自動振込利用料|入金手数料)/));
    const period = periodOf(labeled(lines, /(対象期間|集計期間|売上期間|決済期間|対象の期間)/), refDate);
    const count = countOf(labeled(lines, /(決済件数|取引件数|件数)/));
    const missing = [...(deposit === undefined ? ["入金額"] : []), ...(!pd ? ["入金日"] : [])];
    return { kind: "payout", ...(pd ? { payoutDate: pd } : {}), ...(deposit !== undefined ? { deposit: Math.abs(deposit) } : {}), ...(gross !== undefined ? { gross: Math.abs(gross) } : {}), ...(fee !== undefined ? { fee: Math.abs(fee) } : {}), ...(transferFee !== undefined ? { transferFee: Math.abs(transferFee) } : {}), ...(period.from ? { periodFrom: period.from } : {}), ...(period.to ? { periodTo: period.to } : {}), ...(count !== undefined ? { count } : {}), missing };
  }

  const isSale = /(決済|支払|お支払い|売上)/.test(all);
  if (!isRefund && !isSale) return { kind: "unknown", missing: ["メールの種類"] };
  const amountText = isRefund ? (labeled(lines, /(返金金額|取消金額|キャンセル金額|返金額)/) ?? labeled(lines, /(決済金額|支払金額|お支払い金額|取引金額|金額)/)) : labeled(lines, /(決済金額|支払金額|お支払い金額|お支払金額|取引金額|ご利用金額|金額)/);
  // PayPay の加盟店への決済通知 (2026-12 の実物): 項目名がなく「決済が完了しました」の下の行に「53400円」だけ
  const amount = yenOf(amountText) ?? (!isRefund && /決済が完了しました/.test(text) ? yenOf(lines.find((l) => /^[¥￥]?\s*[\d,]+\s*円$/.test(l.trim()))) : undefined);
  const dt = parseDateTime(jaTime(labeled(lines, isRefund ? /(返金日時|取消日時|キャンセル日時|返金日|取消日|決済日時|取引日時|日時)/ : /(決済日時|支払日時|お支払い日時|取引日時|ご利用日時|決済日|日時)/)) ?? "", { refDate });
  const txnNo = idOf(labeled(lines, /(取引番号|決済番号|決済ID|取引ID|支払番号|お支払い番号|注文番号)/));
  const terminalAt = lines.findIndex((l) => /^(端末ID|端末番号|PosID|POS ?ID)/i.test(l.trim()));
  // 店舗: 項目名があればその値。PayPay の決済通知は端末 ID の上の行が「屋号 店舗名」(一畳屋 玉名店。照合は cashless/mail.ts が明細の店舗名にそろえる)
  const storeName = (labeled(lines, /(店舗名|加盟店名|ご利用店舗|お店の名前|屋号)/) ?? (terminalAt > 0 ? lines.slice(0, terminalAt).reverse().find((l) => l.trim() && !/(https?:|ロゴ|\[)/.test(l))?.trim() : undefined))?.slice(0, 60);
  const terminal = labeled(lines, /(端末ID|端末番号|端末|PosID|POS ?ID)/i)?.slice(0, 40);
  const payDetail = labeled(lines, /(支払い方法|支払方法|お支払い方法)/)?.slice(0, 40);
  const missing = [...(amount === undefined ? ["金額"] : []), ...(!dt ? ["日時"] : []), ...(!storeName ? ["店舗"] : [])];
  return {
    kind: isRefund ? "refund" : "sale",
    ...(dt ? { date: dt.date, ...(dt.time ? { time: dt.time } : {}) } : {}),
    ...(amount !== undefined ? { amount: Math.abs(amount) } : {}),
    ...(txnNo ? { txnNo } : {}),
    ...(storeName ? { storeName } : {}),
    ...(terminal ? { terminal } : {}),
    ...(payDetail ? { payDetail } : {}),
    missing,
  };
}
