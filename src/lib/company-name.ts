import type { Customer } from "@/lib/db/types";
import { nameKey } from "@/lib/name-key";

/**
 * 会社名の照合と事業名 (お客様のご要望 2026-12-03「■1 法人顧客の重複登録」)
 * ------------------------------------------------------------
 * 同じ会社が案件ごとに別の顧客として登録されていた (「○○ハウス 現場の名前」「現場の名前 (住所の欄に会社名)」など)。
 * 会社は 1 つの顧客にまとめ、現場は案件の現場住所に持つ。新しく登録するときに、登録済みの会社の名前を含む名前を見つけて知らせる。
 * - companyKey: (株)・株式会社・空白・字体・かな・大文字小文字のゆれをそろえた会社名
 * - companyHit: 入力したお名前 (や住所の欄) が、登録済みの会社の名前と同じ / 会社の名前で始まる / 会社の名前を含む / 会社の事業名を含む
 * - 事業名 (屋号): 1 つの会社の中の事業 (例: 会社の住宅事業のブランド名)。顧客のタグ「事業名:名前/読み取りの言葉」に持つ
 *   (表・列は増やさない。顧客の検索・統合・変更履歴はタグと同じ)。請求書・見積書・納品書の「現場」に明記する (src/lib/customer-brands.ts)
 * import は型と name-key だけ (画面・サーバー・テスト共通)
 */

/** 会社名をそろえる (照合のためだけ) */
export const companyKey = (name: string | undefined): string => nameKey(name ?? "").toLowerCase().replace(/ゖ/g, "け");

/** 法人格の書かれた名前 (株式会社・(有) など) */
const LEGAL_RE = /株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|一般財団法人|公益社団法人|公益財団法人|社会福祉法人|医療法人|学校法人|宗教法人|特定非営利活動法人|[NＮ][PＰ][OＯ]法人|[(（]\s*[株有合資名同]\s*[)）]|㈱|㈲|㈳|㈾/;
export const hasLegalForm = (name: string | undefined): boolean => LEGAL_RE.test(name ?? "");

/** 会社・施設によくある言葉 */
const WORD_RE = /工務店|建設|建築|ハウス|ホーム|住宅|不動産|商店|商会|設計|病院|医院|クリニック|歯科|神社|保育|学校|幼稚園|公民館|センター|会館|旅館|ホテル|リフォーム|産業|工業|塗装|設備|電気|事務所|施設|企画|商事|興産|役所|役場|大学|協会|教会|組合|団地|運営委員会|プランニング|管財|地所|物産/;
export const looksLikeCompany = (name: string | undefined): boolean => hasLegalForm(name) || WORD_RE.test(name ?? "");

/** 会社名だけでは 1 つに決まらない言葉 (これだけの名前では照合しない) */
const GENERIC = new Set(["公民館", "保育園", "幼稚園", "小学校", "中学校", "高校", "大学", "病院", "医院", "くりにっく", "会館", "旅館", "ほてる", "事務所", "一般", "不動産", "せんたあ", "せんた", "団地", "住宅", "建設", "建築", "工務店", "はうす", "ほむ"]);

/** 法人の顧客か (種別が法人・施設、または法人格の書かれた名前) */
export const isCompany = (c: Pick<Customer, "type" | "name">): boolean => c.type === "corporate" || hasLegalForm(c.name);

/* ---------------- 事業名 (屋号) ---------------- */

/** 顧客のタグの頭 (「事業名:クレバリーホーム/クレバリー」のように持つ) */
export const BRAND_TAG = "事業名:";

export interface CustomerBrand {
  /** 請求書などに印字する名前 */
  name: string;
  /** 案件の文 (お名前・件名・現場・内容) にあれば、この事業の案件とみなす言葉 (名前を含む) */
  words: string[];
}

export function brandsOf(c: Pick<Customer, "tags"> | undefined): CustomerBrand[] {
  const out: CustomerBrand[] = [];
  for (const t of c?.tags ?? []) {
    if (!t.startsWith(BRAND_TAG)) continue;
    const [name, ...rest] = t.slice(BRAND_TAG.length).split("/").map((x) => x.trim()).filter(Boolean);
    if (!name || out.some((b) => b.name === name)) continue;
    out.push({ name, words: [...new Set([name, ...rest])] });
  }
  return out;
}

