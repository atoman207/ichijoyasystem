import { AiError, aiEnabled, generateJson, type AiPart } from "./provider";
import type { RawContractorQuote } from "@/lib/costing/read";

/**
 * 協力業者様の見積書 (御見積書・工事費内訳書。PDF・写真。表紙と内訳書のように複数のファイルでもよい。別々の業者の見積書が 1 つの PDF に入っていれば見積書ごとに分ける) の読み取り
 * (お客様のご説明 2026-11-30「見積の作成方法」・オプション機能「AI によるリフォーム見積の作成」)
 * 読むだけで計算はしない (行の金額がなければ null。合計の照らし合わせ・税抜への直し・利益の計算は src/lib/costing/)
 */

const nullable = (t: string) => ({ anyOf: [{ type: t }, { type: "null" }] });

/** 見積書 1 通 (1 社の見積。表紙と内訳書のように複数のページでもよい) */
const DOC = {
  type: "object",
  additionalProperties: false,
  required: ["vendor", "title", "clientName", "siteAddress", "date", "taxBasis", "lineCount", "lines", "subtotalExTax", "tax", "totalInclTax", "writtenTotal", "warnings"],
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
    writtenTotal: { ...nullable("number"), description: "見積書に「合計」「総合計」として書かれた金額 (税抜・税込の区別が書かれていなくても。照らし合わせに使う)" },
    warnings: { type: "array", items: { type: "string" } },
  },
};

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["documents"],
  properties: {
    documents: { type: "array", items: DOC, description: "見積書ごとに 1 つ (別々の業者・別々の見積書が入っていれば分ける。同じ見積の表紙と内訳書は 1 つにまとめる)" },
  },
};

const SYSTEM = [
  "あなたは建設・リフォームの見積書を読み取る担当です。協力業者から株式会社一畳屋に届いた見積書 (御見積書・工事費内訳書) を読み取り、JSON で返してください。",
  "- 渡されたファイル・ページに、別々の業者の見積書 (または同じ業者の別々の見積書) が入っていることがあります。見積書ごとに documents に 1 つずつ入れてください。同じ見積の表紙と内訳書のように、1 つの見積を分けたページは 1 つにまとめます。見積書が 1 通だけなら documents は 1 つです。",
  "- 合計 (subtotalExTax・tax・totalInclTax) は見積書ごとに、その見積書に書かれた値を入れてください。税抜・税込の区別が書かれていない「合計」は writtenTotal に入れ、subtotalExTax・totalInclTax は区別が分かるときだけ入れます。",
  "- ページが横向き・逆さまにスキャンされていても、向きを直して読んでください。",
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
  const r = await generateJson<{ documents?: (RawContractorQuote & { lineCount?: number })[] }>({ system: SYSTEM, parts, schema: SCHEMA, schemaName: "ichijoya_contractor_quotes", maxTokens: 16000 });
  const docs = (r.data.documents ?? []).filter((d) => d && typeof d === "object").slice(0, 8);
  for (const d of docs) {
    const count = typeof d.lineCount === "number" ? d.lineCount : undefined;
    const got = (d.lines ?? []).length;
    if (count !== undefined && count > got) d.warnings = [...(d.warnings ?? []), `内訳の行が ${count} 行あるようですが、${got} 行しか読み取れませんでした。元の見積書と見比べてください。`];
    delete d.lineCount;
  }
  return { data: joinQuotes(docs), ai: `${r.provider}:${r.model}`, ms: r.ms };
}

/** 見積書ごとの読み取り → 1 つ目を data、2 つ目からを others に (今までの形のまま記録できるように) */
export function joinQuotes(docs: RawContractorQuote[]): RawContractorQuote {
  const [first, ...rest] = docs;
  if (!first) return { vendor: "", lines: [], warnings: ["見積書を読み取れませんでした。"] };
  return rest.length ? { ...first, others: rest } : first;
}
