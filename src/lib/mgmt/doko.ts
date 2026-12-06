import type { Database, Material } from "@/lib/db/types";
import { materialUsableOn } from "./material-usable";

/**
 * 畳床の仕様の判定 (原価の自動計算で使う)
 * ------------------------------------------------------------
 * 売上明細の品名 (例: 「畳新調（建材床）」) だけでは、仕入単価の違う畳床 (種類・厚み・規格) が決まらない。
 * そこで、次の順に材料マスタの畳床を選ぶ:
 *   1. 品名と、案件の製造の予定 (予定表の製造の欄の「床」「サイズ」) から 種類・厚み・規格 を読み、材料マスタの畳床で 1 つに決まればその材料
 *   2. 決まらないときは材料構成 (BOM) の「既定の畳床」で計算し、「既定の仕様で計算」と表示する (確認すれば製造仕様で選び直せる)
 *   3. どちらもなければ要確認 (金額を入れない)
 * 規格: メーカーの取り扱いが 五八間 と 本間 の 2 種類になる前提で、畳の寸法から使う畳床の規格を決める。
 * 五八 (5 尺 8 寸 ≒ 1,760mm) 以下 (五六・五七・五八・江戸間・団地間) は五八間、それより大きい (五九〜六四・三六・本間・京間) は本間。
 * 材料マスタの規格が 六一間 などのままでも、寸法がそのまま一致すればその材料を選ぶ
 */

export type DokoSizeClass = "gohachi" | "honma";

export interface DokoHints {
  /** 種類のキー (建材・わら・3型・うす床・オールボード・たたみっこ・ポリスチレン) */
  type?: string;
  /** 厚み (mm) */
  thickness?: number;
  /** 畳の寸法の呼び名 (五八・六一・本間 など) */
  sizeRaw?: string;
  /** 使う畳床の規格 */
  sizeClass?: DokoSizeClass;
  /** 材料マスタの規格に直した寸法 (rokuichi など。一致する材料があれば優先) */
  sizeExact?: string;
}

const N = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "");

const TYPE_PATTERNS: [RegExp, string][] = [
  [/たたみっ[こ子]/, "たたみっこ"],
  [/床暖/, "床暖房"],
  [/オールボード|AB下|AB床|[ぺペ]フ床/i, "オールボード"],
  [/(?:3|三|III)型/i, "3型"],
  [/うす床|薄床|薄畳/, "うす床"],
  [/ポリスチレン|スタイロ/, "ポリスチレン"],
  [/わら|ワラ|藁/, "わら"],
  // 一畳屋の「建材床」は建材床 3型 (お客様のご説明 2026-12-06。オールボードも建材床の一種だが「オールボード」と書いて区別する = 上で先に見る)
  [/建材/, "3型"],
];

/**
 * 畳床の種別 (売上確定のときに選ぶ順。お客様のご要望 2026-12-06「種別：建材床・本ワラ床・オールボード・床暖房用・たたみっ子床など」)。
 * キーは dokoHints の種類のキー。「建材床」は 3型 を指す
 */
export const DOKO_TYPE_CHOICES: { key: string; label: string }[] = [
  { key: "3型", label: "建材床 (3型)" },
  { key: "わら", label: "本ワラ床" },
  { key: "オールボード", label: "オールボード" },
  { key: "床暖房", label: "床暖房用" },
  { key: "たたみっこ", label: "たたみっ子床" },
  { key: "うす床", label: "うす床" },
  { key: "ポリスチレン", label: "ポリスチレン" },
];

export const dokoTypeLabel = (key: string | undefined): string => DOKO_TYPE_CHOICES.find((c) => c.key === key)?.label ?? key ?? "";

/**
 * 寸法の呼び名 → 材料マスタの規格 (costing.ts の SIZE_LABEL のキー) と、使う畳床の規格。
 * re = 漢字の呼び名 (品名のどこにあってもよい)、num = 数字の書き方 (「サイズ」の後ろだけで読む。金額・品番の数字と取り違えない)。
 * 中京間は京間 (本間) より先に調べる
 */
