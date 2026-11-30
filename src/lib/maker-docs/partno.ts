/**
 * 商品資料の検索 (オプション機能「AI によるリフォーム見積の作成」第 2 段階) の、メーカー名・品番の扱い (import なし。テストは npm run test:costing)
 * ------------------------------------------------------------
 * - 品番の書き方のゆれ: 全角・半角、ハイフン・空白の有無、色・サイズの記号 (末尾の「-SC」「 W」「(ブラック)」など) → 検索に使う書き方の候補
 * - メーカーの公式サイト (既定の一覧。設定の maker_terms で足す・直す) と、お客様への提示に使ってよいか (利用条件の確認)
 */

/** 全角 → 半角・大文字・空白をそろえる */
export function normPartNo(v: string): string {
  return v
    .normalize("NFKC")
    .replace(/[‐‑‒–—―ー－]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

/**
 * 品番の検索の候補 (多い順に試す): そのまま → ハイフン・空白なし → ハイフンを空白に → 末尾の色・サイズの記号を外した本体の品番。
 * 例: 「ＵＢ－１２３４ ＳＣ」→ UB-1234 SC / UB1234SC / UB 1234 SC / UB-1234
 */
export function partNoVariants(raw: string): string[] {
  const n = normPartNo(raw).replace(/[（(][^）)]*[)）]$/, "").trim();
  if (!n) return [];
  const out = [n, n.replace(/[-\s]/g, ""), n.replace(/-/g, " ")];
  // 末尾の色・サイズの記号 (英字 1〜3 文字・「色」「W」の数字) を外した本体
  const base = n.replace(/[-\s](?:[A-Z]{1,3}|[A-Z]?\d{1,2}[A-Z]?|W\d{2,4}|H\d{2,4})$/, "");
  if (base !== n && base.length >= 4) out.push(base, base.replace(/[-\s]/g, ""));
  return [...new Set(out.filter((x) => x.length >= 3))].slice(0, 5);
}

/** URL・メールアドレスからホスト名 (www. を除く) */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** ホストがドメインかそのサブドメインか */
export function hostIn(host: string, domains: string[]): boolean {
  const h = host.toLowerCase().replace(/^www\./, "");
  return domains.some((d) => {
    const x = d.toLowerCase().replace(/^www\./, "");
    return Boolean(x) && (h === x || h.endsWith(`.${x}`));
  });
}

export type PresentUse = "ok" | "ng" | "unknown";
export const PRESENT_LABEL: Record<PresentUse, string> = { ok: "お客様への提示に使える (確認済み)", ng: "お客様への提示に使わない", unknown: "利用条件を確認していない" };
export const PRESENT_SHORT: Record<PresentUse, string> = { ok: "提示 可", ng: "提示 不可", unknown: "利用条件 未確認" };

export interface MakerTerm {
  /** メーカー名 (見積書の書き方。別名は aliases) */
  name: string;
  aliases: string[];
  /** 公式サイトのドメイン (検索はここを優先) */
  domains: string[];
  /** お客様への提示に使ってよいか (メーカーごとの利用条件を確かめて決める) */
  present: PresentUse;
  /** 利用条件のページ・メモ */
  termsUrl?: string;
  note?: string;
}

/** 既定の一覧 (リフォーム・外構でよく使うメーカー)。利用条件はお客様 (一畳屋) が確かめて設定で変える */
export const DEFAULT_MAKERS: MakerTerm[] = [
  { name: "LIXIL", aliases: ["リクシル", "トステム", "INAX", "イナックス", "新日軽", "東洋エクステリア"], domains: ["lixil.co.jp"], present: "unknown" },
  { name: "YKK AP", aliases: ["YKK", "ワイケーケー"], domains: ["ykkap.co.jp"], present: "unknown" },
  { name: "三協アルミ", aliases: ["三協立山", "三協"], domains: ["alumi.st-grp.co.jp", "st-grp.co.jp"], present: "unknown" },
  { name: "TOTO", aliases: ["トートー"], domains: ["toto.co.jp", "toto.jp", "com-et.com"], present: "unknown" },
  { name: "パナソニック", aliases: ["Panasonic", "ナショナル"], domains: ["panasonic.jp", "sumai.panasonic.jp", "panasonic.com"], present: "unknown" },
  { name: "タカラスタンダード", aliases: ["タカラ"], domains: ["takara-standard.co.jp"], present: "unknown" },
  { name: "クリナップ", aliases: ["Cleanup"], domains: ["cleanup.jp"], present: "unknown" },
  { name: "リンナイ", aliases: ["Rinnai"], domains: ["rinnai.co.jp"], present: "unknown" },
  { name: "ノーリツ", aliases: ["NORITZ"], domains: ["noritz.co.jp"], present: "unknown" },
  { name: "四国化成", aliases: ["四国化成建材"], domains: ["shikoku.co.jp", "kenzai.shikoku.co.jp"], present: "unknown" },
  { name: "大建工業", aliases: ["DAIKEN", "ダイケン"], domains: ["daiken.jp"], present: "unknown" },
  { name: "永大産業", aliases: ["EIDAI", "エイダイ"], domains: ["eidai.com"], present: "unknown" },
  { name: "ウッドワン", aliases: ["WOODONE"], domains: ["woodone.co.jp"], present: "unknown" },
  { name: "サンゲツ", aliases: ["SANGETSU"], domains: ["sangetsu.co.jp"], present: "unknown" },
  { name: "リリカラ", aliases: ["LILYCOLOR"], domains: ["lilycolor.co.jp"], present: "unknown" },
  { name: "東リ", aliases: ["TOLI"], domains: ["toli.co.jp"], present: "unknown" },
  { name: "トーソー", aliases: ["TOSO"], domains: ["toso.co.jp"], present: "unknown" },
  { name: "タチカワブラインド", aliases: ["立川ブラインド", "タチカワ"], domains: ["blind.co.jp"], present: "unknown" },
  { name: "ニチベイ", aliases: ["NICHIBEI"], domains: ["nichi-bei.co.jp"], present: "unknown" },
  { name: "ダイキン", aliases: ["DAIKIN"], domains: ["daikin.co.jp"], present: "unknown" },
  { name: "三菱電機", aliases: ["三菱"], domains: ["mitsubishielectric.co.jp"], present: "unknown" },
  { name: "ヨドコウ", aliases: ["ヨド物置", "淀川製鋼所"], domains: ["yodomonooki.jp", "yodoko.co.jp"], present: "unknown" },
  { name: "イナバ物置", aliases: ["稲葉製作所", "イナバ"], domains: ["inaba-ss.co.jp"], present: "unknown" },
  { name: "タカショー", aliases: ["Takasho"], domains: ["takasho.co.jp"], present: "unknown" },
  { name: "ユニソン", aliases: ["UNISON"], domains: ["unison-net.com"], present: "unknown" },
  { name: "文化シヤッター", aliases: ["文化シャッター"], domains: ["bunka-s.co.jp"], present: "unknown" },
];

const s = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

export function cleanMakers(raw: unknown): MakerTerm[] {
  if (!Array.isArray(raw)) return DEFAULT_MAKERS;
  const out = raw.flatMap((x) => {
    const m = (x ?? {}) as Record<string, unknown>;
    const name = s(m.name, 40);
    if (!name) return [];
    const list = (v: unknown) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[、,\s]+/) : []).map((y) => s(y, 60)).filter(Boolean).slice(0, 12);
    const domains = list(m.domains).map((d) => d.toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
    const present: PresentUse = m.present === "ok" || m.present === "ng" ? m.present : "unknown";
    return [{ name, aliases: list(m.aliases), domains, present, ...(s(m.termsUrl, 300) ? { termsUrl: s(m.termsUrl, 300) } : {}), ...(s(m.note, 300) ? { note: s(m.note, 300) } : {}) }];
  });
  return out.length ? out.slice(0, 80) : DEFAULT_MAKERS;
}

