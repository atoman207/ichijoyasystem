import "server-only";
import { generateJson, type AiPart } from "./provider";
import { withAiContext } from "./usage";

/**
 * 銀行の入出金明細 (文字の読めない PDF・通帳やインターネットバンキングの画面の写真) の 1 ページの読み取り (経理の第 2 段階)。
 * AI は書いてあることを書いてあるとおりに読むだけ (計算しない)。残高のつながり・照会件数・合計の確かめは src/lib/bank/parse.ts の aiBankStatements。
 * 呼ぶのは src/lib/bank/pdf.ts の readBankDocument だけ (ページの画像を 1 枚ずつ)
 */

const nullable = (t: string) => ({ anyOf: [{ type: t }, { type: "null" }] });

const ROW = {
  type: "object",
  additionalProperties: false,
  required: ["date", "time", "content", "counterparty", "withdrawal", "deposit", "balance"],
  properties: {
    date: { type: "string" },
    time: { type: "string" },
    content: { type: "string" },
    counterparty: { type: "string" },
    withdrawal: nullable("number"),
    deposit: nullable("number"),
    balance: nullable("number"),
  },
} as const;

const SECTION = {
  type: "object",
  additionalProperties: false,
  required: ["continued", "bankName", "branchName", "accountType", "accountNumber", "holder", "periodFrom", "periodTo", "statedCount", "statedOutTotal", "statedInTotal", "rows"],
  properties: {
    continued: { type: "boolean" },
    bankName: { type: "string" },
    branchName: { type: "string" },
    accountType: { type: "string" },
    accountNumber: { type: "string" },
    holder: { type: "string" },
    periodFrom: { type: "string" },
    periodTo: { type: "string" },
    statedCount: nullable("number"),
    statedOutTotal: nullable("number"),
    statedInTotal: nullable("number"),
    rows: { type: "array", items: ROW },
  },
} as const;

/** null を許す項目は 6 個 (Claude の上限 16 個まで) */
export const BANK_STATEMENT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sections", "note"],
  properties: {
    sections: { type: "array", items: SECTION },
    note: { type: "string" },
  },
} as const;

const SYSTEM = [
  "あなたは会社の経理担当です。銀行の入出金明細 (インターネットバンキングの入出金明細の印刷・通帳の写真) の 1 ページを読み取ります。",
  "書いてあることを書いてあるとおりに読みます。計算はしません。合計・残高・件数を自分で計算して埋めない。読めない数字は null にし、推測しない。",
  "",
  "sections: ページの上から順に、口座ごとのまとまり。",
  "- 「照会口座」などの口座の欄 (銀行・支店・科目・口座番号・名義) から始まるまとまりごとに 1 つ。",
  "- ページの先頭が前のページからの続きの明細 (そのページに口座の欄がない) なら continued = true にし、口座の項目は空文字にする。",
  "- bankName 銀行名、branchName 支店名、accountType 科目 (普通・当座・貯蓄 など書いてあるとおり)、accountNumber 口座番号 (書いてある数字のとおり)、holder 名義。",
  "- periodFrom・periodTo 照会期間 (YYYY-MM-DD。和暦は西暦に直す)。",
  "- statedCount 照会件数、statedOutTotal お支払金額合計 (出金の合計)、statedInTotal お預り金額合計 (入金の合計)。書いていなければ null。",
  "- 書いていない文字の項目は空文字。",
  "",
  "rows: 明細の行をすべて、印字の順に。行を省かない・まとめない・並べ替えない。",
  "- 合計・小計・前月繰越・次頁繰越・「以下余白」の行は入れない。",
  "- date 取引日 (YYYY-MM-DD。年が書いていなければ照会期間の年)、time 時刻 (HH:MM。なければ空文字)。",
  "- content 摘要・お取引内容 (振込・ATM・口座振替・利息 など)、counterparty 振込依頼人・お取引先の名前 (半角カナのことが多い)。",
  "- 相手の名前 (カナ) が、金額の欄 (お支払金額・お預り金額) の位置に印字されていることがある。名前は金額ではなく counterparty に入れる。",
  "- withdrawal お支払金額 (出金)・deposit お預り金額 (入金) は円の数 (カンマ・円の記号なし)。1 行に金額はどちらか 1 つ。金額のない欄は null。",
  "- balance 差引残高。マイナス (△・▲・-) は負の数。",
  "",
  "note: かすれ・切れて読めない箇所、写っていない部分などの注意を短く (なければ空文字)。",
].join("\n");

/** 1 ページを読む (答えはそのまま返す。整えるのは parse.ts の cleanAiBankPage) */
export async function readBankStatementPage(p: { page: number; pageCount: number; mediaType: string; base64: string; refDate: string; userId?: string }): Promise<unknown> {
  const image: AiPart = { type: "image", mediaType: p.mediaType, base64: p.base64 };
  const r = await withAiContext({ kind: "bank_statement", ...(p.userId ? { userId: p.userId } : {}) }, () =>
    generateJson<unknown>({
      system: SYSTEM,
      parts: [image, { type: "text", text: `${p.pageCount} ページのうち ${p.page} ページ目です (今日は ${p.refDate})。このページを読み取ってください。` }],
      schema: BANK_STATEMENT_SCHEMA as unknown as Record<string, unknown>,
      schemaName: "ichijoya_bank_statement",
      maxTokens: 12000,
    }),
  );
  return r.data;
}
