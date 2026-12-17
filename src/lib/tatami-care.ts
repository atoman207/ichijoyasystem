import { lineKind } from "./line-kind";

/**
 * 請求書の余白に載せる畳のお手入れ方法 (お客様のご要望 2026-12-17 夜「■5」)。
 * 施工した畳の種類 (い草 / 樹脂 = 美草・気分爽快 / 和紙 = ダイケン) を明細の品名・仕様から決め、種類ごとの文を載せる。
 * 文は 設定 → 帳票 で変える (空にした種類は載せない)。import は line-kind だけ (画面からも読める)
 */

export type TatamiCareKind = "igusa" | "resin" | "washi";

export const TATAMI_CARE_LABEL: Record<TatamiCareKind, string> = {
  igusa: "い草の畳",
  resin: "樹脂製の畳 (美草・気分爽快)",
  washi: "和紙製の畳 (ダイケン)",
};

export const TATAMI_CARE_ORDER: TatamiCareKind[] = ["igusa", "resin", "washi"];

/**
 * 初期の文 (お客様の見本 2026-12-17: source/09_事務手続き・書式/請求書・帳票の見本/)。
 * 設定 → 帳票 で直せる
 */
export const DEFAULT_TATAMI_CARE: Record<TatamiCareKind, string> = {
  igusa:
    "畳のカビは予防が一番\n" +
    "1. 和室の湿度をエアコンや除湿器で60％以下に保ちましょう。夏の時期に半日エアコンの冷房か除湿をかけるだけでカビが生える可能性はずいぶん下がります（畳替え後3年程度は特に注意が必要です。）\n" +
    "\n" +
    "畳の手入れ方法（い草）\n" +
    "1. 掃除機がけは畳の目に沿ってゆっくり行ってください。（回転機能がある場合はオフにしてください）\n" +
    "2. 雑巾がけは畳の目に沿って乾拭きか、固く絞った雑巾で行ってください。\n" +
    "\n" +
    "それでもカビが生えた場合の対処法\n" +
    "1. 固く絞った雑巾で表面のカビをできる限り除去する\n" +
    "2. スプレータイプのエタノール（75％～80％程度）を畳にまんべんなく吹きかける\n" +
    "3. エタノールが乾いたら、数回乾拭きをする\n" +
    "※詳しい解説は一畳屋YouTubeチャンネルで。",
  resin:
    "樹脂表（美草・気分爽快）使用上の注意\n" +
    "1. 使用中のアイロン、熱い鍋やヤカンを直置きしないでください。熱で溶けたり、変形したりします\n" +
    "2. 掃除機がけ、雑巾がけは畳の目に沿ってゆっくり行ってください\n" +
    "3. 油性の液体（灯油、食用油、殺虫剤）が付着した場合速やかに中性洗剤を用いふき取って下さい。放置した場合、引火・畳の変色・変形の原因になります\n" +
    "4. 重いもの、角ばったものを置くときはあて布をして下さい。畳の上に置いたものを引きずらないでください。製品表面に傷がつきます",
  washi:
    "和紙表（ダイケン健やか表）使用上の注意\n" +
    "1. 雑巾がけは乾拭きで行ってください。\n" +
    "2. 掃除機がけ、雑巾がけは畳の目に沿ってゆっくり行ってください\n" +
    "3. 油性の液体（灯油、食用油、殺虫剤）が付着した場合速やかに中性洗剤を用いふき取って下さい。放置した場合、引火・畳の変色・変形の原因になります\n" +
    "4. 重いもの、角ばったものを置くときはあて布をして下さい。畳の上に置いたものを引きずらないでください。製品表面に傷がつきます",
};

/** 和紙 (ダイケンの畳表の銘柄) */
const WASHI = /和紙|ダイケン|大建|健やか|すこやか|清流|銀白|100\s*A/i;
/** 樹脂 (美草・気分爽快・見本の「さくら」など) */
const RESIN = /樹脂|美草|みぐさ|ミグサ|気分爽快|セキスイ|積水|さくら|ラスティ/;
/** 化学表と書いてあるだけで種類の分からないもの (お手入れの文は載せない) */
const CHEM_UNKNOWN = /化学表|カクテル|機械すき|PP表|ポリプロピレン/i;

/** 明細 1 行の畳の種類 (畳の行でない・種類の分からない化学表は undefined) */
export function tatamiCareKindOf(name: string | undefined, spec?: string): TatamiCareKind | undefined {
  const info = lineKind(name, spec);
  if (info?.kind !== "tatami") return undefined;
  const text = `${name ?? ""} ${spec ?? ""}`.normalize("NFKC");
  if (WASHI.test(text)) return "washi";
  if (RESIN.test(text)) return "resin";
  if (CHEM_UNKNOWN.test(text)) return undefined;
  return "igusa";
}

/** 明細から、載せる種類 (い草 → 樹脂 → 和紙 の順・重ねない) */
export function tatamiCareKinds(lines: { name?: string; spec?: string }[]): TatamiCareKind[] {
  const found = new Set<TatamiCareKind>();
  for (const l of lines) {
    const k = tatamiCareKindOf(l.name, l.spec);
    if (k) found.add(k);
  }
  return TATAMI_CARE_ORDER.filter((k) => found.has(k));
}

export interface TatamiCareSettings {
  /** 請求書に載せる */
  enabled: boolean;
  texts: Record<TatamiCareKind, string>;
}

/** 請求書に載せるお手入れの文 (載せない設定・文が空の種類は除く) */
export function tatamiCareNotes(lines: { name?: string; spec?: string }[], s: TatamiCareSettings): { label: string; body: string }[] {
  if (!s.enabled) return [];
  return tatamiCareKinds(lines)
    .map((k) => ({ label: TATAMI_CARE_LABEL[k], body: (s.texts[k] ?? "").trim() }))
    .filter((n) => n.body);
}
