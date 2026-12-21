import type { Database, Material, Order, Quote } from "@/lib/db/types";
import { lineKind, miteKindOf, type LineInfo } from "@/lib/line-kind";
import { dokoHints } from "./doko";
import { materialUsableOn } from "./material-usable";

/**
 * 畳の材料原価の自動計算 (材料構成 (BOM) を登録しなくても、見積の明細の銘柄から材料を決める)
 * ------------------------------------------------------------
 * お客様のご確認 (2026-12-04「畳表・畳縁・畳床・副資材等の原価は案件ごとに自動計算・計上され、施工店舗の月次材料原価に自動反映」)。
 * 以前の売上台帳では、売上 1 行ごとに 表・縁・床・副 を名前で選んで数量を入れ、「新原本」の単価表で 畳原価 を計算していた。
 * 見積の明細には同じ名前 (「畳表替え / きずな」「畳縁 / マス菊」「畳新調 / きずな＋3型」) が書かれているので、材料マスタの名前で照合する。
 *
 * 1 行の材料 (売上台帳の書き方に合わせた):
 *   表替え = 畳表 + 畳縁 + 副資材 / 裏返し = 畳縁 + 副資材 / 新調 = 畳表 + 畳縁 + 畳床 + 副資材
 *   半畳は 畳表・畳床 が 0.5 枚分、畳縁・副資材 は 1 枚 (売上台帳の多くの行)。縁無 (へり無し・琉球) は畳縁なし
 *   マイトスタットの行 = 行の数量 × マイトスタットの単価
 *   畳縁の行 (「畳縁 / マス菊」) がある受注は、縁はその行で数え、畳の行では数えない (見積の書き方どおり 1 回だけ)
 * 銘柄が明細にないとき: 畳縁・畳床は設定の「既定の縁・既定の畳床」で計算して「既定の仕様」と表示 (暫定)。畳表は要確認 (金額を入れない)
 * 材料マスタと違う書き方 (「コンフォート102」と書いて材料は「コン10.50」など) は、設定の「読み替え」(明細の言葉 = 材料の名前) で覚える
 * ここは照合だけ (純粋関数)。単価と原価の行は costing.ts の planUsage
 *
 * 売上台帳・販売管理ソフトから移行した受注 (source = import) も、設定の「自動計算を始める月」(migratedFrom。既定 2026-11) からは
 * 経過メモの明細 (「畳 きずな 6×…」「畳 畳縁」「畳 防虫加工」) で同じように計算する (お客様の決定 2026-12-05。移行した畳原価 Order.tatamiCost は使わない)。
 * 移行した明細は 1 行に 1 つの言葉しかないため、読み方を変える (ledgerLineInfo):
 *   床の言葉のある行 (「やすらぎ ワラ床」) は新調・床だけの行 (「古床処分」「建材床」) があればその受注の畳の行は新調・「裏返し」は裏返し・
 *   「畳縁」の行は縁の行 (銘柄がなければ既定の縁。畳の行では縁を数えない)・「防虫加工」はマイトスタット・数量は行の数量
 * 決まった原価 (fixed: ミニ畳の体験など、材料ではなく 1 つあたりの原価で数えるもの) は、品名にその言葉のある行を 数量 × 原価 で畳の材料費にする。
 * 原価の金額は社外秘なので設定にだけ持つ
 */

export const TATAMI_DEFAULTS_ID = "tatami_cost_defaults";

/** 移行した受注を自動計算で数え始める月の既定 (それより前の月は移行した畳原価のまま) */
export const MIGRATED_FROM_DEFAULT = "2026-11";

export interface TatamiCostDefaults {
  /** 銘柄の書いていない畳縁 */
  heriId?: string;
  /** 仕様の分からない畳床 (新調) */
  dokoId?: string;
  /** 読み替え (明細の言葉 → 材料マスタの名前・畳床の種類) */
  aliases?: TatamiAlias[];
  /** 決まった原価 (品名の言葉 → 1 つあたりの原価・税抜) */
  fixed?: TatamiFixedCost[];
  /** 移行した受注を自動計算で数え始める月 (YYYY-MM。空 = 既定 2026-11) */
  migratedFrom?: string;
  by?: string;
  at?: string;
}

