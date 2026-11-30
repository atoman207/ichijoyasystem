import { aiEnabled, generateJson } from "@/lib/ai/provider";
import { computeCosting, parseInstruction, pct, rateOf, WEIGHT_LABEL, WEIGHTS, type CostingConfig, type CostingState, type CostOp, type CostWeight } from "./calc";

/**
 * チャットでの見積の調整 (「粗利率を30％に」「土間を少し厚めに、フェンスを薄めに」「解体の項目をまとめて」)
 * ------------------------------------------------------------
 * AI は「どの項目を・どう変えるか」(calc.ts の CostOp) を選ぶだけで、金額は計算しない。結果は画面で変更の前と後を並べ、確かめてから反映する。
 * AI が使えないときは言葉の規則 (calc.ts の parseInstruction)
 */

const nullable = (t: string, d: string) => ({ anyOf: [{ type: t }, { type: "null" }], description: d });

const OPS = ["set_margin", "set_total", "set_weight", "set_price", "clear_price", "merge", "split", "rename", "set_qty", "set_category", "adjust_item", "set_tax"] as const;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ops", "reply"],
  properties: {
    reply: { type: "string", description: "担当者への短い返事 (何をどう変えるか。1〜2 文。金額は書かない)。分からないときは聞き返す" },
    ops: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["op", "itemIds", "rate", "amount", "weight", "name", "spec", "qty", "unit", "keepTotal", "category", "taxMode"],
        properties: {
          op: { type: "string", enum: [...OPS] },
          itemIds: { type: "array", items: { type: "string" }, description: "対象の項目の id (項目の一覧の id)" },
          rate: nullable("number", "粗利率 (％。30 なら 30)"),
          amount: nullable("number", "見積総額 (税抜の円) / set_price の単価 (税抜の円)"),
          weight: { anyOf: [{ type: "string", enum: [...WEIGHTS] }, { type: "null" }], description: "thick = 利益を厚めに / normal = 標準 / thin = 利益を薄めに / cost = 原価のまま / margin = 粗利率を指定 (rate)" },
          name: nullable("string", "新しい品名 (merge・rename)"),
          spec: nullable("string", "新しい仕様 (rename)"),
          qty: nullable("number", "数量 (set_qty)"),
          unit: nullable("string", "単位 (set_qty)"),
          keepTotal: { anyOf: [{ type: "boolean" }, { type: "null" }], description: "set_price: true = ほかの項目で調整して総額を変えない / false = 総額を変える" },
          category: nullable("string", "区分の key (set_category)"),
          taxMode: { anyOf: [{ type: "string", enum: ["included", "excluded"] }, { type: "null" }], description: "set_tax" },
        },
      },
    },
  },
};

type RawOp = { op: string; itemIds: string[]; rate: number | null; amount: number | null; weight: string | null; name: string | null; spec: string | null; qty: number | null; unit: string | null; keepTotal: boolean | null; category: string | null; taxMode: string | null };

/** AI の操作を確かめて CostOp に (知らない項目・値は捨てる) */
export function toOps(raw: RawOp[], state: CostingState, cfg: CostingConfig): CostOp[] {
  const ids = new Set(state.items.map((i) => i.id));
  const out: CostOp[] = [];
  for (const r of raw ?? []) {
    const its = (r.itemIds ?? []).filter((id) => ids.has(id));
    const one = its[0];
    switch (r.op) {
      case "set_margin":
        if (r.rate !== null && rateOf(r.rate) !== undefined) out.push({ op: "set_margin", rate: rateOf(r.rate)! });
        break;
      case "set_total":
        if (r.amount && r.amount > 0) out.push({ op: "set_total", amount: Math.round(r.amount) });
        break;
      case "set_weight":
        if (its.length && r.weight && (WEIGHTS as string[]).includes(r.weight)) out.push({ op: "set_weight", itemIds: its, weight: r.weight as CostWeight, ...(r.weight === "margin" && r.rate !== null ? { rate: rateOf(r.rate) } : {}) });
        break;
      case "set_price":
        if (one && r.amount !== null && r.amount >= 0) out.push({ op: "set_price", itemId: one, unitPrice: Math.round(r.amount), keepTotal: r.keepTotal !== false });
        break;
      case "clear_price":
        if (its.length) out.push({ op: "clear_price", itemIds: its });
        break;
      case "merge":
        if (its.length >= 2) out.push({ op: "merge", itemIds: its, ...(r.name ? { name: r.name } : {}) });
        break;
      case "split":
        if (one) out.push({ op: "split", itemId: one });
        break;
      case "rename":
        if (one && (r.name || r.spec !== null)) out.push({ op: "rename", itemId: one, ...(r.name ? { name: r.name } : {}), ...(r.spec !== null ? { spec: r.spec } : {}) });
        break;
      case "set_qty":
        if (one && r.qty && r.qty > 0) out.push({ op: "set_qty", itemId: one, qty: r.qty, ...(r.unit ? { unit: r.unit } : {}) });
        break;
      case "set_category":
        if (its.length && r.category && cfg.categories.some((c) => c.key === r.category)) out.push({ op: "set_category", itemIds: its, category: r.category });
        break;
      case "adjust_item":
        out.push({ op: "adjust_item", ...(one ? { itemId: one } : {}) });
        break;
      case "set_tax":
        if (r.taxMode === "included" || r.taxMode === "excluded") out.push({ op: "set_tax", taxMode: r.taxMode });
        break;
    }
  }
  return out;
}

