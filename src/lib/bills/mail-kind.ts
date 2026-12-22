import type { FaxAiResult, Supplier } from "@/lib/db/types";
import type { FinanceMailLike } from "@/lib/finance-mail";
import { supplierBySender } from "./senders";

/**
 * 仕入先の請求書のメール・Web で受け取る請求書の発行のお知らせ・FAX の請求書の見分け方 (経理の第 3 段階・請求書の受信箱)
 * ------------------------------------------------------------
 * import は型と senders.ts (import なし) だけ (サーバー・テストで共通)。取り込みは src/lib/bills/intake.ts
 * - bill (請求書のメール): PDF・写真の添付があり、次のどれか
 *   1. 添付のファイル名に請求の言葉 (請求書・御請求・ご請求・請求明細・請求金額 …)
 *   2. 件名に請求の言葉があり、見積の言葉がない (ファイル名が「見積」なら見積書)
 *   3. 本文に請求の言葉があり、件名・本文に見積の言葉がない
 *   4. 登録済みの仕入先 (協力業者を除く) のアドレスからの PDF で、見積の言葉がない
 *   自動送信 (bulk) のメールは 1・2 だけ (メールマガジン・お知らせの件名は除く)
 * - bill_notice (Web の請求書の発行のお知らせ): 添付がなく、ZAC・Bill One・楽楽明細・Web 帳票などの差出人・本文で請求書の言葉がある、
 *   または件名が「請求書が発行されました」「請求書発行のお知らせ」などで本文にリンク・ログインの案内がある、
 *   または「請求書の受け取り方」で登録した Web の請求書の送信元 (受け取り方が Web・ZAC・Bill One の仕入先。仕入先のメールでの一致は除く) から、
 *   利用料金・代金・明細のお知らせで本文にリンク・ログインの案内がある (NTT・カード会社は「請求」と書かないことがある。お客様のご連絡 2026-12-06)
 */

export const BILL_RE = /請求書|御請求|ご請求|請求明細|請求金額|請求額|請求のお知らせ|invoice/i;
const QUOTE_RE = /見積|御見積|お見積|見積り|積算|内訳/;
const FILE_RE = /\.(pdf|jpe?g|png|webp)$/i;
/** メールマガジン・セミナー・機能のお知らせなど (請求書の発行の知らせではない) */
const NEWSLETTER_RE = /セミナー|ウェビナー|キャンペーン|メルマガ|メールマガジン|ニュースレター|newsletter|新機能|機能追加|アップデート|リリース|導入事例|事例紹介|イベント|お役立ち|ホワイトペーパー|無料|プラン|料金改定|アンケート|ご紹介|ませんか|自動化|効率化|資料請求/i;
/**
 * 請求書のサービスの差出人からのお知らせの件名 (請求書・明細・書類の発行・送付・確認の知らせ)。
 * サービスの広告 (「経理業務の負担を軽くしませんか？」= 本文に「請求書・経費精算…」) をお知らせにしない (2026-12-08: マネーフォワードの広告が「取得が必要な請求書」に入った)
 */
const SERVICE_SUBJECT_RE = /請求|明細|書類|帳票|発行|届|送付|お送り|お知らせ|ご案内|ご確認|ダウンロード|お支払|ご利用/;
/** 「請求書が発行されました」「請求書発行のお知らせ」など (Web で受け取る請求書のお知らせの件名) */
const NOTICE_SUBJECT_RE = /請求書.{0,12}(発行|届|送付|お送り|ご案内|お知らせ|アップロード|公開|掲載|確定|ダウンロード|ご確認|到着)|(発行|送付|到着|公開|アップロード).{0,8}請求書|請求.{0,4}(のお知らせ|発行のお知らせ|書類のご案内)|請求明細.{0,8}(公開|発行|お知らせ)/;
const LINKISH_RE = /https?:\/\/|ログイン|ダウンロード|URL|サイト|こちらから|ポータル|マイページ/i;
/** 利用料金・利用代金のお知らせの言葉 (NTT・カード会社などは「請求」と書かないことがある。登録した Web の請求書の送信元だけに使う) */
const CHARGE_RE = /請求|料金|代金|利用額|利用金額|利用明細|ご利用分|お支払|支払金額|引落|引き落とし|振替/;
/** 会員サイトの登録・ID・パスワードなどのお知らせの件名 (Web 明細のサービスから届いても請求書のお知らせではない) */
const ACCOUNT_SUBJECT_RE = /本登録|仮登録|会員登録|利用登録|登録完了|パスワード|ログインID|ID\s*[/・]\s*パスワード|認証コード|ワンタイム|メールアドレス.{0,6}(変更|登録)/i;
/** 「請求書の受け取り方」が Web で受け取る (メールの PDF ではない) 仕入先 */
const WEB_VIA = new Set(["web", "zac", "billone"]);

