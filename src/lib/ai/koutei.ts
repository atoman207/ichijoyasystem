import { AiError, aiEnabled, generateJson } from "./provider";
import type { KoteiPreset, KoteiSourceItem, RawKoteiTask } from "@/lib/costing/koutei";

/**
 * 工程表の案 (見積の工事項目 → 工程の並び・日数)。AI は工程の並び・まとめ方・日数・同時に進める工程を考えるだけで、
 * 日付 (着工日・休業日をよける) はシステムが計算する (src/lib/costing/koutei.ts の planKotei)。
 * AI が使えないとき・失敗したときは区分ごとの目安 (ruleDraft) で作る (呼び出し側)
 */

const nullable = (t: string) => ({ anyOf: [{ type: t }, { type: "null" }] });

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["tasks", "warnings"],
  properties: {
    tasks: {
      type: "array",
      description: "工程 (作業の順番に並べる)",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["group", "label", "days", "mode", "refIndex", "lag", "vendor", "itemIds", "note"],
        properties: {
          group: { type: "string", description: "工程表の行の見出し (工事の種類・場所。例: 解体工事 / 土間コンクリート工事 / フェンス工事 / ダイニングキッチン工事)" },
          label: { type: "string", description: "棒に書く短い作業の名前 (例: 鋤取り・残土処分 / 床・天井・壁 / キッチン組 / クロス)。見出しと同じなら空" },
          days: { type: "integer", description: "作業日数 (1 班で行う日数。休業日は含めない)" },
          mode: { type: "string", enum: ["after", "with"], description: "after = 基準の工程が終わってから / with = 基準の工程と同じ日に始める (別の職人が並んで入る)" },
          refIndex: { ...nullable("integer"), description: "基準の工程の番号 (0 始まり。この工程より前の番号だけ)。null = after は前の工程すべてが終わってから・with は直前の工程と同じ日" },
          lag: { ...nullable("integer"), description: "基準の工程のあと、あけておく作業日数 (コンクリートの養生など)。なければ null" },
          vendor: { type: "string", description: "その工程の協力業者 (見積に書かれていれば。なければ空)" },
          itemIds: { type: "array", items: { type: "string" }, description: "この工程に入る見積の項目の id" },
          note: { type: "string", description: "注意 (養生・天候・近隣への配慮など。なければ空)" },
        },
      },
    },
    warnings: { type: "array", items: { type: "string" }, description: "日数が読めない・項目の内容が分からないなど、担当者に確かめてほしいこと" },
  },
};

const SYSTEM = [
  "あなたはリフォーム・外構工事の工程を組む現場担当です。株式会社一畳屋のお客様向けの見積の項目から、工程表の案を作ります。",
  "- 実際の工事の順番に並べてください。例 (外構): 解体・撤去 → 鋤取り・残土処分 → 土間コンクリート (養生 2〜3 日) → ブロック・フェンスの基礎 → フェンス・カーポートの取付 → 清掃。",
  "  例 (内装): 解体・撤去 → 大工 (床・壁・天井の下地) → 電気・給排水 (大工と並んで入ることがある) → 器具の組立 (キッチン組など) → クロス・床の仕上げ → 器具の取付・清掃。",
  "- 同じ場所・同じ職人の項目は 1 つの工程にまとめてかまいません。見出し (group) は工事の種類か場所 (お客様の工程表の左の列) にします。",
  "- 日数は数量・金額の大きさから 1 班で行う現実的な日数にしてください。分からないときは短めにし、warnings に書きます。",
  "- 現場管理費・諸経費・法定福利費・運搬費・重機回送などは工程にしません (itemIds にも入れなくてよい)。",
  "- 日付は書かないでください (着工日と休業日から日付はシステムが計算します)。",
].join("\n");

export async function draftKoutei(items: KoteiSourceItem[], presets: KoteiPreset[], meta: { title: string; site?: string }): Promise<{ tasks: RawKoteiTask[]; warnings: string[]; ai: string }> {
  if (!aiEnabled()) throw new AiError("config", "AI が設定されていないため、区分ごとの目安で案を作りました。");
  if (!items.length) throw new AiError("refusal", "見積の項目がありません。");
  const list = items.map((i) => ({ id: i.id, name: i.name, spec: i.spec ?? "", qty: i.qty ?? null, unit: i.unit ?? "", category: i.categoryLabel ?? i.category ?? "" }));
  const guide = presets.map((p) => `${p.group} (区分 ${p.category}・目安 ${p.days} 日${p.parallel ? "・前の工程と同時" : ""}${p.cure ? `・${p.cure.words.join("/")} のあと養生 ${p.cure.days} 日` : ""})`).join("\n");
  const text = [`工事名: ${meta.title}`, meta.site ? `工事場所: ${meta.site}` : "", "見積の項目 (JSON):", JSON.stringify(list), "", "会社の目安 (参考):", guide].filter(Boolean).join("\n");
  const r = await generateJson<{ tasks: RawKoteiTask[]; warnings: string[] }>({ system: SYSTEM, parts: [{ type: "text", text }], schema: SCHEMA, schemaName: "ichijoya_koutei_draft", maxTokens: 6000 });
  return { tasks: Array.isArray(r.data.tasks) ? r.data.tasks : [], warnings: (r.data.warnings ?? []).map(String).slice(0, 10), ai: `${r.provider}:${r.model}` };
}
