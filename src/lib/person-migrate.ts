import type { Customer, CustomerContact, Database, Inquiry, Order, Quote } from "@/lib/db/types";
import { addCustomerPerson } from "@/lib/case-person";
import { looksLikeCompany } from "@/lib/company-name";
import { contactLine, PERSON_NO_NAME, PERSON_RELATION, personFrom, personName, personsOf, phoneDigits } from "@/lib/customer-contacts";

/**
 * 過去の顧客情報・案件履歴にある担当者名・携帯電話番号・メールアドレスを、法人の顧客の「先方の担当者」に移す (お客様のご要望 2026-12-03)
 * ------------------------------------------------------------
 * 1. ほかの電話番号のうち、名前のある携帯・名前のない携帯 → 担当者 (FAX・固定電話はそのまま)
 * 2. 人が確かめた担当者 (spec.persons。問い合わせ・見積・予定表・受付のメモ・受信メールなどの記載)。同じ電話・メール・名前の担当者がいれば足りない項目だけ補う
 * 3. 備考の携帯電話 (コンパスから移行した「【販売管理ソフト】携帯: 090-…」)。名前の記録がないので「お名前未登録」の担当者。
 *    顧客の名前が個人のお名前 (不動産のオーナーなど) なら、その名前。備考の文字は消さない。代表の電話・登録済みの担当者と同じ番号は足さない
 * 4. 案件の記録 (spec.persons[].cases = 受注・見積・問い合わせの番号) に担当者を付ける。その会社のお客様に紐付いた記録だけ・選んである記録は変えない。
 *    link = 移行した問い合わせ (source = import。お客様なし) は、その会社に紐付けてから付ける (移行した問い合わせは進行中の案件に数えない = case-status.ts)
 * 会社・担当者の名前はコードに書かない (spec で受け取る)。何度実行しても同じ。データの書き込みは applyPersonMigrate (mutate の中で呼ぶ)
 */

export interface PersonSpec {
  code: string;
  name?: string;
  kana?: string;
  title?: string;
  phone?: string;
  email?: string;
  note?: string;
  /** 根拠 (どこに書かれていたか)。変更履歴に残す */
  evidence?: string;
  /** 担当した案件の番号 */
  cases?: string[];
  /** 移行した問い合わせ (TEL待ちリストなど) のうち、お客様に紐付いていないが会社の分かるもの。この会社に紐付けて担当者を付ける */
  link?: string[];
  /** 種別が個人のままの会社・施設 (法人・施設に直す) */
  corporate?: boolean;
}

export interface PersonMigrateSpec {
  persons?: PersonSpec[];
  /** 代表者の欄の直し (「担当 ○○」と書かれていたものなど) */
  representatives?: { code: string; value: string }[];
  /** 備考の携帯電話を移さない顧客 */
  skipNotes?: string[];
}

export interface PersonRow {
  code: string;
  customer: string;
  person: string;
  phone: string;
  email: string;
  source: "contact" | "spec" | "notes";
  evidence: string;
  cases: string[];
}

export interface PersonMigrateResult {
  rows: PersonRow[];
  /** お客様に紐付いていない・別のお客様の記録 (担当者を付けなかった番号) */
  unlinked: { number: string; code: string; person: string }[];
  customers: number;
  /** 名前のある担当者・お名前未登録の担当者 */
  named: number;
  nameless: number;
  cases: number;
  /** 会社に紐付けた過去の問い合わせ */
  links: number;
  types: number;
  problems: string[];
}

const MOBILE = /^0[789]0\d{8}$/;
const isMobile = (p: string | undefined) => MOBILE.test(phoneDigits(p));
const KANJI_NAME = /^[一-龠々ヶぁ-んァ-ヶ]{1,4}[ 　][一-龠々ヶぁ-んァ-ヶ]{1,4}$/;

/** 備考の「携帯: 090-…」(コンパスから移行した携帯電話)。携帯の番号だけ */
export function notesMobile(notes: string | undefined): string | undefined {
  const m = /携帯\s*[:：]\s*([0-9０-９\-‐ー－ ]{10,16})/.exec(notes ?? "");
  const p = m?.[1].normalize("NFKC").replace(/[‐ー－]/g, "-").trim();
  if (!p) return undefined;
  if (isMobile(p)) return p;
  // 移行のときに先頭の 0 が消えた番号 (「9037308053」) は 0 を補う
  const d = phoneDigits(p);
  return /^[789]0\d{8}$/.test(d) ? `0${d.slice(0, 2)}-${d.slice(2, 6)}-${d.slice(6)}` : undefined;
}

