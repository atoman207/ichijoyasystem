import "server-only";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateJson, type AiPart } from "@/lib/ai/provider";
import { PAGE_KINDS, normRotation, parsePageMark, type PageInfo, type PageKind } from "./page-split";

/**
 * スキャンした PDF のページを画像にする・AI にページごとの向き・種類・請求元を聞く (請求書の受信箱。サーバーだけ)
 * ------------------------------------------------------------
 * - renderPdfPages: poppler の pdftoppm で JPEG にする (ページの範囲をまとめて 1 回で。PDF の回転 /Rotate は反映される)
 * - classifyPages: 小さめの画像 (110 dpi・白黒) を 8 ページずつ AI に渡し、ページごとの答えを返す (分け方は page-split.ts の決まり)。
 *   前のまとまりの最後のページも「参考」として見せ、まとまりの境目の続きを見分けられるようにする。2 つずつ並べて聞く
 * 2026-12-13: お客様が 30 枚ほどの請求書を 1 つの PDF にスキャンして取り込めなかった (画面から 9.5 MB まで)。
 * 以前は PDF をまるごと AI に渡して分け方を聞いていたが、大きな PDF は AI に渡せず、
 * 同じ請求元・同じ日付の 3 通を 1 通にまとめる誤りもあったため、ページの画像で聞く形にした
 */

export interface RenderedPage {
  page: number;
  base64: string;
  mediaType: "image/jpeg";
}