const SIZE_NAMES: { re: RegExp; num?: RegExp; raw: string; exact?: string; cls: DokoSizeClass }[] = [
  { re: /六〇|中京間|三六/, num: /(?<!\d)600(?!\d)/, raw: "六〇", exact: "rokumaru", cls: "honma" },
  { re: /本間|(?<!中)京間|六三|六四/, num: /(?<!\d)(?:630|640|63|64)(?!\d)/, raw: "本間", exact: "honma", cls: "honma" },
  { re: /六一/, num: /(?<!\d)61(?:0)?(?!\d)/, raw: "六一", exact: "rokuichi", cls: "honma" },
  { re: /六二|五九/, num: /(?<!\d)(?:620|590|62|59)(?!\d)/, raw: "五九〜六二", cls: "honma" },
  { re: /五八|江戸間/, num: /(?<!\d)58(?:0)?(?!\d)/, raw: "五八", exact: "gohachi", cls: "gohachi" },
  { re: /五六|五七|団地間/, num: /(?<!\d)(?:560|570|56|57)(?!\d)/, raw: "五六〜五七", cls: "gohachi" },
];

/** 品名・製造の予定のメモから、畳床の種類・厚み・規格を読む */
export function dokoHints(text: string): DokoHints {
  const t = N(text ?? "");
  const out: DokoHints = {};
  for (const [re, key] of TYPE_PATTERNS) {
    if (re.test(t)) {
      out.type = key;
      break;
    }
  }
  const th = t.match(/(?<![A-Za-z])[tT]=?(\d{2})(?!\d)/) ?? t.match(/(?<!\d)(\d{2})(?:mm|ミリ|㎜)/) ?? t.match(/床(\d{2})(?!\d)/) ?? t.match(/型(\d{2})(?!\d)/) ?? t.match(/(?:ボード|[ぺペ]フ)(\d{2})(?!\d)/);
  if (th) {
    const n = Number(th[1]);
    if (n >= 10 && n <= 70) out.thickness = n;
  }
  // 寸法: 「サイズ」の後ろがあればそこだけを読む (数字の書き方もそこだけ)。なければ漢字の呼び名だけを品名から読む
  const sizePart = t.match(/サイズ([^/／]+)/)?.[1];
  for (const s of SIZE_NAMES) {
    if (sizePart !== undefined ? s.re.test(sizePart) || Boolean(s.num?.test(sizePart)) : s.re.test(t)) {
      out.sizeRaw = s.raw;
      out.sizeClass = s.cls;
      if (s.exact) out.sizeExact = s.exact;
      break;
    }
  }
  return out;
}

/** 材料マスタの畳床の種類のキー (名前・仕様から) */
export function dokoTypeOf(m: Pick<Material, "name" | "spec">): string | undefined {
  return dokoHints(`${m.spec ?? ""} ${m.name}`).type;
}

export interface DokoPick {
  material?: Material;
  /** 既定の畳床を使った (仕様から決まらなかった) */
  assumed: boolean;
  /** 判定の説明 (画面・原価の行に残す) */
  reason: string;
  /** 仕様に合う候補の数 (2 以上で既定がないときは要確認) */
  candidates: number;
}

const sizeClassOf = (size: string | undefined): DokoSizeClass | undefined =>
  size === "gohachi" ? "gohachi" : size === "honma" || size === "rokuichi" || size === "rokumaru" ? "honma" : undefined;

const describe = (h: DokoHints) => [h.type, h.thickness ? `${h.thickness}mm` : "", h.sizeRaw ? `寸法 ${h.sizeRaw}` : ""].filter(Boolean).join("・");

/**
 * 判定の材料を選ぶ (材料マスタの有効な畳床から。defaultId = 材料構成の既定の畳床)。
 * near = 仕様に合う畳床が 2 つ以上あって既定の畳床がその中にないとき、既定の畳床に一番近いもの (種類・厚み・規格が同じ数の多いもの) を選ぶ
 * (例: 既定が「3型 六一」で寸法が五八と分かれば「3型 五八」。種類だけ「オールボード」と分かれば、厚みの印のない同じ寸法の畳床があればそれ)。
 * 明細の銘柄で計算するとき (tatami-auto.ts) に使う
 */
