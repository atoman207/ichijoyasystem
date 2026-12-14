import type { Database, StoreId } from "@/lib/db/types";
import { baseAddress, normSender } from "@/lib/bills/senders";
import { classifyMail, type MailTriage } from "@/lib/inbound/triage";

/**
 * メールを表示する差出人 (お客様のご質問 2026-12-10「■15 メールの取り込み」: 届くメールの大半は迷惑メール・広告。
 * 一覧に登録したアドレスから届くメールだけをシステムで見たい)
 * ------------------------------------------------------------
 * 会社のメールボックス (info@) に届いたメールのうち、システムに表示する (ベル・「届いたメッセージ」) のは「登録した差出人」だけ:
 *   1. お客様 (顧客のメール・先方の担当者のメール)
 *   2. 仕入先・協力業者 (仕入先マスタのメール・「請求書の受け取り方」の送ってくるアドレス)
 *   3. この一覧 (settings の id = "mail_senders") に登録したアドレス・ドメイン (行政・金融機関・取引先・サービスなど。仕入先マスタの会社につなげられる)
 *   4. 社員 (アカウントのメール)
 * 登録のない差出人のメール・自社のドメインを名乗る偽のメールはシステムに残さない (メールボックスにはこれまでどおり残る)。
 * 登録のない差出人のうち一斉送信でないものは、差出人ごとの件数と最後の件名だけを「最近届いた、登録のない差出人」(settings の id =
 * "mail_sender_seen"。30 日・200 件) に数え、本部・管理者がそこから 1 回の操作で登録できる。
 * ホームページのお問い合わせのフォーム (自社のドメインの form@ など・件名「ホームページからお問い合わせ」) は、問合せ登録の確認待ちに取り込む (web-form.ts)。
 * お客様のご要望 2026-12-14「■2」: 登録のない差出人のメールは、業務のメールの可能性・広告・迷惑メールの疑いに分けて (triage.ts) 「メールの確認」の
 * 画面 (/notices/inbound/check) に並べ、本部・管理者が 内容を見る → 表示する / 問い合わせとして登録 / 今後表示しない を 1 回の操作で決める。
 * 「今後表示しない」にした差出人は settings の id = "mail_sender_blocked" (その差出人のメールは「メールの確認」に並べない)。
 * 本文は残さない (メールの番号だけを持ち、内容は押したときにメールボックスから読み取り専用で読む = mail-view.ts)
 * import は型と規則だけの bills/senders.ts・triage.ts (画面・サーバー・テストで共通)
 */

export const MAIL_SENDERS_ID = "mail_senders";
export const MAIL_SENDER_SEEN_ID = "mail_sender_seen";
export const MAIL_SENDER_BLOCKED_ID = "mail_sender_blocked";
/** 登録できる件数 */
export const MAIL_SENDERS_MAX = 500;
/** 残す差出人の数 (分け方ごと。迷惑メールが多い日に、業務のメールの可能性のある差出人が押し出されないように) */
const SEEN_MAX: Record<MailTriage, number> = { check: 200, other: 120, suspect: 80 };
const SEEN_DAYS = 30;
/** 1 人の差出人について覚えておくメールの数 (内容を見る・登録したときに取り込む) */
const SEEN_MAILS = 5;
const BLOCKED_MAX = 2000;

export type MailSenderKind = "supplier" | "public" | "finance" | "business" | "other";
export const MAIL_SENDER_KINDS: MailSenderKind[] = ["supplier", "business", "public", "finance", "other"];
export const MAIL_SENDER_KIND_LABEL: Record<MailSenderKind, string> = {
  supplier: "仕入先・協力業者",
  business: "取引先・サービス",
  public: "行政・公的機関",
  finance: "金融機関",
  other: "その他",
};
export const isMailSenderKind = (v: unknown): v is MailSenderKind => typeof v === "string" && v in MAIL_SENDER_KIND_LABEL;

export interface MailSender {
  /** アドレス (小文字) か「@ドメイン」 */
  address: string;
  /** 表示する名前 (会社名・担当者) */
  name: string;
  kind: MailSenderKind;
  /** 知らせる店舗 (空 = 本部・管理者だけ) */
  storeId?: StoreId;
  /** 仕入先マスタの会社 (あれば仕入先・協力業者のメールとして、発注のトーク・やりとり履歴にも残す) */
  supplierId?: string;
  note?: string;
  addedBy: string;
  addedAt: string;
}

