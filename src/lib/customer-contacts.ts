import type { Customer, CustomerContact } from "@/lib/db/types";

/**
 * 顧客の電話番号 (主の電話 + 本人以外の連絡先) と、法人・施設の先方の担当者
 * ------------------------------------------------------------
 * 1 人のお客様に、本人・夫・姉・祖母・勤務先などの電話番号を続柄つきで複数登録できる (Customer.contacts)。
 * 電話番号での照合 (AI 電話受付・Web フォーム・LINE・重複の確認・顧客の検索・書類取込) は、すべてここの関数を使う
 */

export const CONTACT_RELATIONS = ["本人 (携帯)", "本人 (自宅)", "夫", "妻", "息子", "娘", "父", "母", "兄", "姉", "弟", "妹", "祖父", "祖母", "親族", "勤務先", "管理会社", "その他"] as const;

/** 数字だけ (全角も半角にする) */
export const phoneDigits = (v?: string) => (v ?? "").normalize("NFKC").replace(/[^0-9]/g, "");

/** 電話番号を持つお客様 (備考は任意: 備考に書いた電話番号も照合・検索に使う) */
type PhoneSource = Pick<Customer, "phone" | "contacts"> & { notes?: string };

/**
 * 備考に書かれた電話番号 (お客様のご要望 2026-11-29「■1」: コンパスから移行した顧客の携帯電話は備考の「【販売管理ソフト】携帯: 080-…」)。
 * 0 から始まる 10〜11 桁の番号 (区切りは - ー ( ) 空白)。「FAX」と書いた区切り (/・、・改行) の番号は電話ではないので除く。表示どおりの文字で返す
 */
export function notesPhones(notes: string | undefined): string[] {
  const out: string[] = [];
  for (const seg of (notes ?? "").normalize("NFKC").split(/[\n/、,]+/)) {
    if (/fax|ファックス|ファクス/i.test(seg)) continue;
    for (const m of seg.matchAll(/(?:^|[^0-9])(0[0-9()\-ー‐ ]{8,16}[0-9])/g)) {
      const d = phoneDigits(m[1]);
      if ((d.length === 10 || d.length === 11) && d.startsWith("0") && !out.some((x) => phoneDigits(x) === d)) out.push(m[1].trim());
    }
  }
  return out;
}

/** 主の電話番号・連絡先の電話番号・備考の電話番号 (数字だけ・重複なし・9 桁未満は除く) */
export function customerPhoneDigits(c: PhoneSource): string[] {
  const out = new Set<string>();
  for (const p of [c.phone, ...(c.contacts ?? []).map((x) => x.phone), ...notesPhones(c.notes)]) {
    const d = phoneDigits(p);
    if (d.length >= 9) out.add(d);
  }
  return [...out];
}

/** 電話番号 (数字だけ・9 桁以上) がこのお客様のどれかの番号 (備考の番号を含む) と一致する */
export function customerHasPhone(c: PhoneSource, digits: string): boolean {
  if (digits.length < 9) return false;
  return customerPhoneDigits(c).includes(digits);
}

/** 電話番号の一部 (3 桁以上) を含む (一覧の検索用。備考の番号を含む) */
export function customerPhoneIncludes(c: PhoneSource, part: string): boolean {
  if (part.length < 3) return false;
  return [c.phone, ...(c.contacts ?? []).map((x) => x.phone), ...notesPhones(c.notes)].some((p) => phoneDigits(p).includes(part));
}

/** 一致した番号が誰のものか (例: 「夫 (山田 太郎)」)。主の番号なら undefined */
export function contactOfPhone(c: Pick<Customer, "phone" | "contacts">, digits: string): CustomerContact | undefined {
  if (phoneDigits(c.phone) === digits) return undefined;
  return (c.contacts ?? []).find((x) => phoneDigits(x.phone) === digits);
}

export function contactLabel(x: CustomerContact): string {
  if (x.person) return `担当者 (${[x.name ?? PERSON_NO_NAME, x.title].filter(Boolean).join(" ")})${x.inactive ? " [使わない]" : ""}`;
  return [x.relation, x.name ? `(${x.name})` : ""].filter(Boolean).join(" ");
}

/** 表示・検索・変更履歴用の 1 行 (例: 「夫 (山田 太郎) 090-1234-5678 平日は夕方以降」) */
export function contactLine(x: CustomerContact): string {
  return [contactLabel(x), x.phone, x.email, x.note].filter(Boolean).join(" ");
}

/** 検索・AI に渡す文字 (主の電話 + 連絡先 + 備考の電話番号) */
export function customerPhonesText(c: PhoneSource): string {
  const notes = notesPhones(c.notes).filter((p) => ![c.phone, ...(c.contacts ?? []).map((x) => x.phone)].some((x) => phoneDigits(x) === phoneDigits(p)));
  return [c.phone, ...(c.contacts ?? []).map(contactLine), ...notes.map((p) => `備考 ${p}`)].filter(Boolean).join(" / ");
}

/* ---------------- 法人・施設の先方の担当者 (お客様のご要望 2026-12-03) ---------------- */

/** 名前の分からない担当者 (コンパスから移行した携帯電話など) の表示 */
export const PERSON_NO_NAME = "お名前未登録";
export const PERSON_RELATION = "担当者";
export const MAX_PERSONS = 50;

