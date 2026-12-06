/**
 * 請求書・領収書を送ってくるメールアドレス (仕入先の payProfile.billSenders。お客様のご連絡 2026-12-05「メール・WEB 経由で請求書を受け取っている取引先」)
 * ------------------------------------------------------------
 * - 1 行 1 件のアドレス (bill@example.co.jp) か、ドメイン (@example.co.jp)。仕入先の「メール」とは別に、請求書だけを送ってくる
 *   アドレス (Bill One・ZAC・Park Direct などのサービスのアドレスを含む) を登録する
 * - 届いたメールの仕入先: 仕入先のメール (完全一致) → 登録したアドレス (完全一致) → 「+」のサブアドレスだけが違うアドレス (baseAddress) → 登録したドメイン。
 *   2 社以上に当たるとき (請求書のサービスの共通のアドレスなど) は決めない (本文の会社名などで決める)
 * import なし (画面・サーバー・テストで共通)
 */

export interface SenderSupplier {
  id?: string;
  email?: string;
  active?: boolean;
  payProfile?: { billSenders?: string[] };
}

const ADDRESS_RE = /^[^\s@,;<>()]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const DOMAIN_RE = /^@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** 1 件を正しい形にそろえる (小文字・空白なし・「＠」も)。アドレスでもドメインでもなければ undefined */
export function normSender(v: string | undefined): string | undefined {
  const s = (v ?? "").normalize("NFKC").trim().toLowerCase().replace(/^mailto:/, "").replace(/^<|>$/g, "");
  if (!s) return undefined;
  if (ADDRESS_RE.test(s) || DOMAIN_RE.test(s)) return s;
  // 「example.co.jp」だけ = ドメイン
  if (DOMAIN_RE.test(`@${s}`)) return `@${s}`;
  return undefined;
}

/** 画面の欄の文字 (改行・カンマ・空白の区切り) を読む。読めない値は bad に (20 件まで) */
export function parseSenders(text: string | undefined): { senders: string[]; bad: string[] } {
  const senders: string[] = [];
  const bad: string[] = [];
  for (const raw of (text ?? "").split(/[\r\n,，、;；\s]+/)) {
    if (!raw.trim()) continue;
    const s = normSender(raw);
    if (!s) bad.push(raw.trim());
    else if (!senders.includes(s)) senders.push(s);
  }
  return { senders: senders.slice(0, 20), bad: senders.length > 20 ? [...bad, "21 件目から (20 件まで)"] : bad };
}

const domainOfAddr = (a: string) => a.split("@")[1] ?? "";

/**
 * アドレスの「+」から後ろ (サブアドレス) を外した形 (kosugi-f+thread10354595@park-direct.jp → kosugi-f@park-direct.jp)。
 * Park Direct などはやりとりごとに「+thread…」の番号が変わるため、登録したアドレスと「+」の前とドメインが同じなら同じ送信元とみなす。
 * ドメインだけ (@park-direct.jp) には広げない (ほかの貸主も同じサービスのドメインで送ってくる)
 */
export function baseAddress(a: string): string {
  const at = a.lastIndexOf("@");
  if (at <= 0) return a;
  const local = a.slice(0, at);
  const plus = local.indexOf("+");
  return plus > 0 ? `${local.slice(0, plus)}${a.slice(at)}` : a;
}

/** 届いたメールの差出人のアドレスから仕入先 (1 社に決まるときだけ) と、決めた理由 */
export function supplierBySender<T extends SenderSupplier>(suppliers: T[], fromAddress: string | undefined): { supplier: T; by: "email" | "sender" | "sender_domain" } | undefined {
  const addr = normSender(fromAddress);
  if (!addr || addr.startsWith("@")) return undefined;
  const list = suppliers.filter((s) => s.active !== false);
  const one = <X,>(xs: X[]) => (xs.length === 1 ? xs[0] : undefined);
  const byMail = one(list.filter((s) => normSender(s.email) === addr));
  if (byMail) return { supplier: byMail, by: "email" };
  const senders = (s: T) => (s.payProfile?.billSenders ?? []).map(normSender).filter(Boolean) as string[];
  const byAddr = list.filter((s) => senders(s).includes(addr));
  if (byAddr.length === 1) return { supplier: byAddr[0], by: "sender" };
  if (byAddr.length > 1) return undefined;
  // 「+」のサブアドレスだけが違う (登録したアドレスか届いたアドレスのどちらかに「+」がある)
  const base = baseAddress(addr);
  const byBase = list.filter((s) => senders(s).some((x) => !x.startsWith("@") && (x !== baseAddress(x) || addr !== base) && baseAddress(x) === base));
  if (byBase.length === 1) return { supplier: byBase[0], by: "sender" };
  if (byBase.length > 1) return undefined;
  const dom = `@${domainOfAddr(addr)}`;
  const byDom = one(list.filter((s) => senders(s).includes(dom)));
  return byDom ? { supplier: byDom, by: "sender_domain" } : undefined;
}

/** URL を確かめる (http・https だけ。それ以外は undefined) */
export function cleanBillUrl(v: string | undefined): string | undefined {
  const s = (v ?? "").normalize("NFKC").trim();
  if (!s) return undefined;
  try {
    const u = new URL(s);
    return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password ? u.toString().slice(0, 300) : undefined;
  } catch {
    return undefined;
  }
}
