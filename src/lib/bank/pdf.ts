import "server-only";
import { spawn } from "node:child_process";
import { AiError, aiEnabled } from "@/lib/ai/provider";
import { readBankStatementPage } from "@/lib/ai/bank-statement";
import { pdfPageToPng } from "@/lib/maps/render";
import { isGarbledText } from "@/lib/registry/extract";
import { aiBankStatements, cleanAiBankPage, parsePdfTsv, pdfTextStatements, type AiBankPage, type ParsedStatement } from "./parse";

/**
 * 銀行の入出金明細の PDF・写真の読み取り (サーバーだけ。表・全銀協の形式は parse.ts の parseBankFile)
 * ------------------------------------------------------------
 * - 文字のある PDF (表計算から保存した明細表など): pdftotext -tsv の単語の位置 → parse.ts の pdfTextStatements (AI を使わない)
 * - 文字の読めない PDF (文字の情報が壊れた印刷 = isGarbledText・文字のないスキャン) と写真 (JPEG・PNG・WebP):
 *   ページを画像にして (pdftoppm) 1 ページずつ AI で読み (src/lib/ai/bank-statement.ts)、parse.ts の aiBankStatements が
 *   残高のつながり・照会件数・合計を確かめる。合わなければ errors (取り込まない)
 * AI の読み取りは取り込み (mutate) の前に済ませる。テストは bankReaderHooks.reader で AI の代わりを渡す (本物の AI を呼ばない)
 */

/** AI で読むページの上限 (1 ページ 1 回の呼び出し。画面の待ち時間 = nginx の 120 秒に収める) */
export const AI_MAX_PAGES = 12;
/** 同時に読むページの数 */
const AI_CONCURRENCY = 4;
/** ページの画像の幅 (px。A4 の明細の小さな字が読める大きさ) */
const PAGE_WIDTH = 1600;
/** 写真の大きさの上限 (AI に送れる画像の大きさ) */
export const IMAGE_MAX_BYTES = 3.7 * 1024 * 1024;

export type BankPageReader = (p: { page: number; pageCount: number; mediaType: string; base64: string; refDate: string; userId?: string }) => Promise<unknown>;

/** テストで AI の代わりを渡す口 (本番では使わない) */
export const bankReaderHooks: { reader?: BankPageReader } = {};

export type BankDocument = { kind: "pdf" } | { kind: "image"; mediaType: string } | { kind: "heic" };