/** 先方の担当者 (使わない人を含む。使う人が先) */
export function personsOf(c: Pick<Customer, "contacts"> | undefined): CustomerContact[] {
  const list = (c?.contacts ?? []).filter((x) => x.person);
  return [...list.filter((x) => !x.inactive), ...list.filter((x) => x.inactive)];
}
/** 案件で選べる担当者 */
export const activePersons = (c: Pick<Customer, "contacts"> | undefined): CustomerContact[] => personsOf(c).filter((x) => !x.inactive);
/** 担当者でない連絡先 (ほかの電話番号) */
export const otherPhonesOf = (c: Pick<Customer, "contacts"> | undefined): CustomerContact[] => (c?.contacts ?? []).filter((x) => !x.person);

/** 担当者の名前 (例: 「前田 様 (工事部)」)。名前がなければ「お名前未登録」 */
export function personName(x: Pick<CustomerContact, "name" | "title">): string {
  return `${x.name ? `${x.name.replace(/様$/, "")} 様` : PERSON_NO_NAME}${x.title ? ` (${x.title})` : ""}`;
}
/** 選ぶ欄の 1 行 (名前・部署役職・携帯・メール) */
export function personOption(x: CustomerContact): string {
  return [x.name ? `${x.name}${x.title ? ` (${x.title})` : ""}` : `${PERSON_NO_NAME}${x.title ? ` (${x.title})` : ""}`, x.phone || x.email].filter(Boolean).join(" · ");
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export interface PersonInput {
  id?: string;
  name?: unknown;
  kana?: unknown;
  title?: unknown;
  phone?: unknown;
  email?: unknown;
  note?: unknown;
  inactive?: unknown;
}

/** 入力から担当者を作る。名前・携帯・メールのどれもなければ undefined。形の違う電話・メールは理由を返す */
export function personFrom(o: PersonInput, newId: () => string): { person?: CustomerContact; error?: string } {
  const text = (v: unknown, max: number) => String(v ?? "").normalize("NFKC").trim().slice(0, max);
  const name = text(o.name, 60).replace(/[\s　]*(様|さま|さん)$/, "");
  const phone = text(o.phone, 40);
  const email = text(o.email, 120).replace(/\s+/g, "");
  if (!name && !phone && !email) return {};
  if (phone && phoneDigits(phone).length < 9) return { error: `担当者${name ? ` ${name} 様` : ""}の携帯電話番号は、市外局番から (9 桁以上) 入力してください。` };
  if (email && !EMAIL_RE.test(email)) return { error: `担当者${name ? ` ${name} 様` : ""}のメールアドレスの形が正しくありません。` };
  const id = text(o.id, 40);
  return {
    person: {
      id: /^c[ct]_[a-z0-9_]+$/i.test(id) ? id : newId(),
      relation: PERSON_RELATION,
      name: name || undefined,
      phone,
      note: text(o.note, 120) || undefined,
      person: true,
      kana: text(o.kana, 60) || undefined,
      title: text(o.title, 60) || undefined,
      email: email || undefined,
      ...(o.inactive === true || o.inactive === "1" ? { inactive: true } : {}),
    },
  };
}

/** 画面の入力 (hidden の JSON) を担当者の一覧にする */
export function parsePersons(raw: string, newId: () => string): { persons: CustomerContact[]; error?: string } {
  let rows: unknown;
  try {
    rows = JSON.parse(raw || "[]");
  } catch {
    return { persons: [], error: "担当者の入力を読み取れませんでした。画面を開き直してください。" };
  }
  if (!Array.isArray(rows)) return { persons: [] };
  const persons: CustomerContact[] = [];
  for (const r of rows.slice(0, MAX_PERSONS)) {
    if (!r || typeof r !== "object") continue;
    const p = personFrom(r as PersonInput, newId);
    if (p.error) return { persons, error: p.error };
    if (p.person) persons.push(p.person);
  }
  return { persons };
}

/** 同じ人とみてよい担当者 (電話 → メール → 名前) */
export function samePerson(list: CustomerContact[], x: Pick<CustomerContact, "name" | "phone" | "email">): CustomerContact | undefined {
  const d = phoneDigits(x.phone);
  const key = (n?: string) => (n ?? "").normalize("NFKC").replace(/[\s　]+/g, "");
  return (
    (d.length >= 9 ? list.find((p) => phoneDigits(p.phone) === d) : undefined) ??
    (x.email ? list.find((p) => (p.email ?? "").toLowerCase() === x.email!.toLowerCase()) : undefined) ??
    (key(x.name) ? list.find((p) => key(p.name) === key(x.name) && (!d || !phoneDigits(p.phone))) : undefined)
  );
}

/** 電話番号の担当者 (着信・メモの番号から) */
export function personOfPhone(c: Pick<Customer, "contacts"> | undefined, phones: (string | undefined)[]): CustomerContact | undefined {
  const ds = new Set(phones.map(phoneDigits).filter((d) => d.length >= 9));
  return ds.size ? activePersons(c).find((p) => ds.has(phoneDigits(p.phone))) : undefined;
}

/**
 * 画面の入力 (hidden の JSON: [{relation, name, phone, note}]) を連絡先にする。
 * 電話番号のない行は捨て、最大 20 件。id は既存の行を引き継ぐ (なければ作る)
 */
export function parseContacts(raw: string, newId: () => string): CustomerContact[] {
  let rows: unknown;
  try {
    rows = JSON.parse(raw || "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
  const out: CustomerContact[] = [];
  for (const r of rows.slice(0, 20)) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const phone = text(o.phone, 40);
    if (phoneDigits(phone).length < 6) continue;
    const id = text(o.id, 40);
    out.push({
      id: /^cc_[a-z0-9_]+$/i.test(id) ? id : newId(),
      relation: text(o.relation, 30) || "その他",
      name: text(o.name, 60) || undefined,
      phone,
      note: text(o.note, 120) || undefined,
    });
  }
  return out;
}
