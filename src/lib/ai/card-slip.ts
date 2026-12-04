import "server-only";
import { AiError, aiEnabled, generateJson, type AiPart } from "./provider";
import { withAiContext } from "./usage";

/**
 * カードの加盟店控え (売上票) の写真の読み取り (経理の第 2 段階。税理士事務所の回答 2026-12-03「■9」: 加盟店控えは撮影して保存してよい)。
 * 読むのは 金額・日時・承認番号・カードの種類・カード番号の下 4 桁・加盟店名・端末番号・取消の控えか だけ。読めない項目は null (推測しない)。
 * 読み取った値は担当者が確かめてから入金として記録する (src/app/(app)/finance/card-slip)
 */

export interface CardSlipRead {
  amount?: number;
  date?: string;
  time?: string;
  approvalNo?: string;
  brand?: string;
  cardLast4?: string;
  merchant?: string;
  terminal?: string;
  /** 取消・返品の控え */
  cancel: boolean;
  /** 読み取りの注意 (かすれ・一部が写っていない など) */
  note?: string;
}

const nullable = (t: string) => ({ anyOf: [{ type: t }, { type: "null" }] });

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["amount", "date", "time", "approvalNo", "brand", "cardLast4", "merchant", "terminal", "cancel", "note"],
  properties: {
    amount: nullable("number"),
    date: nullable("string"),
    time: nullable("string"),
    approvalNo: nullable("string"),
    brand: nullable("string"),
    cardLast4: nullable("string"),
    merchant: nullable("string"),
    terminal: nullable("string"),
    cancel: { type: "boolean" },
    note: nullable("string"),
  },
} as const;

const SYSTEM = [
  "あなたは店舗の経理担当です。撮影したクレジットカード・電子マネーの加盟店控え (売上票・利用控え) を読み取ります。",
  "- amount は合計の金額 (円。数字だけ)。date は取引の日付 (YYYY-MM-DD)、time は時刻 (HH:MM)。",
  "- approvalNo は承認番号 (「承認番号」「承認No」の数字・英字)。伝票番号・端末の通番は承認番号にしない。",
  "- brand はカードの種類 (VISA・Mastercard・JCB・AMEX・Diners など。分からなければ null)。cardLast4 はカード番号の下 4 桁 (伏せ字の右の 4 桁の数字だけ)。",
  "- merchant は加盟店名・店舗名、terminal は端末番号。",
  "- cancel は「取消」「返品」「キャンセル」の控えのとき true。",
  "- 読めない項目・写っていない項目は null。推測しない。note に読み取りの注意 (かすれ・折れ・一部が写っていない など) があれば短く書く。",
].join("\n");

export async function readCardSlip(p: { userId: string; mimeType: string; base64: string }): Promise<CardSlipRead> {
  if (!aiEnabled()) throw new AiError("config", "AI の読み取りが設定されていません。控えを見ながら手で入力してください。");
  if (!/^image\/(png|jpeg|jpg|webp|gif)$/.test(p.mimeType)) throw new AiError("unsupported", "写真 (JPEG・PNG) を選んでください。");
  const doc: AiPart = { type: "image", mediaType: p.mimeType === "image/jpg" ? "image/jpeg" : p.mimeType, base64: p.base64 };
  const r = await withAiContext({ kind: "card_slip", userId: p.userId }, () =>
    generateJson<{ amount: number | null; date: string | null; time: string | null; approvalNo: string | null; brand: string | null; cardLast4: string | null; merchant: string | null; terminal: string | null; cancel: boolean; note: string | null }>({
      system: SYSTEM,
      parts: [doc, { type: "text", text: `この控えを読み取ってください (今年は ${new Date().getFullYear()} 年)。` }],
      schema: SCHEMA as unknown as Record<string, unknown>,
      schemaName: "ichijoya_card_slip",
      maxTokens: 800,
    }),
  );
  return cleanCardSlip(r.data);
}

/** AI の答えを整える (形の合わない値は捨てる) */
export function cleanCardSlip(d: Partial<Record<keyof CardSlipRead, unknown>>): CardSlipRead {
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.normalize("NFKC").trim() : undefined);
  const amount = typeof d.amount === "number" && Number.isFinite(d.amount) && d.amount > 0 && d.amount < 100_000_000 ? Math.round(d.amount) : undefined;
  const date = s(d.date) && /^\d{4}-\d{2}-\d{2}$/.test(s(d.date)!) ? s(d.date) : undefined;
  const tm = s(d.time) ? /^(\d{1,2}):(\d{2})/.exec(s(d.time)!) : null;
  const time = tm && +tm[1] < 24 && +tm[2] < 60 ? `${tm[1].padStart(2, "0")}:${tm[2]}` : undefined;
  const approval = s(d.approvalNo)?.replace(/[^0-9A-Za-z]/g, "");
  const last4 = s(d.cardLast4)?.replace(/\D/g, "");
  return {
    ...(amount !== undefined ? { amount } : {}),
    ...(date ? { date } : {}),
    ...(time ? { time } : {}),
    ...(approval && approval.length >= 4 && approval.length <= 12 ? { approvalNo: approval } : {}),
    ...(s(d.brand) ? { brand: s(d.brand)!.slice(0, 30) } : {}),
    ...(last4 && last4.length === 4 ? { cardLast4: last4 } : {}),
    ...(s(d.merchant) ? { merchant: s(d.merchant)!.slice(0, 60) } : {}),
    ...(s(d.terminal) ? { terminal: s(d.terminal)!.slice(0, 30) } : {}),
    cancel: d.cancel === true,
    ...(s(d.note) ? { note: s(d.note)!.slice(0, 200) } : {}),
  };
}
