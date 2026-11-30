import { lineKind } from "@/lib/line-kind";
import { NEW_WORK } from "@/lib/work-summary";

/**
 * 見積書・請求書の件名 (お客様のご要望 2026-11-30「件名を任意に変更できるように。初期値は問い合わせ内容ではなく見積・受注の内容」)
 * ------------------------------------------------------------
 * 以前は見積の作成の画面が問い合わせの要約 (「11月26日に現場見積」「畳8、夕方を希望」など) を件名の初期値にしていた。
 * 件名の初期値は明細から作る (titleFromItems: 「畳表替え・襖張替え」。社員が手で書いてきた件名と同じ書き方。数量は書かない)。
 * 見積の作成・修正の画面は、手で件名を書き換えるまで明細に合わせて件名を作り直す (DocTitleInput)。
 * 請求書の件名は受注の件名。受注の件名が問い合わせの要約のまま (以前の見積) なら明細から作る (invoiceTitleOf)。
 *
 * ブラウザーとサーバーの両方から使う純粋関数 (データベースに触れない)。
 */

export interface TitleLine {
  name?: string;
  spec?: string;
  /** 商品マスタの分類 (ServiceCategory)。言葉で決まらない行に使う */
  productCategory?: string;
}

/** 件名に使う品目の名前の数 (それより多ければ「ほか」) */
const MAX_LABELS = 4;
/** リフォームなどの行の品名を件名に使うときの長さ */
const NAME_MAX = 16;

const clean = (s: string | undefined) => (s ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();

/** 明細 1 行の件名の言葉 (縁・引手・マイトスタット・諸経費・値引きは件名にしない = null。種類が分からない行は undefined) */
function labelOf(line: TitleLine): string | null | undefined {
  const name = clean(line.name);
  const spec = clean(line.spec);
  if (!name && !spec) return null;
  const info = lineKind(name, spec, line.productCategory);
  const fresh = NEW_WORK.test(`${name} ${spec}`);
  switch (info?.kind) {
    case "heri":
    case "hikite":
    case "mite":
    case "misc":
    case "discount":
      return null;
    case "tatami": {
      const head = info.herinashi ? "縁無し畳" : "畳";
      return `${head}${info.tatami === "new" ? "新調" : info.tatami === "ura" ? "裏返し" : "表替え"}`;
    }
    case "fusuma":
      return fresh ? "襖新調" : "襖張替え";
    case "shoji":
      return fresh ? "障子新調" : "障子張替え";
    case "amido":
      return fresh ? "網戸新調" : "網戸張替え";
    case "butsuma":
      return "仏間";
    case "curtain":
      return "カーテン";
    case "reform":
      return (name || spec).slice(0, NAME_MAX);
  }
  return undefined;
}

/**
 * 明細から件名を作る (例: 「畳表替え・襖張替え・障子張替え」)。明細の順に、同じ言葉は 1 回。4 つより多ければ「ほか」。
 * 種類の分からない行 (「骨部分補修」など) は、分かる行がひとつもないときだけ品名を使う。作れなければ空の文字
 */
export function titleFromItems(items: readonly TitleLine[] | undefined): string {
  const labels: string[] = [];
  const unknown: string[] = [];
  for (const line of items ?? []) {
    const l = labelOf(line);
    if (l === null) continue;
    if (l === undefined) {
      const n = clean(line.name).slice(0, NAME_MAX);
      if (n && !unknown.includes(n)) unknown.push(n);
      continue;
    }
    if (!labels.includes(l)) labels.push(l);
  }
  const list = labels.length ? labels : unknown;
  if (!list.length) return "";
  return list.length > MAX_LABELS ? `${list.slice(0, MAX_LABELS).join("・")}ほか` : list.join("・");
}

/** 以前の見積の作成の画面が件名の初期値にしていた問い合わせの言葉 (要約の「電話:」などの頭を外したもの) */
export function inquiryTitleText(summary: string | undefined): string {
  return clean(summary).replace(/^[^:：]+[:：]\s*/, "");
}

/** 件名が問い合わせの要約のまま (以前の初期値) か */
export function isInquiryTitle(title: string | undefined, inquiry: { summary?: string } | undefined): boolean {
  const t = clean(title);
  if (!t || !inquiry?.summary) return false;
  return t === inquiryTitleText(inquiry.summary) || t === clean(inquiry.summary);
}
