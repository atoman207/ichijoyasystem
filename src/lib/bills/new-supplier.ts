import type { CapturedDocument, Database, PurchasePayMethod, SupplierKind } from "@/lib/db/types";
import { PURCHASE_ACCOUNTS } from "@/lib/constants";
import { normFax } from "@/lib/fax/numbers";
import { billFields, billMeta, normRegistration, registrationsIn } from "@/lib/bills/inbox";
import { billService } from "@/lib/bills/mail-kind";
import { salesCategoryAccount, textSalesCategory } from "@/lib/sales-category";
import { ownDigits, type NewSupplierInput } from "@/lib/payables/supplier-contacts";
import { ACCOUNT_TYPE_LABEL, type AccountType, type PayeeBank } from "@/lib/payables/zengin";

/**
 * 仕入先マスタにない請求書の発行元を、請求書の読み取りから新しく登録する
 * (お客様のご要望 2026-12-09「■1」: まだ登録されていない仕入先 (出田実業様など) は、請求書を読み込んで、その情報をもとに仕入先マスタに新規登録)
 * ------------------------------------------------------------
 * - 初期値: AI の読み取り (請求元の郵便番号・住所・電話・FAX・メール・振込先。ocr.ts の supplier_invoice) →
 *   なければ PDF の文字 (受信箱の text) の「TEL」「FAX」の番号・登録番号 (T + 13 桁)、メールの差出人のアドレス
 * - 一畳屋の番号 (店舗の電話・帳票の電話と FAX) は初期値にしない (宛先の欄を読み違えても入れない)
 * - 登録の決まりは請求書からの仕入先の登録 (supplier-contacts.ts の planSupplierContacts の create) と同じ:
 *   同じ名前の仕入先があれば作らない・番号と登録番号の形・ほかの仕入先と同じ FAX・登録番号を断る・支払条件は月末締め 翌月末払い
 * - 振込先は銀行コード・支店コードまで分かれば口座 (総合振込に使える形)、分からなければ振込先の文 (bankInfo) に残す
 */

export interface SupplierDraft {
  name: string;
  kana: string;
  kind: SupplierKind;
  category: string;
  payMethod: PurchasePayMethod;
  registrationNumber: string;
  nonInvoice: boolean;
  postalCode: string;
  address: string;
  phone: string;
  fax: string;
  email: string;
  bankName: string;
  bankCode: string;
  bankBranch: string;
  branchCode: string;
  bankType: AccountType;
  bankNumber: string;
  bankHolder: string;
  /** 請求書から入れた項目 (画面の説明) */
  found: string[];
  /** 変更履歴に残す資料の名前 */
  source: string;
}

const str = (v: unknown): string => (typeof v === "string" ? v.normalize("NFKC").replace(/\s+/g, " ").trim() : "");

const NUMBER_AFTER = "\\s*(?:番号)?\\s*[:：.]?\\s*(0\\d{1,4}\\s*[-‐ー−()（）]?\\s*\\d{1,4}\\s*[-‐ー−()（）]?\\s*\\d{3,4})";
const TEL_RE = new RegExp(`(?:TEL|Tel|tel|電話|☎|℡)${NUMBER_AFTER}`, "g");
const FAX_RE = new RegExp(`(?:FAX|Fax|fax|ファックス|ファクス)${NUMBER_AFTER}`, "g");
const MAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** 文の中の「TEL」「FAX」の番号 (一畳屋の番号を除く最初の番号) */
export function labeledNumber(text: string | undefined, kind: "tel" | "fax", own: Set<string>): string {
  const t = (text ?? "").normalize("NFKC");
  for (const m of t.matchAll(kind === "tel" ? TEL_RE : FAX_RE)) {
    const d = normFax(m[1]);
    if (/^0\d{9,10}$/.test(d) && !own.has(d)) return m[1].replace(/\s+/g, "");
  }
  return "";
}

/** 預金種目の文字 → 全銀協の種目 */
export function accountTypeOf(v: string | undefined): AccountType {
  const t = str(v);
  if (/当座/.test(t)) return "2";
  if (/貯蓄/.test(t)) return "4";
  return "1";
}

/** 明細の品名から、いつもの科目の案 (畳材料・襖材料など。決まらなければ 仕入高) */
export function guessAccount(items: { name: string; spec?: string }[]): string {
  const count = new Map<string, number>();
  for (const i of items) {
    const a = salesCategoryAccount(textSalesCategory(i.name, i.spec));
    if (a) count.set(a, (count.get(a) ?? 0) + 1);
  }
  const best = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  return best && (PURCHASE_ACCOUNTS as readonly string[]).includes(best) ? best : "仕入高";
}