/** 最近届いた、登録のない差出人 (アドレスごと) */
export interface SeenSender {
  address: string;
  name?: string;
  /** 最後のメールの件名 */
  subject?: string;
  firstAt: string;
  lastAt: string;
  count: number;
  /** 見分けた結果と根拠 (src/lib/inbound/triage.ts)。以前の記録にはない = 表示のときに件名から見分ける */
  triage?: MailTriage;
  reasons?: string[];
  /** 最近のメール (新しい順。id = 届いたメッセージの ID と同じ形、key = 同じメールの印)。本文は持たない */
  mails?: SeenMail[];
}

export interface SeenMail {
  id: string;
  at: string;
  subject?: string;
  key?: string;
  files?: number;
}

/** 「今後表示しない」にした差出人 (アドレスか @ドメイン) */
export interface BlockedSender {
  address: string;
  name?: string;
  by: string;
  at: string;
}

const rowValue = (db: Pick<Database, "settings">, id: string): unknown => (db.settings ?? []).find((s) => s.id === id)?.value;

export function mailSenders(db: Pick<Database, "settings">): MailSender[] {
  const v = rowValue(db, MAIL_SENDERS_ID) as { list?: unknown } | undefined;
  return Array.isArray(v?.list) ? (v!.list as MailSender[]).filter((x) => x && typeof x.address === "string") : [];
}

export function seenSenders(db: Pick<Database, "settings">): SeenSender[] {
  const v = rowValue(db, MAIL_SENDER_SEEN_ID) as { list?: unknown } | undefined;
  return Array.isArray(v?.list) ? (v!.list as SeenSender[]).filter((x) => x && typeof x.address === "string") : [];
}

/** 業務のメールの可能性がある、登録のない差出人 (ベル・「メールの確認」。days 日以内) */
export function mailsToCheck(db: Pick<Database, "settings">, days = 7, now = Date.now()): SeenSender[] {
  const since = new Date(now - days * 86_400_000).toISOString();
  return seenSenders(db).filter((x) => x.triage === "check" && x.lastAt >= since);
}

export function blockedSenders(db: Pick<Database, "settings">): BlockedSender[] {
  const v = rowValue(db, MAIL_SENDER_BLOCKED_ID) as { list?: unknown } | undefined;
  return Array.isArray(v?.list) ? (v!.list as BlockedSender[]).filter((x) => x && typeof x.address === "string") : [];
}

/** 「今後表示しない」の一覧を書く (mutate の中で。新しいものから BLOCKED_MAX 件) */
export function writeBlockedSenders(db: Database, list: BlockedSender[], by: string): void {
  const now = new Date().toISOString();
  let row = db.settings.find((s) => s.id === MAIL_SENDER_BLOCKED_ID);
  if (!row) {
    row = { id: MAIL_SENDER_BLOCKED_ID, value: { list: [] }, updatedBy: by, updatedAt: now };
    db.settings.push(row);
  }
  row.value = { list: list.slice(-BLOCKED_MAX) };
  row.updatedAt = now;
  row.updatedBy = by;
}

/** 登録のない差出人の見分け (以前の記録は件名・名前・アドレスから) */
export function triageOfSeen(db: Parameters<typeof classifyMail>[0], x: SeenSender): { triage: MailTriage; reasons: string[] } {
  if (x.triage) return { triage: x.triage, reasons: x.reasons ?? [] };
  const r = classifyMail(db, { fromAddress: x.address, fromName: x.name, subject: x.subject });
  return { triage: r.triage, reasons: r.reasons };
}

const domainOf = (a: string) => a.slice(a.lastIndexOf("@") + 1);

/**
 * 届いたアドレスに当たる登録: アドレスの完全一致 → 「+」のサブアドレスだけが違う (Park Direct の +thread… など) → 「@ドメイン」の登録
 */