type AuditFn = (e: { action: "update"; entity: "customer" | "inquiry" | "quote" | "order" | "data"; entityId: string; entityLabel: string; summary: string; storeId?: string; changes?: { field: string; before: unknown; after: unknown }[] }) => void;

/** 計画と書き込み (db を直接書き換える)。確認だけのときは写しに対して呼ぶ */
export function applyPersonMigrate(db: Database, spec: PersonMigrateSpec, opts: { now: string; newId: (prefix: string) => string; audit?: AuditFn }): PersonMigrateResult {
  const res: PersonMigrateResult = { rows: [], unlinked: [], customers: 0, named: 0, nameless: 0, cases: 0, links: 0, types: 0, problems: [] };
  const byCode = new Map(db.customers.map((c) => [c.code, c]));
  const before = new Map<string, string[]>();
  const touch = (c: Customer) => {
    if (!before.has(c.id)) before.set(c.id, personsOf(c).map(contactLine));
  };
  const row = (c: Customer, p: CustomerContact, source: PersonRow["source"], evidence: string, cases: string[] = []) => res.rows.push({ code: c.code, customer: c.name, person: personName(p), phone: p.phone, email: p.email ?? "", source, evidence, cases });

  // 種別 (個人のままの会社・施設) を先に
  for (const s of spec.persons ?? []) {
    const c = byCode.get(s.code);
    if (!c) {
      res.problems.push(`${s.code} ${s.name ?? ""}: 顧客が見つかりません`);
      continue;
    }
    if (s.corporate && c.type !== "corporate") {
      c.type = "corporate";
      c.updatedAt = opts.now;
      res.types++;
      opts.audit?.({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: "種別を個人から法人・施設に修正 (会社・施設の顧客のため)", storeId: c.storeId, changes: [{ field: "type", before: "individual", after: "corporate" }] });
    }
  }
  for (const r of spec.representatives ?? []) {
    const c = byCode.get(r.code);
    if (!c || (c.representative ?? "") === r.value) continue;
    const old = c.representative ?? null;
    c.representative = r.value || undefined;
    c.updatedAt = opts.now;
    opts.audit?.({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: "代表者の欄の担当者を、先方の担当者に移しました", storeId: c.storeId, changes: [{ field: "representative", before: old, after: r.value || null }] });
  }

  // 1. ほかの電話番号の携帯 → 担当者
  for (const c of db.customers) {
    if (c.type !== "corporate" || !c.contacts?.some((x) => !x.person && isMobile(x.phone))) continue;
    touch(c);
    for (const x of [...c.contacts]) {
      if (x.person || !isMobile(x.phone) || /FAX|ファックス/i.test(`${x.name ?? ""}${x.relation}`)) continue;
      const note = /統合|見積書の電話|問い合わせの電話/.test(x.relation) ? undefined : x.note;
      c.contacts = c.contacts.filter((y) => y !== x);
      const a = addCustomerPerson(c, { id: x.id, relation: PERSON_RELATION, phone: x.phone, person: true, name: x.name?.replace(/[\s　]*様$/, "") || undefined, note });
      if (a.added) row(c, a.person, "contact", "ほかの電話番号");
    }
  }
  // 2. 人が確かめた担当者
  const recs = new Map<string, { r: Inquiry | Quote | Order; kind: "inquiry" | "quote" | "order" }>();
  for (const r of db.inquiries) recs.set(r.number, { r, kind: "inquiry" });
  for (const r of db.quotes) recs.set(r.number, { r, kind: "quote" });
  for (const r of db.orders) recs.set(r.number, { r, kind: "order" });
  for (const s of spec.persons ?? []) {
    const c = byCode.get(s.code);
    if (!c) continue;
    const f = personFrom({ name: s.name, kana: s.kana, title: s.title, phone: s.phone, email: s.email, note: s.note }, () => opts.newId("cc"));
    if (!f.person) {
      res.problems.push(`${s.code} ${s.name ?? ""}: ${f.error ?? "担当者の内容がありません"}`);
      continue;
    }
    touch(c);
    const snapshot = JSON.stringify(personsOf(c));
    const a = addCustomerPerson(c, f.person);
    if (a.error) {
      res.problems.push(`${s.code} ${s.name ?? ""}: ${a.error}`);
      continue;
    }
    const linked: string[] = [];
    for (const n of s.cases ?? []) {
      const hit = recs.get(n);
      if (!hit) {
        res.problems.push(`${s.code} ${s.name ?? ""}: ${n} が見つかりません`);
        continue;
      }
      if (hit.kind === "inquiry" && !hit.r.customerId && s.link?.includes(n) && (hit.r as Inquiry).source === "import") {
        hit.r.customerId = c.id;
        res.links++;
        opts.audit?.({ action: "update", entity: "inquiry", entityId: hit.r.id, entityLabel: hit.r.number, summary: `お客様を ${c.code} ${c.name} に紐付けました (過去の問い合わせ・担当者の移行)`, storeId: hit.r.storeId, changes: [{ field: "customerId", before: null, after: c.id }] });
      }
      if (hit.r.customerId !== c.id) {
        res.unlinked.push({ number: n, code: c.code, person: personName(a.person) });
        continue;
      }
      if (hit.r.customerPersonId) continue;
      hit.r.customerPersonId = a.person.id;
      linked.push(n);
      res.cases++;
      opts.audit?.({ action: "update", entity: hit.kind, entityId: hit.r.id, entityLabel: hit.r.number, summary: `先方の担当者: なし → ${personName(a.person)} (過去の記録の移行 · ${s.evidence ?? ""})`, storeId: hit.r.storeId, changes: [{ field: "customerPersonId", before: null, after: personName(a.person) }] });
    }
    if (a.added || linked.length || JSON.stringify(personsOf(c)) !== snapshot) row(c, a.person, "spec", s.evidence ?? "", linked);
  }
  // 3. 備考の携帯電話
  const skip = new Set(spec.skipNotes ?? []);
  for (const c of db.customers) {
    if (c.type !== "corporate" || skip.has(c.code)) continue;
    const phone = notesMobile(c.notes);
    if (!phone) continue;
    const d = phoneDigits(phone);
    if (phoneDigits(c.phone) === d || (c.contacts ?? []).some((x) => phoneDigits(x.phone) === d)) continue;
    touch(c);
    const own = !looksLikeCompany(c.name) && KANJI_NAME.test(c.name.trim()) ? c.name.trim() : undefined;
    const a = addCustomerPerson(c, { id: opts.newId("cc"), relation: PERSON_RELATION, person: true, phone, name: own, note: "コンパスの携帯電話から移行" });
    if (a.added) row(c, a.person, "notes", "備考 (コンパスの携帯電話)");
  }

  for (const [id, old] of before) {
    const c = db.customers.find((x) => x.id === id)!;
    const after = personsOf(c).map(contactLine);
    if (JSON.stringify(old) === JSON.stringify(after)) continue;
    c.updatedAt = opts.now;
    res.customers++;
    const evidence = [...new Set(res.rows.filter((r) => r.code === c.code).map((r) => r.evidence).filter(Boolean))].join("・");
    opts.audit?.({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: `過去の記録の担当者・携帯電話・メールを「先方の担当者」に移しました (${evidence || "登録済みの連絡先"})`, storeId: c.storeId, changes: [{ field: "persons", before: old, after }] });
  }
  const added = res.rows;
  res.named = added.filter((r) => !r.person.startsWith(PERSON_NO_NAME)).length;
  res.nameless = added.length - res.named;
  return res;
}

/** 一覧の CSV (お客様に確かめていただく) */
export function personMigrateCsv(r: PersonMigrateResult): string {
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [["顧客コード", "会社・施設", "担当者", "携帯電話番号", "メールアドレス", "もとの記録", "担当者を付けた案件"], ...r.rows.map((x) => [x.code, x.customer, x.person, x.phone, x.email, x.evidence, x.cases.join(" ")])];
  return `﻿${rows.map((x) => x.map(esc).join(",")).join("\r\n")}\r\n`;
}