export interface TatamiFixedCost {
  /** 品名に含まれる言葉 (「ミニ畳」など) */
  word: string;
  /** 1 つあたりの原価 (円・税抜) */
  unitCost: number;
}

export interface TatamiAlias {
  /** 明細に書かれる言葉 */
  from: string;
  /** 材料マスタの名前 (寸法を外した名前でもよい) か、畳床の種類 (3型 など) */
  to: string;
}

export function tatamiCostDefaults(db: Pick<Database, "settings">): TatamiCostDefaults {
  const v = (db.settings ?? []).find((s) => s.id === TATAMI_DEFAULTS_ID)?.value as TatamiCostDefaults | undefined;
  return v && typeof v === "object" ? v : {};
}

/** 移行した受注を自動計算で数え始める月 */
export function migratedFromOf(d: Pick<TatamiCostDefaults, "migratedFrom">): string {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(d.migratedFrom ?? "") ? d.migratedFrom! : MIGRATED_FROM_DEFAULT;
}

/**
 * 受注の材料原価を自動計算で数えるか: 新システムの受注はいつも、移行した受注は売上日が「自動計算を始める月」から。
 * (原価の行を登録した受注はその行が先。月次確定した月は確定のときの行。どちらも呼ぶ側で見る)
 */
export function autoCostsOrder(d: Pick<TatamiCostDefaults, "migratedFrom">, o: Pick<Order, "source" | "salesDate">): boolean {
  if (o.source !== "import") return true;
  return Boolean(o.salesDate) && o.salesDate!.slice(0, 7) >= migratedFromOf(d);
}

/** 移行した畳原価 (Order.tatamiCost) を材料費に使うか (自動計算を始める月より前の移行した受注だけ) */
export function usesLegacyTatamiCost(d: Pick<TatamiCostDefaults, "migratedFrom">, o: Pick<Order, "source" | "salesDate" | "tatamiCost">): boolean {
  if (!o.tatamiCost) return false;
  return !(o.source === "import" && autoCostsOrder(d, o));
}

/* ---------------- 決まった原価 (ミニ畳の体験など) ---------------- */

/** 決まった原価の入力 (1 行に「言葉 = 原価」。= のほか →・, も区切り。原価は円・税抜の 0 以上) */
export function parseFixedCosts(text: string): { fixed: TatamiFixedCost[]; bad: string[] } {
  const rows: { word: unknown; unitCost: unknown; raw: string }[] = [];
  const bad: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(.+?)\s*(?:=|＝|→|->|,|、|\t)\s*([\d,，.．]+)\s*円?$/);
    if (!m) bad.push(line);
    else rows.push({ word: m[1], unitCost: Number(m[2].normalize("NFKC").replace(/,/g, "")), raw: line });
  }
  const r = cleanFixedCosts(rows);
  return { fixed: r.fixed, bad: [...bad, ...r.bad] };
}

/** 決まった原価の一覧を確かめる (言葉は 40 文字まで・原価は 0〜1,000 万円・同じ言葉は最初の 1 つ・100 件まで) */
export function cleanFixedCosts(list: unknown): { fixed: TatamiFixedCost[]; bad: string[] } {
  const fixed: TatamiFixedCost[] = [];
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const x of Array.isArray(list) ? list : []) {
    const r = (x ?? {}) as { word?: unknown; unitCost?: unknown; raw?: string };
    const word = typeof r.word === "string" ? r.word.trim().slice(0, 40) : "";
    const n = typeof r.unitCost === "number" ? r.unitCost : typeof r.unitCost === "string" ? Number(r.unitCost.normalize("NFKC").replace(/,/g, "")) : NaN;
    if (!word || !brandKey(word) || !Number.isFinite(n) || n < 0 || n > 10_000_000) {
      bad.push(r.raw ?? `${word || "(言葉なし)"} = ${String(r.unitCost ?? "")}`);
      continue;
    }
    if (seen.has(brandKey(word))) continue;
    seen.add(brandKey(word));
    fixed.push({ word, unitCost: Math.round(n * 100) / 100 });
  }
  if (fixed.length > 100) bad.push("決まった原価は 100 件までです");
  return { fixed: fixed.slice(0, 100), bad };
}

