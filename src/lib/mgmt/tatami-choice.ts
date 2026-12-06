import type { Database, Material, OrderTatamiMaterials, TatamiPartChoice } from "@/lib/db/types";
import { DOKO_TYPE_CHOICES, dokoHints, dokoTypeLabel, dokoTypeOf, pickDoko } from "./doko";
import { applyDokoAliases, brandIndex, brandKey, findBrand, tatamiCostDefaults, type BrandIndex } from "./tatami-auto";
import { materialUsableOn } from "./material-usable";

/**
 * 売上確定のときに決める畳の材料 (お客様のご要望 2026-12-06「■畳の材料原価の自動計算について」)
 * ------------------------------------------------------------
 * ① 畳縁: 売上確定のときに品番を必ず登録する (見積の明細の銘柄で決まっていればそのまま。決まらなければ入力を促す)。
 *    入力した品番が原価表にない → 本部・管理者に知らせて原価を設定する (src/lib/mgmt/cost-requests.ts)
 * ② 畳床: 見積・受注では分からないことがあるため、売上確定のときだけ。新調の明細ごとに 種別 → サイズ → 厚み の順に選ぶ。
 *    一畳屋の「建材床」は 3型 (オールボードは建材床の一種だが「オールボード」と書いて区別する)。選択肢にないものは自由に書いて本部・管理者へ
 * ③ 原価表にない材料は同じ流れで本部・管理者が原価を設定し、原価表に登録すると次から自動で計算する
 *
 * 選択は受注の tatamiMaterials (明細の ID → 縁・畳床)。原価の自動計算 (costing.ts の autoUsage) がこの選択を使う。
 * 原価表から削除した材料 (Material.deletedAt) は、削除した日までの売上日の案件ではそのまま使い、新しい案件の照合・選択肢から外す
 * (お客様のご要望「原価表から削除した場合でも、過去に売上確定した案件の原価や集計結果には影響しない」)。
 * ここは import の少ない関数だけ (画面の部品・テストからも読む)
 */

export { isDeletedMaterial, isLiveMaterial, jstDay, materialUsableOn } from "./material-usable";

/** 受注の選択 → 原価の計算の入力 (選んだ材料 spec・原価表にない入力 pending・縁を使わない none)。キーは「明細の ID:heri / :doko」 */
export function choiceSpec(tm: OrderTatamiMaterials | undefined): { spec: Record<string, { materialId: string }>; pending: Record<string, string>; none: Set<string> } {
  const spec: Record<string, { materialId: string }> = {};
  const pending: Record<string, string> = {};
  const none = new Set<string>();
  for (const [key, parts] of Object.entries(tm?.lines ?? {})) {
    for (const part of ["heri", "doko"] as const) {
      const c = parts?.[part];
      if (!c) continue;
      const k = `${key}:${part}`;
      if (c.materialId) spec[k] = { materialId: c.materialId };
      else if (c.none && part === "heri") none.add(k);
      else if (c.text) pending[k] = c.text;
    }
  }
  return { spec, pending, none };
}

/* ---------------- 縁の品番 ---------------- */

/**
 * 売上確定のときに入力した縁の品番 → 原価表の縁 (読み替えを含む)。
 * 名前 (読み替えの言葉) とまったく同じ → その材料。ほかは 2 文字以上の名前が文の中にあるときだけ (「アラベスク 赤」= アラベスク)。
 * 1 文字の名前 (「浮」「集」) は文の一部では当てない (「浮世絵」を「浮」にしない)
 */
export function resolveHeriIn(index: BrandIndex, text: string): Material | undefined {
  const key = brandKey(text);
  if (!key) return undefined;
  const exact = [...new Map(index.heri.filter((a) => a.key === key).map((a) => [a.material.id, a.material])).values()];
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return undefined;
  const hit = findBrand(index, "heri", text);
  return hit.material && (hit.matched?.length ?? 0) >= 2 ? hit.material : undefined;
}

export function resolveHeriText(db: Pick<Database, "materials" | "settings">, text: string, date?: string): Material | undefined {
  return resolveHeriIn(brandIndex(db, date), text);
}

/* ---------------- 畳床の選択 (種別 → サイズ → 厚み) ---------------- */

export interface DokoSelection {
  type?: string;
  size?: string;
  /** mm。0 = 厚みの指定なし (その種類の標準) */
  thickness?: number;
}

