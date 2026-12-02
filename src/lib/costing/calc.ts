/**
 * リフォームの見積の原価・粗利の計算 (お客様のご説明 2026-11-30「見積の作成方法」)
 * ------------------------------------------------------------
 * 1. 協力業者様の見積 (原価・税抜) をまとめる
 * 2. 案件ごとに目標の粗利率 (35・30・25％など) を決める → 見積総額 = 原価の合計 ÷ (1 − 粗利率)。見積総額を先に決めてもよい
 * 3. 見積総額を項目に振り分ける。項目ごとに濃淡 (利益を厚めに・標準・薄めに・原価のまま・粗利率を指定・単価を手で決める) をつけ、
 *    厚め・標準・薄めの項目は「原価 × (1 + k × 重み)」の k を見積総額に合うように決める (一律の利益率にしない)
 * 4. 単価はきりのよい金額にそろえる (金額の大きさごとの単位・切り上げ)。そろえたことで出る総額との差は表示し、選んだ項目で調整できる
 * 金額の計算はすべてここ (AI に計算させない)。粗利率 = 粗利 ÷ 見積金額 (税抜)。原価・粗利は社内だけ (見積書には単価・金額だけを渡す)
 * import なし (画面の部品とサーバーで共通)。テストは npm run test:costing
 */

/** 項目の濃淡: 厚め・標準・薄め (重みで k を分ける) / 原価のまま / 粗利率を指定 */
export type CostWeight = "thick" | "normal" | "thin" | "cost" | "margin";
export const WEIGHT_LABEL: Record<CostWeight, string> = { thick: "利益を厚めに", normal: "標準", thin: "利益を薄めに", cost: "原価のまま", margin: "粗利率を指定" };
export const WEIGHT_SHORT: Record<CostWeight, string> = { thick: "厚め", normal: "標準", thin: "薄め", cost: "原価", margin: "率指定" };
export const WEIGHTS: CostWeight[] = ["thick", "normal", "thin", "cost", "margin"];

/** 協力業者様の見積の 1 行 (原価。税抜の円) */
export interface CostLine {
  id: string;
  /** 読み取った見積 (CostSource.id)。手で足した行は空 */
  sourceId?: string;
  vendor: string;
  name: string;
  spec?: string;
  maker?: string;
  partNo?: string;
  qty?: number;
  unit?: string;
  unitCost?: number;
  /** 原価 (税抜)。数量 × 単価と違ってもこの値を使う (業者様の見積の金額) */
  amount: number;
  /** 読み取りで確かめが要る行 */
  check?: boolean;
}

/** 読み取った協力業者様の見積 (1 社 1 件。表紙と内訳書のように複数のファイルでもよい) */
export interface CostSource {
  id: string;
  vendor: string;
  title?: string;
  date?: string;
  files: { name: string; key?: string; attachmentId?: string }[];
  /** 書かれていた金額の書き方 (税込なら行を税抜に直した) */
  taxBasis: "excluded" | "included" | "unknown";
  /** 見積書に書かれた税抜の合計 (照らし合わせ用) */
  statedExTax?: number;
  statedTax?: number;
  statedTotal?: number;
  warnings: string[];
  readAt: string;
  readBy: string;
  ai?: string;
  /** 担当者が元の見積書と見比べて確かめた (合計が合わない・要確認の行がある見積は、確かめるまで見積書に反映できない) */
  confirmedAt?: string;
  confirmedBy?: string;
}

/** お客様向けの見積の項目 (原価の行をまとめたもの) */
export interface CostItem {
  id: string;
  /** 区分 (解体・土工・商品・現場管理費 など。設定の categories の key) */
  category: string;
  name: string;
  spec?: string;
  qty: number;
  unit: string;
  /** この項目にまとめた原価の行 */
  lineIds: string[];
  weight: CostWeight;
  /** weight = margin のときの粗利率 (0〜0.95) */
  margin?: number;
  /** 単価を手で決めた (税抜の円)。決めた項目は振り分けで変えない */
  fixedUnit?: number;
}

/** 見積総額の決め方: 粗利率 / 総額 (税抜) / 今の振り分けの係数のまま (手で単価を決めて総額を変えるとき) */
export type CostBasis = { kind: "margin"; rate: number } | { kind: "total"; amount: number } | { kind: "factor"; k: number };

export type CostTaxMode = "included" | "excluded";

export interface CostingState {
  lines: CostLine[];
  sources: CostSource[];
  items: CostItem[];
  basis: CostBasis;
  /** お客様向けの見積の税の書き方 (内税 = 単価は税込。見積の標準) */
  taxMode: CostTaxMode;
  /** 端数の差を吸収する項目 (なければ差を表示するだけ) */
  adjustItemId?: string;
  /** 粗利率を決めた理由 (工事の内容・お客様との関係・受注状況など) */
  reason?: string;
}

/** 区分 (設定) */
export interface CostCategory {
  key: string;
  label: string;
  weight: CostWeight;
  /** 品名・仕様にこの言葉があればこの区分 (上から順) */
  words: string[];
}

