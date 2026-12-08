import type { Database, Supplier } from "@/lib/db/types";
import { fmtFax, isValidFax, normFax } from "@/lib/fax/numbers";
import { normRegistration } from "@/lib/bills/inbox";
import { documentSettings } from "@/lib/doc-settings";
import { supplierKey } from "./takeover";

/**
 * 仕入先の連絡先 (FAX・電話・登録番号・住所・先方の担当者) を、お預かりした請求書から仕入先マスタに入れる
 * (お客様のご依頼 2026-12-08「仕入先の FAX 番号は、お送りした請求書から読み取って仕入先マスタに登録を」)
 * ------------------------------------------------------------
 * - 値はコードに書かず、本文で受け取る (請求書に印字された番号を人が読み取ったもの)
 * - 空の項目だけ入れる。登録済みの値と違うときは変えずに知らせる (differs)
 * - 自社の番号 (店舗の電話・帳票の電話と FAX・FAX_NUMBER・本文の ownNumbers) は断る
 *   (以前お預かりした発注書の「FAX」の欄は一畳屋の番号だった。仕入先の番号として入れない)
 * - FAX はほかの仕入先・不要な番号の台帳と同じ番号を断る (受信した FAX の送信元を取り違えないように)
 * - 登録番号は T + 13 桁と検査用数字を確かめ、ほかの仕入先と同じ番号を断る
 * - 1 つでも問題があれば何も書かない
 */

export type ContactField = "fax" | "phone" | "registrationNumber" | "postalCode" | "address" | "contactName" | "email";

export interface SupplierContactInput {
  /** 取引先コードか仕入先の名前 */
  supplier: string;
  fax?: string;
  phone?: string;
  registrationNumber?: string;
  postalCode?: string;
  address?: string;
  contactName?: string;
  email?: string;
  /** 読み取った資料 (変更履歴に残す。例: 2026年10月末締めの請求書) */
  source: string;
  /** 仕入先のメモに足す文 (例: 本社の FAX 番号) */
  note?: string;
}

export interface SupplierContactsSpec {
  suppliers: SupplierContactInput[];
  /** 自社の番号 (店舗の FAX など、システムに登録のない番号) */
  ownNumbers?: string[];
}

export interface SupplierContactRow {
  supplier: string;
  supplierId?: string;
  name?: string;
  source: string;
  fills: { field: ContactField; value: string }[];
  same: ContactField[];
  differs: { field: ContactField; current: string; given: string }[];
  /** メモに足す文 (まだ書いていないときだけ) */
  noteAdd?: string;
}

export interface SupplierContactsPlan {
  rows: SupplierContactRow[];
  problems: string[];
}

export const CONTACT_FIELD_LABEL: Record<ContactField, string> = {
  fax: "FAX",
  phone: "電話",
  registrationNumber: "登録番号",
  postalCode: "郵便番号",
  address: "住所",
  contactName: "先方の担当者",
  email: "メール",
};

const FIELDS: ContactField[] = ["fax", "phone", "registrationNumber", "postalCode", "address", "contactName", "email"];

/** 登録番号 (法人番号と同じ 13 桁) の検査用数字: 先頭 = 9 − (下の桁から奇数番目 × 1 + 偶数番目 × 2 の和を 9 で割った余り) */
export function registrationCheckOk(reg: string): boolean {
  const m = /^T(\d)(\d{12})$/.exec(reg);
  if (!m) return false;
  const digits = m[2].split("").reverse().map(Number);
  const sum = digits.reduce((a, d, i) => a + d * (i % 2 === 0 ? 1 : 2), 0);
  return Number(m[1]) === 9 - (sum % 9);
}

function findSupplier(suppliers: Supplier[], ref: string): Supplier | undefined {
  const code = ref.normalize("NFKC").trim();
  const byCode = suppliers.filter((s) => s.payProfile?.code === code);
  if (byCode.length === 1) return byCode[0];
  const k = supplierKey(ref);
  const hits = suppliers.filter((s) => supplierKey(s.name) === k);
  return hits.length === 1 ? hits[0] : undefined;
}