export function mailSenderOf<T extends Pick<MailSender, "address">>(list: readonly T[], fromAddress: string | undefined): T | undefined {
  const addr = normSender(fromAddress);
  if (!addr || addr.startsWith("@")) return undefined;
  const exact = list.find((s) => normSender(s.address) === addr);
  if (exact) return exact;
  const base = baseAddress(addr);
  const byBase = list.find((s) => {
    const x = normSender(s.address);
    return Boolean(x) && !x!.startsWith("@") && baseAddress(x!) === base;
  });
  if (byBase) return byBase;
  return list.find((s) => normSender(s.address) === `@${domainOf(addr)}`);
}

/** 自社のドメイン (メールボックス・送信元のアドレスのドメイン) か */
export function isOwnDomain(fromAddress: string | undefined, ownDomains: readonly string[]): boolean {
  const addr = normSender(fromAddress);
  if (!addr || addr.startsWith("@")) return false;
  const d = domainOf(addr);
  return ownDomains.some((o) => o.toLowerCase() === d);
}

/** 自社のドメインの一覧 (アドレスから) */
export function ownDomainsOf(addresses: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  for (const a of addresses) {
    const m = (a ?? "").match(/<([^>]+)>/);
    const n = normSender(m ? m[1] : a);
    if (n && !n.startsWith("@") && !out.includes(domainOf(n))) out.push(domainOf(n));
  }
  return out;
}

/**
 * ホームページのお問い合わせのフォームのメールか: 自社のドメインから・送信元の確認で偽物とされていない・
 * 差出人が form@ (フォームの送信用のアドレス) か、件名に「ホームページ」と「お問い合わせ」がある
 * (2026-12-10 時点の一畳屋様のホームページ: 差出人 form@ichijoya.co.jp・件名「【一畳屋】ホームページからお問い合わせ」。
 * 同じサーバーから届くため送信元の確認の結果は付かない。外から自社のドメインを名乗る偽のメールは SPF が通らず fail になる)
 */
export function isWebFormMail(m: { fromAddress?: string; subject?: string }, ownDomains: readonly string[], auth: "pass" | "fail" | "none" | undefined): boolean {
  if (auth === "fail" || !isOwnDomain(m.fromAddress, ownDomains)) return false;
  const local = (normSender(m.fromAddress) ?? "").split("@")[0];
  const subject = (m.subject ?? "").normalize("NFKC");
  return /^(form|forms|webform|contact)$/.test(local) || (/ホームページ|HP|Web|ウェブ/i.test(subject) && /問い?合わせ|問合せ/.test(subject));
}

/**
 * 貼り付けた一覧を読む (1 行 1 件。「会社名 担当 <info@example.co.jp>」「会社名　info@example.co.jp」「info@example.co.jp」「@example.co.jp」)。
 * 名前は行からアドレスを除いた文字 (アドレスの「@」の前と同じ言葉・< > は外す)。名前がなければアドレス
 */
