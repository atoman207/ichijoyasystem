import type { Customer, CustomerContact } from "@/lib/db/types";
import type { ReceptionFields } from "@/lib/reception";
import { isUnknownName, nameOrUnknown } from "@/lib/customer-basics";
import { kanaForSave } from "@/lib/kana";
import { hasLegalForm } from "@/lib/company-name";
import { otherPhonesOf } from "@/lib/customer-contacts";

/**
 * 問合せ登録で直したお名前・住所・電話番号などを顧客情報にも反映する (お客様のご要望 2026-12-07「■5」)
 * ------------------------------------------------------------
 * 問合せ登録の確認の画面では、先に「① お客様」を決める (新規顧客はその場で保存する)。そのあとで AI の読み取り違いを直すと、
 * 問い合わせは直した内容になるが、顧客は読み取ったままの内容で残っていた。
 * - この受付で新規顧客として登録したお客様 (ほかの記録がまだない): 直した内容にそのままそろえる (createdCustomerNext)。
 *   顧客の登録の続きなので承認・お知らせは通さない (変更履歴は残す)。登録のときの内容 (seed) と比べ、
 *   顧客の画面などでほかの人が直した項目は変えない
 * - 紐付けた既存のお客様: 登録と違うお名前・フリガナを画面に出し、チェックした項目だけ顧客の変更と同じ決まりで直す
 *   (basicsDiffRows。住所は「登録の住所を更新する」、電話番号は「ほかの電話番号」への追加 = 今までどおり)
 */

/** この受付で新規顧客を登録したときの内容 (受付の _customerSeed) */
export interface CreatedCustomerSeed {
  name: string;
  kana: string;
  phone: string;
  otherPhone: string;
  email: string;
  address: string;
  postalCode: string;
  type: Customer["type"];
}

/** 新規顧客として登録するときの値 (actions/reception.ts の新規顧客の登録と同じ) */
export function customerSeedOf(f: ReceptionFields, postalCode: string): CreatedCustomerSeed {
  const typedName = f.customerName || f.companyName;
  return {
    name: nameOrUnknown(typedName),
    kana: f.kana,
    phone: f.phone,
    otherPhone: f.otherPhone,
    email: f.email,
    address: f.address,
    postalCode,
    type: (!f.customerName && f.companyName) || hasLegalForm(f.customerName || f.companyName) ? "corporate" : "individual",
  };
}

export function readSeed(v: unknown): CreatedCustomerSeed | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const s = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
  return { name: s("name"), kana: s("kana"), phone: s("phone"), otherPhone: s("otherPhone"), email: s("email"), address: s("address"), postalCode: s("postalCode"), type: o.type === "corporate" ? "corporate" : "individual" };
}

/** 今の顧客の値 (seed と比べる形) */
function currentOf(c: Customer): CreatedCustomerSeed {
  const other = otherPhonesOf(c).find((x) => x.relation === "その他")?.phone ?? "";
  return { name: c.name, kana: c.kana ?? "", phone: c.phone ?? "", otherPhone: other, email: c.email ?? "", address: c.address ?? "", postalCode: c.postalCode ?? "", type: c.type };
}

/**
 * この受付で登録した顧客を直した内容にそろえた値。変える項目がなければ undefined。
 * seed がない (この機能より前に登録した) ときは、今の値を登録のときの値とみなす
 */