const clean = (v: string | undefined): string => (v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();

/** 入れる値の形をそろえる (番号は書かれた区切りのまま・郵便番号は 123-4567・登録番号は T + 13 桁) */
function normalizeValue(field: ContactField, raw: string): { value?: string; problem?: string } {
  const v = clean(raw);
  if (!v) return {};
  if (field === "fax" || field === "phone") {
    const d = normFax(v);
    if (!isValidFax(d)) return { problem: `${CONTACT_FIELD_LABEL[field]}「${v}」は国内の番号の形 (0 から始まる 10〜11 桁) ではありません` };
    if (field === "fax" && /^0[5789]0/.test(d)) return { problem: `FAX「${v}」は携帯電話・IP 電話の番号です` };
    return { value: fmtFax(v) };
  }
  if (field === "registrationNumber") {
    const r = normRegistration(v);
    if (!r) return { problem: `登録番号「${v}」は T + 13 桁の形ではありません` };
    if (!registrationCheckOk(r)) return { problem: `登録番号「${r}」は検査用数字が合いません (読み違いの可能性)` };
    return { value: r };
  }
  if (field === "postalCode") {
    const m = /^〒?\s*(\d{3})-?(\d{4})$/.exec(v);
    return m ? { value: `${m[1]}-${m[2]}` } : { problem: `郵便番号「${v}」の形を確かめてください` };
  }
  if (field === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? { value: v.toLowerCase() } : { problem: `メール「${v}」の形を確かめてください` };
  return { value: v.slice(0, field === "address" ? 200 : 100) };
}

const sameValue = (field: ContactField, a: string, b: string): boolean =>
  field === "fax" || field === "phone" ? normFax(a) === normFax(b) : field === "registrationNumber" ? normRegistration(a) === normRegistration(b) : clean(a) === clean(b);

/** 自社の番号 (数字だけ) */
function ownDigits(db: Pick<Database, "stores" | "settings">, extra: string[] | undefined): Set<string> {
  const doc = documentSettings(db);
  const list = [...db.stores.map((s) => s.phone), doc.tel, doc.fax, process.env.FAX_NUMBER, ...(extra ?? [])];
  return new Set(list.map((x) => normFax(x)).filter((d) => d.length >= 10));
}

export function planSupplierContacts(db: Pick<Database, "suppliers" | "stores" | "settings" | "faxNumbers">, spec: SupplierContactsSpec): SupplierContactsPlan {
  const problems: string[] = [];
  const rows: SupplierContactRow[] = [];
  const own = ownDigits(db, spec.ownNumbers);
  const seenFax = new Map<string, string>();
  const seenReg = new Map<string, string>();
  const seenSupplier = new Set<string>();
  for (const input of spec.suppliers ?? []) {
    const label = clean(input.supplier);
    const s = label ? findSupplier(db.suppliers, label) : undefined;
    const row: SupplierContactRow = { supplier: label, supplierId: s?.id, name: s?.name, source: clean(input.source), fills: [], same: [], differs: [] };
    rows.push(row);
    if (!s) {
      problems.push(`仕入先「${label}」が見つかりません (取引先コードか名前)`);
      continue;
    }
    if (seenSupplier.has(s.id)) problems.push(`${s.name}: 本文に 2 回あります`);
    seenSupplier.add(s.id);
    if (!row.source) problems.push(`${s.name}: 読み取った資料 (source) を書いてください`);
    for (const field of FIELDS) {
      const raw = input[field];
      if (raw === undefined || !clean(raw)) continue;
      const n = normalizeValue(field, raw);
      if (n.problem) {
        problems.push(`${s.name}: ${n.problem}`);
        continue;
      }
      const value = n.value!;
      if ((field === "fax" || field === "phone") && own.has(normFax(value))) {
        problems.push(`${s.name}: ${CONTACT_FIELD_LABEL[field]} ${value} は一畳屋の番号です (仕入先の番号として入れません)`);
        continue;
      }
      if (field === "fax") {
        const d = normFax(value);
        const other = db.suppliers.find((x) => x.id !== s.id && normFax(x.fax) === d);
        if (other) problems.push(`${s.name}: FAX ${value} は「${other.name}」に登録されています`);
        const dup = seenFax.get(d);
        if (dup && dup !== s.id) problems.push(`${s.name}: FAX ${value} が本文のほかの仕入先と同じです`);
        seenFax.set(d, s.id);
        const entry = db.faxNumbers.find((x) => x.number === d);
        if (entry && entry.kind !== "supplier") problems.push(`${s.name}: FAX ${value} は FAX 番号の台帳に「${entry.label || entry.kind}」として登録されています`);
        if (entry?.kind === "supplier" && entry.supplierId && entry.supplierId !== s.id) problems.push(`${s.name}: FAX ${value} は FAX 番号の台帳でほかの仕入先にひも付いています`);
      }
      if (field === "registrationNumber") {
        const other = db.suppliers.find((x) => x.id !== s.id && normRegistration(x.registrationNumber) === value);
        if (other) problems.push(`${s.name}: 登録番号 ${value} は「${other.name}」に登録されています`);
        const dup = seenReg.get(value);
        if (dup && dup !== s.id) problems.push(`${s.name}: 登録番号 ${value} が本文のほかの仕入先と同じです`);
        seenReg.set(value, s.id);
      }
      const current = clean(s[field]);
      if (!current) row.fills.push({ field, value });
      else if (sameValue(field, current, value)) row.same.push(field);
      else row.differs.push({ field, current, given: value });
    }
    const note = clean(input.note).slice(0, 300);
    if (note && !(s.notes ?? "").includes(note)) row.noteAdd = note;
  }
  return { rows, problems };
}

/** 空の項目を入れる (呼ぶ側で mutate と変更履歴)。入れた仕入先と項目を返す */
export function applySupplierContacts(db: Pick<Database, "suppliers">, plan: SupplierContactsPlan, now: string): { supplier: Supplier; row: SupplierContactRow; changes: { field: string; before: string | null; after: string }[] }[] {
  const out: { supplier: Supplier; row: SupplierContactRow; changes: { field: string; before: string | null; after: string }[] }[] = [];
  for (const row of plan.rows) {
    const s = row.supplierId ? db.suppliers.find((x) => x.id === row.supplierId) : undefined;
    if (!s) continue;
    const changes: { field: string; before: string | null; after: string }[] = [];
    for (const f of row.fills) {
      if (clean(s[f.field])) continue; // 確認のあとに人が入れた値は変えない
      s[f.field] = f.value;
      changes.push({ field: f.field, before: null, after: f.value });
    }
    if (row.noteAdd && !(s.notes ?? "").includes(row.noteAdd)) {
      const before = s.notes ?? null;
      s.notes = [s.notes, row.noteAdd].filter(Boolean).join("\n");
      changes.push({ field: "notes", before, after: s.notes });
    }
    if (!changes.length) continue;
    s.updatedAt = now;
    out.push({ supplier: s, row, changes });
  }
  return out;
}