export interface RoundingRule {
  direction: "up" | "nearest" | "down";
  /** 税抜の単価が below 円未満なら step 円単位 (below なし = それ以上) */
  steps: { below?: number; step: number }[];
}

export interface CostingConfig {
  /** 粗利率のボタン (％) */
  marginOptions: number[];
  /** 新しい計算の粗利率 (％) */
  defaultMargin: number;
  /** 厚め・標準・薄めの重み (上乗せの k に掛ける) */
  weights: { thick: number; normal: number; thin: number };
  categories: CostCategory[];
  rounding: RoundingRule;
  taxMode: CostTaxMode;
}

export const DEFAULT_CONFIG: CostingConfig = {
  marginOptions: [35, 30, 25],
  defaultMargin: 30,
  // お客様の見積 (外構・解体 2026-11-30) では解体・商品が原価の約 1.4 倍、土工事が約 1.57 倍 (上乗せの比 ≒ 1.41)
  weights: { thick: 1.2, normal: 1, thin: 0.85 },
  categories: [
    { key: "overhead", label: "現場管理費・諸経費", weight: "cost", words: ["諸経費", "現場管理", "法定福利", "共通仮設", "管理費"] },
    { key: "demolition", label: "解体・撤去", weight: "thin", words: ["解体", "撤去", "処分", "運搬", "残置", "ガラ", "はつり", "斫", "クレーン", "重機", "回送", "輸送"] },
    { key: "earth", label: "土工・土間", weight: "thick", words: ["鋤取", "すき取", "残土", "土間", "コンクリ", "ｺﾝｸﾘ", "砕石", "掘削", "整地", "舗装", "防草", "ブロック積", "基礎"] },
    { key: "product", label: "商品 (フェンス・カーポートなど)", weight: "thin", words: ["フェンス", "ﾌｪﾝｽ", "カーポート", "ｶｰﾎﾟｰﾄ", "門扉", "ポスト", "サイクル", "テラス", "物置", "デッキ", "給湯", "トイレ", "便器", "キッチン", "ユニットバス", "洗面", "サッシ", "手すり"] },
    { key: "interior", label: "内装", weight: "normal", words: ["クロス", "床", "フローリング", "天井", "壁", "建具", "畳", "襖", "障子", "塗装"] },
    { key: "equipment", label: "電気・設備", weight: "normal", words: ["電気", "配線", "配管", "給排水", "設備", "照明", "換気"] },
    { key: "other", label: "その他", weight: "normal", words: [] },
  ],
  // お客様の見積の単価 (18万5,000円・2万3,500円・2,200円) に合わせた単位。切り上げ
  rounding: {
    direction: "up",
    steps: [
      { below: 1000, step: 10 },
      { below: 10000, step: 100 },
      { below: 100000, step: 500 },
      { below: 1000000, step: 5000 },
      { step: 10000 },
    ],
  },
  taxMode: "included",
};

export const TAX = 0.1;

/* ------------------------------------------------------------------ */
/* 小さな道具                                                          */
/* ------------------------------------------------------------------ */

const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.replace(/[,，円¥￥\s]/g, "")) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const yenInt = (v: number) => Math.round(v);
const clampRate = (r: number) => Math.min(0.95, Math.max(-0.5, r));

/** ％ (30) か比 (0.3) を比に */
export function rateOf(v: unknown): number | undefined {
  const n = num(v);
  if (n === undefined) return undefined;
  return clampRate(Math.abs(n) > 1 ? n / 100 : n);
}

export const pct = (r: number | undefined, digits = 1): string => (r === undefined || !Number.isFinite(r) ? "―" : `${(r * 100).toFixed(digits)}％`);

/** 品名・仕様から区分 (設定の言葉。どれにも当たらなければ最後の区分 = その他) */
export function categoryOf(text: string, cats: CostCategory[]): CostCategory {
  const t = text.normalize("NFKC");
  for (const c of cats) if (c.words.some((w) => w && t.includes(w.normalize("NFKC")))) return c;
  return cats.find((c) => c.key === "other") ?? cats[cats.length - 1] ?? { key: "other", label: "その他", weight: "normal", words: [] };
}

/** きりのよい単価 (税抜) */
export function roundUnit(v: number, rule: RoundingRule): number {
  if (!Number.isFinite(v)) return 0;
  const a = Math.abs(v);
  const step = (rule.steps.find((s) => s.below === undefined || a < s.below) ?? { step: 1 }).step || 1;
  const q = v / step;
  // 浮動小数点の誤差 (23499.999…) で 1 単位ずれないように
  const eps = 1e-9;
  const r = rule.direction === "up" ? Math.ceil(q - eps) : rule.direction === "down" ? Math.floor(q + eps) : Math.round(q);
  return r * step;
}

/** 税込の単価 (内税の見積。税抜の単価 × 1.1 を円に) */
export const withTax = (unitEx: number) => Math.round(unitEx * (1 + TAX) + 1e-9);

/* ------------------------------------------------------------------ */
/* 計算                                                                */
/* ------------------------------------------------------------------ */