/** タグの文字 (タグは空白・読点で区切るため、その文字は使わない) */
const tagPart = (s: string) => s.normalize("NFKC").replace(/[\s,、/:：]+/g, "").slice(0, 40);
export function brandTag(name: string, words: string[] = []): string | undefined {
  const n = tagPart(name);
  if (!n) return undefined;
  const list = [...new Set(words.map(tagPart).filter((w) => w.length >= 2 && w !== n))].slice(0, 5);
  return `${BRAND_TAG}${[n, ...list].join("/")}`;
}

/** 文の中に事業名の言葉があるか (いちばん長い言葉が当たった事業) */
export function brandInTexts(brands: CustomerBrand[], texts: (string | undefined | null)[]): CustomerBrand | undefined {
  if (!brands.length) return undefined;
  const hay = texts.map((t) => companyKey(t ?? "")).filter(Boolean);
  let best: { b: CustomerBrand; n: number } | undefined;
  for (const b of brands) {
    for (const w of b.words) {
      const k = companyKey(w);
      if (k.length < 2 || !hay.some((h) => h.includes(k))) continue;
      if (!best || k.length > best.n) best = { b, n: k.length };
    }
  }
  return best?.b;
}

/* ---------------- 登録済みの会社との照合 ---------------- */

export type CompanyLevel = "same" | "prefix" | "contains" | "brand";

export interface CompanyHit {
  level: CompanyLevel;
  /** 画面に出す理由 */
  reason: string;
}

/** 顧客ごとの照合の言葉 (名前・種別・タグが変わったら作り直す) */
const keyCache = new WeakMap<object, { sig: string; key: string; company: boolean; like: boolean; brands: { name: string; keys: string[] }[] }>();
function keysOf(c: Pick<Customer, "name" | "type" | "tags">) {
  const sig = `${c.type}|${c.name}|${(c.tags ?? []).filter((t) => t.startsWith(BRAND_TAG)).join(",")}`;
  const hit = keyCache.get(c);
  if (hit && hit.sig === sig) return hit;
  const company = isCompany(c);
  const v = {
    sig,
    key: company ? companyKey(c.name) : "",
    company,
    like: company && looksLikeCompany(c.name),
    brands: company ? brandsOf(c).map((b) => ({ name: b.name, keys: b.words.map(companyKey).filter((k) => k.length >= 3) })) : [],
  };
  keyCache.set(c, v);
  return v;
}

/**
 * 入力したお名前が、登録済みの会社の名前・事業名に当たるかを調べる関数を作る (入力の文字は 1 回だけそろえる。顧客は 2 万件を超える)。
 * 会社名を含むだけの照合は、名前が会社らしいとき (法人格・会社の言葉) だけ (個人のお名前の会社・短い名前の取り違えを防ぐ)
 */
export function companyMatcher(input: string | undefined): (c: Pick<Customer, "name" | "type" | "tags">) => CompanyHit | undefined {
  const x = companyKey(input ?? "");
  if (x.length < 2) return () => undefined;
  return (c) => {
    if (c.type !== "corporate" && !hasLegalForm(c.name)) return undefined;
    const k = keysOf(c);
    if (k.key.length >= 2 && !GENERIC.has(k.key)) {
      if (x === k.key) return { level: "same", reason: "会社名が一致" };
      if (k.like && k.key.length >= 3 && x.startsWith(k.key)) return { level: "prefix", reason: `登録済みの会社「${c.name}」の名前で始まる (現場の名前は案件の現場に入れます)` };
      if (k.like && k.key.length >= 4 && x.includes(k.key)) return { level: "contains", reason: `登録済みの会社「${c.name}」の名前を含む (現場の名前は案件の現場に入れます)` };
    }
    for (const b of k.brands) if (b.keys.some((w) => x.includes(w))) return { level: "brand", reason: `「${b.name}」は登録済みの会社「${c.name}」の事業` };
    return undefined;
  };
}

export const companyHit = (input: string | undefined, c: Pick<Customer, "name" | "type" | "tags">): CompanyHit | undefined => companyMatcher(input)(c);

/** 住所の欄に会社名だけが書かれているかを調べる関数を作る (番地のない文字が、登録済みの会社の名前と同じ・会社の名前で始まる) */
export function companyInAddress(address: string | undefined): (c: Pick<Customer, "name" | "type" | "tags">) => CompanyHit | undefined {
  const t = (address ?? "").normalize("NFKC").trim();
  if (!t || /\d/.test(t)) return () => undefined;
  const match = companyMatcher(t);
  return (c) => {
    const h = match(c);
    return h && h.level !== "contains" ? { level: h.level, reason: `住所の欄に会社名「${c.name}」が書かれています` } : undefined;
  };
}
