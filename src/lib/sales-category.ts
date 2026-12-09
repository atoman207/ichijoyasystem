import { autoItemCategory, isShojiNew, lineKind } from "@/lib/line-kind";

/**
 * 売上区分 (発注書の明細・仕入先の請求書の明細の区分)
 * ------------------------------------------------------------
 * お客様のご要望 (2026-12-08「発注書の様式と売上区分について」): 試算表は売上を
 * 畳 / 襖 (障子・網戸を含む) / カーテン (カーテンレール・ブラインド・ロールスクリーンを含む) / リフォーム / 自社商品 / 諸経費
 * の区分で管理し、材料費も同じ区分で分けている。発注する材料がどの売上区分に紐付くかを発注書に書き、仕入先にも請求書の明細に
 * 書いていただくことで、請求書の読み取りのときに材料費の区分・店舗別の仕訳を自動で決める。
 * - 区分の ID は管理会計の品目 (src/lib/mgmt/categories.ts) と同じ。名前は db.itemCategories で変えられるため、ここは発注書・請求書に書く短い呼び名
 * - 障子の新調は外注のためリフォーム、網戸の新調は採寸・設置を当社で行うため襖 (line-kind.ts の isShojiNew)
 * ブラウザーとサーバーの両方から使う (import は line-kind だけ)
 */

/**
 * 発注書で選ぶ区分 (お客様の試算表の 6 区分・この順) + 経費の 2 区分。
 * 消耗品・販促 (お客様のご要望 2026-12-09「■4」) は売上の区分ではなく経費 (案分経費)。
 * 管理会計の品目には入れない (見積の明細の品目・材料費の区分には使わない = EXPENSE_CATEGORY_IDS)
 */
export const SALES_CATEGORY_IDS = ["tatami", "fusuma", "curtain", "reform", "own", "misc", "consumable", "promo"] as const;

/** 経費の区分 (材料費にしない。仕入の科目は 消耗品費・販売促進費、管理会計は案分経費) */
export const EXPENSE_CATEGORY_IDS = ["consumable", "promo"] as const;

export function isExpenseCategory(id: string | undefined): boolean {
  return Boolean(id) && (EXPENSE_CATEGORY_IDS as readonly string[]).includes(id!);
}

/** 発注書・請求書に書く短い呼び名 */
export const SALES_CATEGORY_SHORT: Record<string, string> = {
  tatami: "畳",
  fusuma: "襖",
  curtain: "カーテン",
  reform: "リフォーム",
  own: "自社商品",
  misc: "諸経費",
  consumable: "消耗品",
  promo: "販促",
  other: "その他",
};

/** 区分に含まれるもの (画面の説明) */
export const SALES_CATEGORY_NOTE: Record<string, string> = {
  tatami: "畳表・畳縁・畳床・副資材",
  fusuma: "障子・網戸を含む (網戸の新調も)",
  curtain: "カーテンレール・ブラインド・ロールスクリーンを含む",
  reform: "クロス・内装工事・障子の新調 (外注)",
  own: "ミニ畳など自社の商品",
  misc: "送料・処分費など",
  consumable: "店舗・工場で使う消耗品 (材料費にしない)",
  promo: "チラシ・ハガキ・ノベルティなど (材料費にしない)",
};

export function salesCategoryShort(id: string | undefined, names?: Record<string, string>): string {
  if (!id) return "";
  return SALES_CATEGORY_SHORT[id] ?? names?.[id] ?? id;
}

/** 区分の選択肢 (画面)。設定の品目の名前を添える */
export function salesCategoryOptions(names?: Record<string, string>): { id: string; label: string; note: string }[] {
  return SALES_CATEGORY_IDS.map((id) => ({ id, label: SALES_CATEGORY_SHORT[id], note: names?.[id] && names[id] !== SALES_CATEGORY_SHORT[id] ? names[id] : SALES_CATEGORY_NOTE[id] }));
}

/** 発注書の明細の区分として使えるか (6 区分 + 設定で足した品目) */
export function isSalesCategory(id: string | undefined, extra: string[] = []): id is string {
  return Boolean(id) && ((SALES_CATEGORY_IDS as readonly string[]).includes(id!) || id === "other" || extra.includes(id!));
}

const CURTAIN_RELATED = /カーテン|ブラインド|ロール\s*スクリーン|プリーツ\s*スクリーン|バーチカル|(?:カーテン|ドレープ)?レール|ランナー|タッセル|フック/;
const OWN_PRODUCT = /ミニ畳|自社商品|置き畳|飾り畳/;
const MISC_WORDS = /送料|運賃|配送料|荷造|手数料|処分費|廃材処分|代引/;

