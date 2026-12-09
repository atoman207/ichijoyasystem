import type { BookAs, Database, PurchasePayMethod, Supplier, SupplierKind, SupplierPayProfile } from "@/lib/db/types";
import { PURCHASE_ACCOUNTS } from "@/lib/constants";
import { fmtFax, isValidFax, normFax } from "@/lib/fax/numbers";
import { normRegistration } from "@/lib/bills/inbox";
import { documentSettings } from "@/lib/doc-settings";
import { kanaForSave } from "@/lib/kana";
import { DEFAULT_SUPPLIER_TERMS } from "@/lib/suppliers";
import { supplierKey } from "./takeover";
import { bankProblems, type PayeeBank } from "./zengin";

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
 * お客様のご確認のあと (2026-12-09「別紙」):
 * - replace: お客様に確かめていただいた値は、登録済みの値と違っても置き換える (例: 以前の登録から入れた FAX 番号が古かった)
 * - noteDrop: 古くなったメモの行を外す (例: 「登録番号は未登録」の注意)
 * - category: いつもの科目をお客様に確かめていただいた科目に変える (例: 初めの請求書だけ修繕費で、ふだんはリフォーム外注)
 * - bankFeeBearer: 銀行の受取人マスタの手数料区分の写し (payProfile.bankFeeBearer) を、お客様が銀行で変えた区分にそろえる
 *   (例: 2026-12-09 橋之口電機を当方負担に変更。総合振込の「手数料の負担が銀行と違う」の注意が消える)
 * - create: 仕入先マスタにない発行元を新しく登録する (請求書の連絡先・振込先。同じ名前の仕入先があれば作らない = 何度でも同じ)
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
  /** お客様に確かめていただいた項目: 登録済みの値と違っても置き換える */
  replace?: ContactField[];
  /** メモから外す行 (この文を含む行。古くなった注意など) */
  noteDrop?: string[];
  /** いつもの科目 (PURCHASE_ACCOUNTS)。お客様に確かめていただいた科目に変える */
  category?: string;
  /** 銀行の受取人マスタの手数料区分 (お客様が銀行で変えた区分) */
  bankFeeBearer?: "ours" | "theirs";
}

/** 新しく登録する仕入先 (請求書の発行元) */
export interface NewSupplierInput extends Omit<SupplierContactInput, "supplier" | "replace" | "noteDrop" | "category" | "bankFeeBearer"> {
  name: string;
  kana?: string;
  kind?: SupplierKind;
  /** いつもの科目 (PURCHASE_ACCOUNTS) */
  category: string;
  payMethod: PurchasePayMethod;
  bookAs?: BookAs;
  cycle?: SupplierPayProfile["cycle"];
  feeBearer?: "ours" | "theirs";
  fee?: number;
  /** 銀行の受取人マスタの手数料区分 (写し) */
  bankFeeBearer?: "ours" | "theirs";
  nonInvoice?: boolean;
  bank?: PayeeBank;
  /** 振込先の文 (口座の画面の表示用。銀行・支店・番号・名義) */
  bankInfo?: string;
}

export interface SupplierContactsSpec {
  suppliers: SupplierContactInput[];
  create?: NewSupplierInput[];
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
  /** お客様に確かめていただいた値で置き換える項目 */
  replaces: { field: ContactField; current: string; value: string }[];
  /** メモに足す文 (まだ書いていないときだけ) */
  noteAdd?: string;
  /** メモから外す行 */
  noteDrops: string[];
  /** いつもの科目を変える */
  category?: { current: string; value: string };
  /** 銀行の受取人マスタの手数料区分の写しを変える */
  bankFeeBearer?: { current?: "ours" | "theirs"; value: "ours" | "theirs" };
}

export interface NewSupplierRow {
  name: string;
  /** create = 新しく登録 / exists = 同じ名前の仕入先がある (作らない) */
  action: "create" | "exists";
  supplierId?: string;
  source: string;
  values?: Omit<Supplier, "id" | "createdAt" | "updatedAt">;
}

