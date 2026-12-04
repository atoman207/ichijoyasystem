import "server-only";
import { generateJson } from "@/lib/ai/provider";
import { parseRanges } from "./split";

/**
 * 1 つの PDF に何通の請求書が入っているかを AI に聞く (文字のない・見出しの分からない PDF だけ。src/lib/bills/split.ts で決まらないとき)。
 * AI はページの範囲を返すだけ。全ページをちょうど 1 回ずつ使っていなければ使わない (人が分ける)
 */

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["invoices", "confidence"],
  properties: {
    invoices: {
      type: "array",
      description: "請求書ごとのページの範囲 (ページは 1 から。表紙・明細・続きのページは同じ請求書に含める)",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["firstPage", "lastPage", "supplier", "invoiceNumber"],
        properties: {
          firstPage: { type: "integer", description: "最初のページ" },
          lastPage: { type: "integer", description: "最後のページ" },
          supplier: { type: "string", description: "請求元 (分からなければ空文字)" },
          invoiceNumber: { type: "string", description: "請求書番号 (分からなければ空文字)" },
        },
      },
    },
    confidence: { type: "number", description: "分け方の確からしさ (0〜1)" },
  },
} as const;

export async function aiSplitPdf(bytes: Buffer, fileName: string, totalPages: number): Promise<{ ranges?: [number, number][]; error?: string }> {
  try {
    const r = await generateJson<{ invoices: { firstPage: number; lastPage: number }[]; confidence: number }>({
      system: [
        "あなたは株式会社一畳屋の経理担当です。仕入先・業者から届いた PDF に、何通の請求書が入っているかを見分けます。",
        "- 1 通の請求書が複数ページ (表紙 + 明細・続き) のことがあります。ページ番号 (1/3 など)・請求書番号・請求元・宛先・請求金額の欄を見て、同じ請求書のページはまとめてください。",
        "- 請求書でないページ (送付状・振込のご案内など) は、直前 (なければ直後) の請求書に含めてください。",
        `- PDF は全部で ${totalPages} ページです。すべてのページをちょうど 1 回ずつ、どれかの請求書に含めてください。`,
      ].join("\n"),
      parts: [{ type: "pdf", base64: bytes.toString("base64"), fileName }, { type: "text", text: "この PDF の請求書ごとのページの範囲を返してください。" }],
      schema: SCHEMA as unknown as Record<string, unknown>,
      schemaName: "ichijoya_bill_split",
      maxTokens: 2000,
    });
    const text = r.data.invoices.map((x) => `${x.firstPage}-${x.lastPage}`).join(",");
    const p = parseRanges(text, totalPages);
    if (!p.ranges) return { error: `AI の分け方を使えませんでした (${p.error})` };
    if (typeof r.data.confidence === "number" && r.data.confidence < 0.5) return { error: "AI の分け方の確からしさが低いため、人が分けてください" };
    return { ranges: p.ranges };
  } catch (err) {
    return { error: (err as Error).message.slice(0, 160) };
  }
}