/** 見積書のメーカー名 → 登録のメーカー (名前・別名の一致) */
export function findMaker(name: string | undefined, makers: MakerTerm[]): MakerTerm | undefined {
  const n = (name ?? "").normalize("NFKC").replace(/[\s株式会社(株)（株）]/g, "").toUpperCase();
  if (!n) return undefined;
  return makers.find((m) => [m.name, ...m.aliases].some((a) => {
    const x = a.normalize("NFKC").replace(/\s/g, "").toUpperCase();
    return Boolean(x) && (n === x || n.includes(x) || x.includes(n));
  }));
}

/** URL のメーカー (公式サイトのドメイン) */
export function makerOfUrl(url: string, makers: MakerTerm[]): MakerTerm | undefined {
  const h = hostOf(url);
  return h ? makers.find((m) => hostIn(h, m.domains)) : undefined;
}

export type DocKind = "photo" | "catalog" | "spec" | "drawing" | "install" | "page" | "other";
export const DOC_KIND_LABEL: Record<DocKind, string> = { photo: "商品写真", catalog: "カタログ", spec: "仕様書", drawing: "寸法図・図面", install: "施工イメージ", page: "商品のページ", other: "資料" };
export const isDocKind = (v: unknown): v is DocKind => typeof v === "string" && v in DOC_KIND_LABEL;

/** ファイル名・URL・説明から資料の種類の目安 */
export function guessKind(text: string, contentType?: string): DocKind {
  const t = text.normalize("NFKC").toLowerCase();
  if (/寸法|図面|商品図|外形図|姿図|納まり|cad|dwg|dxf/.test(t)) return "drawing";
  if (/施工例|施工事例|イメージ|事例/.test(t)) return "install";
  if (/仕様|spec|取扱|取付説明|施工説明|説明書/.test(t)) return "spec";
  if (/カタログ|catalog|総合/.test(t)) return "catalog";
  if (contentType?.startsWith("image/") || /\.(jpe?g|png|webp|gif)(\?|$)/.test(t)) return "photo";
  if (contentType === "application/pdf" || /\.pdf(\?|$)/.test(t)) return "catalog";
  return "page";
}