export interface SupplierContactsPlan {
  rows: SupplierContactRow[];
  created: NewSupplierRow[];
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

interface CheckCtx {
  db: Pick<Database, "suppliers" | "faxNumbers">;
  own: Set<string>;
  seenFax: Map<string, string>;
  seenReg: Map<string, string>;
  problems: string[];
}

/** 1 つの項目を確かめて、入れる値を返す (問題は ctx.problems へ)。selfId = その仕入先 (新しく登録する仕入先は名前) */
function checkField(ctx: CheckCtx, selfId: string, label: string, field: ContactField, raw: string | undefined): string | undefined {
  if (raw === undefined || !clean(raw)) return undefined;
  const n = normalizeValue(field, raw);
  if (n.problem) {
    ctx.problems.push(`${label}: ${n.problem}`);
    return undefined;
  }
  const value = n.value!;
  if ((field === "fax" || field === "phone") && ctx.own.has(normFax(value))) {
    ctx.problems.push(`${label}: ${CONTACT_FIELD_LABEL[field]} ${value} は一畳屋の番号です (仕入先の番号として入れません)`);
    return undefined;
  }
  if (field === "fax") {
    const d = normFax(value);
    const other = ctx.db.suppliers.find((x) => x.id !== selfId && normFax(x.fax) === d);
    if (other) ctx.problems.push(`${label}: FAX ${value} は「${other.name}」に登録されています`);
    const dup = ctx.seenFax.get(d);
    if (dup && dup !== selfId) ctx.problems.push(`${label}: FAX ${value} が本文のほかの仕入先と同じです`);
    ctx.seenFax.set(d, selfId);
    const entry = ctx.db.faxNumbers.find((x) => x.number === d);
    if (entry && entry.kind !== "supplier") ctx.problems.push(`${label}: FAX ${value} は FAX 番号の台帳に「${entry.label || entry.kind}」として登録されています`);
    if (entry?.kind === "supplier" && entry.supplierId && entry.supplierId !== selfId) ctx.problems.push(`${label}: FAX ${value} は FAX 番号の台帳でほかの仕入先にひも付いています`);
  }
  if (field === "registrationNumber") {
    const other = ctx.db.suppliers.find((x) => x.id !== selfId && normRegistration(x.registrationNumber) === value);
    if (other) ctx.problems.push(`${label}: 登録番号 ${value} は「${other.name}」に登録されています`);
    const dup = ctx.seenReg.get(value);
    if (dup && dup !== selfId) ctx.problems.push(`${label}: 登録番号 ${value} が本文のほかの仕入先と同じです`);
    ctx.seenReg.set(value, selfId);
  }
  return value;
}

const PAY_METHODS = new Set<PurchasePayMethod>(["transfer", "bulk_transfer", "cash", "card", "debit", "other"]);
const BOOKS = new Set<BookAs>(["payable", "accrued", "expense"]);
const ACCOUNTS = new Set<string>(PURCHASE_ACCOUNTS);

export function planSupplierContacts(db: Pick<Database, "suppliers" | "stores" | "settings" | "faxNumbers">, spec: SupplierContactsSpec): SupplierContactsPlan {
  const problems: string[] = [];
  const rows: SupplierContactRow[] = [];
  const created: NewSupplierRow[] = [];
  const ctx: CheckCtx = { db, own: ownDigits(db, spec.ownNumbers), seenFax: new Map(), seenReg: new Map(), problems };
  const seenSupplier = new Set<string>();
  for (const input of spec.suppliers ?? []) {
    const label = clean(input.supplier);
    const s = label ? findSupplier(db.suppliers, label) : undefined;
    const row: SupplierContactRow = { supplier: label, supplierId: s?.id, name: s?.name, source: clean(input.source), fills: [], same: [], differs: [], replaces: [], noteDrops: [] };
    rows.push(row);
    if (!s) {
      problems.push(`仕入先「${label}」が見つかりません (取引先コードか名前)`);
      continue;
    }
    if (seenSupplier.has(s.id)) problems.push(`${s.name}: 本文に 2 回あります`);
    seenSupplier.add(s.id);
    if (!row.source) problems.push(`${s.name}: 読み取った資料 (source) を書いてください`);
    const replace = new Set(input.replace ?? []);
    for (const f of replace) if (!FIELDS.includes(f) || input[f] === undefined) problems.push(`${s.name}: 置き換える項目「${f}」の値がありません`);
    for (const field of FIELDS) {
      const value = checkField(ctx, s.id, s.name, field, input[field]);
      if (value === undefined) continue;
      const current = clean(s[field]);
      if (!current) row.fills.push({ field, value });
      else if (sameValue(field, current, value)) row.same.push(field);
      else if (replace.has(field)) row.replaces.push({ field, current, value });
      else row.differs.push({ field, current, given: value });
    }
    const cat = clean(input.category);
    if (cat && !ACCOUNTS.has(cat)) problems.push(`${s.name}: 科目「${cat}」は仕入の科目にありません`);
    else if (cat && cat !== s.category) row.category = { current: s.category, value: cat };
    if (input.bankFeeBearer !== undefined && input.bankFeeBearer !== "ours" && input.bankFeeBearer !== "theirs") problems.push(`${s.name}: 手数料区分は ours (当方負担) か theirs (先方負担) です`);
    else if (input.bankFeeBearer && input.bankFeeBearer !== s.payProfile?.bankFeeBearer) row.bankFeeBearer = { current: s.payProfile?.bankFeeBearer, value: input.bankFeeBearer };
    const note = clean(input.note).slice(0, 300);
    if (note && !(s.notes ?? "").includes(note)) row.noteAdd = note;
    for (const d of input.noteDrop ?? []) {
      const k = clean(d);
      if (!k) continue;
      for (const line of (s.notes ?? "").split("\n")) if (line.includes(k) && !row.noteDrops.includes(line)) row.noteDrops.push(line);
    }
  }
  const seenNew = new Set<string>();
  for (const input of spec.create ?? []) {
    const name = clean(input.name);
    const source = clean(input.source);
    const key = supplierKey(name);
    if (!name || !key) {
      problems.push("新しく登録する仕入先の名前がありません");
      continue;
    }
    if (seenNew.has(key)) problems.push(`${name}: 本文に 2 回あります`);
    seenNew.add(key);
    const existing = db.suppliers.filter((x) => supplierKey(x.name) === key);
    if (existing.length) {
      created.push({ name, action: "exists", supplierId: existing[0].id, source });
      continue;
    }
    if (!source) problems.push(`${name}: 読み取った資料 (source) を書いてください`);
    if (!ACCOUNTS.has(input.category)) problems.push(`${name}: 科目「${input.category}」は仕入の科目にありません`);
    if (!PAY_METHODS.has(input.payMethod)) problems.push(`${name}: 支払方法「${input.payMethod}」が分かりません`);
    if (input.bookAs && !BOOKS.has(input.bookAs)) problems.push(`${name}: 計上の区分「${input.bookAs}」が分かりません`);
    if (input.bank) for (const b of bankProblems(input.bank)) problems.push(`${name}: 振込先の口座の ${b}`);
    const contact: Partial<Record<ContactField, string>> = {};
    for (const field of FIELDS) {
      const v = checkField(ctx, `new:${key}`, name, field, input[field]);
      if (v !== undefined) contact[field] = v;
    }
    if (input.nonInvoice && contact.registrationNumber) problems.push(`${name}: 非インボイスなのに登録番号があります`);
    const profile: SupplierPayProfile = {};
    if (input.cycle) profile.cycle = input.cycle;
    if (input.feeBearer) profile.feeBearer = input.feeBearer;
    if (input.fee != null && Number.isFinite(input.fee)) profile.fee = Math.max(0, Math.round(input.fee));
    if (input.bankFeeBearer) profile.bankFeeBearer = input.bankFeeBearer;
    if (input.nonInvoice) profile.nonInvoice = true;
    if (input.bookAs) profile.bookAs = input.bookAs;
    if (input.bank) profile.bank = { ...input.bank };
    const notes = [clean(input.note), `請求書から登録 (${source})`].filter(Boolean).join("\n");
    created.push({
      name,
      action: "create",
      source,
      values: {
        name,
        kana: input.kana ? kanaForSave(input.kana) : undefined,
        kind: input.kind ?? "supplier",
        category: input.category,
        payMethod: input.payMethod,
        paymentTerms: "月末締め 翌月末払い",
        closingDay: DEFAULT_SUPPLIER_TERMS.closingDay,
        payMonthOffset: DEFAULT_SUPPLIER_TERMS.payMonthOffset ?? undefined,
        payDay: DEFAULT_SUPPLIER_TERMS.payDay,
        bankInfo: clean(input.bankInfo) || undefined,
        ...contact,
        notes,
        payProfile: profile,
        active: true,
      },
    });
  }
  return { rows, created, problems };
}

export interface SupplierContactWrite {
  supplier: Supplier;
  row: SupplierContactRow;
  changes: { field: string; before: string | null; after: string }[];
}

/** 空の項目を入れる・確かめた値で置き換える (呼ぶ側で mutate と変更履歴)。入れた仕入先と項目を返す */
export function applySupplierContacts(db: Pick<Database, "suppliers">, plan: SupplierContactsPlan, now: string): SupplierContactWrite[] {
  const out: SupplierContactWrite[] = [];
  for (const row of plan.rows) {
    const s = row.supplierId ? db.suppliers.find((x) => x.id === row.supplierId) : undefined;
    if (!s) continue;
    const changes: SupplierContactWrite["changes"] = [];
    for (const f of row.fills) {
      if (clean(s[f.field])) continue; // 確認のあとに人が入れた値は変えない
      s[f.field] = f.value;
      changes.push({ field: f.field, before: null, after: f.value });
    }
    for (const r of row.replaces) {
      if (clean(s[r.field]) !== r.current) continue; // 確認のあとに変わっていれば変えない
      s[r.field] = r.value;
      changes.push({ field: r.field, before: r.current, after: r.value });
    }
    if (row.category && s.category === row.category.current) {
      s.category = row.category.value;
      changes.push({ field: "category", before: row.category.current, after: row.category.value });
    }
    if (row.bankFeeBearer && s.payProfile?.bankFeeBearer === row.bankFeeBearer.current) {
      s.payProfile = { ...(s.payProfile ?? {}), bankFeeBearer: row.bankFeeBearer.value };
      const L = { ours: "当方負担", theirs: "先方負担" };
      changes.push({ field: "payProfile.bankFeeBearer", before: row.bankFeeBearer.current ? L[row.bankFeeBearer.current] : null, after: L[row.bankFeeBearer.value] });
    }
    if (row.noteDrops.length || row.noteAdd) {
      const before = s.notes ?? null;
      let lines = (s.notes ?? "").split("\n").filter((l) => !row.noteDrops.includes(l));
      if (row.noteAdd && !lines.join("\n").includes(row.noteAdd)) lines = [...lines, row.noteAdd];
      const after = lines.filter(Boolean).join("\n");
      if (after !== (before ?? "")) {
        s.notes = after || undefined;
        changes.push({ field: "notes", before, after });
      }
    }
    if (!changes.length) continue;
    s.updatedAt = now;
    out.push({ supplier: s, row, changes });
  }
  return out;
}

/** 新しい仕入先を登録する (同じ名前の仕入先が登録のあとにできていれば作らない) */
export function applyNewSuppliers(db: Pick<Database, "suppliers">, plan: SupplierContactsPlan, newId: () => string, now: string): Supplier[] {
  const out: Supplier[] = [];
  for (const c of plan.created) {
    if (c.action !== "create" || !c.values) continue;
    if (db.suppliers.some((x) => supplierKey(x.name) === supplierKey(c.name))) continue;
    const s: Supplier = { id: newId(), ...structuredClone(c.values), createdAt: now, updatedAt: now };
    db.suppliers.push(s);
    out.push(s);
  }
  return out;
}
