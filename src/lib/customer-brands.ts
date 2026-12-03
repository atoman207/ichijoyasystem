import type { Customer, Database, Inquiry, Order, Quote } from "@/lib/db/types";
import { brandInTexts, brandsOf, companyKey, type CustomerBrand } from "@/lib/company-name";
import { siteChainOf, type SiteChain } from "@/lib/maps/case-site";

/**
 * 案件の事業名 (屋号) と、請求書などへの明記 (お客様のご要望 2026-12-03「■1」: 快建設とクレバリーは同じ会社。顧客は 1 つにまとめ、
 * クレバリーの案件は請求書にクレバリーであることを明記する = 社内総合マニュアル)
 * ------------------------------------------------------------
 * - 会社の事業名は顧客のタグ「事業名:名前/読み取りの言葉」(src/lib/company-name.ts。表・列は増やさない)
 * - 案件がどの事業か: 人が選んだ事業 (settings の id = case_brands: 記録の ID → 事業名 / "none") → なければ案件の文
 *   (受注・見積・問い合わせの件名・現場・施工内容・お名前・内容) に事業名の言葉があるか
 * - 請求書・納品書・見積書の「現場」(まとめ請求は案件ごとの行の「現場」) に「○○の現場」と印字する
 * サーバー・テスト共通 (サーバー専用の import をしない)
 */

export const CASE_BRANDS_ID = "case_brands";
export const NO_BRAND = "none";

type BrandDb = Pick<Database, "inquiries" | "quotes" | "orders" | "customers" | "settings">;

function chosen(db: Pick<Database, "settings">): Record<string, string> {
  const v = (db.settings ?? []).find((s) => s.id === CASE_BRANDS_ID)?.value?.cases;
  return v && typeof v === "object" ? (v as Record<string, string>) : {};
}

export interface CaseBrand {
  /** この会社の事業 (空なら事業のない会社 = 画面に出さない) */
  brands: CustomerBrand[];
  /** この案件の事業名 */
  brand?: string;
  /** chosen = 人が選んだ / auto = 案件の文から / none = 事業なし */
  source: "chosen" | "auto" | "none";
  /** 案件の文に書かれている事業 (人が選ぶ前の自動の値) */
  auto?: string;
}

const textsOf = (c: SiteChain): (string | undefined)[] => {
  const o: Order | undefined = c.order;
  const q: Quote | undefined = c.quote;
  const i: Inquiry | undefined = c.inquiry;
  return [o?.title, o?.siteAddress, o?.workDetails, q?.title, q?.siteAddress, q?.workDetails, q?.notes, i?.contactName, i?.summary, i?.detail, i?.siteAddress, i?.intake?.name];
};

/** 案件の事業 (受注・見積・問い合わせのどの ID でも) */
export function caseBrandOf(db: BrandDb, recordId: string | undefined, customerOf?: Customer): CaseBrand {
  const chain = siteChainOf(db, recordId);
  const customerId = chain.order?.customerId ?? chain.quote?.customerId ?? chain.inquiry?.customerId;
  const customer = customerOf ?? (customerId ? db.customers.find((c) => c.id === customerId) : undefined);
  const brands = brandsOf(customer);
  if (!brands.length) return { brands, source: "none" };
  const auto = brandInTexts(brands, textsOf(chain))?.name;
  const map = chosen(db);
  for (const rec of [chain.order, chain.quote, chain.inquiry]) {
    const v = rec ? map[rec.id] : undefined;
    if (!v) continue;
    if (v === NO_BRAND) return { brands, source: "chosen", auto };
    if (brands.some((b) => b.name === v)) return { brands, brand: v, source: "chosen", auto };
  }
  return { brands, brand: auto, source: auto ? "auto" : "none", auto };
}

/** 帳票の「現場」の文字 (事業名を明記する)。現場の文字にもう事業名が書かれていればそのまま */
export function siteWithBrand(brand: string | undefined, site: string | undefined): string | undefined {
  const t = site?.trim() || undefined;
  if (!brand) return t;
  if (t && companyKey(t).includes(companyKey(brand))) return t;
  return t ? `${brand}の現場　${t}` : `${brand}の現場`;
}

/** 人が選んだ事業を残す (mutate の中で呼ぶ)。value = 事業名 / "none" (事業なし) / "" (自動に戻す)。案件のつながりのほかの記録の選択は消す */
export function setCaseBrand(db: Database, recordId: string, value: string, opts: { by: string; at: string }): { before?: string; after?: string } {
  const before = caseBrandOf(db, recordId).brand;
  const cases = { ...chosen(db) };
  const chain = siteChainOf(db, recordId);
  for (const rec of [chain.order, chain.quote, chain.inquiry]) if (rec) delete cases[rec.id];
  if (value) cases[recordId] = value;
  const row = db.settings.find((s) => s.id === CASE_BRANDS_ID);
  if (row) Object.assign(row, { value: { ...row.value, cases }, updatedBy: opts.by, updatedAt: opts.at });
  else db.settings.push({ id: CASE_BRANDS_ID, value: { cases }, updatedBy: opts.by, updatedAt: opts.at });
  return { before, after: caseBrandOf(db, recordId).brand };
}