export interface ItemResult {
  id: string;
  category: string;
  name: string;
  spec?: string;
  qty: number;
  unit: string;
  weight: CostWeight;
  cost: number;
  /** 振り分けた金額 (税抜・そろえる前) */
  target: number;
  /** お客様に出す単価 (税抜) */
  unitEx: number;
  amountEx: number;
  /** お客様に出す単価 (見積の税の書き方。内税なら税込) */
  unitPrice: number;
  amount: number;
  margin?: number;
  fixed: boolean;
  adjusted: boolean;
  belowCost: boolean;
  lineCount: number;
}

export interface CostingResult {
  items: ItemResult[];
  /** 原価の合計 (税抜。項目にまとめた行) */
  cost: number;
  /** 項目にまとめていない原価の行 */
  unassigned: CostLine[];
  /** 目標の見積総額 (税抜。粗利率・総額から。factor のときは振り分けの合計) */
  target: number;
  /** 見積の合計 (税抜。単価をそろえたあと) */
  totalEx: number;
  tax: number;
  /** お客様向けの合計 (税込) */
  totalIncl: number;
  profit: number;
  margin?: number;
  /** 単価をそろえたことによる目標との差 (税抜) */
  roundingDiff: number;
  k: number;
  warnings: string[];
}

function lineCostMap(lines: CostLine[]): Map<string, CostLine> {
  return new Map(lines.map((l) => [l.id, l]));
}

export function itemCost(item: CostItem, lines: Map<string, CostLine>): number {
  return item.lineIds.reduce((s, id) => s + (lines.get(id)?.amount ?? 0), 0);
}

/** 振り分けの k (厚め・標準・薄めの項目の上乗せの係数) */
function solveK(flexCost: number, flexWeighted: number, flexTarget: number): number {
  if (flexWeighted <= 0) return 0;
  return (flexTarget - flexCost) / flexWeighted;
}

export function computeCosting(state: CostingState, cfg: CostingConfig): CostingResult {
  const lines = lineCostMap(state.lines);
  const used = new Set(state.items.flatMap((i) => i.lineIds));
  const unassigned = state.lines.filter((l) => !used.has(l.id));
  const warnings: string[] = [];
  const costs = new Map(state.items.map((i) => [i.id, itemCost(i, lines)]));
  const cost = [...costs.values()].reduce((s, v) => s + v, 0);
  const w = (it: CostItem) => (it.weight === "thick" ? cfg.weights.thick : it.weight === "thin" ? cfg.weights.thin : cfg.weights.normal);
  const isFlex = (it: CostItem) => it.fixedUnit === undefined && (it.weight === "thick" || it.weight === "normal" || it.weight === "thin");
  // 動かさない項目の金額 (単価を決めた・原価のまま・粗利率を指定)
  const fixedTarget = (it: CostItem): number => {
    const c = costs.get(it.id) ?? 0;
    if (it.fixedUnit !== undefined) return it.fixedUnit * it.qty;
    if (it.weight === "cost") return c;
    if (it.weight === "margin") return c / (1 - clampRate(it.margin ?? 0));
    return 0;
  };
  const flex = state.items.filter(isFlex);
  const fixedSum = state.items.filter((i) => !isFlex(i)).reduce((s, i) => s + fixedTarget(i), 0);
  const flexCost = flex.reduce((s, i) => s + (costs.get(i.id) ?? 0), 0);
  const flexWeighted = flex.reduce((s, i) => s + (costs.get(i.id) ?? 0) * w(i), 0);
  let target: number;
  let k: number;
  if (state.basis.kind === "factor") {
    k = state.basis.k;
    target = fixedSum + flexCost + k * flexWeighted;
  } else {
    target = state.basis.kind === "margin" ? (cost > 0 ? cost / (1 - clampRate(state.basis.rate)) : 0) : Math.max(0, state.basis.amount);
    k = solveK(flexCost, flexWeighted, target - fixedSum);
    if (flex.length === 0 && Math.abs(target - fixedSum) >= 1) warnings.push("振り分けられる項目 (厚め・標準・薄め) がないため、決めた見積総額にそろえられません。");
    else if (flexWeighted <= 0 && Math.abs(target - fixedSum - flexCost) >= 1) warnings.push("振り分けられる項目の原価が 0 円のため、見積総額にそろえられません。");
  }
  const items: ItemResult[] = state.items.map((it) => {
    const c = costs.get(it.id) ?? 0;
    const t = isFlex(it) ? c * (1 + k * w(it)) : fixedTarget(it);
    const qty = it.qty > 0 ? it.qty : 1;
    const unitEx = it.fixedUnit !== undefined ? it.fixedUnit : roundUnit(t / qty, cfg.rounding);
    return {
      id: it.id,
      category: it.category,
      name: it.name,
      spec: it.spec,
      qty,
      unit: it.unit,
      weight: it.weight,
      cost: c,
      target: t,
      unitEx,
      amountEx: yenInt(unitEx * qty),
      unitPrice: 0,
      amount: 0,
      fixed: it.fixedUnit !== undefined,
      adjusted: false,
      belowCost: false,
      lineCount: it.lineIds.length,
    };
  });
  // 端数の差 (単価をそろえた合計 − 目標) を選んだ項目で吸収する
  let totalEx = items.reduce((s, i) => s + i.amountEx, 0);
  const goal = yenInt(target);
  const adj = state.basis.kind !== "factor" && state.adjustItemId ? items.find((i) => i.id === state.adjustItemId) : undefined;
  if (adj && totalEx !== goal) {
    const want = adj.amountEx - (totalEx - goal);
    adj.unitEx = yenInt(want / adj.qty);
    adj.amountEx = yenInt(adj.unitEx * adj.qty);
    adj.adjusted = true;
    totalEx = items.reduce((s, i) => s + i.amountEx, 0);
  }
  for (const i of items) {
    i.unitPrice = state.taxMode === "included" ? withTax(i.unitEx) : i.unitEx;
    i.amount = yenInt(i.unitPrice * i.qty);
    i.margin = i.amountEx > 0 ? (i.amountEx - i.cost) / i.amountEx : undefined;
    i.belowCost = i.amountEx < i.cost;
  }
  const below = items.filter((i) => i.belowCost);
  if (below.length) warnings.push(`原価を下回る項目があります: ${below.map((i) => i.name).join("・")}`);
  if (unassigned.length) warnings.push(`見積の項目にまとめていない原価の行が ${unassigned.length} 行あります (原価の合計に入っていません)。`);
  if (k < 0) warnings.push("見積総額が原価に近いため、利益を厚めにする項目にもほとんど利益が乗っていません。");
  const amountSum = items.reduce((s, i) => s + i.amount, 0);
  const tax = state.taxMode === "included" ? Math.floor((amountSum * 10) / 110) : Math.floor(totalEx * TAX);
  const totalIncl = state.taxMode === "included" ? amountSum : totalEx + tax;
  const profit = totalEx - cost;
  return {
    items,
    cost,
    unassigned,
    target: state.basis.kind === "factor" ? totalEx : goal,
    totalEx,
    tax,
    totalIncl,
    profit,
    margin: totalEx > 0 ? profit / totalEx : undefined,
    roundingDiff: state.basis.kind === "factor" ? 0 : totalEx - goal,
    k,
    warnings,
  };
}