/** PDF のページ (first〜last、1 始まり) を JPEG にする。gray = 白黒 (小さく)。失敗したら例外 */
export function renderPdfPages(bytes: Buffer, first: number, last: number, opts: { dpi: number; gray?: boolean; quality?: number }): Promise<RenderedPage[]> {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-pages-"));
    const file = path.join(dir, "in.pdf");
    fs.writeFileSync(file, bytes);
    const args = ["-jpeg", "-jpegopt", `quality=${opts.quality ?? 72}`, "-r", String(opts.dpi), "-f", String(first), "-l", String(last), ...(opts.gray ? ["-gray"] : []), file, path.join(dir, "p")];
    execFile("pdftoppm", args, { timeout: 20_000 + (last - first + 1) * 6_000, maxBuffer: 1024 * 1024 }, (err) => {
      try {
        if (err) return reject(new Error(`ページを画像にできませんでした (${(err as Error).message.slice(0, 120)})`));
        // pdftoppm のファイル名は p-1.jpg・p-01.jpg・p-001.jpg (全ページ数の桁)
        const out = fs
          .readdirSync(dir)
          .map((f) => ({ f, m: /^p-0*(\d+)\.jpg$/.exec(f) }))
          .filter((x) => x.m)
          .map((x) => ({ page: Number(x.m![1]), base64: fs.readFileSync(path.join(dir, x.f)).toString("base64"), mediaType: "image/jpeg" as const }))
          .sort((a, b) => a.page - b.page);
        resolve(out);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

const BATCH = 8;
const PARALLEL = 2;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["pages"],
  properties: {
    pages: {
      type: "array",
      description: "このまとまりのページごとの答え (参考のページは入れない)",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["page", "rotation", "kind", "issuer", "pageMark", "subject", "amount", "startsNewInvoice"],
        properties: {
          page: { type: "integer", description: "PDF のページ番号 (画像の前に書いた番号)" },
          rotation: { type: "integer", enum: [0, 90, 180, 270], description: "文字を正しい向き (上が上) にするために、画像を時計回りに回す角度" },
          kind: { type: "string", enum: [...PAGE_KINDS], description: "first = 請求書の 1 ページ目 (表紙) / continued = 前のページの続き (2 ページ目以降) / attachment = 前の請求書の別紙 (明細書・精算書・修理明細書・納品明細) / cover_letter = 送付状・請求書在中の案内 / blank = 白紙・ほとんど何もないページ / other = そのほか" },
          issuer: { type: "string", description: "請求元 (発行した会社) の名前。宛先の一畳屋は入れない。分からなければ空文字" },
          pageMark: { type: "string", description: "ページ番号の書き込み (例: 2/3, Page 1/4, No.002)。なければ空文字" },
          subject: { type: "string", description: "件名・工事名・現場名 (例: 11月分ガス料金, 清原様邸 脱衣所床張り替え)。なければ空文字" },
          amount: { type: "string", description: "このページに書かれた請求金額 (今回御請求額・御請求金額。数字だけ)。なければ空文字" },
          startsNewInvoice: { type: "boolean", description: "このページから新しい請求書が始まるか (前のページと別の請求書なら true)" },
        },
      },
    },
  },
} as const;

const SYSTEM = [
  "あなたは株式会社一畳屋の経理担当です。仕入先・業者から紙で届いた請求書を何通もまとめてスキャンした PDF の、ページごとの見分けをします。",
  "- 画像の前に「ページ n」と番号を書いています。ページごとに、向き・種類・請求元・ページ番号の書き込み・件名・請求金額・新しい請求書の始まりかを答えてください。",
  "- スキャンの向きがばらばらで、横向き・逆さまのページがあります。rotation は文字を正しい向きにするために時計回りに回す角度です。",
  "- 1 通の請求書が何ページかのこと (表紙 + 明細・続き。ページ番号 1/3・2/3 など) と、別紙 (明細書・精算書・修理明細書) が付くこと (表紙の明細に「別紙明細の通り」、別紙の金額が表紙の内訳に入っている) があります。続き・別紙は startsNewInvoice = false にしてください。",
  "- 同じ請求元・同じ日付でも、件名 (工事名・現場名・〇月分ガス料金など) と請求金額がそれぞれ書かれた別の請求書は、それぞれ startsNewInvoice = true です。",
  "- 送付状 (請求書在中・送付のご案内) は kind = cover_letter、両面スキャンの白紙の裏面は kind = blank にしてください。",
  "- 「参考」と書いたページは前のまとまりの最後のページです。答えには入れず、最初のページがその続きかどうかの判断にだけ使ってください。",
  "- 書かれている内容だけを使い、推測で名前や金額を作らないでください。",
].join("\n");

interface RawPage {
  page: number;
  rotation: number;
  kind: string;
  issuer: string;
  pageMark: string;
  subject: string;
  amount: string;
  startsNewInvoice: boolean;
}

async function classifyBatch(images: RenderedPage[], context: RenderedPage | undefined, total: number, fileName: string): Promise<PageInfo[]> {
  const parts: AiPart[] = [{ type: "text", text: `ファイル: ${fileName} (全 ${total} ページ)。このまとまりはページ ${images[0].page}〜${images[images.length - 1].page} です。` }];
  if (context) parts.push({ type: "text", text: `参考 (ページ ${context.page}。前のまとまりの最後のページ):` }, { type: "image", mediaType: context.mediaType, base64: context.base64 });
  for (const im of images) parts.push({ type: "text", text: `ページ ${im.page}:` }, { type: "image", mediaType: im.mediaType, base64: im.base64 });
  const r = await generateJson<{ pages: RawPage[] }>({ system: SYSTEM, parts, schema: SCHEMA as unknown as Record<string, unknown>, schemaName: "ichijoya_bill_pages", maxTokens: 4000 });
  const want = new Set(images.map((im) => im.page));
  const out: PageInfo[] = [];
  for (const p of r.data.pages ?? []) {
    if (!want.has(p.page) || out.some((x) => x.page === p.page)) continue;
    want.delete(p.page);
    const kind = (PAGE_KINDS as readonly string[]).includes(p.kind) ? (p.kind as PageKind) : "other";
    out.push({ page: p.page, kind, rotation: normRotation(p.rotation), ...(p.issuer?.trim() ? { issuer: p.issuer.trim().slice(0, 60) } : {}), ...(parsePageMark(p.pageMark) ? { mark: parsePageMark(p.pageMark) } : {}), startsNew: p.startsNewInvoice === true });
  }
  if (want.size) throw new Error(`AI の答えにページ ${[...want].join("・")} がありません`);
  return out;
}

/**
 * PDF の全ページ (total) を AI で見分ける。どれかのまとまりが 2 回とも失敗したら error (分け方は人が決める)。
 * 戻り値のページは 1 から total まで
 */
export async function classifyPages(bytes: Buffer, total: number, fileName: string): Promise<{ pages?: PageInfo[]; error?: string }> {
  let images: RenderedPage[];
  try {
    images = await renderPdfPages(bytes, 1, total, { dpi: 110, gray: true, quality: 70 });
  } catch (err) {
    return { error: (err as Error).message };
  }
  if (images.length !== total) return { error: `ページを画像にできませんでした (${images.length} / ${total} ページ)` };
  const batches: { images: RenderedPage[]; context?: RenderedPage }[] = [];
  for (let i = 0; i < total; i += BATCH) batches.push({ images: images.slice(i, i + BATCH), context: i > 0 ? images[i - 1] : undefined });
  const results: PageInfo[][] = new Array(batches.length);
  let error: string | undefined;
  let next = 0;
  const worker = async () => {
    while (!error && next < batches.length) {
      const k = next++;
      const b = batches[k];
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          results[k] = await classifyBatch(b.images, b.context, total, fileName);
          break;
        } catch (err) {
          if (attempt === 1) error = `ページ ${b.images[0].page}〜${b.images[b.images.length - 1].page} を見分けられませんでした (${(err as Error).message.slice(0, 120)})`;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, worker));
  if (error) return { error };
  return { pages: results.flat().sort((a, b) => a.page - b.page) };
}
