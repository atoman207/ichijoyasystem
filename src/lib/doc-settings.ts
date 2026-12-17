import type { Database } from "@/lib/db/types";
import { DEFAULT_TATAMI_CARE, TATAMI_CARE_ORDER, type TatamiCareSettings } from "./tatami-care";

/**
 * 帳票 (見積書・請求書・領収書の PDF) に載せる会社情報
 * ------------------------------------------------------------
 * 設定 → 帳票 で管理者が入力し、settings テーブルの id = "documents" に保存する。
 * 登録番号・振込先などの実際の値はコードに書かない (公開リポジトリのため)。未入力の項目は帳票に出さない
 */

export interface BankAccount {
  bank: string;
  branch: string;
  /** 普通 / 当座 */
  type: string;
  number: string;
  /** 口座名義 (例: 株式会社 一畳屋) */
  holder: string;
  /** 口座名義のカナ (振込のときの受取人名。例: カ）イチジョウヤ)。空は印字しない */
  holderKana?: string;
}

export interface DocumentSettings {
  companyName: string;
  /** 本部の郵便番号・住所・電話 (空なら店舗マスタの本部を使う) */
  postalCode: string;
  address: string;
  tel: string;
  fax: string;
  email: string;
  website: string;
  /** 適格請求書発行事業者の登録番号 (T + 13 桁) */
  registrationNumber: string;
  /** 帳票に担当店舗の住所・電話も載せる */
  showStore: boolean;
  bankAccounts: BankAccount[];
  /** 見積の有効期限 (日数) */
  quoteValidDays: number;
  /** 請求書の支払期限 (発行日からの日数) */
  paymentDays: number;
  /** 見積書の定型の備考 */
  quoteNote: string;
  /** 請求書の定型の備考 */
  invoiceNote: string;
  /**
   * FAX 送付状の送信元 (お客様のご要望 2026-12-17「■4」: 会社名は「一畳屋」だけ・住所は合志店・FAX 番号は全店共通・施工担当店舗は会社名と住所の下に)。
   * faxCoverStoreId = 住所・電話を使う店舗。faxCoverTel / faxCoverFax が空なら、その店舗の電話・店舗の FAX 番号 (FAX 送受信 → 店舗の FAX 番号)
   */
  faxCoverCompany: string;
  faxCoverStoreId: string;
  faxCoverTel: string;
  faxCoverFax: string;
  /**
   * 請求書の余白に載せる畳のお手入れ方法 (お客様のご要望 2026-12-17 夜「■5」)。施工した畳の種類 (い草・樹脂・和紙) ごとの文。
   * 空にした種類は載せない。enabled = false で載せない
   */
  tatamiCare: TatamiCareSettings;
}

export const DOCUMENT_SETTINGS_ID = "documents";

export function defaultDocumentSettings(db: Pick<Database, "stores">): DocumentSettings {
  const hq = db.stores.find((s) => s.id === "hq");
  return {
    companyName: "株式会社一畳屋",
    postalCode: hq?.postalCode ?? "",
    address: hq?.address ?? "",
    tel: hq?.phone ?? "",
    fax: "",
    email: "",
    website: "",
    registrationNumber: "",
    showStore: true,
    bankAccounts: [],
    quoteValidDays: 30,
    paymentDays: 30,
    quoteNote: "本見積の有効期限内にご用命ください。施工日程はご注文後にご相談のうえ決定いたします。",
    invoiceNote: "お振込手数料はお客様にてご負担くださいますようお願いいたします。",
    faxCoverCompany: "一畳屋",
    faxCoverStoreId: db.stores.find((s) => s.id === "koshi")?.id ?? db.stores.find((s) => s.kind !== "hq")?.id ?? "",
    faxCoverTel: "",
    faxCoverFax: "",
    tatamiCare: { enabled: true, texts: { ...DEFAULT_TATAMI_CARE } },
  };
}

const str = (v: unknown, max = 300): string | undefined => (typeof v === "string" ? v.trim().slice(0, max) : undefined);
const int = (v: unknown, min: number, max: number): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : undefined;
};

/** 保存された値 (古い形・欠けた値を含む) を既定値と合わせて読む */
export function documentSettings(db: Pick<Database, "stores" | "settings">): DocumentSettings {
  const d = defaultDocumentSettings(db);
  const v = (db.settings ?? []).find((s) => s.id === DOCUMENT_SETTINGS_ID)?.value ?? {};
  const banks = Array.isArray(v.bankAccounts)
    ? (v.bankAccounts as Record<string, unknown>[])
        .map((b) => ({ bank: str(b?.bank, 60) ?? "", branch: str(b?.branch, 60) ?? "", type: str(b?.type, 10) ?? "普通", number: str(b?.number, 20) ?? "", holder: str(b?.holder, 80) ?? "", ...(str(b?.holderKana, 80) ? { holderKana: str(b?.holderKana, 80) } : {}) }))
        .filter((b) => b.bank && b.number)
    : d.bankAccounts;
  return {
    companyName: str(v.companyName, 80) || d.companyName,
    postalCode: str(v.postalCode, 10) ?? d.postalCode,
    address: str(v.address, 120) ?? d.address,
    tel: str(v.tel, 30) ?? d.tel,
    fax: str(v.fax, 30) ?? d.fax,
    email: str(v.email, 120) ?? d.email,
    website: str(v.website, 120) ?? d.website,
    registrationNumber: str(v.registrationNumber, 20) ?? d.registrationNumber,
    showStore: typeof v.showStore === "boolean" ? v.showStore : d.showStore,
    bankAccounts: banks,
    quoteValidDays: int(v.quoteValidDays, 1, 365) ?? d.quoteValidDays,
    paymentDays: int(v.paymentDays, 0, 365) ?? d.paymentDays,
    quoteNote: str(v.quoteNote, 600) ?? d.quoteNote,
    invoiceNote: str(v.invoiceNote, 600) ?? d.invoiceNote,
    faxCoverCompany: str(v.faxCoverCompany, 80) || d.faxCoverCompany,
    faxCoverStoreId: typeof v.faxCoverStoreId === "string" && db.stores.some((s) => s.id === v.faxCoverStoreId) ? v.faxCoverStoreId : d.faxCoverStoreId,
    faxCoverTel: str(v.faxCoverTel, 30) ?? d.faxCoverTel,
    faxCoverFax: str(v.faxCoverFax, 30) ?? d.faxCoverFax,
    tatamiCare: readTatamiCare(v.tatamiCare, d.tatamiCare),
  };
}

function readTatamiCare(v: unknown, d: TatamiCareSettings): TatamiCareSettings {
  if (!v || typeof v !== "object") return d;
  const o = v as { enabled?: unknown; texts?: Record<string, unknown> };
  const texts = { ...d.texts };
  for (const k of TATAMI_CARE_ORDER) {
    const t = str(o.texts?.[k], 1200);
    // 見本到着前の仮の文が設定に残っていれば、いまの既定文に差し替える (人が直した文はそのまま)
    if (t !== undefined) texts[k] = isPlaceholderCareText(t) ? d.texts[k] : t;
  }
  return { enabled: typeof o.enabled === "boolean" ? o.enabled : d.enabled, texts };
}

/** 2026-12-17 の見本到着前に入れていた仮の文 (先頭だけ照合) */
function isPlaceholderCareText(t: string): boolean {
  return t.startsWith("・ふだんのお掃除は、");
}

/** 登録番号の形 (T + 13 桁)。空は「未設定」として許す */
export function validRegistrationNumber(v: string): boolean {
  return v === "" || /^T\d{13}$/.test(v);
}