/** 見積書に渡す明細 (原価・粗利は含めない) */
export function quoteLines(r: CostingResult): { name: string; spec?: string; qty: number; unit: string; unitPrice: number }[] {
  return r.items.filter((i) => i.amountEx !== 0 || i.cost !== 0).map((i) => ({ name: i.name, ...(i.spec ? { spec: i.spec } : {}), qty: i.qty, unit: i.unit || "式", unitPrice: i.unitPrice }));
}

/* ------------------------------------------------------------------ */
/* 初めの項目 (原価の行 1 行 = 項目 1 つ。区分と濃淡は設定の言葉から)     */
/* ------------------------------------------------------------------ */

export function itemFromLines(id: string, ls: CostLine[], cfg: CostingConfig): CostItem {
  const first = ls[0];
  const cat = categoryOf(`${first?.name ?? ""} ${first?.spec ?? ""}`, cfg.categories);
  const single = ls.length === 1 && first;
  // 数量 × 単価の行だけ数量・単位を引き継ぐ。単価のない行 (「木造納屋解体工事 115.29㎡ 300,000」のような一式の金額) は 1 式にして、数量は仕様に残す
  const priced = Boolean(single && first.qty && first.qty > 0 && first.unitCost !== undefined);
  const areaNote = single && !priced && first.qty && first.qty > 0 && first.unit && first.unit !== "式" ? `${first.qty}${first.unit}` : "";
  return {
    id,
    category: cat.key,
    name: first?.name || "工事",
    spec: single ? [first.spec, areaNote, first.maker, first.partNo].filter(Boolean).join(" ") || undefined : undefined,
    qty: priced ? first.qty! : 1,
    unit: priced && first.unit ? first.unit : "式",
    lineIds: ls.map((l) => l.id),
    weight: cat.weight,
  };
}

/* ------------------------------------------------------------------ */
/* 変更の操作 (画面とチャットで共通。AI は操作を選ぶだけで金額は計算しない) */
/* ------------------------------------------------------------------ */

export type CostOp =
  | { op: "set_margin"; rate: number }
  | { op: "set_total"; amount: number }
  | { op: "set_weight"; itemIds: string[]; weight: CostWeight; rate?: number }
  | { op: "set_price"; itemId: string; unitPrice: number; keepTotal: boolean }
  | { op: "clear_price"; itemIds: string[] }
  | { op: "merge"; itemIds: string[]; name?: string }
  | { op: "split"; itemId: string }
  /** まとめた項目から、選んだ原価の行だけを別の項目にする (「この工事は別項目に」) */
  | { op: "extract"; itemId: string; lineIds: string[]; name?: string }
  | { op: "rename"; itemId: string; name?: string; spec?: string }
  | { op: "set_qty"; itemId: string; qty: number; unit?: string }
  | { op: "set_category"; itemIds: string[]; category: string }
  | { op: "adjust_item"; itemId?: string }
  | { op: "set_tax"; taxMode: CostTaxMode };

