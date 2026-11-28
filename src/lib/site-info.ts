import type { SiteInfo } from "@/lib/db/types";

/**
 * 現場情報・引継ぎ事項 (手書き見積書の 引取・納品日時、支払い方法、備考欄以下)
 * ------------------------------------------------------------
 * 書類取込の確認画面・見積・受注の画面・予定表のメモで共通に使う。項目名は AI の読取項目と同じ
 */

/**
 * 支払い方法 (お客様のご要望 2026-11-28「■3」: 現金・カード・PayPay（電子決済）・商品券・振込・前払い・掛け（業者）・その他。
 * 併用は最大 3 つ = SiteInfo.paymentMethods。予定表は短い名前「現・カ・商」)
 */
export const PAYMENT_OPTIONS = ["現金", "カード", "PayPay（電子決済）", "商品券", "振込", "前払い", "掛け（業者）", "その他"] as const;
export const PAYMENT_MAX = 3;
export const PAYMENT_SHORT: Record<string, string> = { 現金: "現", カード: "カ", "PayPay（電子決済）": "P", 商品券: "商", 振込: "振", 前払い: "前", "掛け（業者）": "掛", その他: "他" };
/** 書き方のゆれ・以前の選択肢 (PayPay・訪問集金) を支払い方法の選択肢にする */
export function paymentOption(v: string | undefined | null): string | undefined {
  const t = String(v ?? "").normalize("NFKC").trim();
  if (!t) return undefined;
  const hit = PAYMENT_OPTIONS.find((o) => o.normalize("NFKC") === t);
  if (hit) return hit;
  if (/paypay|電子|ペイ|pay/i.test(t)) return "PayPay（電子決済）";
  if (/商品券|金券|ギフト/.test(t)) return "商品券";
  if (/カード|visa|master|jcb|クレジット/i.test(t)) return "カード";
  if (/前払|前金/.test(t)) return "前払い";
  if (/掛|売掛|業者/.test(t)) return "掛け（業者）";
  if (/振込|振り込|振替/.test(t)) return "振込";
  if (/現金|集金|cash/i.test(t)) return "現金";
  return "その他";
}
/** 案件の支払い方法 (最大 3 つ。以前の 1 つだけの登録も読む) */
export function paymentMethodsOf(si: SiteInfo | undefined): string[] {
  if (!si) return [];
  const list = si.paymentMethods?.length ? si.paymentMethods : si.paymentMethod ? [si.paymentMethod] : [];
  return [...new Set(list.map(paymentOption).filter((x): x is string => Boolean(x)))].slice(0, PAYMENT_MAX);
}
/** 予定表の短い表示 (例: 現・カ・商) */
export const paymentShort = (methods: string[]) => methods.map((m) => PAYMENT_SHORT[m] ?? m.slice(0, 1)).join("・");
/** 表替えのときの畳床の状態 (手書き見積書の わら A/B・建材 A/B の○。選んだ 1 つ) */
export const DOKO_OPTIONS = ["ワラA", "ワラB", "建材A", "建材B"] as const;
export const EQUIPMENT_OPTIONS = ["脚立", "ローラー", "ジャッキ", "台車", "ジン"] as const;
/** 手書き見積書の「媒体」欄 (R = 以前のお客様) */
export const SITE_MEDIA_OPTIONS = ["R", "店舗", "チラシ", "パンフ", "DM", "点検", "SNS", "インスタ", "CM", "ラジオ", "TV", "口コミ", "紹介", "MAP", "HP", "イベント", "その他"] as const;

export type SiteFieldType = "text" | "textarea" | "number" | "choice" | "multi";

export interface SiteField {
  key: keyof SiteInfo & string;
  label: string;
  type: SiteFieldType;
  options?: readonly string[];
  wide?: boolean;
  /** 一覧・予定表のメモに出す短い名前 */
  short?: string;
  /** multi で選べる数の上限 */
  max?: number;
}

