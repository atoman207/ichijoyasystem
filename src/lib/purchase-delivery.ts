import type { Database } from "@/lib/db/types";

/**
 * 発注書の納品先のきまり (お客様のご回答 2026-12-08「■3 ③ 納品先」)
 * ------------------------------------------------------------
 * 基本は発注した店舗。例外は きまり (settings の id = po_delivery_rules) で自動に決め、発注書の画面でいつでも変えられる:
 * - カーテンの生地 → いつもつぼみ内装 (仕入先が変わっても同じ。品名の言葉で決める)
 * - 材工一式 (サッシ工事など) → 材料の納品なし
 * - 田中材木店の木材・安企画・出田実業の内窓などは店舗納品が基本で、現場直送もある → 既定は店舗、画面の「現場へ直送」で切り替え
 * きまり 1 つ = 品名の言葉 (空白で区切った言葉がすべて) と除く言葉・仕入先 (任意) → 納品先 (店舗 / 現場直送 / 登録した場所 / 納品なし)。
 * 仕入先を指定したきまり → 言葉だけのきまり の順に、上から最初に当たったもの。import は型だけ (画面・サーバー・テストで共通)
 */
export const DELIVERY_RULES_ID = "po_delivery_rules";

export type DeliveryMode = "store" | "site" | "place" | "none";

export const DELIVERY_MODE_LABEL: Record<DeliveryMode, string> = {
  store: "発注した店舗",
  site: "現場直送 (お客様の現場)",
  place: "登録した場所 (協力業者など)",
  none: "納品なし (材工一式)",
};

export interface DeliveryRule {
  id: string;
  /** 画面の名前 (例: カーテンの生地) */
  label: string;
  /** 品名・品番の言葉 (空白区切り。すべてあれば当たる。空 = 仕入先だけで決める) */
  words: string;
  /** この言葉があれば当てない (空白区切り。どれか 1 つ) */
  exclude?: string;
  /** 仕入先 (空 = どの仕入先でも) */
  supplierId?: string;
  mode: DeliveryMode;
  /** mode = place の場所の名前・住所 (住所が空なら同じ名前の仕入先の住所) */
  place?: string;
  address?: string;
}

/** 材工一式で材料の納品がないときの納品先の欄 */
export const NO_DELIVERY_PLACE = "納品なし (材工一式)";

export const DEFAULT_DELIVERY_RULES: DeliveryRule[] = [
  { id: "default-curtain", label: "カーテンの生地", words: "カーテン", exclude: "レール 金具 ブラケット フック ランナー 取付 取り付け 工事 施工 採寸", mode: "place", place: "つぼみ内装" },
  { id: "default-zaiko", label: "材工一式", words: "材工", mode: "none" },
  { id: "default-sash", label: "サッシ工事 (材工一式)", words: "サッシ工事", mode: "none" },
];

const MODES: DeliveryMode[] = ["store", "site", "place", "none"];

function cleanRule(x: unknown, i: number): DeliveryRule | undefined {
  if (!x || typeof x !== "object") return undefined;
  const r = x as Record<string, unknown>;
  const t = (v: unknown, max: number) => String(v ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, max);
  const mode = MODES.includes(r.mode as DeliveryMode) ? (r.mode as DeliveryMode) : undefined;
  const words = t(r.words, 80);
  const supplierId = t(r.supplierId, 60);
  if (!mode || (!words && !supplierId)) return undefined;
  const place = t(r.place, 100);
  if (mode === "place" && !place) return undefined;
  return {
    id: t(r.id, 40) || `dr${i}`,
    label: t(r.label, 60) || words || "きまり",
    words,
    ...(t(r.exclude, 120) ? { exclude: t(r.exclude, 120) } : {}),
    ...(supplierId ? { supplierId } : {}),
    mode,
    ...(mode === "place" ? { place, ...(t(r.address, 200) ? { address: t(r.address, 200) } : {}) } : {}),
  };
}

export function cleanDeliveryRules(list: unknown): DeliveryRule[] {
  return Array.isArray(list) ? list.map(cleanRule).filter((x): x is DeliveryRule => Boolean(x)).slice(0, 100) : [];
}

/** 納品先のきまり (保存していなければ既定) */
export function readDeliveryRules(db: Partial<Pick<Database, "settings">>): { rules: DeliveryRule[]; saved: boolean } {
  const raw = (db.settings ?? []).find((s) => s.id === DELIVERY_RULES_ID)?.value as { rules?: unknown } | undefined;
  if (!raw || !Array.isArray(raw.rules)) return { rules: DEFAULT_DELIVERY_RULES, saved: false };
  return { rules: cleanDeliveryRules(raw.rules), saved: true };
}