export function opLabel(o: CostOp, names: Map<string, string>): string {
  const n = (id: string) => names.get(id) ?? "(項目)";
  switch (o.op) {
    case "set_margin":
      return `粗利率を ${pct(o.rate)} に`;
    case "set_total":
      return `見積総額 (税抜) を ${Math.round(o.amount).toLocaleString("ja-JP")} 円に`;
    case "set_weight":
      return `${o.itemIds.map(n).join("・")} を「${o.weight === "margin" ? `粗利率 ${pct(o.rate)}` : WEIGHT_LABEL[o.weight]}」に`;
    case "set_price":
      return `${n(o.itemId)} の単価 (税抜) を ${Math.round(o.unitPrice).toLocaleString("ja-JP")} 円に (${o.keepTotal ? "ほかの項目で調整" : "総額を変える"})`;
    case "clear_price":
      return `${o.itemIds.map(n).join("・")} の単価の指定をやめる`;
    case "merge":
      return `${o.itemIds.map(n).join("・")} を 1 つの項目「${o.name || n(o.itemIds[0])}」にまとめる`;
    case "split":
      return `${n(o.itemId)} を元の行に分ける`;
    case "extract":
      return `${n(o.itemId)} から ${o.lineIds.length} 行を別の項目${o.name ? `「${o.name}」` : ""}に分ける`;
    case "rename":
      return `${n(o.itemId)} の${o.name ? `品名を「${o.name}」` : ""}${o.name && o.spec !== undefined ? "・" : ""}${o.spec !== undefined ? `仕様を「${o.spec}」` : ""}に`;
    case "set_qty":
      return `${n(o.itemId)} の数量を ${o.qty}${o.unit ?? ""} に`;
    case "set_category":
      return `${o.itemIds.map(n).join("・")} の区分を変更`;
    case "adjust_item":
      return o.itemId ? `端数の差を ${n(o.itemId)} で調整` : "端数の調整をやめる";
    case "set_tax":
      return o.taxMode === "included" ? "内税 (税込の単価) にする" : "外税 (税抜の単価) にする";
  }
}

/** 操作を当てた新しい状態 (元の状態は変えない)。当てられない操作は errors に */
export function applyOps(state: CostingState, ops: CostOp[], cfg: CostingConfig, newId: () => string): { state: CostingState; errors: string[] } {
  const s: CostingState = JSON.parse(JSON.stringify(state));
  const errors: string[] = [];
  const find = (id: string) => s.items.find((i) => i.id === id);
  for (const o of ops) {
    switch (o.op) {
      case "set_margin": {
        const r = rateOf(o.rate);
        if (r === undefined || r >= 0.95) errors.push("粗利率が読み取れません。");
        else s.basis = { kind: "margin", rate: r };
        break;
      }
      case "set_total":
        if (!(o.amount > 0)) errors.push("見積総額が読み取れません。");
        else s.basis = { kind: "total", amount: Math.round(o.amount) };
        break;
      case "set_weight":
        for (const id of o.itemIds) {
          const it = find(id);
          if (!it) continue;
          it.weight = o.weight;
          delete it.fixedUnit;
          if (o.weight === "margin") {
            const r = rateOf(o.rate);
            if (r === undefined) errors.push(`${it.name}: 粗利率が読み取れません。`);
            else it.margin = r;
          } else delete it.margin;
        }
        break;
      case "set_price": {
        const it = find(o.itemId);
        if (!it || !(o.unitPrice >= 0)) {
          errors.push("単価を決める項目が見つかりません。");
          break;
        }
        if (!o.keepTotal && s.basis.kind !== "factor") s.basis = { kind: "factor", k: computeCosting(s, cfg).k };
        it.fixedUnit = Math.round(o.unitPrice);
        break;
      }
      case "clear_price":
        for (const id of o.itemIds) {
          const it = find(id);
          if (it) delete it.fixedUnit;
        }
        break;
      case "merge": {
        const its = o.itemIds.map(find).filter((x): x is CostItem => Boolean(x));
        if (its.length < 2) {
          errors.push("まとめる項目を 2 つ以上選んでください。");
          break;
        }
        const keep = its[0];
        keep.lineIds = its.flatMap((i) => i.lineIds);
        keep.name = o.name?.trim() || keep.name;
        keep.qty = 1;
        keep.unit = "式";
        delete keep.fixedUnit;
        delete keep.spec;
        const drop = new Set(its.slice(1).map((i) => i.id));
        s.items = s.items.filter((i) => !drop.has(i.id));
        if (s.adjustItemId && drop.has(s.adjustItemId)) s.adjustItemId = keep.id;
        break;
      }
      case "split": {
        const idx = s.items.findIndex((i) => i.id === o.itemId);
        const it = s.items[idx];
        if (!it || it.lineIds.length < 2) {
          errors.push("分けられる項目ではありません (原価の行が 1 行です)。");
          break;
        }
        const lm = lineCostMap(s.lines);
        const parts = it.lineIds.map((lid, n) => ({ ...itemFromLines(n === 0 ? it.id : newId(), [lm.get(lid)].filter((x): x is CostLine => Boolean(x)), cfg), weight: it.weight, category: it.category, margin: it.margin }));
        s.items.splice(idx, 1, ...parts);
        break;
      }
      case "extract": {
        const idx = s.items.findIndex((i) => i.id === o.itemId);
        const it = s.items[idx];
        const take = it ? it.lineIds.filter((lid) => o.lineIds.includes(lid)) : [];
        if (!it || !take.length || take.length >= it.lineIds.length) {
          errors.push("別の項目に分けられません (まとめた項目の一部の行を選んでください。全部を分けるときは「元の行に分ける」)。");
          break;
        }
        const lm = lineCostMap(s.lines);
        const part = { ...itemFromLines(newId(), take.map((lid) => lm.get(lid)).filter((x): x is CostLine => Boolean(x)), cfg), weight: it.weight, margin: it.margin };
        if (o.name?.trim()) part.name = o.name.trim().slice(0, 100);
        if (part.weight !== "margin") delete part.margin;
        it.lineIds = it.lineIds.filter((lid) => !take.includes(lid));
        // 残りの金額が変わるので、手で決めた単価はやめる (振り分けで計算し直す)
        delete it.fixedUnit;
        s.items.splice(idx + 1, 0, part);
        break;
      }
      case "rename": {
        const it = find(o.itemId);
        if (!it) break;
        if (o.name?.trim()) it.name = o.name.trim().slice(0, 100);
        if (o.spec !== undefined) it.spec = o.spec.trim().slice(0, 200) || undefined;
        break;
      }
      case "set_qty": {
        const it = find(o.itemId);
        if (!it || !(o.qty > 0)) {
          errors.push("数量が読み取れません。");
          break;
        }
        it.qty = o.qty;
        if (o.unit?.trim()) it.unit = o.unit.trim().slice(0, 10);
        break;
      }
      case "set_category":
        for (const id of o.itemIds) {
          const it = find(id);
          if (it && cfg.categories.some((c) => c.key === o.category)) it.category = o.category;
        }
        break;
      case "adjust_item":
        s.adjustItemId = o.itemId && find(o.itemId) ? o.itemId : undefined;
        break;
      case "set_tax":
        s.taxMode = o.taxMode === "excluded" ? "excluded" : "included";
        break;
    }
  }
  return { state: s, errors };
}