export function pickDoko(db: Pick<Database, "materials">, hints: DokoHints, defaultId?: string, opts: { near?: boolean; date?: string } = {}): DokoPick {
  // 原価表から削除した畳床は、削除した日までの日付の計算だけ (src/lib/mgmt/material-usable.ts)
  const all = (db.materials ?? []).filter((m) => m.kind === "doko" && materialUsableOn(m, opts.date));
  const fallback = defaultId ? (db.materials ?? []).find((m) => m.id === defaultId) : undefined;
  const withDefault = (why: string): DokoPick =>
    fallback ? { material: fallback, assumed: true, reason: `${why}ため、既定の畳床「${fallback.name}」で計算 (製造仕様で確認してください)`, candidates: 0 } : { assumed: false, reason: `${why}ため、畳床の仕様を選んでください`, candidates: 0 };
  if (!all.length) return withDefault("材料マスタに畳床がない");
  if (!hints.type && !hints.thickness && !hints.sizeClass) return withDefault("品名・製造の予定に畳床の仕様 (種類・厚み・寸法) がない");
  let c = all;
  const used: string[] = [];
  const missing: string[] = [];
  const narrow = (pred: (m: Material) => boolean, label: string) => {
    const next = c.filter(pred);
    if (next.length) {
      c = next;
      used.push(label);
    } else missing.push(label);
  };
  if (hints.type) narrow((m) => dokoTypeOf(m) === hints.type, `種類 ${hints.type}`);
  if (hints.thickness) narrow((m) => m.thickness === hints.thickness, `厚み ${hints.thickness}mm`);
  if (hints.sizeClass) {
    const exact = hints.sizeExact ? c.filter((m) => m.size === hints.sizeExact) : [];
    if (exact.length) {
      c = exact;
      used.push(`寸法 ${hints.sizeRaw}`);
    } else narrow((m) => sizeClassOf(m.size) === hints.sizeClass, `寸法 ${hints.sizeRaw} → ${hints.sizeClass === "gohachi" ? "五八間" : "本間"}の畳床`);
  }
  if (!used.length) return withDefault(`読み取った仕様 (${describe(hints)}) に合う畳床が材料マスタにない`);
  // 読み取った仕様のうち合う畳床がないものがあれば、ほかの条件だけで決めない (例: 15mm と書いてあるのに 55mm を選ばない)
  if (missing.length) return withDefault(`読み取った仕様のうち ${missing.join("・")} に合う畳床が材料マスタにない`);
  if (c.length === 1) return { material: c[0], assumed: false, reason: `品名・製造の予定の ${used.join("・")} から「${c[0].name}」`, candidates: 1 };
  // 厚みを書いていない「3型 六一」は、厚みの印のない「3型 六一」(その種類の標準。売上台帳の書き方) を選ぶ
  if (opts.near && !hints.thickness && hints.type) {
    const base = c.filter((m) => !m.thickness);
    if (base.length === 1) return { material: base[0], assumed: false, reason: `品名・製造の予定の ${used.join("・")} から「${base[0].name}」(厚みの書いていない標準の畳床)`, candidates: c.length };
  }
  if (fallback && c.some((m) => m.id === fallback.id)) return { material: fallback, assumed: true, reason: `${used.join("・")} に合う畳床が ${c.length} 件あるため、既定の畳床「${fallback.name}」で計算 (製造仕様で確認してください)`, candidates: c.length };
  if (fallback && opts.near) {
    // 厚みの書いていない種類 (「3型」) は、既定の畳床が別の種類なら厚みの印のない畳床 (その種類の標準) を選ぶ
    const thick = hints.type && hints.type !== dokoTypeOf(fallback) ? undefined : fallback.thickness;
    const score = (m: Material) => (dokoTypeOf(m) === dokoTypeOf(fallback) ? 4 : 0) + ((m.thickness ?? 0) === (thick ?? 0) ? 2 : 0) + (m.size === fallback.size ? 1 : 0);
    const best = Math.max(...c.map(score));
    const top = c.filter((m) => score(m) === best);
    if (top.length === 1) return { material: top[0], assumed: true, reason: `${used.join("・")} に合う畳床が ${c.length} 件あるため、既定の畳床「${fallback.name}」に近い「${top[0].name}」で計算 (製造仕様で確認してください)`, candidates: c.length };
  }
  return { assumed: false, reason: `${used.join("・")} に合う畳床が ${c.length} 件あります。畳床の仕様を選んでください`, candidates: c.length };
}

/** 受注ごとの製造の予定のメモ (予定表の製造の欄の「床」「サイズ」など)。全件を 1 回で索引にする */
export function productionNoteIndex(db: Pick<Database, "productionJobs">): Map<string, string> {
  const out = new Map<string, string[]>();
  for (const j of db.productionJobs ?? []) {
    if (!j.orderId || j.status === "cancelled") continue;
    const notes = j.items.map((i) => i.note ?? "").filter(Boolean);
    if (notes.length) (out.get(j.orderId) ?? out.set(j.orderId, []).get(j.orderId)!).push(...notes);
  }
  return new Map([...out].map(([k, v]) => [k, v.join(" / ")]));
}

/** 1 件の受注の製造の予定のメモ */
export function productionNotes(db: Pick<Database, "productionJobs">, orderId: string): string {
  return productionNoteIndex({ productionJobs: (db.productionJobs ?? []).filter((j) => j.orderId === orderId) }).get(orderId) ?? "";
}
