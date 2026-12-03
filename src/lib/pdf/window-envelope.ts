/**
 * 窓付き封筒 (お客様のご要望 2026-12-03: お使いの封筒の窓に郵便番号・住所・宛名が収まるように、請求書の印字位置を合わせる)
 * ------------------------------------------------------------
 * import なし (帳票の PDF・画面の印刷・テストで共通)。長さは mm、用紙の位置は A4 の左上から
 * - 封筒: 長形3号 120 × 235mm・A4 横 3 つ折り・エコ窓 45 × 90mm (封筒を横にして底を左に置くと、左から 24mm・上から 12mm)
 * - 3 つ折りの A4 (210 × 99mm) は封筒より小さく、中で左右 25mm・上下 21mm まで動く
 *   → どこに寄っても窓から見えるところ (windowSafe) に宛名を書き、どこに寄ったときも窓から見えうるところ (windowReach) にはほかのものを書かない
 */

export const WINDOW_ENVELOPE = {
  /** 封筒 (横に置いたとき) */
  width: 235,
  height: 120,
  /** 窓 (封筒の左上から) */
  window: { left: 24, top: 12, width: 90, height: 45 },
  /** 3 つ折りにした A4 */
  sheet: { width: 210, height: 99 },
} as const;

/** 窓の位置・折り方・印刷のずれの余裕 (お預かりした封筒の写真での実測は 左 24.6mm・上 13.4mm) */
const MARGIN_MM = 2;

export interface MmBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const { width: EW, height: EH, window: W, sheet: S } = WINDOW_ENVELOPE;
/** 紙が封筒の中で動ける幅 */
const slackX = EW - S.width;
const slackY = EH - S.height;

/** 紙が封筒の中のどこに寄っても、窓から必ず見えるところ (用紙の左上から) */
export const windowVisible: MmBox = { left: W.left, top: W.top, right: W.left + W.width - slackX, bottom: W.top + W.height - slackY };

/** 宛名 (郵便番号・住所・お名前) を書くところ = 必ず見えるところ − 余裕 */
export const windowSafe: MmBox = { left: windowVisible.left + 1, top: windowVisible.top + MARGIN_MM, right: windowVisible.right - 0.5, bottom: windowVisible.bottom };

/** 紙の寄り方によって窓から見えうるところ + 余裕。宛名のほかは書かない (金額・番号・表題などが窓から見えないように) */
export const windowReach: MmBox = { left: 0, top: 0, right: W.left + W.width + MARGIN_MM, bottom: W.top + W.height + MARGIN_MM };

/** 宛名の文字の大きさ (pt)。上から順に、入るものを使う */
export interface AddressPreset {
  zip: number;
  address: number;
  addressLine: number;
  name: number;
  nameLine: number;
  /** 住所とお名前の間 */
  gap: number;
  maxAddress: number;
  maxName: number;
}
export const ADDRESS_PRESETS: AddressPreset[] = [
  { zip: 10, address: 10, addressLine: 12.6, name: 14, nameLine: 17, gap: 5, maxAddress: 2, maxName: 1 },
  { zip: 9.5, address: 9.5, addressLine: 12, name: 12.5, nameLine: 15, gap: 4, maxAddress: 2, maxName: 1 },
  { zip: 9, address: 9, addressLine: 10.8, name: 11, nameLine: 13, gap: 3, maxAddress: 2, maxName: 2 },
  { zip: 8, address: 8, addressLine: 9.2, name: 10, nameLine: 11.4, gap: 2, maxAddress: 3, maxName: 2 },
];

export interface AddressLayout {
  preset: AddressPreset;
  zip?: string;
  address: string[];
  /** 最後の行には敬称がつく */
  name: string[];
  /** 全体の高さ (pt) */
  height: number;
}

export interface AddressMeasure {
  /** 文字の幅 (pt)。bold = お名前 */
  width: (text: string, size: number, bold: boolean) => number;
  /** 幅で折り返す (行数の上限なし) */
  wrap: (text: string, size: number, width: number, bold: boolean) => string[];
}

/** 空白のところで 2 行に分かれるなら、そこで分ける (住所と建物名・会社名と部署名。いくつかあれば 2 行の長さが近いところ) */
function breakAtSpace(text: string, size: number, width: number, bold: boolean, tail: number, m: AddressMeasure): string[] | undefined {
  let best: { lines: string[]; w: number } | undefined;
  for (const x of text.matchAll(/[ 　]+/g)) {
    const head = text.slice(0, x.index);
    const rest = text.slice(x.index + x[0].length);
    if (!head || !rest) continue;
    const w = Math.max(m.width(head, size, bold), m.width(rest, size, bold) + tail);
    if (w <= width && (!best || w < best.w)) best = { lines: [head, rest], w };
  }
  return best?.lines;
}

function linesOf(text: string, size: number, width: number, bold: boolean, tail: number, m: AddressMeasure): string[] {
  if (!text) return [];
  if (m.width(text, size, bold) + tail <= width) return [text];
  const two = breakAtSpace(text, size, width, bold, tail, m);
  if (two) return two;
  const lines = m.wrap(text, size, width, bold);
  // 最後の行に敬称が入らなければ、全体を敬称の分だけ狭く折り返す
  if (tail && m.width(lines[lines.length - 1] ?? "", size, bold) + tail > width) return m.wrap(text, size, width - tail, bold);
  return lines;
}

/** 敬称の幅 (お名前との間を含む)。敬称の文字はお名前より少し小さく */
export const honorificSize = (p: AddressPreset): number => Math.max(8, p.name - 2.5);

/** 宛名の行の分け方と文字の大きさ (box = windowSafe を pt にした幅と高さ)。どの大きさでも入らなければ一番小さい大きさ (行数で切る) */
export function layoutAddress(a: { zip?: string; address?: string; name: string; honorific: string }, box: { width: number; height: number }, m: AddressMeasure): AddressLayout {
  let last: AddressLayout | undefined;
  for (const p of ADDRESS_PRESETS) {
    const tail = a.honorific ? m.width(a.honorific, honorificSize(p), false) + p.name * 0.6 : 0;
    const address = linesOf(a.address?.trim() ?? "", p.address, box.width, false, 0, m);
    const name = linesOf(a.name.trim(), p.name, box.width, true, tail, m);
    const rows = { address: address.length, name: Math.max(1, name.length) };
    const height = (a.zip ? p.zip * 1.2 : 0) + rows.address * p.addressLine + (a.zip || rows.address ? p.gap : 0) + rows.name * p.nameLine;
    last = { preset: p, zip: a.zip || undefined, address, name, height };
    if (rows.address <= p.maxAddress && rows.name <= p.maxName && height <= box.height) return last;
  }
  const p = last!.preset;
  return { ...last!, address: last!.address.slice(0, p.maxAddress), name: last!.name.slice(0, p.maxName) };
}

/** 画面の印刷 (HTML) 用の目安の幅: 全角 = 1 文字・半角 = 0.6 文字 (PDF はフォントの幅で測る) */
export const approxMeasure: AddressMeasure = {
  width: (text, size, bold) => Array.from(text).reduce((w, ch) => w + (ch <= "~" ? 0.6 : 1), 0) * size * (bold ? 1.02 : 1),
  wrap: (text, size, width, bold) => {
    const out: string[] = [];
    let line = "";
    for (const ch of text) {
      if (line && approxMeasure.width(line + ch, size, bold) > width) {
        out.push(line.trimEnd());
        line = "";
      }
      if (line || !/[ 　]/.test(ch)) line += ch;
    }
    return line ? [...out, line] : out;
  },
};
