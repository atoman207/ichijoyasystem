/**
 * 配布業者のファイルを年間チラシ計画に入れる計算 (区域表の登録・計画の行の発注エリアごとの部数)。画面・開発担当の取込・テストで共通。
 * import は計画の部品だけ (サーバー専用の import をしない)
 */
import { spreadInt } from "./calc";
import { type PlanAreaCopies, type PromoVendor, type ResponseArea, type VendorArea, vendorAreaIdOf, vendorIdOf } from "./model";
import { townKey } from "./towns";
import { VENDOR_FILE_LABEL, type VendorFileArea, type VendorFileKind } from "./vendor-files";

const KIND_WORDS: Record<VendorFileKind, RegExp> = { hicom: /ハイコム/, nishinippon: /西日本|オリコミ/, spice: /すぱいす|スパイス/ };

/** その様式の業者 (登録済みの業者の名前で探す) */
export function vendorOfKind(vendors: PromoVendor[], kind: VendorFileKind): PromoVendor | undefined {
  const label = VENDOR_FILE_LABEL[kind];
  const t = (v: string) => v.normalize("NFKC").replace(/\s+/g, "");
  return vendors.find((v) => t(v.name) === t(label.vendor)) ?? vendors.find((v) => KIND_WORDS[kind].test(v.name.normalize("NFKC")));
}

export function newVendorOfKind(kind: VendorFileKind): PromoVendor {
  const label = VENDOR_FILE_LABEL[kind];
  return { id: vendorIdOf(label.vendor), name: label.vendor, medium: label.medium };
}

/** 区域表のエリア (読み込み readVendorAreas と同じ項目の並び = 何度書いても同じ中身) */
export const canonVendorArea = (a: VendorArea): VendorArea => ({
  id: a.id,
  name: a.name,
  code: a.code || undefined,
  towns: a.towns,
  households: a.households,
  ...(a.district ? { district: a.district } : {}),
  ...(a.townsAuto ? { townsAuto: true } : {}),
  ...(a.noGuess ? { noGuess: true } : {}),
});

