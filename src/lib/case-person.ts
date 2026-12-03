import type { Customer, CustomerContact, Database, Inquiry, Order, Quote } from "@/lib/db/types";
import { buildCaseMap } from "@/lib/case-group";
import { siteChainOf, type SiteChain } from "@/lib/maps/case-site";
import { activePersons, MAX_PERSONS, personFrom, personsOf, samePerson } from "@/lib/customer-contacts";

/**
 * 案件の先方の担当者 (お客様のご要望 2026-12-03: 法人顧客は 1 社に複数の担当者がいる。案件ごとに該当する担当者を選ぶ)
 * ------------------------------------------------------------
 * - 担当者は顧客の contacts (person = true。src/lib/customer-contacts.ts)。案件の記録 (問い合わせ・見積・受注) の customerPersonId で選ぶ
 * - 決め方: 受注 → 見積 → 問い合わせ の順に選んだ担当者。どれにもなければ、追加した先の案件 (caseId) の担当者。
 *   お客様を付け替えたあとなど、今のお客様の担当者でない ID は使わない
 * - 選ぶと、つながる記録 (受注 ⇄ 見積 ⇄ 問い合わせ) をそろえる。案件の画面で選ぶと、案件のすべての記録をそろえる
 * サーバー・テスト共通
 */

type PersonDb = Pick<Database, "inquiries" | "quotes" | "orders" | "customers">;
type Rec = Inquiry | Quote | Order;

const recsOf = (c: SiteChain): Rec[] => [c.order, c.quote, c.inquiry].filter((r): r is Rec => Boolean(r));
const customerIdOf = (c: SiteChain) => c.order?.customerId ?? c.quote?.customerId ?? c.inquiry?.customerId;

export interface CasePerson {
  customer?: Customer;
  /** 選べる担当者 (使う人だけ) */
  persons: CustomerContact[];
  /** この案件の担当者 */
  person?: CustomerContact;
}

export function casePersonOf(db: PersonDb, recordId: string | undefined, depth = 0): CasePerson {
  const chain = siteChainOf(db, recordId);
  const customerId = customerIdOf(chain);
  const customer = customerId ? db.customers.find((c) => c.id === customerId) : undefined;
  if (!customer) return { persons: [] };
  const all = personsOf(customer);
  for (const r of recsOf(chain)) {
    const p = r.customerPersonId ? all.find((x) => x.id === r.customerPersonId) : undefined;
    if (p) return { customer, persons: activePersons(customer), person: p };
  }
  const caseId = chain.order?.caseId ?? chain.quote?.caseId ?? chain.inquiry?.caseId;
  if (caseId && depth < 3 && !recsOf(chain).some((r) => r.id === caseId)) {
    const up = casePersonOf(db, caseId, depth + 1);
    if (up.customer?.id === customer.id) return { customer, persons: activePersons(customer), person: up.person };
  }
  return { customer, persons: activePersons(customer) };
}

/** 案件の担当者を決める (mutate の中で呼ぶ)。whole = 案件のすべての記録 (案件の画面)。personId = "" は選ばない */
export function setCasePerson(db: Database, recordId: string, personId: string, opts: { whole?: boolean; at: string }): { before?: CustomerContact; after?: CustomerContact; changed: number } {
  const before = casePersonOf(db, recordId).person;
  const chain = siteChainOf(db, recordId);
  const customerId = customerIdOf(chain);
  let records = recsOf(chain);
  if (opts.whole) {
    const map = buildCaseMap(db);
    const m = map.members(map.caseOf(recordId) ?? recordId);
    if (m) records = [...m.inquiries, ...m.quotes, ...m.orders];
  }
  records = records.filter((r) => r.customerId === customerId);
  let changed = 0;
  for (const r of records) {
    if ((r.customerPersonId ?? "") === personId) continue;
    changed++;
    r.customerPersonId = personId || undefined;
    r.updatedAt = opts.at;
  }
  return { before, after: casePersonOf(db, recordId).person, changed };
}

/** 顧客に担当者を足す。同じ人 (電話・メール・名前) がいれば、空の項目だけ補って、その人を返す (mutate の中で呼ぶ) */
export function addCustomerPerson(c: Customer, person: CustomerContact): { person: CustomerContact; added: boolean; error?: string } {
  const same = samePerson(personsOf(c), person);
  if (same) {
    for (const k of ["name", "kana", "title", "email", "note"] as const) if (!same[k] && person[k]) same[k] = person[k];
    if (!same.phone && person.phone) same.phone = person.phone;
    // 名字だけの登録に、氏名が分かったら氏名にする (「山下」→「山下 翔平」)
    const key = (n?: string) => (n ?? "").replace(/[\s　]+/g, "");
    if (person.name && same.name && key(person.name).length > key(same.name).length && key(person.name).startsWith(key(same.name))) same.name = person.name;
    if (same.inactive) delete same.inactive;
    return { person: same, added: false };
  }
  if (personsOf(c).length >= MAX_PERSONS) return { person, added: false, error: `担当者は ${MAX_PERSONS} 人まで登録できます。` };
  c.contacts = [...(c.contacts ?? []), person];
  return { person, added: true };
}

/**
 * 登録の画面 (問い合わせ・問合せ登録・見積) の入力から、この案件の担当者を決める (mutate の中で呼ぶ)。
 * customerPersonId = 担当者の ID / "new" (新しい担当者を登録して選ぶ: person* の欄) / "" (選ばない)。欄のない画面は undefined
 */
export function personFromForm(c: Customer | undefined, get: (name: string) => string, newId: () => string): { personId?: string; added?: CustomerContact; error?: string } {
  if (!c) return {};
  const v = get("customerPersonId");
  if (!v) return {};
  if (v !== "new") return personsOf(c).some((x) => x.id === v) ? { personId: v } : {};
  const r = personFrom({ name: get("personName"), kana: get("personKana"), title: get("personTitle"), phone: get("personPhone"), email: get("personEmail") }, newId);
  if (r.error) return { error: r.error };
  if (!r.person) return { error: "新しい担当者の氏名・携帯電話番号・メールアドレスのどれかを入力してください。" };
  const a = addCustomerPerson(c, r.person);
  if (a.error) return { error: a.error };
  return { personId: a.person.id, added: a.added ? a.person : undefined };
}

/** 案件で使われている担当者の ID (顧客ごと。使われている担当者は削除せず「使わない」にする) */
export function usedPersonIds(db: Pick<Database, "inquiries" | "quotes" | "orders">, customerId: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const list of [db.inquiries, db.quotes, db.orders] as Rec[][]) for (const r of list) if (r.customerId === customerId && r.customerPersonId) out.set(r.customerPersonId, (out.get(r.customerPersonId) ?? 0) + 1);
  return out;
}

/** 編集の画面で担当者を保存する: 案件で使われている担当者を消したときは「使わない」にして残す */
export function keepUsedPersons(db: Pick<Database, "inquiries" | "quotes" | "orders">, customerId: string, before: CustomerContact[], next: CustomerContact[]): CustomerContact[] {
  const used = usedPersonIds(db, customerId);
  const kept = before.filter((p) => used.has(p.id) && !next.some((x) => x.id === p.id)).map((p) => ({ ...p, inactive: true }));
  return [...next, ...kept];
}