export const SITE_FIELDS: SiteField[] = [
  { key: "pickupAt", label: "引取日時", type: "text" },
  { key: "deliveryAt", label: "納品日時", type: "text" },
  { key: "paymentMethods", label: "支払い方法 (3 つまで)", type: "multi", options: PAYMENT_OPTIONS, max: PAYMENT_MAX, wide: true, short: "支払い" },
  { key: "paymentNote", label: "支払いの補足 (VISA など)", type: "text", short: "支払い補足" },
  { key: "remarks", label: "備考", type: "textarea", wide: true },
  { key: "baggage", label: "荷物", type: "text" },
  { key: "oneOk", label: "1 人で作業", type: "choice", options: ["OK", "NG"], short: "1人" },
  { key: "spareTatami", label: "かえ畳 (枚)", type: "number", short: "かえ畳" },
  { key: "floor", label: "戸建て・階", type: "text", short: "建物" },
  { key: "sizes", label: "サイズ", type: "text" },
  { key: "doko", label: "畳床の状態 (表替え)", type: "choice", options: DOKO_OPTIONS, short: "床" },
  { key: "equipment", label: "道具 (脚立・ローラーなど)", type: "multi", options: EQUIPMENT_OPTIONS, wide: true, short: "道具" },
  { key: "equipmentNote", label: "道具の数・そのほかの道具 (例: 脚立 2)", type: "text", short: "道具の数" },
  { key: "paperCurtain", label: "紙カーテン", type: "text" },
  { key: "carryOut", label: "搬出 (遠い・近い)", type: "choice", options: ["遠", "近"], short: "搬出" },
  { key: "rain", label: "雨天", type: "choice", options: ["OK", "NG"] },
  { key: "media", label: "媒体 (○が付いたもの)", type: "multi", options: SITE_MEDIA_OPTIONS, wide: true, short: "媒体" },
  { key: "mediaOther", label: "媒体 その他", type: "text" },
  { key: "fusumaPaper", label: "襖紙", type: "text", wide: true },
  { key: "otherNotes", label: "欄外の書き込み", type: "textarea", wide: true, short: "その他" },
];

const clean = (v: unknown, max = 500): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

