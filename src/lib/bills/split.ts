/**
 * 1 つの PDF に何通もの請求書が入っているときの、ページの分け方 (請求書の受信箱。import なし = サーバー・テストで共通)
 * ------------------------------------------------------------
 * ページごとの文字 (pdftotext。ページの区切りは改ページの文字) から、新しい請求書が始まるページを見分ける:
 * - 「請求書」「御請求書」「納品書兼請求書」の見出しがあるページは新しい請求書 (「2/3」「続き」「次頁」のページと、前のページと同じ請求書番号のページは続き)
 * - 「請求明細書」だけのページは、前の請求書の明細 (請求書番号が前と違うときだけ新しい請求書)
 * - 見出しのないページで請求書番号が前と違い、請求金額があるページは新しい請求書
 * 文字のないページ (スキャン) があるとき・どのページにも見出しも番号もないときは決めない (unclear。AI か人がページで分ける)
 */

export type SplitMethod = "single" | "text" | "unclear";

export interface SplitPlan {
  /** 請求書ごとのページ (1 始まり・両端を含む) */
  ranges: [number, number][];
  method: SplitMethod;
}

const COVER_RE = /(御|ご)?請求書(?!番号|No|NO|№|発行日|日付)/;
const DETAIL_ONLY_RE = /請求明細書|請求明細|明細書/;
const CONT_RE = /続き|つづき|次頁|前頁より|前ページより|\(続\)|（続）/;
const TOTAL_RE = /(今回|御|ご)?請求(金)?額|合計請求額|ご請求金額|御請求金額/;

/** ページ番号 (「2/3」「2 / 3 ページ」「P.2」「2頁」) の今のページ (なければ undefined) */
export function pageMark(text: string): number | undefined {
  const t = text.normalize("NFKC");
  const m = /(?:^|[^\d/])(\d{1,2})\s*\/\s*(\d{1,2})\s*(?:ページ|頁|P|$|\s)/m.exec(t) ?? /(?:ページ|頁|P\.?|Page)\s*(\d{1,2})\s*\/\s*(\d{1,2})/i.exec(t);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= Number(m[2])) return Number(m[1]);
  return undefined;
}

/** 請求書番号 (「請求書番号: A-123」「No. 00123」「伝票番号 123」) */
export function invoiceNoOf(text: string): string | undefined {
  const t = text.normalize("NFKC");
  const m = /(?:請求書?\s*(?:番号|No\.?|NO\.?|№)|伝票\s*(?:番号|No\.?)|請求No\.?|Invoice\s*No\.?)\s*[:：.]?\s*([A-Za-z0-9][A-Za-z0-9\-_/]{2,24})/i.exec(t);
  return m?.[1]?.toUpperCase();
}

interface PageFeature {
  empty: boolean;
  cover: boolean;
  detailOnly: boolean;
  cont: boolean;
  mark?: number;
  no?: string;
  total: boolean;
}

function feature(text: string): PageFeature {
  const t = text.normalize("NFKC");
  const compact = t.replace(/[\s　]+/g, "");
  const head = compact.slice(0, 260);
  const cover = COVER_RE.test(head) && !/請求明細書/.test(head.replace(/請求書.*$/, ""));
  return {
    empty: compact.length < 15,
    cover: cover && !(DETAIL_ONLY_RE.test(head) && !/(御|ご)?請求書/.test(head.replace(/請求明細書/g, ""))),
    detailOnly: !cover && DETAIL_ONLY_RE.test(head),
    cont: CONT_RE.test(compact.slice(0, 400)),
    mark: pageMark(t),
    no: invoiceNoOf(t),
    total: TOTAL_RE.test(compact),
  };
}

/** ページごとの文字から、請求書ごとのページの分け方を決める */
export function splitPages(pages: string[]): SplitPlan {
  const n = pages.length;
  if (n <= 1) return { ranges: [[1, Math.max(1, n)]], method: "single" };
  const f = pages.map(feature);
  if (f.some((x) => x.empty)) return { ranges: [[1, n]], method: "unclear" };
  if (!f.some((x) => x.cover || x.no)) return { ranges: [[1, n]], method: "unclear" };
  const starts: number[] = [0];
  let groupNo = f[0].no;
  for (let i = 1; i < n; i++) {
    const x = f[i];
    const continued = x.cont || (x.mark !== undefined && x.mark > 1) || (x.no !== undefined && groupNo !== undefined && x.no === groupNo);
    let start = false;
    if (!continued) {
      if (x.cover) start = true;
      else if (x.no && groupNo && x.no !== groupNo && (x.total || x.detailOnly)) start = true;
      else if (x.no && !groupNo && x.total && x.mark === 1) start = true;
    }
    if (start) {
      starts.push(i);
      groupNo = x.no;
    } else if (!groupNo && x.no) groupNo = x.no;
  }
  const ranges = starts.map((s, k) => [s + 1, k + 1 < starts.length ? starts[k + 1] : n] as [number, number]);
  return { ranges, method: "text" };
}

/** 人が入れたページの分け方 (「1-2, 3, 4-6」) を読む。全ページをちょうど 1 回ずつ使わなければ理由の文 */
export function parseRanges(input: string, total: number): { ranges?: [number, number][]; error?: string } {
  const parts = input.normalize("NFKC").split(/[,、\s]+/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return { error: "ページの分け方を入れてください (例: 1-2, 3, 4-5)。" };
  const ranges: [number, number][] = [];
  for (const p of parts) {
    const m = /^(\d{1,3})(?:\s*[-~〜ー]\s*(\d{1,3}))?$/.exec(p);
    if (!m) return { error: `「${p}」を読めません (例: 1-2, 3, 4-5)。` };
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (a < 1 || b < a || b > total) return { error: `「${p}」のページがありません (1〜${total} ページ)。` };
    ranges.push([a, b]);
  }
  ranges.sort((x, y) => x[0] - y[0]);
  let next = 1;
  for (const [a, b] of ranges) {
    if (a !== next) return { error: a < next ? `${a} ページが 2 回入っています。` : `${next} ページが入っていません。` };
    next = b + 1;
  }
  if (next !== total + 1) return { error: `${next}〜${total} ページが入っていません。` };
  return { ranges };
}

/** 分け方の表示 (「1-2 / 3 / 4-6」) */
export const rangesLabel = (ranges: [number, number][]) => ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(" / ");