export function parseSenderPaste(text: string | undefined): { rows: { address: string; name: string }[]; bad: string[] } {
  const rows: { address: string; name: string }[] = [];
  const bad: string[] = [];
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.normalize("NFKC").trim();
    if (!line) continue;
    // アドレスの文字は半角だけ (「熊本市工事等競争入札参加koujikeiyaku@…」のように前の文字とつながって書かれていても、半角の部分だけを読む)
    const found = line.match(/<\s*([A-Za-z0-9._%+\-!#$&'*/=?^`{|}~]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\s*>/) ?? line.match(/([A-Za-z0-9._%+\-!#$&'*/=?^`{|}~]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/) ?? line.match(/(?:^|[^A-Za-z0-9._%+\-])(@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/);
    const address = normSender(found?.[1]);
    if (!address) {
      bad.push(raw.trim().slice(0, 80));
      continue;
    }
    const local = address.startsWith("@") ? "" : address.split("@")[0];
    let name = line
      .replace(found![1], " ")
      .replace(/[<>"'「」]/g, " ")
      .split(/\s+/)
      .filter((w) => w && w.toLowerCase() !== local && normSender(w) !== address && !/^[,、;:：]$/.test(w))
      .join(" ")
      .replace(/^[\s,、;:：]+|[\s,、;:：]+$/g, "")
      .trim();
    if (!name) name = address;
    const i = rows.findIndex((r) => r.address === address);
    if (i >= 0) rows[i] = { address, name: rows[i].name.length >= name.length ? rows[i].name : name };
    else rows.push({ address, name: name.slice(0, 80) });
  }
  return { rows, bad };
}

/** 登録を書く (mutate の中で。なければ行を作る) */
export function writeMailSenders(db: Database, list: MailSender[], by: string): void {
  const now = new Date().toISOString();
  let row = db.settings.find((s) => s.id === MAIL_SENDERS_ID);
  if (!row) {
    row = { id: MAIL_SENDERS_ID, value: { list: [] }, updatedBy: by, updatedAt: now };
    db.settings.push(row);
  }
  row.value = { list: list.slice(0, MAIL_SENDERS_MAX) };
  row.updatedAt = now;
  row.updatedBy = by;
}

/** 登録した差出人を「最近届いた、登録のない差出人」から外す (mutate の中で) */
export function dropSeenSenders(db: Database, addresses: readonly string[]): void {
  const row = db.settings.find((s) => s.id === MAIL_SENDER_SEEN_ID);
  if (!row) return;
  const list = seenSenders(db);
  const keep = list.filter((x) => !mailSenderOf(addresses.map((address) => ({ address })), x.address));
  if (keep.length !== list.length) {
    row.value = { list: keep };
    row.updatedAt = new Date().toISOString();
  }
}

/**
 * 登録のない差出人のメールを数える (mutate の中で。本文は残さない)。「今後表示しない」の差出人は数えない。
 * mail = そのメール (同じメールをフォルダのあいだで移したときは 1 通として数える)。戻り値 = 数えたか
 */
export function noteSeenSender(
  db: Database,
  s: { address: string; name?: string; subject?: string; at: string; mail?: SeenMail; triage?: MailTriage; reasons?: string[] },
  now = Date.now(),
): boolean {
  const addr = normSender(s.address);
  if (!addr || addr.startsWith("@")) return false;
  if (mailSenderOf(blockedSenders(db), addr)) return false;
  let row = db.settings.find((x) => x.id === MAIL_SENDER_SEEN_ID);
  if (!row) {
    row = { id: MAIL_SENDER_SEEN_ID, value: { list: [] }, updatedBy: "system", updatedAt: new Date(now).toISOString() };
    db.settings.push(row);
  }
  const since = new Date(now - SEEN_DAYS * 86_400_000).toISOString();
  const list = seenSenders(db).filter((x) => x.lastAt >= since);
  const cur = list.find((x) => x.address === addr);
  const name = (s.name ?? "").trim().slice(0, 80) || undefined;
  const subject = (s.subject ?? "").trim().slice(0, 120) || undefined;
  const mail = s.mail ? { ...s.mail, subject: s.mail.subject?.trim().slice(0, 120) || undefined } : undefined;
  if (cur) {
    const i = mail?.key ? (cur.mails ?? []).findIndex((m) => m.key === mail.key) : -1;
    if (i >= 0) {
      // 同じメール (メールソフトでフォルダに分けた): 件数は増やさず、いまの場所 (番号) に直す
      cur.mails![i] = { ...cur.mails![i], ...mail! };
    } else {
      cur.count += 1;
      if (mail) cur.mails = [mail, ...(cur.mails ?? [])].sort((a, b) => b.at.localeCompare(a.at)).slice(0, SEEN_MAILS);
    }
    if (s.at >= cur.lastAt) {
      cur.lastAt = s.at;
      cur.subject = subject ?? cur.subject;
      cur.name = name ?? cur.name;
    }
    if (s.at < cur.firstAt) cur.firstAt = s.at;
    // 見分けた結果は、業務のメールの可能性が 1 通でもあればそのまま (広告を 1 通送っただけで下げない)
    if (s.triage && (cur.triage !== "check" || s.triage === "check")) {
      cur.triage = s.triage;
      cur.reasons = s.reasons;
    }
  } else list.push({ address: addr, name, subject, firstAt: s.at, lastAt: s.at, count: 1, ...(s.triage ? { triage: s.triage, reasons: s.reasons } : {}), ...(mail ? { mails: [mail] } : {}) });
  list.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  const kept: Record<MailTriage, number> = { check: 0, other: 0, suspect: 0 };
  row.value = { list: list.filter((x) => kept[x.triage ?? "other"]++ < SEEN_MAX[x.triage ?? "other"]) };
  row.updatedAt = new Date(now).toISOString();
  row.updatedBy = "system";
  return true;
}