export function writeDeliveryRules(db: Pick<Database, "settings">, rules: DeliveryRule[], userId: string, now: string) {
  const value = { rules };
  const row = db.settings.find((s) => s.id === DELIVERY_RULES_ID);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: DELIVERY_RULES_ID, value, updatedBy: userId, updatedAt: now });
}

const key = (t: string) => t.normalize("NFKC").replace(/[\s　]+/g, "").toLowerCase();
const wordsOf = (t?: string) => (t ?? "").split(/[\s　]+/).map(key).filter(Boolean);

/** きまりが明細 1 行に当たるか (仕入先は別に見る) */
export function ruleMatchesLine(rule: Pick<DeliveryRule, "words" | "exclude">, line: { name: string; code?: string; spec?: string }): boolean {
  const words = wordsOf(rule.words);
  if (!words.length) return true;
  const text = key(`${line.name} ${line.code ?? ""} ${line.spec ?? ""}`);
  if (!words.every((w) => text.includes(w))) return false;
  return !wordsOf(rule.exclude).some((w) => text.includes(w));
}

/** 明細に当たるきまり (仕入先を指定したきまり → 言葉だけのきまり。上から) */
export function ruleFor(rules: DeliveryRule[], supplierId: string | undefined, lines: { name: string; code?: string; spec?: string }[]): DeliveryRule | undefined {
  const named = lines.filter((l) => l.name.trim());
  const hits = (r: DeliveryRule) => (wordsOf(r.words).length ? named.some((l) => ruleMatchesLine(r, l)) : true);
  return rules.find((r) => r.supplierId && r.supplierId === supplierId && hits(r)) ?? rules.find((r) => !r.supplierId && wordsOf(r.words).length && hits(r));
}

export interface DeliveryChoice {
  mode: DeliveryMode;
  place: string;
  address: string;
  /** どう決めたか (画面に出す) */
  reason: string;
}

export interface DeliveryContext {
  /** 発注した店舗の名前・住所 */
  store: { place: string; address: string };
  /** 明細の案件の現場 (受注番号・住所) */
  sites: { number: string; address: string }[];
  /** 仕入先の名前 → 住所 (mode = place で住所が空のとき) */
  addressOfName?: (name: string) => string | undefined;
}

/** きまり 1 つの納品先 (現場が 2 つ以上・住所のない現場は店舗にして理由を書く) */
export function deliveryOfRule(rule: DeliveryRule | undefined, ctx: DeliveryContext): DeliveryChoice {
  const store = (reason: string): DeliveryChoice => ({ mode: "store", place: ctx.store.place, address: ctx.store.address, reason });
  if (!rule || rule.mode === "store") return store(rule ? `きまり「${rule.label}」` : "基本 (発注した店舗)");
  if (rule.mode === "none") return { mode: "none", place: NO_DELIVERY_PLACE, address: "", reason: `きまり「${rule.label}」` };
  if (rule.mode === "place") return { mode: "place", place: rule.place ?? "", address: rule.address || ctx.addressOfName?.(rule.place ?? "") || "", reason: `きまり「${rule.label}」` };
  const sites = ctx.sites.filter((s) => s.address.trim());
  if (sites.length === 1 && ctx.sites.length === 1) return { mode: "site", place: `現場直送 (${sites[0].number})`, address: sites[0].address, reason: `きまり「${rule.label}」` };
  return store(`きまり「${rule.label}」は現場直送ですが、${ctx.sites.length > 1 ? "案件が 2 つ以上" : "現場の住所がない"}ため発注した店舗にしました`);
}

/** 発注書の納品先 (仕入先・明細から) */
export function deliveryFor(rules: DeliveryRule[], supplierId: string | undefined, lines: { name: string; code?: string; spec?: string }[], ctx: DeliveryContext): DeliveryChoice {
  return deliveryOfRule(ruleFor(rules, supplierId, lines), ctx);
}

/** 仕入先の名前から住所 (登録した場所の住所が空のとき)。名前の一部でも 1 社に決まれば */
export function supplierAddressLookup(db: Pick<Database, "suppliers">): (name: string) => string | undefined {
  return (name: string) => {
    const k = key(name);
    if (!k) return undefined;
    const hits = db.suppliers.filter((s) => s.active !== false && (key(s.name).includes(k) || k.includes(key(s.name))));
    const s = hits.length === 1 ? hits[0] : undefined;
    return s?.address ? [s.postalCode && `〒${s.postalCode}`, s.address].filter(Boolean).join(" ") : undefined;
  };
}