/* ------------------------------------------------------------------ */
/* 変更の前と後                                                        */
/* ------------------------------------------------------------------ */

export interface DiffRow {
  id: string;
  name: string;
  kind: "same" | "changed" | "added" | "removed";
  before?: { unitEx: number; amountEx: number; margin?: number; qty: number; weight: CostWeight };
  after?: { unitEx: number; amountEx: number; margin?: number; qty: number; weight: CostWeight };
}

export interface CostingDiff {
  rows: DiffRow[];
  before: { totalEx: number; totalIncl: number; margin?: number; profit: number };
  after: { totalEx: number; totalIncl: number; margin?: number; profit: number };
  changed: boolean;
}

export function diffCosting(a: CostingResult, b: CostingResult): CostingDiff {
  const pick = (i: ItemResult) => ({ unitEx: i.unitEx, amountEx: i.amountEx, margin: i.margin, qty: i.qty, weight: i.weight });
  const bm = new Map(b.items.map((i) => [i.id, i]));
  const am = new Map(a.items.map((i) => [i.id, i]));
  const rows: DiffRow[] = [];
  for (const i of a.items) {
    const j = bm.get(i.id);
    if (!j) rows.push({ id: i.id, name: i.name, kind: "removed", before: pick(i) });
    else rows.push({ id: i.id, name: j.name === i.name ? i.name : `${i.name} → ${j.name}`, kind: i.amountEx !== j.amountEx || i.qty !== j.qty || i.weight !== j.weight || i.name !== j.name ? "changed" : "same", before: pick(i), after: pick(j) });
  }
  for (const j of b.items) if (!am.has(j.id)) rows.push({ id: j.id, name: j.name, kind: "added", after: pick(j) });
  const sum = (r: CostingResult) => ({ totalEx: r.totalEx, totalIncl: r.totalIncl, margin: r.margin, profit: r.profit });
  return { rows, before: sum(a), after: sum(b), changed: rows.some((r) => r.kind !== "same") || a.totalIncl !== b.totalIncl };
}

/* ------------------------------------------------------------------ */
/* 言葉の指示の読み取り (AI が使えないときの規則。AI の操作の確かめにも)   */
/* ------------------------------------------------------------------ */

const WEIGHT_WORDS: [RegExp, CostWeight][] = [
  [/原価のまま|原価で|利益(を|は)?(乗せない|なし|ゼロ|0)/, "cost"],
  [/厚め|厚く|多め|多く|高め|高く|上げ/, "thick"],
  [/薄め|薄く|少なめ|少なく|低め|低く|下げ|抑え/, "thin"],
  [/標準|普通|ふつう|元に戻/, "normal"],
];

const kanjiNum = (t: string) => t.normalize("NFKC").replace(/[,，]/g, "");

