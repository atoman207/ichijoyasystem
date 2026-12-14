import type { Database } from "@/lib/db/types";
import { personsOf } from "@/lib/customer-contacts";
import { normSender } from "@/lib/bills/senders";
import type { SenderAuth } from "@/lib/inbound/mail-auth";

/**
 * 登録のない差出人のメールの見分け (お客様のご要望 2026-12-14「■2」: 登録していないアドレスからも業務に必要なメールが届く一方、
 * 大半は迷惑メール。効率よく管理・振り分けできる仕組み)
 * ------------------------------------------------------------
 * 会社のメール (info@) に届く、登録のない差出人のメールを 3 つに分ける (AI に渡さず、言葉と差出人の規則だけで決める = メールの内容を外に出さない):
 *   check   = 業務のメールの可能性 (「メールの確認」の一番上・ベルで本部・管理者に知らせる)
 *   other   = 広告・お知らせ・メールマガジンなど
 *   suspect = なりすまし・迷惑メールの疑い (送信元の確認に失敗・見えない文字の入った差出人・社員の名前を名乗る・海外のドメインなど)
 * 根拠 (reasons) は画面に出す。決めるのは人 (表示する / 問い合わせとして登録 / 今後表示しない)
 */

export type MailTriage = "check" | "other" | "suspect";
export const MAIL_TRIAGES: MailTriage[] = ["check", "other", "suspect"];
export const MAIL_TRIAGE_LABEL: Record<MailTriage, string> = {
  check: "業務のメールの可能性",
  other: "広告・お知らせなど",
  suspect: "迷惑メール・なりすましの疑い",
};

export interface TriageInput {
  fromAddress?: string;
  fromName?: string;
  subject?: string;
  text?: string;
  /** 添付ファイルの名前 */
  fileNames?: readonly string[];
  bulk?: boolean;
  auth?: SenderAuth;
  dmarcFail?: boolean;
  /** メールソフトで分けたフォルダの名前 (受信箱・迷惑メールのフォルダは空) */
  folder?: string;
}

export interface TriageResult {
  triage: MailTriage;
  reasons: string[];
  /** 差出人そのものに根拠がある (前にメールを送った相手・登録済みの会社のドメイン・行政や学校のドメイン) */
  strong: boolean;
}

/** だれでも使えるメールのサービス (ドメインが同じでも同じ会社ではない) */
const FREE_MAIL = /^(gmail\.com|googlemail\.com|yahoo\.(co\.jp|com|ne\.jp)|ymail\.ne\.jp|outlook\.(com|jp)|hotmail\.(com|co\.jp)|live\.(jp|com)|msn\.com|icloud\.com|me\.com|mac\.com|aol\.(com|jp)|docomo\.ne\.jp|ezweb\.ne\.jp|au\.com|softbank\.ne\.jp|i\.softbank\.jp|ymobile\.ne\.jp|rakuten\.jp|nifty\.com|biglobe\.ne\.jp|ocn\.ne\.jp|so-net\.ne\.jp|plala\.or\.jp|dion\.ne\.jp|infoseek\.jp|excite\.co\.jp|163\.com|qq\.com|zohomail\.com|proton(mail)?\.(com|me))$/;
/** 迷惑メールの差出人に使われることの多い、海外・使い捨てのドメイン */
const ODD_TLD = /\.(cn|ru|top|xyz|click|shop|asia|icu|buzz|online|site|store|club|vip|live|rest|cfd|sbs|bond|cyou|monster|quest|one|cz|in|br|vn|pw|tk|ml|ga|cf|gq|ws|cc|su|ir|ng|ua|ro|pl)$/;
/** 見えない文字・文字の向きを変える文字 (迷惑メールがフィルターを避けるために入れる) */
const HIDDEN = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁯︀﻿]/;
const PUBLIC_DOMAIN = /\.(lg|go|ed|ac)\.jp$/;

