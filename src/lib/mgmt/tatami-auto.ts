import type { Database, Material, Order, Quote } from "@/lib/db/types";
import { lineKind, type LineInfo } from "@/lib/line-kind";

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
 */

export const TATAMI_DEFAULTS_ID = "tatami_cost_defaults";

export interface TatamiCostDefaults {
  /** 銘柄の書いていない畳縁 */
  heriId?: string;
  /** 仕様の分からない畳床 (新調) */
  dokoId?: string;
  /** 読み替え (明細の言葉 → 材料マスタの名前・畳床の種類) */
  aliases?: TatamiAlias[];
  by?: string;
  at?: string;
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

export function brandIndex(db: Pick<Database, "materials"> & Partial<Pick<Database, "settings">>): BrandIndex {
  const active = (db.materials ?? []).filter((m) => m.active);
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
  const active = (db.materials ?? []).filter((m) => m.active);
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
  const hits = index[kind].filter((a) => t.includes(a.key));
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
export function tatamiLineInfo(name: string | undefined, spec: string | undefined, qty: number): TatamiLineInfo | undefined {
  const info = lineKind(name, spec);
  if (!info || !(qty > 0)) return undefined;
  if (info.kind !== "tatami" && info.kind !== "heri" && info.kind !== "mite") return undefined;
  const text = `${name ?? ""} ${spec ?? ""}`.normalize("NFKC");
  if (info.kind === "tatami" && PROCESS.test(text) && !WORK.test(text)) return undefined;
  if (info.half) return { ...info, pieces: qty, equiv: qty * 0.5 };
  return { ...info, pieces: Number.isInteger(qty) ? qty : Math.ceil(qty), equiv: qty };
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