/** Web で受け取る請求書のサービス (差出人のアドレス・名前・件名・本文で見分ける) */
export const BILL_SERVICES: { name: string; re: RegExp; via?: "zac" | "billone" | "web" }[] = [
  { name: "Bill One", re: /bill[\s-]?one|sansan/i, via: "billone" },
  { name: "ZAC", re: /\bZAC\b|zac[-.]?(web|cloud)|@zac\./i, via: "zac" },
  { name: "楽楽明細", re: /楽楽明細|rakuraku[-.]?meisai|rakurakumeisai|eco-serv\.jp/i, via: "web" },
  { name: "Orico My BtoB", re: /orico\s*my\s*btob|onet\.orico\.co\.jp/i, via: "web" },
  { name: "Web帳票", re: /web\s*帳票|ウェブ帳票|Web明細|web請求書/i, via: "web" },
  { name: "MakeLeaps", re: /makeleaps|メイクリープス/i, via: "web" },
  { name: "freee", re: /freee/i, via: "web" },
  { name: "Misoca", re: /misoca|ミソカ/i, via: "web" },
  { name: "BtoBプラットフォーム", re: /btob\s*プラットフォーム|bizplatform|infomart|インフォマート/i, via: "web" },
  { name: "invoice-cloud", re: /invoice[-\s]?cloud/i, via: "web" },
  { name: "マネーフォワード", re: /moneyforward|マネーフォワード|money\s*forward/i, via: "web" },
  { name: "invoiceAgent", re: /invoice\s*agent|wingarc/i, via: "web" },
  { name: "TOKIUM", re: /tokium/i, via: "web" },
];

const nfkc = (s: string | undefined) => (s ?? "").normalize("NFKC");

/**
 * 請求書のサービスのドメイン (2026-12-06。登録のない差出人のお知らせを見分ける)
 * 差出人がこのドメインなら、仕入先に登録していなくてもサービスのお知らせとみなし、このドメインのリンクを開けるようにする。
 * 差出人の名前・本文の言葉 (「Web明細」など) は偽れるので使わない (なりすましのメールが「取得が必要な請求書」に出て、リンクを開けた)
 */
export const BILL_SERVICE_DOMAINS: readonly string[] = ["bill-one.com", "zac.ai", "eco-serv.jp", "makeleaps.com", "misoca.jp", "freee.co.jp", "infomart.co.jp", "moneyforward.com", "orico.co.jp"];

const SECOND_LEVEL = /^(co|ne|or|ac|go|ed|gr|lg|ad)\.jp$|^(com|net|org|co|ac|gov|edu|ne|or)\.[a-z]{2}$/;

/** アドレス・URL・ホスト名の、会社ごとのドメイン (rbnut.eco-serv.jp → eco-serv.jp・www.e.sagawa-exp.co.jp → sagawa-exp.co.jp)。分からなければ undefined */
export function baseDomain(v: string | undefined): string | undefined {
  let h = nfkc(v).trim().toLowerCase();
  if (!h) return undefined;
  if (/^https?:\/\//.test(h)) {
    try {
      h = new URL(h).hostname;
    } catch {
      return undefined;
    }
  } else if (h.includes("@")) h = h.slice(h.lastIndexOf("@") + 1);
  h = h.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!/^[a-z0-9.-]+$/.test(h) || /^[\d.]+$/.test(h)) return undefined;
  const parts = h.split(".").filter(Boolean);
  if (parts.length < 2) return undefined;
  const two = parts.slice(-2).join(".");
  if (SECOND_LEVEL.test(two)) return parts.length >= 3 ? parts.slice(-3).join(".") : undefined;
  return two;
}

/** 人が確かめた・登録した差出人で仕入先を決めた照合 (お知らせの supplierBy) */
const KNOWN_SENDER_BY = new Set(["registration", "email", "bill_sender", "sender", "domain", "manual"]);

/**
 * お知らせの差出人を信じてよいか: supplier = 仕入先に登録したアドレス・人が選んだ差出人 / service = 請求書のサービスのドメイン /
 * unknown = どちらでもない (なりすましのメールかもしれない。リンクを開けない・到着チェックに数えない)
 */
export function noticeSenderTrust(n: { fromAddress?: string; supplierId?: string; supplierBy?: string; spoofed?: string }): "supplier" | "service" | "unknown" {
  if (n.spoofed) return "unknown";
  if (n.supplierId && n.supplierBy && KNOWN_SENDER_BY.has(n.supplierBy)) return "supplier";
  const b = baseDomain(n.fromAddress);
  return b && BILL_SERVICE_DOMAINS.includes(b) ? "service" : "unknown";
}

