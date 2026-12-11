import "server-only";
import { AiError, aiEnabled, generateJson, type AiPart } from "./provider";
import { withAiContext } from "./usage";

/**
 * 手書きの棚卸表 (システムで印刷した記入用の表) の読み取り (棚卸 → 撮影・スキャン)。
 * 印刷した行番号 (合-012 など) と、書かれた数量・備考、表にない品目として手で書き足した行 (分類・商品名・数量) を読む。
 * 数は計算しない・推測しない (読めなければ null・要確認)。書かれていない行は出さない
 */

export interface StocktakeReadRow {
  code: string | null;
  name: string | null;
  qty: number | null;
  qtyText: string | null;
  note: string | null;
  category: string | null;
  unit: string | null;
  isNew: boolean;
  sure: boolean;
  issue: string | null;
}

export interface StocktakeRead {
  header: { store: string | null; date: string | null; page: string | null };
  rows: StocktakeReadRow[];
  provider: string;
}

const nullable = (t: string) => ({ anyOf: [{ type: t }, { type: "null" }] });

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["header", "rows"],
  properties: {
    header: {
      type: "object",
      additionalProperties: false,
      required: ["store", "date", "page"],
      properties: { store: nullable("string"), date: nullable("string"), page: nullable("string") },
    },
    rows: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["code", "name", "qty", "qtyText", "note", "category", "unit", "isNew", "sure", "issue"],
        properties: {
          code: nullable("string"),
          name: nullable("string"),
          qty: nullable("number"),
          qtyText: nullable("string"),
          note: nullable("string"),
          category: nullable("string"),
          unit: nullable("string"),
          isNew: { type: "boolean" },
          sure: { type: "boolean" },
          issue: nullable("string"),
        },
      },
    },
  },
} as const;

const SYSTEM = [
  "あなたは畳・襖の会社の事務担当です。社員が手で数量を書き込んだ「棚卸表」(在庫の数を数える表) の写真・スキャンを読み取ります。",
  "表は印刷したもので、列は 行番号 (例: 合-012) / 商品名 / 単位 / 前回数量 (印刷) / 今回数量 (手書き) / 備考 (手書き)。分類ごとに見出しがあり、分類の終わりと最後の「表にない品目」には空の行があります。",
  "- 今回数量の欄に手で書かれた行だけを出す (印刷の前回数量は読まない。何も書かれていない行は出さない)。0 や「−」「なし」と書かれた行は qty = 0 で出す。",
  "- code は印刷された行番号をそのまま (例: 合-012)。name は印刷された商品名 (照合の確かめに使う)。",
  "- qtyText には今回数量の欄に書かれた文字をそのまま書く (単位・「と」「半」も含めて。例: 「3と1/2」「4本半」「8」)。qty はその数 (小数可): 「1/2」「半分」= 0.5、「3と1/2」「3本半」「3½」= 3.5、「2.5」= 2.5。単位の文字は qty に入れない。数が分からなければ qty = null。",
  "- 取り消し線で直した数字は直したあとの数字を読み、issue に「直した跡」と書く。読みにくい・自信のない数字は sure = false にして issue に理由を書く。",
  "- 空の行 (行番号なし) や余白に手で書き足した品目は isNew = true、code = null、name = 手書きの商品名、category = その行のある分類の見出し (「表にない品目」の欄なら書かれた分類か null)、qty = 数量、unit = 書かれていれば単位。",
  "- note は備考の欄に書かれた文字 (なければ null)。",
  "- header は用紙の上に印刷された 店舗・棚卸日 (YYYY-MM-DD)・ページ (「2 / 7」など)。",
  "- 数を計算したり推測したりしない。行を省かない。",
].join("\n");

export async function readStocktakePage(p: { userId: string; mediaType: string; base64: string; storeName: string; date: string; codes: { code: string; name: string }[] }): Promise<StocktakeRead> {
  if (!aiEnabled()) throw new AiError("config", "AI の読み取りが設定されていません。数量は画面で入力してください。");
  if (!/^image\/(png|jpeg|webp)$/.test(p.mediaType)) throw new AiError("unsupported", "写真 (JPEG・PNG) を選んでください。");
  const doc: AiPart = { type: "image", mediaType: p.mediaType, base64: p.base64 };
  const list = p.codes.map((c) => `${c.code} ${c.name}`).join("\n");
  const r = await withAiContext({ kind: "stocktake", userId: p.userId }, () =>
    generateJson<Omit<StocktakeRead, "provider">>({
      system: SYSTEM,
      parts: [doc, { type: "text", text: `${p.storeName} の ${p.date} の棚卸表です。この店舗の行番号と商品名の一覧 (照合用):\n${list}\n\nこのページに手で書かれた数量・備考と、書き足した品目を読み取ってください。` }],
      schema: SCHEMA as unknown as Record<string, unknown>,
      schemaName: "ichijoya_stocktake_page",
      maxTokens: 8000,
    }),
  );
  return { header: r.data.header ?? { store: null, date: null, page: null }, rows: Array.isArray(r.data.rows) ? r.data.rows : [], provider: r.provider };
}