/** 「粗利率を30％に」「総額を400万円に」「土間を厚めに、フェンスを薄めに」 */
export function parseInstruction(text: string, items: { id: string; name: string; category: string }[], cats: CostCategory[]): CostOp[] {
  const t = kanjiNum(text);
  const ops: CostOp[] = [];
  const m = t.match(/(?:粗利率?|利益率|粗利)\D{0,6}?(\d+(?:\.\d+)?)\s*[%％]/);
  if (m) ops.push({ op: "set_margin", rate: Number(m[1]) / 100 });
  const tot = t.match(/(?:総額|合計|見積総額|見積額|金額)\D{0,8}?(\d+(?:\.\d+)?)\s*(万)?\s*円/);
  if (tot && !m) ops.push({ op: "set_total", amount: Number(tot[1]) * (tot[2] ? 10000 : 1) });
  if (/内税|税込(の単価)?に/.test(t)) ops.push({ op: "set_tax", taxMode: "included" });
  else if (/外税|税抜(の単価)?に/.test(t)) ops.push({ op: "set_tax", taxMode: "excluded" });
  // 「Aを厚めに、Bを薄めに」: 句読点で区切った文ごとに、項目名・区分名と濃淡の言葉
  for (const part of t.split(/[、。,\n]|と(?=[^、。]*?(?:を|は))/)) {
    const wt = WEIGHT_WORDS.find(([re]) => re.test(part));
    if (!wt || /粗利率|利益率|総額|合計/.test(part)) continue;
    const head = part.split(/を|は/)[0] ?? part;
    const hit = items.filter((i) => head.length >= 2 && (i.name.normalize("NFKC").includes(head.trim()) || head.includes(i.name.normalize("NFKC").slice(0, Math.max(2, Math.min(4, i.name.length))))));
    const catHit = cats.filter((c) => head.length >= 2 && (c.label.includes(head.trim()) || c.words.some((w) => w && head.includes(w))));
    const ids = hit.length ? hit.map((i) => i.id) : items.filter((i) => catHit.some((c) => c.key === i.category)).map((i) => i.id);
    if (ids.length) ops.push({ op: "set_weight", itemIds: ids, weight: wt[1] });
  }
  return ops;
}

/* ------------------------------------------------------------------ */
/* 状態の確かめ (保存の前。画面から来た値をそのまま信じない)              */
/* ------------------------------------------------------------------ */

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function cleanState(raw: unknown, cfg: CostingConfig): CostingState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const lines: CostLine[] = (Array.isArray(r.lines) ? r.lines : []).slice(0, 400).flatMap((x) => {
    const l = (x ?? {}) as Record<string, unknown>;
    const id = str(l.id, 40);
    const amount = num(l.amount);
    if (!id || amount === undefined) return [];
    const qty = num(l.qty);
    const unitCost = num(l.unitCost);
    return [{ id, sourceId: str(l.sourceId, 40) || undefined, vendor: str(l.vendor, 80), name: str(l.name, 100) || "(品名なし)", spec: str(l.spec, 200) || undefined, maker: str(l.maker, 60) || undefined, partNo: str(l.partNo, 60) || undefined, qty: qty !== undefined && qty > 0 ? qty : undefined, unit: str(l.unit, 10) || undefined, unitCost, amount: Math.round(amount), check: l.check === true || undefined }];
  });
  const lineIds = new Set(lines.map((l) => l.id));
  const sources: CostSource[] = (Array.isArray(r.sources) ? r.sources : []).slice(0, 50).flatMap((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const id = str(o.id, 40);
    if (!id) return [];
    const files = (Array.isArray(o.files) ? o.files : []).slice(0, 10).map((f) => {
      const ff = (f ?? {}) as Record<string, unknown>;
      return { name: str(ff.name, 120) || "見積書", ...(str(ff.key, 200) ? { key: str(ff.key, 200) } : {}), ...(str(ff.attachmentId, 40) ? { attachmentId: str(ff.attachmentId, 40) } : {}) };
    });
    const tb = o.taxBasis === "included" || o.taxBasis === "excluded" ? o.taxBasis : "unknown";
    return [{ id, vendor: str(o.vendor, 80), title: str(o.title, 120) || undefined, date: str(o.date, 10) || undefined, files, taxBasis: tb, statedExTax: num(o.statedExTax), statedTax: num(o.statedTax), statedTotal: num(o.statedTotal), warnings: (Array.isArray(o.warnings) ? o.warnings : []).map((w) => str(w, 300)).filter(Boolean).slice(0, 20), readAt: str(o.readAt, 40), readBy: str(o.readBy, 40), ai: str(o.ai, 80) || undefined, ...(str(o.confirmedAt, 40) ? { confirmedAt: str(o.confirmedAt, 40), confirmedBy: str(o.confirmedBy, 40) } : {}) }];
  });
  const seen = new Set<string>();
  const cats = new Set(cfg.categories.map((c) => c.key));
  const items: CostItem[] = (Array.isArray(r.items) ? r.items : []).slice(0, 200).flatMap((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const id = str(o.id, 40);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const ids = (Array.isArray(o.lineIds) ? o.lineIds : []).map((v) => str(v, 40)).filter((v) => lineIds.has(v));
    const weight = WEIGHTS.includes(o.weight as CostWeight) ? (o.weight as CostWeight) : "normal";
    const qty = num(o.qty);
    const fixedUnit = num(o.fixedUnit);
    const margin = rateOf(o.margin);
    return [{ id, category: cats.has(str(o.category, 40)) ? str(o.category, 40) : "other", name: str(o.name, 100) || "工事", spec: str(o.spec, 200) || undefined, qty: qty !== undefined && qty > 0 ? qty : 1, unit: str(o.unit, 10) || "式", lineIds: ids, weight, ...(weight === "margin" && margin !== undefined ? { margin } : {}), ...(fixedUnit !== undefined && fixedUnit >= 0 ? { fixedUnit: Math.round(fixedUnit) } : {}) }];
  });
  // 1 つの原価の行は 1 つの項目だけに
  const taken = new Set<string>();
  for (const it of items) {
    it.lineIds = it.lineIds.filter((id) => (taken.has(id) ? false : (taken.add(id), true)));
  }
  const b = (r.basis ?? {}) as Record<string, unknown>;
  const basis: CostBasis =
    b.kind === "total" && (num(b.amount) ?? 0) > 0
      ? { kind: "total", amount: Math.round(num(b.amount)!) }
      : b.kind === "factor" && num(b.k) !== undefined
        ? { kind: "factor", k: num(b.k)! }
        : { kind: "margin", rate: rateOf(b.rate) ?? cfg.defaultMargin / 100 };
  const adjust = str(r.adjustItemId, 40);
  return {
    lines,
    sources,
    items,
    basis,
    taxMode: r.taxMode === "excluded" ? "excluded" : r.taxMode === "included" ? "included" : cfg.taxMode,
    ...(adjust && items.some((i) => i.id === adjust) ? { adjustItemId: adjust } : {}),
    ...(str(r.reason, 500) ? { reason: str(r.reason, 500) } : {}),
  };
}

