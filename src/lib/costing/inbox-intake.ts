import "server-only";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDb, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import type { Database, StoreId } from "@/lib/db/types";
import { putObject, removeObjects } from "@/lib/storage";
import { inspectPdf } from "@/lib/maps/pdf";
import { toDateKey } from "@/lib/format";
import { addInbound } from "@/lib/inbound/feed";
import { hasInboxSource, hasQuoteWords, inboxCandidates, inboxStoreOf, INBOX_VIA_LABEL, pruneInbox, putInboxItem, senderKeyOf, type InboxFile, type InboxItem, type InboxVia } from "./inbox";

/**
 * 届いた見積書の取り込み (メール・LINE・FAX・画面から。src/lib/costing/inbox.ts)
 * (FAX は FAX の画面が知らせるので、通知の一覧にはメール・LINE だけ出す)
 * - ファイル: PDF・JPEG・PNG・WebP、1 ファイル 15 MB・1 件 6 ファイルまで。PDF はスクリプト・埋め込みファイルがないかを確かめる (maps/pdf.ts)
 * - PDF の文字 (pdftotext) と件名・本文から案件の候補を出す (AI は使わない。必要なら画面の「AI で読み取って案件を探す」)
 * - 取り込んだら通知の一覧 (外部から届いたメッセージ) にも出す
 */

export const INBOX_FILE_MAX = 15 * 1024 * 1024;
const MAX_FILES = 6;
const TEXT_MAX = 6000;

const TYPES: Record<string, { ext: string; type: string }> = {
  pdf: { ext: "pdf", type: "application/pdf" },
  jpg: { ext: "jpg", type: "image/jpeg" },
  jpeg: { ext: "jpg", type: "image/jpeg" },
  png: { ext: "png", type: "image/png" },
  webp: { ext: "webp", type: "image/webp" },
};

/** ファイルの中身から種類を確かめる (拡張子だけを信じない) */
export function sniffQuoteFile(name: string, bytes: Buffer): { ext: string; type: string } | null {
  const head = bytes.subarray(0, 16);
  if (head.subarray(0, 5).toString("latin1") === "%PDF-" || bytes.subarray(0, 1024).toString("latin1").includes("%PDF-")) return TYPES.pdf;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return TYPES.jpg;
  if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return TYPES.png;
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return TYPES.webp;
  void name;
  return null;
}

export function pdfToText(buf: Buffer): Promise<string> {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quote-inbox-"));
    const file = path.join(dir, "in.pdf");
    fs.writeFileSync(file, buf);
    execFile("pdftotext", ["-enc", "UTF-8", "-l", "6", file, "-"], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve(err ? "" : String(stdout));
    });
  });
}

export interface IncomingQuote {
  via: InboxVia;
  sourceKey: string;
  receivedAt: string;
  from: string;
  fromDetail?: string;
  supplierId?: string;
  subject?: string;
  body?: string;
  caseHint?: string;
  storeId?: StoreId;
  /** 差出人の印 (m:メールアドレス / f:FAX 番号 / l:LINE のユーザー / g:LINE のグループ) */
  senderKey?: string;
  /** 件名・本文・ファイル名に見積の言葉がないメール: PDF の文字に「見積」「内訳」があるときだけ取り込む */
  needsWords?: boolean;
  files: { name: string; bytes: Buffer }[];
  /** すでにストレージにあるファイル (FAX) */
  stored?: InboxFile[];
  createdBy?: string;
}

