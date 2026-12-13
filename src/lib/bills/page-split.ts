/**
 * スキャンした PDF (文字のない PDF) を請求書ごとに分ける決まり (請求書の受信箱。import なし = サーバー・テストで共通)
 * ------------------------------------------------------------
 * AI はページごとに「向き・種類・請求元・ページ番号 (2/3)・新しい請求書の始まりか」を答えるだけ (src/lib/bills/ai-pages.ts)。
 * どこで分けるかはこの決まりで決める:
 * - 1 ページ目はいつも始まり。白紙のページ (両面スキャンの裏など) は前の請求書に含める
 * - 送付状 (「請求書在中」「送付のご案内」など) は次の請求書の始まりにし、続く請求書の 1 ページ目と同じ 1 通にする
 * - ページ番号が 2 以上 (「2/3」「Page 3/4」「No.002」の続き) のページは前の請求書に含める (請求元の読み違いより先)
 * - 請求元が前のページと違う (両方が読めて、どちらの名前もほかの名前を含まない) ときは分ける
 * - 種類が「続き」「添付」(別紙の明細・精算書・修理明細書) のページは前の請求書に含める
 * - それ以外は AI の「新しい請求書の始まり」に従う (同じ請求元・同じ日付でも、現場名・工事名・請求金額が別の請求書は別の請求書)
 */

export type PageKind = "first" | "continued" | "attachment" | "cover_letter" | "blank" | "other";
export const PAGE_KINDS: readonly PageKind[] = ["first", "continued", "attachment", "cover_letter", "blank", "other"];
export type PageRotation = 0 | 90 | 180 | 270;

export interface PageInfo {
  /** 1 始まり */
  page: number;
  kind: PageKind;
  /** 文字を正しい向きにするために時計回りに回す角度 */
  rotation: PageRotation;
  issuer?: string;
  /** ページ番号の今のページと全ページ (「2/3」→ [2, 3]。全ページの分からない「No.002」は [2, 0]) */
  mark?: [number, number];
  /** AI が判断した「このページから新しい請求書が始まる」 */
  startsNew: boolean;
}

/** 会社名をそろえる (株式会社・(株)・有限会社・空白・記号を除く) */
export function issuerKey(name: string | undefined): string {
  return (name ?? "")
    .normalize("NFKC")
    .replace(/株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|協同組合|\(株\)|\(有\)|\(同\)|㈱|㈲/g, "")
    .replace(/[\s　・.,、。()（）「」『』【】\-ー‐−_/]/g, "")
    .toLowerCase();
}

/** 2 つの請求元が違う会社か (どちらかが読めなければ違うとは言わない。一方がもう一方を含めば同じ会社) */
export function differentIssuer(a: string | undefined, b: string | undefined): boolean {
  const x = issuerKey(a);
  const y = issuerKey(b);
  if (x.length < 2 || y.length < 2) return false;
  return !x.includes(y) && !y.includes(x);
}

/** ページ番号の文字 (「2/3」「2 / 3」「P.2」「No.002」) を読む */
export function parsePageMark(text: string | undefined): [number, number] | undefined {
  const t = (text ?? "").normalize("NFKC").trim();
  if (!t) return undefined;
  const a = /(\d{1,3})\s*\/\s*(\d{1,3})/.exec(t);
  if (a && Number(a[1]) >= 1 && Number(a[1]) <= Number(a[2])) return [Number(a[1]), Number(a[2])];
  const b = /^(?:P\.?|Page|No\.?|ページ)?\s*0*(\d{1,3})$/i.exec(t);
  if (b && Number(b[1]) >= 1) return [Number(b[1]), 0];
  return undefined;
}

const ROTATIONS: readonly PageRotation[] = [0, 90, 180, 270];
/** AI の答えの角度を 0・90・180・270 にそろえる (-90 = 270) */
export function normRotation(v: unknown): PageRotation {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return 0;
  const r = (((Math.round(n / 90) * 90) % 360) + 360) % 360;
  return ROTATIONS.includes(r as PageRotation) ? (r as PageRotation) : 0;
}

export interface PageGrouping {
  ranges: [number, number][];
  /** 元の PDF のページごとの回転 (時計回り。1 ページ目が [0]) */
  rotations: PageRotation[];
}

/** ページごとの答えから、請求書ごとのページの範囲を決める (全ページをちょうど 1 回ずつ使う) */
export function groupPages(pages: PageInfo[], total: number): PageGrouping {
  const byPage = new Map(pages.map((p) => [p.page, p]));
  const info = (n: number): PageInfo => byPage.get(n) ?? { page: n, kind: "other", rotation: 0, startsNew: false };
  const starts: number[] = [1];
  let groupIssuer = info(1).issuer;
  /** 今の請求書が送付状 (と白紙) だけで、次の請求書の 1 ページ目を待っている */
  let coverOnly = info(1).kind === "cover_letter";
  for (let n = 2; n <= total; n++) {
    const p = info(n);
    if (p.kind === "blank") continue;
    let start: boolean;
    if (p.kind === "cover_letter") start = !coverOnly;
    else if (coverOnly) start = differentIssuer(p.issuer, groupIssuer);
    else if (p.mark !== undefined && p.mark[0] > 1) start = false;
    else if (differentIssuer(p.issuer, groupIssuer)) start = true;
    else if (p.kind === "continued" || p.kind === "attachment") start = false;
    else start = p.startsNew;
    if (start) {
      starts.push(n);
      groupIssuer = p.issuer;
      coverOnly = p.kind === "cover_letter";
    } else {
      if (!groupIssuer && p.issuer) groupIssuer = p.issuer;
      if (p.kind !== "cover_letter") coverOnly = false;
    }
  }
  const ranges = starts.map((s, i) => [s, i + 1 < starts.length ? starts[i + 1] - 1 : total] as [number, number]);
  const rotations = Array.from({ length: total }, (_, i) => info(i + 1).rotation);
  return { ranges, rotations };
}