export const DOKO_SIZE_CHOICES: { key: string; label: string }[] = [
  { key: "gohachi", label: "五八 (江戸間)" },
  { key: "rokumaru", label: "六〇" },
  { key: "rokuichi", label: "六一" },
  { key: "honma", label: "本間 (京間)" },
];

export const dokoSizeLabel = (key: string | undefined): string => DOKO_SIZE_CHOICES.find((c) => c.key === key)?.label ?? key ?? "";

/** 選んだ種別・サイズ・厚みの文 (原価未設定の依頼・変更履歴) */
export function dokoSelectionText(s: DokoSelection): string {
  return [dokoTypeLabel(s.type), s.size ? dokoSizeLabel(s.size) : "", s.thickness ? `${s.thickness}mm` : ""].filter(Boolean).join(" ");
}

/** 選んだ種別・サイズ・厚みの畳床 (原価表に 1 つだけあるとき) */
export function dokoMaterialOf(materials: Material[], s: DokoSelection, date?: string): Material | undefined {
  if (!s.type || !s.size) return undefined;
  const hit = materials.filter((m) => m.kind === "doko" && materialUsableOn(m, date) && dokoTypeOf(m) === s.type && m.size === s.size && (m.thickness ?? 0) === (s.thickness ?? 0));
  return hit.length === 1 ? hit[0] : undefined;
}

/** 画面の選択肢: 原価表の畳床 (種別・サイズ・厚み) と、種別の一覧 (お客様の挙げた種別 + 原価表にある種別) */
export interface DokoCatalog {
  types: { key: string; label: string; inTable: boolean }[];
  items: { id: string; name: string; type: string; size: string; thickness: number }[];
}

export function dokoCatalog(db: Pick<Database, "materials">): DokoCatalog {
  const items = (db.materials ?? [])
    .filter((m) => m.kind === "doko" && materialUsableOn(m) && m.size)
    .map((m) => ({ id: m.id, name: m.name, type: dokoTypeOf(m) ?? "", size: m.size!, thickness: m.thickness ?? 0 }))
    .filter((x) => x.type);
  const inTable = new Set(items.map((x) => x.type));
  const types = DOKO_TYPE_CHOICES.filter((c) => c.key === "3型" || c.key === "わら" || c.key === "オールボード" || c.key === "床暖房" || c.key === "たたみっこ" || inTable.has(c.key)).map((c) => ({ ...c, inTable: inTable.has(c.key) }));
  return { types, items };
}

/**
 * 原価表にない畳床として入力した文 (自由記述・選択肢にない組み合わせ) の材料:
 * 読み替え (明細の言葉 = 材料の名前) → 同じ名前の材料 → 文から読んだ種別・厚み・寸法で 1 つに決まる材料
 */
export function resolveDokoText(db: Pick<Database, "materials" | "settings">, text: string, date?: string): Material | undefined {
  const key = brandKey(text);
  if (!key) return undefined;
  const usable = (db.materials ?? []).filter((m) => m.kind === "doko" && materialUsableOn(m, date));
  const aliases = tatamiCostDefaults(db).aliases ?? [];
  const to = aliases.find((a) => brandKey(a.from) === key)?.to;
  if (to) {
    const m = usable.find((x) => brandKey(x.name) === brandKey(to));
    if (m) return m;
  }
  const same = usable.find((x) => brandKey(x.name) === key);
  if (same) return same;
  const p = pickDoko({ materials: usable }, dokoHints(applyDokoAliases(text, aliases)), undefined, { near: false });
  return p.material && !p.assumed && p.candidates === 1 ? p.material : undefined;
}

/** 明細の文から畳床の選択の初期値 (見積書から種別を判別。お客様「種別については、見積書からでも判別できる」) */
export function dokoSelectionHint(text: string): DokoSelection {
  const h = dokoHints(text);
  return { ...(h.type ? { type: h.type } : {}), ...(h.sizeExact ? { size: h.sizeExact } : {}), ...(h.thickness ? { thickness: h.thickness } : {}) };
}

/** 選択の比較 (変更履歴に残すか) */
export function sameChoice(a: TatamiPartChoice | undefined, b: TatamiPartChoice | undefined): boolean {
  const n = (c: TatamiPartChoice | undefined) => (c ? JSON.stringify({ m: c.materialId ?? "", t: c.text ?? "", n: Boolean(c.none), d: c.doko ? [c.doko.type ?? "", c.doko.size ?? "", c.doko.thickness ?? 0] : [] }) : "");
  return n(a) === n(b);
}