/** 一畳屋の仕事の言葉 */
const WORK = /畳|たたみ|襖|ふすま|障子|網戸|張り?替え?|表替え|裏返し|カーテン|クロス|内装|リフォーム|お?見積|御見積|請求書|注文書|発注|納品|納期|工事|施工|現場|図面|採寸|下見|入札|指名|契約書|工程|お?問い?合わせ|お?問合せ|お?打ち?合わ?せ|日程|お伺い|訪問|様邸|周知依頼|ご依頼|依頼について|内容確認|求人|応募|取材/;
const OWN_NAME = /一畳屋|ichijoya/i;
const LOCAL = /熊本|合志|玉名|菊池|菊陽|大津町|荒尾|山鹿|宇城|宇土|八代|阿蘇|益城|植木/;
/** 広告・メールマガジン・カードや宅配を名乗る迷惑メールの言葉 */
const ADS = /セミナー|ウェビナー|メルマガ|ニュース|通信\s*vol|号外|第\s*\d+\s*[号回]|キャンペーン|クーポン|セール|無料|限定|特典|プレゼント|当選|抽選|集客|SEO|コスト削減|売上アップ|ポイント|送料無料|資料ダウンロード|ダウンロード|レポート|coupon|sale|% ?off|newsletter/i;
const PHISH = /アカウント|ログイン|サインイン|パスワード|本人確認|二要素|認証|有効期限|失効|利用停止|利用制限|凍結|未払い|お支払い方法|再配達|配送トラブル|お届け先|マイナ(ンバー|保険)|扶養者|還付|払い戻|補償金|カード(の)?(ご?利用|情報|の情報)|ご請求金額|Apple ?(ID|Care)|iCloud|Amazon\.co\.jpでのご注文|スーパーコピー|N級品|代金引換|コピー品/i;

const clean = (s: string | undefined) => (s ?? "").normalize("NFKC").replace(new RegExp(HIDDEN.source, "g"), "").replace(/\s+/g, " ").trim();
export const senderDomain = (address: string | undefined): string => {
  const a = normSender(address) ?? "";
  return a.slice(a.lastIndexOf("@") + 1);
};
/** 組織のドメイン (サブドメインを外す。例: mail.example.co.jp → example.co.jp) */
function orgDomain(d: string): string {
  const p = d.split(".");
  const n = /^(co|or|ne|ac|ed|go|lg|gr|ad)$/.test(p[p.length - 2] ?? "") && p[p.length - 1] === "jp" ? 3 : 2;
  return p.slice(-n).join(".");
}

type TriageDb = Pick<Database, "customers" | "suppliers" | "users" | "settings" | "deliveries">;

let orgCache: { ref: unknown; size: number; at: number; set: Set<string> } | undefined;
/** お客様・先方の担当者のメールの会社のドメイン (お客様は 2 万件あるため 1 分だけ使い回す) */
function customerOrgs(db: TriageDb): Set<string> {
  const now = Date.now();
  if (orgCache && orgCache.ref === db.customers && orgCache.size === db.customers.length && now - orgCache.at < 60_000) return orgCache.set;
  const set = new Set<string>();
  const add = (a: string | undefined) => {
    if (!a || !a.includes("@")) return;
    const d = senderDomain(a);
    if (d && !FREE_MAIL.test(d)) set.add(orgDomain(d));
  };
  for (const c of db.customers) {
    add(c.email);
    if (c.contacts?.length) for (const p of personsOf(c)) add(p.email);
  }
  orgCache = { ref: db.customers, size: db.customers.length, at: now, set };
  return set;
}

/** 差出人と、お客様・仕入先・登録した差出人・前にメールを送った相手とのつながり */
function knownSender(db: TriageDb, address: string): string | undefined {
  if (db.deliveries.some((d) => d.channel === "email" && d.status === "sent" && d.purpose !== "notify" && (d.recipient ?? "").trim().toLowerCase() === address)) return "このシステムから前にメールを送った相手";
  const dom = senderDomain(address);
  if (!dom || FREE_MAIL.test(dom)) return undefined;
  const org = orgDomain(dom);
  const same = (a: string | undefined) => {
    const d = senderDomain(a);
    return Boolean(d) && !FREE_MAIL.test(d) && orgDomain(d) === org;
  };
  const sup = db.suppliers.find((s) => s.active !== false && [s.email, ...(s.payProfile?.billSenders ?? [])].some(same));
  if (sup) return `仕入先「${sup.name}」と同じ会社のアドレス`;
  if (customerOrgs(db).has(org)) return "登録済みのお客様と同じ会社のアドレス";
  const list = (db.settings.find((s) => s.id === "mail_senders")?.value as { list?: { address?: string; name?: string }[] } | undefined)?.list ?? [];
  const ent = list.find((x) => same(x.address));
  if (ent) return `登録した差出人「${ent.name ?? ent.address}」と同じ会社のアドレス`;
  return undefined;
}