const PAPER_PREFIX = /^(西日本|朝日|毎日|読売|熊日|日経)\s*/;
/** 販売店の名前 → 地域の名前 (「熊日 玉名西NAME」→「玉名西」。新聞の名前と、合売の印の英字を外す) */
export const dealerBase = (name: string) => name.normalize("NFKC").trim().replace(PAPER_PREFIX, "").replace(/[A-Za-z]+$/, "").replace(/\s+/g, "");
const areaBase = (name: string) => name.normalize("NFKC").replace(/^[〇○◯●]+/, "").split(/[(（\[【{｛\s]/)[0].trim();

/**
 * 新聞の販売店の町名 = 同じ名前の反応率エリアの町名 (玉名店の反応率エリアは販売店ごと「玉名西(築地、滑石…)」)。
 * 名前が同じエリア → なければ「大津北」→「大津」・「泗水」→「泗水町」のように方角・市町村の字だけ違うエリア。どれもなければ空 (人が入れる)
 */
export function dealerTowns(dealerName: string, areas: Pick<ResponseArea, "name" | "towns">[]): string[] {
  const b = dealerBase(dealerName);
  if (!b) return [];
  const exact = areas.filter((a) => areaBase(a.name) === b);
  const near = exact.length
    ? exact
    : areas.filter((a) => {
        const ab = areaBase(a.name);
        if (!ab) return false;
        if (ab.startsWith(b)) return /^[市町村]$/.test(ab.slice(b.length));
        if (b.startsWith(ab)) return /^[北南東西中央]+$/.test(b.slice(ab.length));
        return false;
      });
  return [...new Set(near.flatMap((a) => a.towns))];
}

const codeKey = (c: string | undefined) => (c ?? "").normalize("NFKC").replace(/\s+/g, "");
const nameKey = (n: string) => n.normalize("NFKC").replace(/[\s　]+/g, "").replace(/[〜～~]/g, "~").replace(/[、，,・･]/g, "・");

export interface AreaMerge {
  areas: VendorArea[];
  added: number;
  updated: number;
  unchanged: number;
}

/**
 * 業者のファイルの区域表を登録済みの区域表に足す。番号 (なければ名前) で同じエリアを探す。
 * updateExisting = 登録済みのエリアの名前・世帯数・地区も新しい値に (業者の今の区域表のとき。以前の様式のファイルは足すだけ)。
 * 町名は画面で直したもの (townsAuto でない) を変えない
 */
export function mergeVendorAreas(cur: VendorArea[], vendorId: string, fileAreas: VendorFileArea[], opts: { updateExisting: boolean; responseAreas?: Pick<ResponseArea, "name" | "towns">[] }): AreaMerge {
  const townsOf = (fa: VendorFileArea) => (fa.noGuess ? dealerTowns(fa.name, opts.responseAreas ?? []) : fa.towns);
  const next = cur.map((a) => canonVendorArea(a));
  const byCode = new Map(next.filter((a) => a.code).map((a) => [codeKey(a.code), a]));
  const byId = new Map(next.map((a) => [a.id, a]));
  let added = 0;
  let updated = 0;
  let unchanged = 0;
  for (const fa of fileAreas) {
    const old = byCode.get(codeKey(fa.code)) ?? byId.get(vendorAreaIdOf(vendorId, fa.name));
    if (old) {
      if (!opts.updateExisting) {
        unchanged++;
        continue;
      }
      const before = JSON.stringify(canonVendorArea(old));
      old.name = fa.name;
      old.code = fa.code;
      if (fa.households !== undefined) old.households = fa.households;
      if (fa.district) old.district = fa.district;
      if (old.townsAuto || !old.towns.length) {
        old.towns = townsOf(fa);
        old.townsAuto = true;
      }
      if (fa.noGuess) old.noGuess = true;
      if (JSON.stringify(canonVendorArea(old)) === before) unchanged++;
      else updated++;
      continue;
    }
    const a: VendorArea = canonVendorArea({ id: vendorAreaIdOf(vendorId, `code:${codeKey(fa.code)}`), name: fa.name, code: fa.code, towns: townsOf(fa), townsAuto: true, households: fa.households, district: fa.district, noGuess: fa.noGuess });
    next.push(a);
    byCode.set(codeKey(fa.code), a);
    byId.set(a.id, a);
    added++;
  }
  return { areas: next.map(canonVendorArea), added, updated, unchanged };
}

/** 区域表のエリアとファイルのエリアが同じ場所か (番号が同じでも、区域表を作り直して名前が変わったときは違う場所) */
function sameArea(va: VendorArea, fa: VendorFileArea | undefined): boolean {
  if (!fa) return true;
  if (nameKey(va.name) === nameKey(fa.name)) return true;
  const a = new Set(va.towns.map((t) => townKey(t)).filter(Boolean));
  const b = new Set(fa.towns.map((t) => townKey(t)).filter(Boolean));
  return a.size > 0 && a.size === b.size && [...a].every((t) => b.has(t));
}

export interface FileLineAreas {
  areas: PlanAreaCopies[];
  /** 区域表のエリアに当たった部数 / 当たらなかった部数 (区域表にないエリアとして名前で入れる) */
  matched: number;
  free: number;
  /** ファイルの合計 */
  fileTotal: number;
  /** 行の部数に合わせたとき = ファイルの合計 */
  scaledFrom?: number;
}

/**
 * ファイル (1 つ以上 = 分けた部数表) のエリアごとの部数 → 計画の行の発注エリアごとの部数。
 * target (行の部数) がファイルの合計と違えば、ファイルの部数の割合で target を配る (業者と決めた部数 = 調整後部数 に合わせる)
 */
export function lineAreasFromFiles(parts: { copies: Map<string, number>; areas: VendorFileArea[] }[], vendorAreas: VendorArea[], target?: number): FileLineAreas {
  const byCode = new Map(vendorAreas.filter((a) => a.code).map((a) => [codeKey(a.code), a]));
  const acc = new Map<string, PlanAreaCopies>();
  let matched = 0;
  let free = 0;
  for (const p of parts) {
    const fileAreas = new Map(p.areas.map((a) => [codeKey(a.code), a]));
    for (const [code, n] of p.copies) {
      if (!(n > 0)) continue;
      const fa = fileAreas.get(codeKey(code));
      const va = byCode.get(codeKey(code));
      if (va && sameArea(va, fa)) {
        const cur = acc.get(va.id) ?? { vendorAreaId: va.id, name: va.name, copies: 0 };
        cur.copies += n;
        acc.set(va.id, cur);
        matched += n;
      } else {
        const name = (fa?.name ?? code).slice(0, 80);
        const k = `free:${nameKey(name)}`;
        const cur = acc.get(k) ?? { name, copies: 0 };
        cur.copies += n;
        acc.set(k, cur);
        free += n;
      }
    }
  }
  let areas = [...acc.values()];
  const fileTotal = matched + free;
  let scaledFrom: number | undefined;
  if (target && target > 0 && fileTotal > 0 && target !== fileTotal) {
    const parts2 = spreadInt(target, areas.map((a) => a.copies));
    areas = areas.map((a, i) => ({ ...a, copies: parts2[i] })).filter((a) => a.copies > 0);
    scaledFrom = fileTotal;
  }
  return { areas, matched, free, fileTotal, ...(scaledFrom !== undefined ? { scaledFrom } : {}) };
}
