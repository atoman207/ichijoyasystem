import { AiError, aiEnabled, generateJson, type AiPart } from "./provider";
import type { RawContractorQuote } from "@/lib/costing/read";

/**
 * 協力業者様の見積書 (御見積書・工事費内訳書。PDF・写真。表紙と内訳書のように複数のファイルでもよい) の読み取り
 * (お客様のご説明 2026-11-30「見積の作成方法」・オプション機能「AI によるリフォーム見積の作成」)
 * 読むだけで計算はしない (行の金額がなければ null。合計の照らし合わせ・税抜への直し・利益の計算は src/lib/costing/)
 */

const nullable = (t: string) => ({ anyOf: [{ type: t }, { type: "null" }] });

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["vendor", "title", "clientName", "siteAddress", "date", "taxBasis", "lineCount", "lines", "subtotalExTax", "tax", "totalInclTax", "warnings"],
  properties: {
    vendor: { type: "string", description: "見積書を出した会社 (協力業者)。宛先の一畳屋ではない" },
    title: { type: "string", description: "工事名・件名" },
    clientName: { type: "string", description: "施主・お客様のお名前 (「○○様邸」「○○様」の○○。工事名・現場名に書かれていれば。宛先の一畳屋ではない。なければ空)" },
    siteAddress: { type: "string", description: "工事場所・現場の住所 (書かれていれば。工事名・件名に地名だけがあればその地名。なければ空)" },
    date: { ...nullable("string"), description: "見積の日付 YYYY-MM-DD" },
    taxBasis: { type: "string", enum: ["excluded", "included", "unknown"], description: "明細の金額が税抜 (excluded) か税込 (included) か" },
    lineCount: { type: "integer", description: "内訳 (明細) の行の数。小計・合計・消費税の行は数えない" },
    lines: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "spec", "maker", "partNo", "qty", "unit", "unitPrice", "amount"],
        properties: {
          name: { type: "string", description: "工種・品名 (例: コンクリート土間)" },
          spec: { type: "string", description: "規格・仕様・備考 (例: 砕石t100-Cot100 □150メッシュ筋)" },
          maker: { type: "string", description: "メーカー名 (書かれていれば。なければ空)" },
          partNo: { type: "string", description: "品番・型番 (書かれていれば。なければ空)" },
          qty: nullable("number"),
          unit: { type: "string" },
          unitPrice: nullable("number"),
          amount: nullable("number"),
        },
      },
    },
    subtotalExTax: { ...nullable("number"), description: "税抜の合計 (工事代金・小計 (税抜)・合計 (税抜))。諸経費・法定福利費を含めたあとの金額" },
    tax: nullable("number"),
    totalInclTax: { ...nullable("number"), description: "税込の合計 (御見積金額 (税込))" },
    warnings: { type: "array", items: { type: "string" } },
  },
};

const SYSTEM = [
  "あなたは建設・リフォームの見積書を読み取る担当です。協力業者から株式会社一畳屋に届いた見積書 (御見積書・工事費内訳書) を読み取り、JSON で返してください。",
  "- 渡されたファイル・ページはすべて同じ見積です (表紙と内訳書など)。ページが横向き・逆さまにスキャンされていても、向きを直して読んでください。",
  "- lines には内訳 (明細) の行をすべて、書かれた順に入れてください。行を省いたり、まとめたりしないでください。諸経費・法定福利費・重機輸送費・運搬費も 1 行ずつ入れます。値引きは amount をマイナスにします。",
  "- 小計・合計・消費税・税込合計の行は lines に入れず、subtotalExTax・tax・totalInclTax に入れてください。表紙の「工事代金」は税抜の合計、「消費税等」は tax、「合計」は totalInclTax です。",
  "- 数量 × 単価を自分で計算しないでください。書かれていない値は null にします。金額は円の整数 (カンマ・円記号なし)。",
  "- 「一式」は数量 1・単位「式」です。",
  "- 読みにくい数字・合計と合わない箇所・判断に迷った箇所は warnings に日本語で書いてください。",
  "- 日付は YYYY-MM-DD (和暦は西暦に直す)。",
  "- 施主 (お客様) のお名前と工事場所が書かれていれば clientName・siteAddress に入れてください (案件を探すのに使います)。",
].join("\n");

export interface ContractorFile {
  name: string;
  mimeType: string;
  base64: string;
}

export async function readContractorQuote(files: ContractorFile[]): Promise<{ data: RawContractorQuote; ai: string; ms: number }> {
  if (!aiEnabled()) throw new AiError("config", "AI が設定されていないため読み取れません。原価の行を手で入力してください。");
  const parts: AiPart[] = [];
  for (const f of files) {
    const isPdf = f.mimeType === "application/pdf" || /\.pdf$/i.test(f.name);
    if (isPdf) parts.push({ type: "pdf", base64: f.base64, fileName: f.name });
    else if (/^image\/(png|jpeg|jpg|webp|gif)$/.test(f.mimeType)) parts.push({ type: "image", mediaType: f.mimeType === "image/jpg" ? "image/jpeg" : f.mimeType, base64: f.base64 });
  }
  if (!parts.length) throw new AiError("refusal", "読み取れるファイル (PDF・JPEG・PNG) がありません。");
  parts.push({ type: "text", text: `協力業者の見積書です (${files.length} ファイル)。内訳をすべて読み取ってください。` });
  const r = await generateJson<RawContractorQuote & { lineCount?: number }>({ system: SYSTEM, parts, schema: SCHEMA, schemaName: "ichijoya_contractor_quote", maxTokens: 12000 });
  const data = r.data;
  const count = typeof data.lineCount === "number" ? data.lineCount : undefined;
  const got = (data.lines ?? []).length;
  if (count !== undefined && count > got) data.warnings = [...(data.warnings ?? []), `内訳の行が ${count} 行あるようですが、${got} 行しか読み取れませんでした。元の見積書と見比べてください。`];
  return { data, ai: `${r.provider}:${r.model}`, ms: r.ms };
}