/**
 * お知らせのリンクを開けるか: 差出人を信じてよく (unknown でない)、リンク先が 差出人と同じドメイン・請求書のサービス・仕入先の「取得するページ」のドメイン のとき。
 * ほかのリンクは文字だけで出す (開くかは人が確かめる)
 */
export function noticeLinkChecks(n: { fromAddress?: string; supplierId?: string; supplierBy?: string; spoofed?: string; links: string[] }, billUrl?: string): { url: string; open: boolean }[] {
  const trusted = noticeSenderTrust(n) !== "unknown";
  const allowed = new Set([baseDomain(n.fromAddress), baseDomain(billUrl), ...BILL_SERVICE_DOMAINS].filter(Boolean) as string[]);
  return n.links.map((url) => {
    let open = false;
    try {
      const u = new URL(url);
      const b = baseDomain(u.hostname);
      open = trusted && (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password && !!b && allowed.has(b);
    } catch {
      open = false;
    }
    return { url, open };
  });
}

/** メールのサービスの名前 (Bill One・ZAC など。分からなければ undefined) */
export function billService(m: Pick<FinanceMailLike, "fromAddress" | "fromName" | "subject" | "text">): (typeof BILL_SERVICES)[number] | undefined {
  const head = nfkc(`${m.fromAddress ?? ""}\n${m.fromName ?? ""}\n${m.subject ?? ""}`);
  const body = nfkc((m.text ?? "").slice(0, 4000));
  return BILL_SERVICES.find((s) => s.re.test(head)) ?? BILL_SERVICES.find((s) => s.re.test(body));
}

/**
 * イオン銀行・イオンカードを名乗るメール (お客様のご連絡 2026-12-22「■3」)。
 * 本物の請求ではなく、差出人の名前だけを使う迷惑メール。請求書の受信箱に入れない
 */
export function isAeonSpamMail(m: { fromName?: string; fromAddress?: string; subject?: string }): boolean {
  const blob = nfkc(`${m.fromName ?? ""}\n${m.fromAddress ?? ""}\n${m.subject ?? ""}`);
  return /イオン銀行|イオンカード|aeon\s*bank|aeonbank/i.test(blob);
}

/** 請求書のメール (bill) か、Web の請求書の発行のお知らせ (bill_notice) か。どちらでもなければ undefined */
export function billMailKind(m: FinanceMailLike, suppliers: (Pick<Supplier, "email"> & Partial<Pick<Supplier, "kind" | "active" | "id" | "payProfile">>)[]): "bill" | "bill_notice" | undefined {
  if (isAeonSpamMail(m)) return undefined;
  const subject = nfkc(m.subject);
  const body = nfkc((m.text ?? "").slice(0, 4000));
  const files = m.fileNames.filter((n) => FILE_RE.test(n));
  const names = nfkc(files.join("\n"));
  const newsletter = NEWSLETTER_RE.test(subject);
  if (files.length) {
    if (BILL_RE.test(names)) return m.bulk && newsletter ? undefined : "bill";
    if (QUOTE_RE.test(names)) return undefined;
    if (BILL_RE.test(subject) && !QUOTE_RE.test(subject)) return m.bulk && newsletter ? undefined : "bill";
    if (QUOTE_RE.test(subject) || m.bulk) return undefined;
    if (BILL_RE.test(body) && !QUOTE_RE.test(body)) return "bill";
    const supplier = supplierBySender(suppliers, m.fromAddress)?.supplier;
    // 登録済みの仕入先からの言葉のない PDF: 協力業者 (見積書も送ってくる) は見積書の確かめ (PDF の文字) に任せる
    if (supplier && supplier.kind !== "partner" && files.some((n) => /\.pdf$/i.test(n)) && !QUOTE_RE.test(body)) return "bill";
    return undefined;
  }
  // 添付のないメール: Web で受け取る請求書の発行のお知らせ
  if (newsletter || (ACCOUNT_SUBJECT_RE.test(subject) && !/請求/.test(subject))) return undefined;
  const words = `${subject}\n${body}`;
  const service = billService(m);
  if (service && /請求/.test(words) && SERVICE_SUBJECT_RE.test(subject) && !QUOTE_RE.test(subject)) return "bill_notice";
  // Web 帳票・楽楽明細の「帳票公開のご案内」「帳票ご確認のお願い」は「請求」と書かないことがある (イケヒコ。2026-12-13 に 3 通が記録されていなかった)。
  // 登録した仕入先の送信元・請求書のサービスのドメインからのときだけ (差出人の名前・本文の言葉は偽れる)
  if (service && /帳票/.test(subject) && SERVICE_SUBJECT_RE.test(subject) && !QUOTE_RE.test(subject) && LINKISH_RE.test(body)) {
    const reg = supplierBySender(suppliers, m.fromAddress);
    const domain = baseDomain(m.fromAddress);
    if ((reg && reg.supplier.kind !== "partner") || (domain && BILL_SERVICE_DOMAINS.includes(domain))) return "bill_notice";
  }
  // 請求書のサービスのドメインからの「お支払い案内書」「ご利用代金明細」など (「請求」と書かない。Orico My BtoB)
  if (service && CHARGE_RE.test(words) && SERVICE_SUBJECT_RE.test(subject) && !QUOTE_RE.test(subject) && LINKISH_RE.test(body)) {
    const domain = baseDomain(m.fromAddress);
    if (domain && BILL_SERVICE_DOMAINS.includes(domain)) return "bill_notice";
  }
  if (NOTICE_SUBJECT_RE.test(subject) && LINKISH_RE.test(body)) return "bill_notice";
  // 「請求書の受け取り方」で登録した Web の請求書の送信元 (NTT の My Page・カード会社の会員サイトなど) からの、利用料金・代金のお知らせ
  if (!QUOTE_RE.test(subject) && CHARGE_RE.test(words) && LINKISH_RE.test(body)) {
    const reg = supplierBySender(suppliers, m.fromAddress);
    if (reg && reg.by !== "email" && reg.supplier.kind !== "partner" && WEB_VIA.has(reg.supplier.payProfile?.via ?? "")) return "bill_notice";
  }
  return undefined;
}

/** PDF の文字に請求書の言葉があるか (件名・ファイル名に言葉のないメールの PDF を確かめる) */
export function hasBillWords(text: string): boolean {
  return /請求書|御請求|ご請求|請求明細|請求金額|今回請求額|請求額/.test(nfkc(text));
}

/** FAX の AI の判定で請求書か (業務関連・書類の種類に「請求」・見積書ではない) */
export function isFaxBill(ai: FaxAiResult | undefined): boolean {
  if (!ai || ai.error || ai.label !== "business") return false;
  const t = nfkc(ai.documentType ?? "");
  return /請求/.test(t) && !/見積/.test(t);
}

/** 本文のリンク (http・https。配信停止・プライバシーなどの案内のリンクは後ろ) を 10 個まで */
export function noticeLinks(text: string | undefined, html: string[] = []): string[] {
  const found = [...html];
  // URL に使える ASCII の文字だけ (URL のすぐ後ろに続く日本語・かっこを含めない)
  for (const m of nfkc(text).matchAll(/https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&*+,;=%]+/g)) found.push(m[0].replace(/[.,;:!?]+$/, ""));
  const ok = [...new Set(found)].filter((u) => {
    try {
      const x = new URL(u);
      return x.protocol === "https:" || x.protocol === "http:";
    } catch {
      return false;
    }
  });
  const minor = (u: string) => /unsubscribe|optout|opt-out|privacy|policy|help|faq|support|配信停止|mailmagazine|\.(png|gif|jpe?g)(\?|$)/i.test(u);
  return [...ok.filter((u) => !minor(u)), ...ok.filter(minor)].slice(0, 10);
}