/** 社員の名前を名乗っているか (社員のアドレスは記録の前に社員として扱うので、ここに来るのは登録のないアドレスだけ) */
function claimsStaff(db: TriageDb, name: string): boolean {
  const n = name.replace(/\s/g, "");
  return n.length >= 3 && db.users.some((u) => u.active && u.name.replace(/\s/g, "").length >= 3 && n.includes(u.name.replace(/\s/g, "")));
}

export function classifyMail(db: TriageDb, m: TriageInput): TriageResult {
  const address = (m.fromAddress ?? "").trim().toLowerCase();
  const dom = senderDomain(address);
  const name = clean(m.fromName);
  const subject = clean(m.subject);
  const head = clean((m.text ?? "").slice(0, 1500));
  const files = (m.fileNames ?? []).map(clean).join(" ");
  const bad: string[] = [];
  if (HIDDEN.test(`${m.fromName ?? ""}${m.subject ?? ""}`)) bad.push("差出人・件名に見えない文字が入っている");
  if (m.dmarcFail) bad.push("送信元の確認に失敗 (なりすましの可能性)");
  if (name && claimsStaff(db, name)) bad.push("社員の名前を名乗る、登録のないアドレス");
  if (ODD_TLD.test(dom)) bad.push("迷惑メールに多い海外などのドメイン");
  const known = address ? knownSender(db, address) : undefined;
  const pub = PUBLIC_DOMAIN.test(dom);
  const strong = Boolean(known) || pub;
  if (bad.length && !(known && bad.length === 1 && !m.dmarcFail)) return { triage: "suspect", reasons: bad, strong: false };
  const reasons: string[] = [];
  let score = 0;
  if (known) {
    score += 3;
    reasons.push(known);
  }
  if (pub) {
    score += 3;
    reasons.push("行政・学校などのアドレス");
  }
  const word = subject.match(WORK)?.[0];
  if (word) {
    score += 2;
    reasons.push(`件名に「${word}」`);
  } else {
    const w = `${head} ${files}`.match(WORK)?.[0];
    if (w) {
      score += 1;
      reasons.push(`本文・添付に「${w}」`);
    }
  }
  if (OWN_NAME.test(subject)) {
    score += 2;
    reasons.push("件名に一畳屋のお名前");
  } else if (/一畳屋\s*(様|御中|さま|さん|の皆|ご担当)/.test(head)) {
    score += 1;
    reasons.push("本文の宛名が一畳屋");
  }
  if (LOCAL.test(`${name} ${subject}`) || /kumamoto/.test(dom)) {
    score += 1;
    reasons.push("熊本の差出人・件名");
  } else if (LOCAL.test(head)) score += 0.5;
  if (/\.or\.jp$/.test(dom)) score += 1;
  if (files && /\.(pdf|xlsx?|docx?|dwg|jww|jpe?g|png)\b/i.test(files)) score += 0.5;
  if (m.folder) {
    score += 2;
    reasons.push(`メールソフトのフォルダ「${m.folder}」に分けたメール`);
  }
  if (ADS.test(subject) && !/周知依頼|入札|指名/.test(subject)) score -= 2;
  if (PHISH.test(`${name} ${subject}`)) score -= 3;
  if (m.bulk) score -= 2;
  if (m.auth === "fail") score -= 1;
  if (score >= 2) return { triage: "check", reasons, strong };
  if (m.auth === "fail" && PHISH.test(`${name} ${subject}`)) return { triage: "suspect", reasons: ["送信元を確認できない、カード・アカウントなどを名乗るメール"], strong: false };
  return { triage: "other", reasons: PHISH.test(subject) ? ["アカウント・カード・認証などのお知らせ"] : ADS.test(subject) || m.bulk ? ["広告・メールマガジンの言葉"] : [], strong };
}