/** AI に渡す今の見積 (金額は参考。AI は計算しない) */
function describe(state: CostingState, cfg: CostingConfig): string {
  const r = computeCosting(state, cfg);
  const cat = new Map(cfg.categories.map((c) => [c.key, c.label]));
  const basis = state.basis.kind === "margin" ? `粗利率 ${pct(state.basis.rate)} から見積総額を決めている` : state.basis.kind === "total" ? `見積総額 (税抜) ${state.basis.amount} 円を決めている` : "単価を手で決めたため、振り分けの係数を固定している";
  return [
    `今の見積: ${basis}。原価 ${r.cost} 円 / 見積 (税抜) ${r.totalEx} 円 / 粗利率 ${pct(r.margin)} / ${state.taxMode === "included" ? "内税" : "外税"}`,
    `区分: ${cfg.categories.map((c) => `${c.key} = ${c.label}`).join(" / ")}`,
    "項目 (id | 区分 | 品名 | 仕様 | 数量 単位 | 原価 | 濃淡 | 単価 (税抜) | 粗利率):",
    ...r.items.map((i) => {
      const it = state.items.find((x) => x.id === i.id);
      return `${i.id} | ${cat.get(i.category) ?? i.category} | ${i.name} | ${i.spec ?? ""} | ${i.qty} ${i.unit} | ${i.cost} | ${WEIGHT_LABEL[i.weight]}${it?.fixedUnit !== undefined ? " (単価を指定)" : ""} | ${i.unitEx} | ${pct(i.margin)}`;
    }),
  ].join("\n");
}

const SYSTEM = [
  "あなたはリフォーム会社 (一畳屋) の見積作成の補助です。担当者の指示を、見積の項目への操作 (ops) に置き換えてください。",
  "- 金額を自分で計算しないでください。粗利率・総額・単価・濃淡・まとめる・名前の変更などの操作を選ぶだけで、計算はシステムが行います。",
  "- 「厚めに・高めに・多めに」= thick、「薄めに・抑えて・低めに」= thin、「標準に戻す」= normal、「原価のまま・利益なしで」= cost、「○○は粗利率20％で」= weight margin + rate。",
  "- 「まとめて」= merge (2 つ以上の項目。新しい品名があれば name)。「分けて」= split。「○○の単価を△円に」= set_price (総額を変えないなら keepTotal = true)。",
  "- 「粗利率を30％に」= set_margin rate 30。「総額を400万円に」「税抜で392万円に」= set_total amount (税抜の円)。税込の総額を言われたら 1.1 で割らずに reply で税抜か確かめてください。",
  "- 項目は id で指定します。品名・区分の言葉から当てはまる項目をすべて選んでください。当てはまる項目がない・指示が分からないときは ops を空にして reply で聞き返してください。",
  "- reply は担当者への短い日本語 (何をどう変えるか)。",
].join("\n");

export async function planInstruction(text: string, state: CostingState, cfg: CostingConfig): Promise<{ ops: CostOp[]; reply: string; via: "ai" | "rules" }> {
  const rules = () => {
    const ops = parseInstruction(text, state.items, cfg.categories);
    return { ops, reply: ops.length ? "指示を読み取りました。変更の前と後を確かめてから反映してください。" : "指示が読み取れませんでした。「粗利率を30％に」「土間を厚めに」「フェンスの単価を23,000円に」のように書いてください。", via: "rules" as const };
  };
  if (!aiEnabled()) return rules();
  try {
    const r = await generateJson<{ ops: RawOp[]; reply: string }>({ system: SYSTEM, parts: [{ type: "text", text: `${describe(state, cfg)}\n\n担当者の指示: ${text}` }], schema: SCHEMA, schemaName: "ichijoya_costing_ops", maxTokens: 3000 });
    const ops = toOps(r.data.ops, state, cfg);
    return { ops, reply: String(r.data.reply ?? "").slice(0, 400) || (ops.length ? "変更の前と後を確かめてください。" : "指示が読み取れませんでした。"), via: "ai" };
  } catch (err) {
    console.warn("[costing] chat plan failed:", err);
    return rules();
  }
}
