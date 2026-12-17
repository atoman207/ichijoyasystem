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

/** 初期の文 (お客様の見本の文に差し替えるまでの文。設定 → 帳票 で直す) */
export const DEFAULT_TATAMI_CARE: Record<TatamiCareKind, string> = {
  igusa:
    "・ふだんのお掃除は、畳の目に沿って掃除機をかけるか、乾いた布でから拭きしてください。\n・湿気がこもるとカビの原因になります。晴れた日は窓を開けて風を通してください。\n・直射日光が長く当たると色が変わりやすくなります。カーテンなどで日差しを和らげてください。\n・飲み物などをこぼしたときは、乾いた布ですぐに吸い取り、固く絞った布で拭いてから乾かしてください。\n・新しい畳の表面に出る白い粉 (泥染めの土) は、乾いた布で拭き取れば次第に落ち着きます。",
  resin:
    "・ふだんのお掃除は、掃除機をかけるか、固く絞った布で拭いてください。\n・汚れが目立つときは、薄めた中性洗剤で拭き、洗剤が残らないよう水拭きしてから乾かしてください。\n・カビやダニが発生しにくい素材ですが、畳の下に湿気がこもらないよう、ときどき換気してください。\n・熱いものや重いもの、キャスター付きの家具を直接置くと、へこみや傷の原因になります。",
  washi:
    "・ふだんのお掃除は、掃除機をかけるか、乾いた布でから拭きしてください。\n・汚れが目立つときは、固く絞った布か薄めた中性洗剤で拭き、そのあと乾いた布で拭いてください。\n・色あせ・カビが起こりにくい素材ですが、湿気がこもらないよう、ときどき換気してください。\n・シンナー・ベンジンなどの溶剤やアルコールは、変色の原因になるため使わないでください。",
};

/** 和紙 (ダイケンの畳表の銘柄) */
const WASHI = /和紙|ダイケン|大建|健やか|すこやか|清流|銀白|100\s*A/i;
/** 樹脂 (美草・気分爽快など) */
const RESIN = /樹脂|美草|みぐさ|ミグサ|気分爽快|セキスイ|積水/;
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