/** 取り込む (同じ印のものは取り込まない)。戻り値 = 作った記録の ID と、取り込めなかったファイルの理由 */
export async function intakeQuote(input: IncomingQuote): Promise<{ id?: string; skipped: string[] }> {
  const skipped: string[] = [];
  const db0 = await syncDb();
  if (hasInboxSource(db0, input.sourceKey)) return { skipped: ["取り込み済み"] };
  const id = newId("qin");
  const files: InboxFile[] = [...(input.stored ?? [])];
  const texts: string[] = [];
  for (const f of input.files.slice(0, MAX_FILES)) {
    const t = sniffQuoteFile(f.name, f.bytes);
    if (!t) {
      skipped.push(`${f.name}: PDF・写真 (JPEG・PNG) ではありません`);
      continue;
    }
    if (f.bytes.length > INBOX_FILE_MAX) {
      skipped.push(`${f.name}: ${(f.bytes.length / 1048576).toFixed(1)} MB (15 MB まで)`);
      continue;
    }
    if (t.ext === "pdf") {
      const chk = await inspectPdf(f.bytes, INBOX_FILE_MAX);
      if (!chk.ok) {
        skipped.push(`${f.name}: ${chk.error ?? "PDF を確かめられません"}`);
        continue;
      }
      texts.push(await pdfToText(f.bytes));
    }
    const key = `quote-inbox/${id}/${files.length + 1}.${t.ext}`;
    await putObject(key, f.bytes);
    files.push({ name: (f.name || `file.${t.ext}`).slice(0, 160), key, contentType: t.type, size: f.bytes.length });
  }
  if (!files.length) return { skipped };
  const text = [input.subject ?? "", input.body ?? "", ...texts].join("\n").slice(0, TEXT_MAX);
  if (input.needsWords && !hasQuoteWords(texts.join("\n"))) {
    await removeObjects(files.filter((f) => f.key.startsWith(`quote-inbox/${id}/`)).map((f) => f.key)).catch(() => undefined);
    return { skipped: [...skipped, "見積書ではないようです (PDF に「見積」「内訳」の言葉がありません)"] };
  }
  let created = false;
  try {
    await mutate((db) => {
      if (hasInboxSource(db, input.sourceKey)) return;
      const now = nowIso();
      const senderKey = input.senderKey?.slice(0, 200) || undefined;
      const candidates = inboxCandidates(db, { text, supplierId: input.supplierId, caseHint: input.caseHint, senderKey: senderKeyOf({ supplierId: input.supplierId, senderKey }) }, toDateKey(new Date()));
      const item: InboxItem = {
        id,
        via: input.via,
        sourceKey: input.sourceKey,
        receivedAt: input.receivedAt,
        from: input.from.slice(0, 120) || "差出人不明",
        fromDetail: input.fromDetail?.slice(0, 200),
        supplierId: input.supplierId,
        ...(senderKey ? { senderKey } : {}),
        subject: input.subject?.slice(0, 200),
        body: input.body?.slice(0, 1000),
        files,
        text: text || undefined,
        caseHint: input.caseHint,
        candidates,
        storeId: inboxStoreOf(db, candidates, input.storeId ?? "hq"),
        status: "new",
        createdBy: input.createdBy ?? "system",
      };
      putInboxItem(db, item, item.createdBy, now);
      if (input.via === "mail" || input.via === "line") notifyInbox(db, item);
      const old = pruneInbox(db, now);
      if (old.length) void removeObjects(old).catch(() => undefined);
      created = true;
    });
  } finally {
    if (!created) await removeObjects(files.filter((f) => f.key.startsWith(`quote-inbox/${id}/`)).map((f) => f.key)).catch(() => undefined);
  }
  return created ? { id, skipped } : { skipped: [...skipped, "取り込み済み"] };
}

/** 通知の一覧 (外部から届いたメッセージ) に出す: 「協力業者の見積書が届きました」 */
function notifyInbox(db: Database, item: InboxItem): void {
  addInbound(db, {
    id: `qin_${item.id}`,
    channel: item.via === "line" ? "line" : "email",
    at: item.receivedAt,
    from: item.from,
    fromDetail: item.fromDetail,
    subject: `協力業者の見積書 (${INBOX_VIA_LABEL[item.via]})`,
    text: `${item.files.map((f) => f.name).join("・")}${item.candidates.length ? ` · 案件の候補 ${item.candidates.length} 件` : " · 案件の候補なし"}`,
    storeId: item.storeId,
    href: `/quotes/costing?tab=inbox#${item.id}`,
    ref: "届いた見積書",
  });
}

/** 取り込みを待たずに進める (メール・LINE の受信の処理のあとで)。失敗しても受信の記録は残る */
export function intakeQuoteLater(input: IncomingQuote): void {
  intakeQuote(input).catch((err) => console.warn("[quote-inbox] intake failed:", input.sourceKey, (err as Error).message));
}

/** 画面から読み直す (getDb の最新) */
export function inboxDb(): Database {
  return getDb();
}