/**
 * 品名・仕様 (と商品マスタの分類) から区分を決める (決まらなければ undefined)。
 * 見積の明細の品目の自動選択 (autoItemCategory) と同じ判定 + 発注の材料の言葉 (カーテンレール・自社商品・送料)
 */
export function textSalesCategory(name: string | undefined, spec?: string, productCategory?: string): string | undefined {
  const t = `${name ?? ""} ${spec ?? ""}`.normalize("NFKC");
  if (!t.trim()) return undefined;
  if (OWN_PRODUCT.test(t)) return "own";
  const auto = autoItemCategory(name, spec, productCategory);
  if (auto) return auto;
  if (CURTAIN_RELATED.test(t) && !/サッシ|戸車|建具|引戸|引き戸|襖|障子|網戸/.test(t)) return "curtain";
  if (MISC_WORDS.test(t)) return "misc";
  const k = lineKind(name, spec, productCategory)?.kind;
  return k === "misc" ? "misc" : undefined;
}

/** 材料発注の材料の種類 (MaterialOrderCategory) → 区分 (案件の見積の明細がないとき) */
export function materialSalesCategory(category: string, name: string, spec?: string): string | undefined {
  switch (category) {
    case "fusuma":
    case "amido":
    case "hikite":
      return "fusuma";
    case "shoji":
      return isShojiNew(name.replace(/\((新調)\)/, " $1 "), spec) || /新調/.test(name) ? "reform" : "fusuma";
    case "curtain":
      return "curtain";
    case "cloth":
    case "reform":
      return "reform";
    case "tatami":
      return "tatami";
    default:
      return textSalesCategory(name, spec);
  }
}

/**
 * 請求書の明細に書かれた区分 (「襖」「フスマ」「区分: リフォーム」「カーテン類」) → 区分。
 * 区分の欄の文字だけを読む (品名の判定は textSalesCategory)。決まらなければ undefined
 */
export function writtenSalesCategory(text: string | undefined): string | undefined {
  const t = (text ?? "").normalize("NFKC").replace(/^\s*(?:売上)?区分\s*[:：]?\s*/, "").replace(/[\s　【】\[\]()（）]/g, "");
  if (!t) return undefined;
  const one = (part: string): string | undefined => {
    if (/^(畳|たたみ|タタミ)/.test(part)) return "tatami";
    if (/^(襖|ふすま|フスマ|障子|網戸|アミ戸)/.test(part)) return "fusuma";
    if (/^(カーテン|ブラインド|ロールスクリーン)/.test(part)) return "curtain";
    if (/^(リフォーム|リホーム|内装|クロス)/.test(part)) return "reform";
    if (/^自社/.test(part)) return "own";
    if (/^(諸経費|経費|送料|その他経費)/.test(part)) return "misc";
    if (/^消耗品/.test(part)) return "consumable";
    if (/^(販促|販売促進)/.test(part)) return "promo";
    return undefined;
  };
  // 「畳・襖」のように 2 つ以上の区分が並んでいれば決めない
  const hits = new Set(t.split(/[・,、/／&＆+＋]|と(?=[畳襖カリ自諸])/).filter(Boolean).map(one));
  return hits.size === 1 && !hits.has(undefined) ? [...hits][0] : undefined;
}

/**
 * 区分 → 仕入の勘定科目 (お使いの買掛一覧の科目。constants.ts の PURCHASE_ACCOUNTS にあるもの)。
 * 協力業者 (外注) のリフォーム・自社商品は外注の科目。消耗品 = 消耗品費・販促 = 販売促進費。諸経費は決めない (前回の科目のまま)
 */
export function salesCategoryAccount(category: string | undefined, partner = false): string | undefined {
  switch (category) {
    case "tatami":
      return "畳材料";
    case "fusuma":
      return "襖材料";
    case "curtain":
      return "カーテン材料";
    case "reform":
      return partner ? "リフォーム外注" : "リフォーム材料";
    case "own":
      return partner ? "自社商品外注費" : "自社商品材料";
    case "consumable":
      return "消耗品費";
    case "promo":
      return "販売促進費";
    default:
      return undefined;
  }
}

/** 文の中の発注番号 (PO-2026-0012。全角・空白・ハイフンの揺れを直す)。見つからなければ空の配列 */
export function poNumbersIn(text: string | undefined): string[] {
  const t = (text ?? "").normalize("NFKC").toUpperCase();
  const out: string[] = [];
  for (const m of t.matchAll(/P\s*O\s*[-‐ー−―_ ]?\s*(\d{4})\s*[-‐ー−―_ ]\s*(\d{1,6})/g)) out.push(`PO-${m[1]}-${m[2].padStart(4, "0")}`);
  return [...new Set(out)];
}
