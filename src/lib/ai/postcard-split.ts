import "server-only";
import { aiEnabled, generateJson, AiError } from "./provider";
import { cleanCardBoxes, cropRect, uprightRotation, type CardBox } from "@/lib/postcard-layout";

/**
 * 何枚かのアンケートはがきを並べて撮影・スキャンした画像を、はがき 1 枚ずつの画像に分ける (お客様のご要望 2026-12-13)
 * ------------------------------------------------------------
 * 1. 撮影の向きをそろえた元の画像から、AI に見せる画像 (長い辺 DETECT_EDGE) を作る
 * 2. AI (画像の読み取りのモデル = provider.ts の OPENAI_VISION_MODELS) が はがきごとの範囲・向き・No. を答える
 * 3. src/lib/postcard-layout.ts で範囲を確かめて並べ、元の画像 (縮小していない) から 1 枚ずつ少し広めに切り出し、まっすぐに回す
 * 読み取り (1 枚ずつ) は src/lib/actions/survey-bulk.ts の readPostcardPage。AI がないときは分けない (cards = 空 = 画像全体を 1 枚として読む)
 */

export interface SplitCard {
  /** 切り出した はがき 1 枚 (JPEG) */
  bytes: Buffer;
  box: CardBox;
  /** このはがきの注意 (端が画像の外に出ている など) */
  warnings: string[];
}

export interface SplitResult {
  cards: SplitCard[];
  /** 画像全体の注意 (枚数が合わない・はがきが見つからない など) */
  warnings: string[];
  /** 区切りを AI で決めたか (false = AI がない・失敗 → 画像全体を 1 枚として読む) */
  ai: boolean;
  error?: string;
  ms: number;
}

/** AI に見せる画像の長い辺 (位置を測る画像。大きすぎると位置がぶれる) */
const DETECT_EDGE = 2048;
/** 切り出したはがき 1 枚の画素数の上限 (AI が縮小せずに読む大きさ。はがき 1 枚なら 300dpi 相当より細かい) */
const CARD_MAX_PIXELS = 2_400_000;

const SYSTEM = [
  "あなたは画像の中の物の位置を正確に測る担当です。",
  "机やスキャナーに何枚か並べて撮影・スキャンした、株式会社一畳屋の「お客様アンケート」はがき (白い長方形の用紙。上の辺に「No.」「お客様アンケート」「令和 年 月 日」の欄、下に「営業担当」「工事担当」の欄) の位置を、1 枚ずつ答えてください。",
].join("\n");

const ASK = [
  "この画像に写っているアンケートはがきを、1 枚も省かずにすべて答えてください。",
  "- 位置は、画像の幅と高さをそれぞれ 1000 とした整数 (左上が 0,0・右下が 1000,1000) で、はがきの紙の 左端 left・上端 top・右端 right・下端 bottom を答えます。",
  "- 紙の外側の線 (四隅) にぴったり合わせ、字の書かれた部分だけでなく紙の余白まで含めます。隣のはがき・机・背景は含めないでください。",
  "- 並べる順は、上の段から順に、同じ段は左から右へ。",
  "- up: はがきの上の辺 (「お客様アンケート」と No. の書かれた辺) が、画像の上・右・下・左のどちらを向いているか (top / right / bottom / left)。",
  "- cut: はがきの一部が画像の外に出ている (切れている) とき true。",
  "- no: はがき左上の No. の数字・英字 (書かれたとおり。読めなければ空文字)。",
  "- count: 写っているはがきの枚数 (一部だけ写っているはがきも数える)。cards の数と同じにします。",
  "- アンケートはがきでない紙 (メモ・封筒・伝票など) は入れないでください。はがきが 1 枚もなければ cards は空、count は 0 です。",
  "- 重なっている・判断に迷うはがきがあれば warnings に書いてください。",
].join("\n");