/** ファイルの中身から PDF・写真を見分ける (表・全銀協の形式は undefined) */
export function bankDocumentKind(name: string, bytes: Uint8Array): BankDocument | undefined {
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("latin1");
  if (head.includes("%PDF")) return { kind: "pdf" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { kind: "image", mediaType: "image/jpeg" };
  if (bytes[0] === 0x89 && head.slice(1, 4) === "PNG") return { kind: "image", mediaType: "image/png" };
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return { kind: "image", mediaType: "image/webp" };
  if (/^ftyp(hei|hev|mif1|msf1|avif)/.test(head.slice(4, 12))) return { kind: "heic" };
  if (/\.pdf$/i.test(name)) return { kind: "pdf" };
  if (/\.(jpe?g|png|webp)$/i.test(name)) return { kind: "image", mediaType: "image/jpeg" };
  if (/\.(heic|heif)$/i.test(name)) return { kind: "heic" };
  return undefined;
}

const one = (error: string): ParsedStatement[] => [{ format: "table", lines: [], errors: [error], warnings: [] }];

export const NO_AI_MESSAGE = "文字の読めない PDF・写真の読み取りには AI の設定が必要です。銀行の画面で CSV・Excel を保存したファイルを選んでください";
const BROKEN_PDF = "PDF を読めませんでした (壊れているか、パスワードがかかっています)。銀行の画面で CSV・Excel を保存したファイルか、PDF を保存し直したものを選んでください";

/** pdftotext -tsv (単語と位置)。ないとき・読めないときは例外 */
function pdftotextTsv(pdf: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("pdftotext", ["-tsv", "-q", "-", "-"], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > 40 * 1024 * 1024) child.kill("SIGKILL");
      else out.push(b);
    });
    child.stderr.on("data", () => undefined);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out).toString("utf8"));
      else reject(new Error(`pdftotext ${code ?? "中断"}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(pdf);
  });
}

/** 並べて動かす (同時に limit 個まで。順番は入力のまま) */
async function pool<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function pickReader(opts: { reader?: BankPageReader; noAi?: boolean }): BankPageReader | undefined {
  if (opts.reader) return opts.reader;
  if (opts.noAi) return undefined;
  if (bankReaderHooks.reader) return bankReaderHooks.reader;
  return aiEnabled() ? readBankStatementPage : undefined;
}

function aiFailure(e: unknown): string {
  if (e instanceof AiError) return `AI の読み取りに失敗しました: ${e.message}`;
  return `AI の読み取りに失敗しました (${e instanceof Error ? e.message.slice(0, 120) : "不明"})。もう一度お試しください`;
}

export interface BankDocumentResult {
  parts: ParsedStatement[];
  /** pdf_text = PDF の文字から / ai = AI の読み取り (確かめ済み) */
  via: "pdf_text" | "ai";
  pages: number;
  /** AI が読んだ内容を確かめた (確かめが合わないときは撮り直し・CSV を案内する) */
  checked?: true;
}

/**
 * PDF・写真を読む。読めないとき・確かめが合わないときは errors のある 1 件 (か口座ごとの errors) を返す (例外にしない)。
 * noAi = AI で読まない (文字のある PDF だけ。開発担当の bank-setup)
 */
export async function readBankDocument(name: string, bytes: Buffer, opts: { refDate: string; userId?: string; reader?: BankPageReader; noAi?: boolean }): Promise<BankDocumentResult> {
  const kind = bankDocumentKind(name, bytes);
  if (!kind) return { parts: one("PDF・写真として読めませんでした。銀行の画面で CSV・Excel を保存したファイルを選んでください"), via: "pdf_text", pages: 0 };
  if (kind.kind === "heic") return { parts: one("HEIC の写真は読めません。JPEG・PNG で保存した写真 (スクリーンショットなど) を選んでください"), via: "ai", pages: 0 };

  if (kind.kind === "image") {
    if (bytes.length > IMAGE_MAX_BYTES) return { parts: one(`写真が大きすぎます (${(bytes.length / 1024 / 1024).toFixed(1)} MB。3.7 MB まで)。画質を下げて撮るか、明細を何枚かに分けて撮ってください`), via: "ai", pages: 1 };
    const reader = pickReader(opts);
    if (!reader) return { parts: one(NO_AI_MESSAGE), via: "ai", pages: 1 };
    try {
      const raw = await reader({ page: 1, pageCount: 1, mediaType: kind.mediaType, base64: bytes.toString("base64"), refDate: opts.refDate, ...(opts.userId ? { userId: opts.userId } : {}) });
      return checked(aiBankStatements([cleanAiBankPage(raw, 1)], opts.refDate), 1);
    } catch (e) {
      return { parts: one(aiFailure(e)), via: "ai", pages: 1 };
    }
  }

  // PDF: まず文字を読む
  let tsv: string;
  try {
    tsv = await pdftotextTsv(bytes);
  } catch {
    return { parts: one(BROKEN_PDF), via: "pdf_text", pages: 0 };
  }
  const { pages, words } = parsePdfTsv(tsv);
  if (!pages) return { parts: one(BROKEN_PDF), via: "pdf_text", pages: 0 };
  const text = words.map((w) => w.text).join(" ");
  const readable = words.length >= 10 && !isGarbledText(text);
  const reader = pickReader(opts);
  if (readable) {
    const parts = pdfTextStatements(words, { refDate: opts.refDate });
    if (parts.length) return { parts, via: "pdf_text", pages };
    if (!reader) {
      return { parts: one(`入出金明細の見出し (年月日・摘要・お支払額・ご入金額・残高 など) が見つかりません (先頭: ${text.slice(0, 80)})。銀行の画面で CSV・Excel を保存したファイルを選んでください`), via: "pdf_text", pages };
    }
  }

  // 文字の読めない PDF → ページの画像を AI で読む
  if (!reader) return { parts: one(NO_AI_MESSAGE), via: "ai", pages };
  if (pages > AI_MAX_PAGES) return { parts: one(`ページが多すぎます (${pages} ページ。AI で読むのは ${AI_MAX_PAGES} ページまで)。期間を分けて印刷・保存した PDF を選んでください`), via: "ai", pages };
  const list = Array.from({ length: pages }, (_, i) => i + 1);
  let failed: string | undefined;
  const read = await pool(list, AI_CONCURRENCY, async (page): Promise<AiBankPage | undefined> => {
    if (failed) return undefined;
    let png: Buffer;
    try {
      png = await pdfPageToPng(bytes, page, PAGE_WIDTH);
    } catch {
      failed ??= `PDF の ${page} ページ目を画像にできませんでした。PDF を保存し直してから選んでください`;
      return undefined;
    }
    try {
      const raw = await reader({ page, pageCount: pages, mediaType: "image/png", base64: png.toString("base64"), refDate: opts.refDate, ...(opts.userId ? { userId: opts.userId } : {}) });
      return cleanAiBankPage(raw, page);
    } catch (e) {
      failed ??= `${page} ページ目: ${aiFailure(e)}`;
      return undefined;
    }
  });
  if (failed) return { parts: one(failed), via: "ai", pages };
  return checked(aiBankStatements(read.filter((p): p is AiBankPage => Boolean(p)), opts.refDate), pages);
}

/** AI の読み取りを確かめた結果 (明細の行が 1 つもなければ誤り) */
function checked(parts: ParsedStatement[], pages: number): BankDocumentResult {
  if (!parts.length || !parts.some((p) => p.lines.length || p.errors.length)) return { parts: one("明細の行を読み取れませんでした。明細の表が写っているか確かめてください"), via: "ai", pages, checked: true };
  return { parts, via: "ai", pages, checked: true };
}