export const fixedCostsText = (list: TatamiFixedCost[] | undefined): string => (list ?? []).map((f) => `${f.word} = ${f.unitCost}`).join("\n");

/** 品名に決まった原価の言葉があればその行 (一番長い言葉) */
export function findFixedCost(list: TatamiFixedCost[] | undefined, name: string | undefined): TatamiFixedCost | undefined {
  const t = brandKey(name);
  if (!t || !list?.length) return undefined;
  return list
    .filter((f) => brandKey(f.word) && t.includes(brandKey(f.word)) && Number.isFinite(f.unitCost))
    .sort((a, b) => brandKey(b.word).length - brandKey(a.word).length)[0];
}

/**
 * 照合のキー: 全角半角・ひらがな / カタカナ・空白・大文字小文字をそろえる (「きずな」=「キズナ」・「ます菊」=「マス菊」)。
 * 漢字の間の「ノ」「の」は書いたり書かなかったりするので外す (「麻ノ葉」=「麻葉」)
 */
export function brandKey(s: string | undefined): string {
  return (s ?? "")
    .normalize("NFKC")
    .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/[\s　]/g, "")
    .replace(/([一-龯々])ノ(?=[一-龯々])/g, "$1")
    .toUpperCase();
}

const SIZE_WORD = /五八|六〇|六一|本間|京間|江戸間/g;

export interface BrandAlias {
  key: string;
  material: Material;
  /** 寸法の言葉を外した名前 (「100A 五八」→「100A」)。寸法で選び分ける */
  sized?: "gohachi" | "honma";
}

/** 材料 1 つの照合の名前 (名前そのもの・括弧を外した名前・括弧の前・「・」で区切った名前・寸法を外した名前) */
export function aliasesOf(m: Material): BrandAlias[] {
  const out = new Map<string, BrandAlias>();
  const add = (s: string, sized?: BrandAlias["sized"]) => {
    const key = brandKey(s);
    if (!key) return;
    // 1 文字の名前 (縁の「浮」「集」) は名前そのものだけ。区切った一部の 1 文字は使わない
    if (key.length < 2 && brandKey(m.name) !== key) return;
    if (!out.has(key)) out.set(key, { key, material: m, ...(sized ? { sized } : {}) });
  };
  const name = m.name.normalize("NFKC");
  const noParen = name.replace(/\([^)]*\)/g, " ");
  add(name);
  add(noParen);
  if (/\(/.test(name)) add(name.split("(")[0]);
  for (const part of noParen.split(/[・,、]/)) add(part);
  if (m.kind === "omote" || m.kind === "chem_omote") {
    const sz = noParen.match(SIZE_WORD)?.[0];
    if (sz) add(noParen.replace(SIZE_WORD, " "), /五八|江戸間/.test(sz) ? "gohachi" : "honma");
  }
  return [...out.values()];
}

export type BrandKind = "omote" | "heri" | "mite";

const KIND_FILTER: Record<BrandKind, (m: Material) => boolean> = {
  omote: (m) => m.kind === "omote" || m.kind === "chem_omote",
  heri: (m) => m.kind === "heri",
  mite: (m) => m.kind === "sub" && /マイト/.test(m.name.normalize("NFKC")),
};

export type BrandIndex = Record<BrandKind, BrandAlias[]>;