const SCHEMA = {
  type: "object",
  properties: {
    count: { type: "integer", description: "写っているはがきの枚数" },
    cards: {
      type: "array",
      items: {
        type: "object",
        properties: {
          left: { type: "integer", description: "左端 (0〜1000)" },
          top: { type: "integer", description: "上端 (0〜1000)" },
          right: { type: "integer", description: "右端 (0〜1000)" },
          bottom: { type: "integer", description: "下端 (0〜1000)" },
          up: { type: "string", enum: ["top", "right", "bottom", "left"], description: "はがきの上の辺の向き" },
          cut: { type: "boolean", description: "一部が画像の外に出ている" },
          no: { type: "string", description: "左上の No. (読めなければ空文字)" },
        },
        required: ["left", "top", "right", "bottom", "up", "cut", "no"],
        additionalProperties: false,
      },
    },
    warnings: { type: "array", items: { type: "string" } },
  },
  required: ["count", "cards", "warnings"],
  additionalProperties: false,
};

export async function splitPostcards(input: Buffer): Promise<SplitResult> {
  const t0 = Date.now();
  if (!aiEnabled()) return { cards: [], warnings: [], ai: false, ms: 0 };
  const sharp = (await import("sharp")).default;
  // 撮影の向き (Exif) をそろえた元の画像 (縮小しない。切り出しに使う)
  const { data, info } = await sharp(input, { failOn: "truncated" }).autoOrient().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const raw = { width: info.width, height: info.height, channels: info.channels };
  const img = () => sharp(data, { raw });
  const view = await img().resize({ width: DETECT_EDGE, height: DETECT_EDGE, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  let answer: { count: number; cards: unknown[]; warnings: string[] };
  try {
    const r = await generateJson<{ count: number; cards: unknown[]; warnings: string[] }>({
      system: SYSTEM,
      parts: [
        { type: "image", mediaType: "image/jpeg", base64: view.toString("base64") },
        { type: "text", text: ASK },
      ],
      schema: SCHEMA,
      schemaName: "postcard_layout",
      maxTokens: 4000,
      effort: "low",
    });
    answer = r.data;
  } catch (err) {
    const message = err instanceof AiError ? err.message : "はがきの区切りを確かめられませんでした。";
    console.warn("[postcard-split] layout failed:", err instanceof AiError ? `${err.code} ${err.detail ?? ""}` : err);
    return { cards: [], warnings: [], ai: false, error: message, ms: Date.now() - t0 };
  }
  const { boxes, dropped } = cleanCardBoxes(answer.cards);
  const warnings = (Array.isArray(answer.warnings) ? answer.warnings : []).filter((w): w is string => typeof w === "string" && w.trim() !== "").slice(0, 3);
  if (!boxes.length) return { cards: [], warnings: ["写真・ページの中にアンケートはがきが見つかりませんでした。", ...warnings], ai: true, ms: Date.now() - t0 };
  const count = typeof answer.count === "number" && answer.count >= 0 ? Math.round(answer.count) : boxes.length;
  if (count !== boxes.length || dropped > 0) warnings.unshift(`写っているはがきは ${count} 枚に見えますが、${boxes.length} 枚に分けました。分け方に誤りがないか、元の写真と見比べてください。`);
  const cards: SplitCard[] = [];
  for (const box of boxes) {
    const rect = cropRect(box, raw.width, raw.height);
    let pipe = img().extract(rect);
    const turn = uprightRotation(box.up);
    if (turn) pipe = pipe.rotate(turn);
    const scale = Math.min(1, Math.sqrt(CARD_MAX_PIXELS / (rect.width * rect.height)));
    if (scale < 1) pipe = pipe.resize({ width: Math.max(1, Math.floor((turn % 180 ? rect.height : rect.width) * scale)) });
    const bytes = await pipe.jpeg({ quality: 92, chromaSubsampling: "4:4:4" }).toBuffer();
    cards.push({ bytes, box, warnings: box.cut ? ["はがきの端が写真の外に出ています。読めていない箇所がないか、元のはがきと見比べてください。"] : [] });
  }
  return { cards, warnings, ai: true, ms: Date.now() - t0 };
}