export function emptyState(cfg: CostingConfig): CostingState {
  return { lines: [], sources: [], items: [], basis: { kind: "margin", rate: cfg.defaultMargin / 100 }, taxMode: cfg.taxMode };
}

/* ------------------------------------------------------------------ */
/* 設定の確かめ                                                        */
/* ------------------------------------------------------------------ */

export function cleanConfig(raw: unknown): CostingConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_CONFIG;
  const opts = (Array.isArray(r.marginOptions) ? r.marginOptions : d.marginOptions).map((v) => num(v)).filter((v): v is number => v !== undefined && v > 0 && v < 95).slice(0, 6);
  const w = (r.weights ?? {}) as Record<string, unknown>;
  const wv = (k: "thick" | "normal" | "thin") => {
    const n = num(w[k]);
    return n !== undefined && n >= 0 && n <= 5 ? n : d.weights[k];
  };
  const cats = (Array.isArray(r.categories) ? r.categories : d.categories).flatMap((x) => {
    const c = (x ?? {}) as Record<string, unknown>;
    const key = str(c.key, 40).replace(/[^a-z0-9_]/g, "");
    const label = str(c.label, 40);
    if (!key || !label) return [];
    const weight = WEIGHTS.includes(c.weight as CostWeight) && c.weight !== "margin" ? (c.weight as CostWeight) : "normal";
    const words = (Array.isArray(c.words) ? c.words : typeof c.words === "string" ? c.words.split(/[、,\s]+/) : []).map((v) => str(v, 20)).filter(Boolean).slice(0, 60);
    return [{ key, label, weight, words }];
  });
  if (!cats.some((c) => c.key === "other")) cats.push({ key: "other", label: "その他", weight: "normal", words: [] });
  const ro = (r.rounding ?? {}) as Record<string, unknown>;
  const steps = (Array.isArray(ro.steps) ? ro.steps : d.rounding.steps).flatMap((x) => {
    const s = (x ?? {}) as Record<string, unknown>;
    const step = num(s.step);
    const below = num(s.below);
    return step !== undefined && step >= 1 ? [{ ...(below !== undefined && below > 0 ? { below } : {}), step: Math.round(step) }] : [];
  });
  steps.sort((a, b) => (a.below ?? Infinity) - (b.below ?? Infinity));
  if (!steps.length || steps[steps.length - 1].below !== undefined) steps.push({ step: steps.length ? steps[steps.length - 1].step : 1 });
  const dm = num(r.defaultMargin);
  return {
    marginOptions: opts.length ? opts : d.marginOptions,
    defaultMargin: dm !== undefined && dm > 0 && dm < 95 ? dm : d.defaultMargin,
    weights: { thick: wv("thick"), normal: wv("normal"), thin: wv("thin") },
    categories: cats,
    rounding: { direction: ro.direction === "nearest" || ro.direction === "down" || ro.direction === "up" ? ro.direction : d.rounding.direction, steps },
    taxMode: r.taxMode === "excluded" ? "excluded" : "included",
  };
}
