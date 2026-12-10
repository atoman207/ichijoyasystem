import type { Database, StoreId } from "@/lib/db/types";
import { baseAddress, normSender } from "@/lib/bills/senders";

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
 * import は型と bills/senders.ts (import なし) だけ (画面・サーバー・テストで共通)
 */

export const MAIL_SENDERS_ID = "mail_senders";
export const MAIL_SENDER_SEEN_ID = "mail_sender_seen";
/** 登録できる件数 */
export const MAIL_SENDERS_MAX = 500;
const SEEN_MAX = 200;
const SEEN_DAYS = 30;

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

/** 登録のない差出人のメールを数える (mutate の中で。本文は残さない) */
export function noteSeenSender(db: Database, s: { address: string; name?: string; subject?: string; at: string }, now = Date.now()): void {
  const addr = normSender(s.address);
  if (!addr || addr.startsWith("@")) return;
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
  if (cur) {
    cur.count += 1;
    if (s.at >= cur.lastAt) {
      cur.lastAt = s.at;
      cur.subject = subject ?? cur.subject;
      cur.name = name ?? cur.name;
    }
    if (s.at < cur.firstAt) cur.firstAt = s.at;
  } else list.push({ address: addr, name, subject, firstAt: s.at, lastAt: s.at, count: 1 });
  list.sort((a, b) => b.lastAt.localeCompare(a.lastAt));
  row.value = { list: list.slice(0, SEEN_MAX) };
  row.updatedAt = new Date(now).toISOString();
  row.updatedBy = "system";
}