/** date = 計算する日 (原価表から削除した材料は、削除した日までの日付だけ使う。空 = 新しい照合 = 削除した材料は使わない) */
export function brandIndex(db: Pick<Database, "materials"> & Partial<Pick<Database, "settings">>, date?: string): BrandIndex {
  const active = (db.materials ?? []).filter((m) => materialUsableOn(m, date));
  const aliases = db.settings ? (tatamiCostDefaults({ settings: db.settings }).aliases ?? []) : [];
  const build = (k: BrandKind) => {
    const own = active.filter(KIND_FILTER[k]).flatMap(aliasesOf);
    // 読み替え: 行き先の名前に当たる材料 (寸法違いはすべて) に、明細の言葉を名前として足す
    const extra: BrandAlias[] = [];
    for (const a of aliases) {
      const key = brandKey(a.from);
      const to = brandKey(a.to);
      if (!key || !to) continue;
      for (const x of own.filter((y) => y.key === to)) extra.push({ ...x, key });
    }
    const seen = new Set<string>();
    return [...own, ...extra]
      .filter((x) => {
        const id = `${x.key}\u0000${x.material.id}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .sort((a, b) => b.key.length - a.key.length);
  };
  return { omote: build("omote"), heri: build("heri"), mite: build("mite") };
}

/** 畳床を選ぶ文に読み替えを当てる (「建材」= 3型 のように、畳床の種類の書き方をそろえる) */
export function applyDokoAliases(text: string, aliases: TatamiAlias[] | undefined): string {
  let t = text.normalize("NFKC");
  for (const a of aliases ?? []) {
    const from = a.from.normalize("NFKC").trim();
    if (from) t = t.split(from).join(` ${a.to.normalize("NFKC").trim()} `);
  }
  return t;
}

/** 読み替えの入力 (1 行に「明細の言葉 = 材料の名前」。= のほか →・, も区切り) */
export function parseTatamiAliases(text: string): { aliases: TatamiAlias[]; bad: string[] } {
  const aliases: TatamiAlias[] = [];
  const bad: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(.+?)\s*(?:=|＝|→|->|,|、|\t)\s*(.+)$/);
    const from = m?.[1].trim().slice(0, 40);
    const to = m?.[2].trim().slice(0, 40);
    if (!from || !to) {
      bad.push(line);
      continue;
    }
    if (seen.has(brandKey(from))) continue;
    seen.add(brandKey(from));
    aliases.push({ from, to });
  }
  return { aliases: aliases.slice(0, 300), bad };
}

export const tatamiAliasesText = (list: TatamiAlias[] | undefined): string => (list ?? []).map((a) => `${a.from} = ${a.to}`).join("\n");

/** 読み替えの行き先が材料マスタ (畳表・畳縁・マイトスタット) の名前か、畳床の種類・名前か */
export function aliasTargetOk(db: Pick<Database, "materials">, to: string): boolean {
  const key = brandKey(to);
  const active = (db.materials ?? []).filter((m) => materialUsableOn(m));
  if (active.filter((m) => KIND_FILTER.omote(m) || KIND_FILTER.heri(m) || KIND_FILTER.mite(m)).some((m) => aliasesOf(m).some((a) => a.key === key))) return true;
  return active.some((m) => m.kind === "doko" && (brandKey(m.name) === key || brandKey(m.spec) === key || brandKey(m.name).startsWith(key)));
}

export interface BrandHit {
  material?: Material;
  /** 照合した名前 */
  matched?: string;
  /** 寸法で選べず、五八間の材料で計算した */
  assumedSize?: boolean;
  /** 同じ長さの名前が別の材料に当たった (どちらか決められない) */
  ambiguous?: Material[];
}

/**
 * 文の中の銘柄を探す (一番長く一致した名前)。sizeClass = 文・製造の予定から読んだ寸法 (化学表の 五八 / 本間 の選び分け)
 */
export function findBrand(index: BrandIndex, kind: BrandKind, text: string, sizeClass?: "gohachi" | "honma"): BrandHit {
  const t = brandKey(text);
  if (!t) return {};
  let hits = index[kind].filter((a) => t.includes(a.key));
  // 括弧で書いた産地・種類 (「目積(国産)」= 材料「目積 国産」) は括弧を外してもう 1 回
  if (!hits.length && /[(（]/.test(text)) {
    const bare = brandKey(text.normalize("NFKC").replace(/[()]/g, " "));
    hits = index[kind].filter((a) => bare.includes(a.key));
  }
  if (!hits.length) return {};
  const len = hits[0].key.length;
  const top = hits.filter((a) => a.key.length === len);
  const mats = [...new Map(top.map((a) => [a.material.id, a])).values()];
  if (mats.length === 1) return { material: mats[0].material, matched: mats[0].key };
  // 寸法違いの同じ銘柄 (100A 五八 / 100A 本間)
  if (mats.every((a) => a.sized)) {
    const pick = sizeClass ? mats.find((a) => a.sized === sizeClass) : undefined;
    if (pick) return { material: pick.material, matched: pick.key };
    const gohachi = mats.find((a) => a.sized === "gohachi") ?? mats[0];
    return { material: gohachi.material, matched: gohachi.key, assumedSize: true };
  }
  return { ambiguous: mats.map((a) => a.material) };
}

/** 縁の銘柄を探す文 (畳の行は「縁」「ヘリ」の言葉の後ろだけ。畳表の銘柄と取り違えない) */
export function heriText(text: string): string {
  const t = text.normalize("NFKC");
  const at = t.search(/縁|へり|ヘリ/);
  return at < 0 ? "" : t.slice(at + 1);
}

/** 材料を使わない畳の行 (炉加工・カギ加工・修理など。表替え・裏返し・新調の言葉がない行だけ) */
const PROCESS = /加工|修理|補修|切り?欠|手間|調整|取り?付|段差|炉|カギ|かぎ|鍵/;
const WORK = /表替|表張|裏返|新調|新床|新畳/;

export interface TatamiLineInfo extends LineInfo {
  /** 畳の枚数 (半畳も 1 枚。縁・副資材・マイトスタット) */
  pieces: number;
  /** 畳 1 枚分に直した数 (半畳は 0.5。畳表・畳床) */
  equiv: number;
}

/**
 * 明細 1 行の畳の材料の数え方 (材料を使わない行は undefined)
 * - 半畳の印のある行: 枚数 = 数量、1 枚分 = 数量 × 0.5
 * - 数量が 4.5 のような端数: 1 枚分 = 数量、枚数 = 切り上げ (4 枚 + 半畳 1 枚 = 5 枚)
 */
export function tatamiLineInfo(name: string | undefined, spec: string | undefined, qty: number, known?: LineInfo): TatamiLineInfo | undefined {
  // known = 明細の一覧で決めた種類 (src/lib/line-kind.ts の lineKinds。仕様が縁だけの「畳表替え」の行は縁)
  const info = known ?? lineKind(name, spec);
  if (!info || !(qty > 0)) return undefined;
  if (info.kind !== "tatami" && info.kind !== "heri" && info.kind !== "mite") return undefined;
  const text = `${name ?? ""} ${spec ?? ""}`.normalize("NFKC");
  if (info.kind === "tatami" && PROCESS.test(text) && !WORK.test(text)) return undefined;
  if (info.half) return { ...info, pieces: qty, equiv: qty * 0.5 };
  return { ...info, pieces: Number.isInteger(qty) ? qty : Math.ceil(qty), equiv: qty };
}

/* ---------------- 移行した受注の明細 (売上台帳・販売管理ソフト) ---------------- */

/** 畳床の言葉 (「ワラ床」「建材床」「古床」。床下・床板・床の間などは畳床ではない) */
const DOKO_WORD = /床(?!下|板|の間|柱|暖|鳴|材|面|置|張|貼|上|組|束)/;
/** 材料を使わない料金の言葉 (採寸費・処分・乾燥など) */
const FEE = /採寸|費|処分|乾燥|撤去|運搬|配送|出張|手間|修理|補修|諸経費|送料|手数料/;
/** マイトスタット (防虫加工) */
const MITE_WORD = /防虫|マイト|防ダニ/;

/**
 * 移行した受注の明細 1 行の数え方 (品名は経過メモの「畳 きずな」の分類の後ろ)。
 * - TatamiLineInfo = 畳・縁・マイトスタットの行 / "doko" = 床だけの行 (受注の畳の行を新調にする。ほかに畳の行がなければ材料が分からない)
 *   "doko_fee" = 床の言葉のある料金の行 (「古床処分」。新調の印だけ・材料なし) / "none" = 材料を使わない行 / "unknown" = 材料の分からない行
 * - 表の銘柄のある行は、床の言葉があれば新調 (「やすらぎ ワラ床」「和紙表 銀白100A+うす床」)、「裏返」は裏返し、なければ表替え
 *   (床だけの行が同じ受注にあれば、呼ぶ側 (costing.ts) で新調にする)
 * - 銘柄のない畳の行 (「置き畳」) は畳表が要確認、畳と分からない行 (「その他」「中級品」) は材料の分からない行
 */
export function ledgerLineInfo(index: BrandIndex, name: string, qty: number): TatamiLineInfo | "doko" | "doko_fee" | "none" | "unknown" {
  if (!(qty > 0)) return "none";
  const n = name.normalize("NFKC");
  const pieces = Number.isInteger(qty) ? qty : Math.ceil(qty);
  const sheet = (info: LineInfo): TatamiLineInfo => (info.half ? { ...info, pieces: qty, equiv: qty * 0.5 } : { ...info, pieces, equiv: qty });
  if (MITE_WORD.test(n)) return sheet({ kind: "mite", mite: miteKindOf(n) ?? "unknown" });
  const k = lineKind(n);
  if (k?.kind === "heri") return sheet({ kind: "heri" });
  if (k && ["discount", "hikite", "butsuma", "amido", "shoji", "fusuma", "curtain", "reform"].includes(k.kind)) return "none";
  const brand = findBrand(index, "omote", n);
  const doko = DOKO_WORD.test(n) || Boolean(dokoHints(n).type);
  const ura = /裏返/.test(n);
  const mark = { ...(k?.herinashi ? { herinashi: true } : {}), ...(k?.half ? { half: true } : {}) };
  if (brand.material || brand.ambiguous) return sheet({ kind: "tatami", tatami: ura ? "ura" : doko ? "new" : "omote", ...mark });
  if (ura) return sheet({ kind: "tatami", tatami: "ura", ...mark });
  if (doko) return FEE.test(n) ? "doko_fee" : "doko";
  if (FEE.test(n) || k?.kind === "misc") return "none";
  if (k?.kind === "tatami" && /畳|たたみ|タタミ|表替|表張|新調|新畳|ござ|ゴザ/.test(n)) return sheet({ kind: "tatami", tatami: k.tatami ?? "omote", ...mark });
  return "unknown";
}

/** 移行した明細の品名 (経過メモの「畳 きずな」から分類の「畳」を外す。分類のない行はそのまま) */
export function ledgerItemName(label: string): string {
  return label.replace(/^畳[\s　]+/, "").trim() || label;
}

/**
 * 枚数で数える単位か (m・㎡ などは枚数が分からない)。
 * 「式」は数量が 2 以上の整数なら枚数として書いた行 (「マイトスタット 6 式」)、1 式は分からない
 */
export function isSheetUnit(unit: string | undefined, qty?: number): boolean {
  const u = (unit ?? "").normalize("NFKC").trim();
  if (!u || /^(畳|帖|枚|個|丁|面|本)$/.test(u)) return true;
  return u === "式" && qty !== undefined && Number.isInteger(qty) && qty >= 2;
}

/**
 * 畳床を選ぶための手がかりの文 (手書きの見積書の「サイズ」と、人が入れた畳の仕様 (部屋ごと) の 床・厚み・寸法)。
 * 見積の明細から自動で作った仕様は使わない (明細の言葉はもう見ている)
 */
export function tatamiSpecHint(db: Pick<Database, "quotes">, o: Pick<Order, "quoteId" | "siteInfo" | "tatamiRooms">): string {
  const q: Pick<Quote, "siteInfo" | "tatamiRooms"> | undefined = o.quoteId ? db.quotes.find((x) => x.id === o.quoteId) : undefined;
  const rooms = (o.tatamiRooms?.length ? o.tatamiRooms : q?.tatamiRooms) ?? [];
  const parts: string[] = [];
  for (const r of rooms.filter((x) => x.work === "new")) {
    const size = r.sizes?.length ? r.sizes.map((s) => s.size).join(" ") : r.size;
    parts.push([r.doko ? `床 ${r.doko}` : "", r.dokoThickness ? `${r.dokoThickness}`.replace(/(\d{2})\s*$/, "$1mm") : "", size ? `サイズ ${size}` : ""].filter(Boolean).join(" "));
  }
  const sizes = (o.siteInfo ?? q?.siteInfo)?.sizes;
  if (sizes) parts.push(`サイズ ${sizes}`);
  return parts.filter(Boolean).join(" / ");
}