/**
 * お知らせの帳票の印 (「[帳票No] R01000526_000007076」「帳票ファイル名」「請求書番号: 12345」)。
 * 同じ帳票の「まだダウンロードされていません」の再送のお知らせを 1 件にまとめるのに使う (Web 帳票サービスは数日ごとに同じ知らせを送る)
 */
export function noticeDocKeys(text: string | undefined): string[] {
  const t = nfkc(text).slice(0, 6000);
  const out = new Set<string>();
  for (const m of t.matchAll(/(?:\[?\s*帳票\s*(?:No|番号|ファイル名)\.?\s*\]?|請求書\s*(?:番号|No\.?)|請求番号)\s*[:：]?\s*([A-Za-z0-9][A-Za-z0-9_\-./]{3,80})/gi)) out.add(m[1].replace(/\.pdf$/i, "").toUpperCase());
  return [...out].slice(0, 20);
}

/** お知らせの本文から請求書を発行した会社の名前の手がかり (「○○株式会社 様から請求書が届きました」「請求元: ○○」) */
export function noticeIssuer(subject: string | undefined, text: string | undefined): string | undefined {
  const s = nfkc(`${subject ?? ""}\n${(text ?? "").slice(0, 3000)}`);
  const pats = [/(?:請求元|発行元|差出人|送付元|発行者|請求者)\s*[:：]\s*([^\n]{2,40})/, /([^\s\n「」【】]{2,30}?)\s*(?:様|さま|御中)?\s*(?:から|より)(?:の)?\s*(?:ご)?請求書/, /【([^】]{2,30})】.{0,10}請求/];
  for (const p of pats) {
    const m = p.exec(s);
    const name = m?.[1]?.trim().replace(/[「」『』"]/g, "");
    if (name && !/^(こちら|下記|以下|弊社|当社|システム)/.test(name)) return name.slice(0, 40);
  }
  return undefined;
}