/** 入力・読取の値を SiteInfo にそろえる (選択肢にない値は落とす) */
export function toSiteInfo(raw: Record<string, unknown> | undefined | null): SiteInfo | undefined {
  if (!raw) return undefined;
  const out: SiteInfo = {};
  for (const f of SITE_FIELDS) {
    const v = raw[f.key];
    if (f.key === "paymentMethods") {
      // 支払い方法: 書き方のゆれ・以前の 1 つだけの登録 (paymentMethod) も読む。最大 3 つ
      const raw0 = Array.isArray(v) && v.length ? v : typeof v === "string" && v.trim() ? v.split(/[,、|・]/) : raw.paymentMethod ? [raw.paymentMethod] : [];
      const list = [...new Set(raw0.map((x) => paymentOption(String(x))).filter((x): x is string => Boolean(x)))].slice(0, PAYMENT_MAX);
      if (list.length) {
        out.paymentMethods = list;
        out.paymentMethod = list[0];
      }
    } else if (f.type === "multi") {
      const list = (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,、|]/) : []).map((x) => String(x).trim()).filter((x) => (f.options ?? []).includes(x));
      if (list.length) (out as Record<string, unknown>)[f.key] = [...new Set(list)].slice(0, f.max ?? 99);
    } else if (f.type === "number") {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.normalize("NFKC")) : NaN;
      if (Number.isFinite(n) && n >= 0) (out as Record<string, unknown>)[f.key] = n;
    } else if (f.type === "choice") {
      const t = clean(v, 40);
      if (t && (f.options ?? []).includes(t)) (out as Record<string, unknown>)[f.key] = t;
      // 畳床の状態: 以前の わら A/B・建材 A/B (別々の欄) から
      else if (f.key === "doko" && !t) {
        const straw = clean(raw.straw, 4);
        const material = clean(raw.material, 4);
        const d = straw && ["A", "B"].includes(straw) ? `ワラ${straw}` : material && ["A", "B"].includes(material) ? `建材${material}` : undefined;
        if (d) out.doko = d;
      }
    } else {
      const t = clean(v, f.type === "textarea" ? 2000 : 300);
      if (t) (out as Record<string, unknown>)[f.key] = t;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** フォーム (si_<項目名>) から読む */
export function siteInfoFromForm(fd: FormData, prefix = "si_"): SiteInfo | undefined {
  const raw: Record<string, unknown> = {};
  for (const f of SITE_FIELDS) raw[f.key] = f.type === "multi" ? fd.getAll(prefix + f.key).map(String) : String(fd.get(prefix + f.key) ?? "");
  return toSiteInfo(raw);
}

const show = (v: unknown): string => (Array.isArray(v) ? v.join("・") : v === undefined || v === null ? "" : String(v));

/** 表示用 [見出し, 値] (入力のある項目だけ) */
export function siteInfoLines(si0: SiteInfo | undefined): [string, string][] {
  // 以前の登録 (支払い方法 1 つ・わら / 建材の別々の欄) も今の項目で読む
  const si = si0 ? toSiteInfo(si0 as Record<string, unknown>) : undefined;
  if (!si) return [];
  return SITE_FIELDS.filter((f) => show(si[f.key]) !== "").map((f) => [f.label, f.key === "spareTatami" ? `${show(si[f.key])} 枚` : show(si[f.key])]);
}

/** 1 行の要約 (予定表のメモ・検索用) */
export function siteInfoText(si0: SiteInfo | undefined): string {
  const si = si0 ? toSiteInfo(si0 as Record<string, unknown>) : undefined;
  if (!si) return "";
  return SITE_FIELDS.filter((f) => show(si[f.key]) !== "").map((f) => `${f.short ?? f.label}: ${show(si[f.key])}`).join(" / ");
}

/** 予定表のメモ (施工担当者への引継ぎ)。自動で書いたメモは先頭に印を付け、手で書いたメモは上書きしない */
export const HANDOVER_MARK = "【引継ぎ】";
export function handoverMemo(si: SiteInfo | undefined, workDetails?: string): string | undefined {
  const parts = [workDetails?.trim() ? `施工内容: ${workDetails.trim()}` : "", siteInfoText(si)].filter(Boolean);
  return parts.length ? `${HANDOVER_MARK}${parts.join("\n")}`.slice(0, 1500) : undefined;
}

/**
 * 予定表の小さな画面の「現場情報」(お客様のご要望 2026-11-28「■4」: 現場の社員が手書き見積書の原本を毎回開かなくても、作業に必要な情報・注意事項を一目で)。
 * 荷物・1人で作業・かえ畳・何階・畳床の状態・道具・紙カーテン・遠い / 近い・雨天・備考・欄外・支払方法。未記入は出さない。
 * 畳のサイズ・襖紙の品番・媒体・引取 / 納品日時は出さない (予定表・製造予定・明細で見る)
 */
export const SITE_PANEL_KEYS = ["baggage", "oneOk", "spareTatami", "floor", "doko", "equipment", "equipmentNote", "paperCurtain", "carryOut", "rain", "remarks", "otherNotes", "paymentMethods", "paymentNote"] as const;

export function sitePanelLines(si0: SiteInfo | undefined): { key: string; label: string; value: string; strong?: boolean }[] {
  const si = si0 ? toSiteInfo(si0 as Record<string, unknown>) : undefined;
  if (!si) return [];
  const out: { key: string; label: string; value: string; strong?: boolean }[] = [];
  const add = (key: string, label: string, value: string | undefined, strong = false) => {
    if (value && value.trim()) out.push({ key, label, value: value.trim(), strong });
  };
  add("baggage", "荷物", si.baggage);
  add("oneOk", "1人で作業", si.oneOk === "NG" ? "NG (2人以上)" : si.oneOk, si.oneOk === "NG");
  add("spareTatami", "かえ畳", si.spareTatami !== undefined ? `${si.spareTatami} 枚` : undefined);
  add("floor", "何階", si.floor);
  add("doko", "畳床", si.doko);
  add("equipment", "道具", [show(si.equipment), si.equipmentNote ?? ""].filter(Boolean).join("・"));
  add("paperCurtain", "紙カーテン", si.paperCurtain);
  add("carryOut", "遠い・近い", si.carryOut === "遠" ? "遠い" : si.carryOut === "近" ? "近い" : si.carryOut);
  add("rain", "雨天", si.rain, si.rain === "NG");
  add("remarks", "備考", si.remarks);
  add("otherNotes", "欄外", si.otherNotes);
  const pay = paymentMethodsOf(si);
  add("payment", "支払方法", pay.length ? `${pay.join("・")}${si.paymentNote ? ` (${si.paymentNote})` : ""}` : si.paymentNote);
  return out;
}

/** 案件の現場情報 (受注 > 見積 > 問い合わせ の順に、項目ごとに進んだ記録の値を使う) */
export function mergeSiteInfo(...list: (SiteInfo | undefined)[]): SiteInfo | undefined {
  const out: Record<string, unknown> = {};
  for (const si of list) {
    const n = si ? toSiteInfo(si as Record<string, unknown>) : undefined;
    if (!n) continue;
    for (const [k, v] of Object.entries(n)) if (v !== undefined && !(k in out)) out[k] = v;
  }
  return Object.keys(out).length ? (out as SiteInfo) : undefined;
}