export function createdCustomerNext(c: Customer, f: ReceptionFields, postalCode: string, seed: CreatedCustomerSeed | undefined, newContactId: () => string): { next: Customer; seed: CreatedCustomerSeed } | undefined {
  const want = customerSeedOf(f, postalCode);
  const now = currentOf(c);
  const base = seed ?? now;
  const next: Customer = { ...c, contacts: c.contacts ? [...c.contacts] : undefined };
  let changed = false;
  // ほかの人が顧客の画面で直した項目 (登録のときの値と違う) はそのまま
  const take = <K extends keyof CreatedCustomerSeed>(k: K) => now[k] === base[k] && want[k] !== now[k];
  if (take("name")) {
    next.name = want.name;
    changed = true;
  }
  if (take("kana")) {
    next.kana = kanaForSave(want.kana);
    changed = true;
  }
  if (take("phone")) {
    next.phone = want.phone;
    changed = true;
  }
  if (take("email")) {
    next.email = want.email || undefined;
    changed = true;
  }
  if (take("address")) {
    next.address = want.address;
    changed = true;
  }
  if (take("postalCode") || (take("address") && now.postalCode === base.postalCode)) {
    next.postalCode = want.postalCode;
    changed = changed || want.postalCode !== now.postalCode;
  }
  if (take("type")) {
    next.type = want.type;
    changed = true;
  }
  if (take("otherPhone")) {
    const contacts = [...(next.contacts ?? [])];
    const at = contacts.findIndex((x) => !x.person && x.relation === "その他" && x.phone === now.otherPhone);
    if (at >= 0) {
      if (want.otherPhone) contacts[at] = { ...contacts[at], phone: want.otherPhone };
      else contacts.splice(at, 1);
    } else if (want.otherPhone) contacts.push({ id: newContactId(), relation: "その他", phone: want.otherPhone } as CustomerContact);
    next.contacts = contacts.length ? contacts : undefined;
    changed = true;
  }
  if (!changed) return undefined;
  // 次に比べる登録のときの値 = いまの受付の値 (直した項目)。ほかの人が直した項目は今の顧客の値
  const nextSeed: CreatedCustomerSeed = { ...base };
  for (const k of Object.keys(want) as (keyof CreatedCustomerSeed)[]) if (now[k] === base[k]) (nextSeed as unknown as Record<string, unknown>)[k] = want[k];
  return { next, seed: nextSeed };
}

/** 比べるための形 (空白・敬称を外す) */
const key = (s: string | undefined) => (s ?? "").normalize("NFKC").replace(/[\s　]+/g, "").replace(/(様|さま|さん|御中)$/, "");

export interface BasicsDiffRow {
  field: "name" | "kana";
  label: string;
  /** 登録の値 */
  registered: string;
  /** メモ (確認の画面) の値 */
  memo: string;
  /** 確認の画面で AI の読み取りから直した項目 (初めからチェックを入れる) */
  corrected: boolean;
}

/**
 * 紐付けた既存のお客様の登録と、確認の画面のお名前・フリガナの違い。
 * メモが名字だけ (登録のお名前の先頭と同じ)・お名前未確認・空のときは出さない (登録を短くしない)
 */
export function basicsDiffRows(c: Pick<Customer, "name" | "kana" | "type">, f: Pick<ReceptionFields, "customerName" | "companyName" | "kana">, ai?: Partial<Pick<ReceptionFields, "customerName" | "companyName" | "kana">>): BasicsDiffRow[] {
  const rows: BasicsDiffRow[] = [];
  const nameField = c.type === "corporate" ? "companyName" : "customerName";
  const memoName = (f[nameField] || (c.type === "corporate" ? "" : f.companyName) || "").trim();
  const m = key(memoName);
  const r = key(c.name);
  if (m && !isUnknownName(memoName) && m !== r && !r.startsWith(m)) {
    rows.push({ field: "name", label: "お名前", registered: c.name, memo: memoName, corrected: Boolean(ai) && (ai?.[nameField] ?? "") !== f[nameField] });
  }
  const kana = kanaForSave(f.kana.trim());
  const rk = key(c.kana);
  const mk = key(kana);
  if (mk && mk !== rk && !rk.startsWith(mk)) rows.push({ field: "kana", label: "フリガナ", registered: c.kana ?? "", memo: kana, corrected: Boolean(ai) && (ai?.kana ?? "") !== f.kana });
  return rows;
}