/** 請求書 (取込書類・受信箱) から、新しい仕入先の初期値を作る */
export function supplierDraftFromBill(db: Pick<Database, "stores" | "settings">, doc: Pick<CapturedDocument, "extracted" | "fileName" | "uploadedAt">): SupplierDraft {
  const x = (doc.extracted ?? {}) as Record<string, unknown>;
  const f = billFields(doc);
  const m = billMeta(doc);
  const own = ownDigits(db);
  const found: string[] = [];
  const pick = (label: string, ai: string, fallback = ""): string => {
    const v = ai || fallback;
    if (v) found.push(label);
    return v;
  };
  const notOwn = (v: string) => (v && own.has(normFax(v)) ? "" : v);
  const text = m?.text;
  const registration = normRegistration(str(x.registrationNumber)) ?? registrationsIn(text)[0] ?? "";
  // メールの差出人 (請求書のサービス・なりすましの疑いのあるメールは使わない)
  const fromMail = m?.fromAddress && !m.spoofed && !billService({ fromAddress: m.fromAddress, fromName: m.from }) ? m.fromAddress.toLowerCase() : "";
  const textMail = [...(text ?? "").normalize("NFKC").matchAll(MAIL_RE)].map((r) => r[0].toLowerCase()).find((a) => !/ichijoya/.test(a)) ?? "";
  const items = f.items.map((i) => ({ name: i.name, spec: i.spec }));
  const draft: SupplierDraft = {
    name: pick("名前", str(x.supplier) || f.supplierName || ""),
    kana: "",
    kind: "supplier",
    category: guessAccount(items),
    payMethod: "transfer",
    registrationNumber: pick("登録番号", registration),
    nonInvoice: false,
    postalCode: pick("郵便番号", str(x.supplierPostalCode).replace(/^〒\s*/, "")),
    address: pick("住所", str(x.supplierAddress)),
    phone: pick("電話", notOwn(str(x.supplierPhone)), labeledNumber(text, "tel", own)),
    fax: pick("FAX", notOwn(str(x.supplierFax)), labeledNumber(text, "fax", own)),
    email: pick("メール", str(x.supplierEmail).toLowerCase(), fromMail || textMail),
    bankName: pick("振込先の銀行", str(x.bankName)),
    bankCode: "",
    bankBranch: pick("振込先の支店", str(x.bankBranch)),
    branchCode: "",
    bankType: accountTypeOf(str(x.bankAccountType)),
    bankNumber: pick("口座番号", str(x.bankAccountNumber).replace(/\D/g, "")),
    bankHolder: pick("口座名義", str(x.bankAccountHolder)),
    found: [],
    source: `請求書「${doc.fileName}」(${String(m?.receivedAt ?? doc.uploadedAt ?? "").slice(0, 10)})`,
  };
  draft.found = found.filter((v, i) => found.indexOf(v) === i);
  return draft;
}

/** 画面のフォーム → 登録の入力 (supplier-contacts.ts の create)。振込先はコードまでそろえば口座、そうでなければ文 */
export function supplierInputFromForm(get: (k: string) => string): { input: NewSupplierInput; problems: string[] } {
  const problems: string[] = [];
  const v = (k: string) => get(k).normalize("NFKC").replace(/\s+/g, " ").trim();
  const name = v("name").slice(0, 100);
  const kind: SupplierKind = v("kind") === "partner" ? "partner" : "supplier";
  const payMethod = (["transfer", "bulk_transfer", "cash", "card", "debit", "other"] as const).find((p) => p === v("payMethod")) ?? "transfer";
  const bankCode = v("bankCode").replace(/\D/g, "");
  const branchCode = v("branchCode").replace(/\D/g, "");
  const number = v("bankNumber").replace(/\D/g, "");
  const holder = v("bankHolder");
  const typeRaw = v("bankType");
  const type: AccountType = typeRaw === "2" || typeRaw === "4" || typeRaw === "9" ? typeRaw : "1";
  const bankName = v("bankName");
  const branchName = v("bankBranch");
  let bank: PayeeBank | undefined;
  if (bankCode || branchCode) {
    if (!/^\d{4}$/.test(bankCode)) problems.push("銀行コードは 4 桁の数字で入れてください (分からなければ空欄のまま)");
    if (!/^\d{3}$/.test(branchCode)) problems.push("支店コードは 3 桁の数字で入れてください (分からなければ空欄のまま)");
    if (!number || !holder) problems.push("銀行コード・支店コードを入れるときは、口座番号と口座名義も入れてください");
    if (!problems.length) bank = { bankCode, bankName: bankName || undefined, branchCode, branchName: branchName || undefined, type, number: number.padStart(7, "0"), holder };
  }
  const bankInfo = [bankName, branchName, (bankName || branchName || number) && ACCOUNT_TYPE_LABEL[type], number, holder].filter(Boolean).join(" ");
  const input: NewSupplierInput = {
    name,
    kana: v("kana") || undefined,
    kind,
    category: v("category") || "仕入高",
    payMethod,
    registrationNumber: v("registrationNumber") || undefined,
    nonInvoice: get("nonInvoice") === "1",
    postalCode: v("postalCode") || undefined,
    address: v("address") || undefined,
    phone: v("phone") || undefined,
    fax: v("fax") || undefined,
    email: v("email") || undefined,
    bank,
    bankInfo: bankInfo || undefined,
    source: v("source").slice(0, 120) || "請求書",
  };
  if (!name) problems.push("仕入先の名前を入れてください");
  return { input, problems };
}
