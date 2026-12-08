/**
 * 1 枚の手書き見積書に書かれた複数のパターン (例: A 案 = 表替え / B 案 = 新調) を、別々の見積に分ける (import なし。画面・登録・テストが使う)
 * ------------------------------------------------------------
 * お客様のご要望 2026-12-09「⑤」: 同じお客様に、同じ用紙で 2 パターンの見積を書くことがある。すべてを合算せず、パターンごとに
 * 独立した見積として作れるように (例: (河内町船津) 高崎 様 = 表替え 430,000 円 / 新調 670,000 円が 1 件 1,100,000 円の見積になっていた)。
 *
 * 決め方:
 * 1. AI の読み取り (src/lib/ai/ocr.ts の手書き見積書の明細の pattern) にパターンの名前が 2 つ以上あれば、その名前で分ける
 *    (名前のない行は直前の行のパターン。最初の名前より前の行は最初のパターン)
 * 2. なければ並びから推定する: 値引き・諸経費などの締めの行のあとに、前のまとまりと同じ品名が 2 行以上 (半分以上) 繰り返していれば、
 *    そこで次のパターン。推定のときは auto = true (画面で「分ける / 1 つにまとめる」を選んでもらう)
 */

export interface PatternLine {
  name?: string;
  spec?: string;
  qty?: number | null;
  unitPrice?: number | null;
  amount?: number | null;
  /** AI が読み取ったパターンの名前 (A・B・案1 など。1 パターンだけなら空) */
  pattern?: string;
}

export interface QuotePattern {
  /** 1 から */
  no: number;
  /** 画面に出す名前 (「A」「案1」、推定のときは「パターン1」) */
  label: string;
  /** 元の明細の何行目か (0 から) */
  indexes: number[];
  /** 明細の金額の合計 (値引きの行を含む) */
  total: number;
}

export interface PatternSplit {
  patterns: QuotePattern[];
  /** 並びから推定した (AI がパターンの名前を書かなかった) */
  auto: boolean;
}

const nfkc = (v: string | undefined) => (v ?? "").normalize("NFKC").trim();

/** 締めの行 (値引き・割引・出精・諸経費。処分費は途中の行にも書くので含めない) */
const CLOSING = /値引|割引|値下|出精|諸経費/;
const isClosing = (l: PatternLine) => CLOSING.test(nfkc(l.name)) || (typeof l.amount === "number" && l.amount < 0) || (typeof l.unitPrice === "number" && l.unitPrice < 0);

/** 品名の比べ方 (空白・記号を外す) */
const nameKey = (l: PatternLine) => nfkc(l.name).replace(/[\s・,、()（）]/g, "");

/** 1 行の金額 (金額 → 数量 × 単価 → 単価) */
export function lineAmount(l: PatternLine): number {
  if (typeof l.amount === "number") return l.amount;
  if (typeof l.unitPrice === "number") return Math.round((typeof l.qty === "number" && l.qty > 0 ? l.qty : 1) * l.unitPrice);
  return 0;
}

/** パターンの名前をそろえる (「Ａ案」「A案」「a」→ 同じ。空は空) */
export function patternKey(v: string | undefined): string {
  return nfkc(v).replace(/\s/g, "").replace(/^パターン/, "").replace(/案$/, "").toUpperCase();
}

const make = (groups: number[][], items: readonly PatternLine[], labels: string[]): QuotePattern[] =>
  groups.map((indexes, i) => ({ no: i + 1, label: labels[i], indexes, total: indexes.reduce((a, k) => a + lineAmount(items[k]), 0) }));

function byLabels(items: readonly PatternLine[]): QuotePattern[] {
  const order: string[] = [];
  const shown: string[] = [];
  for (const l of items) {
    const k = patternKey(l.pattern);
    if (k && !order.includes(k)) {
      order.push(k);
      shown.push(nfkc(l.pattern));
    }
  }
  if (order.length < 2) return [];
  const groups: number[][] = order.map(() => []);
  let cur = 0;
  items.forEach((l, i) => {
    const k = patternKey(l.pattern);
    if (k) cur = order.indexOf(k);
    groups[cur].push(i);
  });
  if (groups.some((g) => !g.some((i) => !isClosing(items[i])))) return [];
  return make(groups, items, shown);
}

function byLayout(items: readonly PatternLine[]): QuotePattern[] {
  // 締めの行のあと、締めでない行が始まるところが区切りの候補
  const starts = [0];
  for (let i = 1; i < items.length; i++) if (isClosing(items[i - 1]) && !isClosing(items[i])) starts.push(i);
  if (starts.length < 2) return [];
  const groups = starts.map((s, k) => Array.from({ length: (starts[k + 1] ?? items.length) - s }, (_, j) => s + j));
  // 2 つ目からのまとまりは、前のまとまりの品名を 2 行以上・半分以上繰り返す (別の工事を続けて書いただけのものは分けない)
  const firstNames = new Set(groups[0].filter((i) => !isClosing(items[i])).map((i) => nameKey(items[i])).filter(Boolean));
  if (firstNames.size < 2) return [];
  for (const g of groups.slice(1)) {
    const body = g.filter((i) => !isClosing(items[i]));
    const repeated = body.filter((i) => firstNames.has(nameKey(items[i]))).length;
    if (body.length < 2 || repeated < 2 || repeated * 2 < body.length) return [];
  }
  return make(groups, items, groups.map((_, i) => `パターン${i + 1}`));
}

/**
 * 見積書の明細のパターン (1 つだけなら patterns は空)。
 * written = 用紙に書かれた合計 (小計・合計・税込合計)。並びからの推定は、書かれた合計がすべての行の合計と同じなら分けない (1 つの見積)
 */
export function quotePatterns(items: readonly PatternLine[], opts: { written?: (number | null | undefined)[] } = {}): PatternSplit {
  const labeled = byLabels(items);
  if (labeled.length) return { patterns: labeled, auto: false };
  const sum = items.reduce((a, l) => a + lineAmount(l), 0);
  const written = (opts.written ?? []).filter((v): v is number => typeof v === "number" && v > 0);
  if (written.some((v) => Math.abs(v - sum) <= 1 || Math.abs(Math.round(sum * 1.1) - v) <= 1)) return { patterns: [], auto: false };
  const guessed = byLayout(items);
  return { patterns: guessed, auto: guessed.length > 0 };
}

/** パターンの画面の文 (「パターン1 (430,000円)」) */
export function patternText(p: QuotePattern): string {
  const name = /^パターン/.test(p.label) ? p.label : `パターン ${p.label}`;
  return `${name} (${p.total.toLocaleString("ja-JP")}円)`;
}
