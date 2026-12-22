import "server-only";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PDFDocument, degrees } from "pdf-lib";
import { after } from "next/server";
import { addAudit, getDb, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import type { Attachment, CapturedDocument, Database, StoreId } from "@/lib/db/types";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { inspectPdf } from "@/lib/maps/pdf";
import { addEvidence, evidenceDocs, findEvidence, linkEvidence, updateEvidence, type EvidenceFile, type EvidenceSource } from "@/lib/evidence/evidence";
import { putEvidenceFiles, readEvidenceFile, textFile } from "@/lib/evidence/store";
import { aiEnabled } from "@/lib/ai/provider";
import { withAiContext } from "@/lib/ai/usage";
import { extractDocument, type OcrResult } from "@/lib/ai/ocr";
import { splitPages } from "./split";
import { classifyPages, renderPdfPages } from "./ai-pages";
import { groupPages } from "./page-split";
import { fixBillDate } from "./date-fix";
import { billService, isAeonSpamMail, noticeDocKeys, noticeIssuer, noticeLinks } from "./mail-kind";
import { storeOfAddressee, suggestFor } from "./learn";
import { HABIT_TRUSTED_BY, habitPrompt, readingHabits } from "./reading-habits";
import { SYSTEM_ACTOR, billAutoSettings, checkBillAuto, registerCheckedBill } from "./auto";
import { toDateKey } from "@/lib/format";
import {
  addNotice,
  addNoticeReminder,
  billDocs,
  billFields,
  billMeta,
  guessNoticeSupplier,
  jstDay,
  matchSupplier,
  noticeOfSource,
  sameDocNotice,
  senderKeyOf,
  setNoticeStatus,
  type BillInboxMeta,
  type BillInboxVia,
  type BillNotice,
  type BillSplit,
  type SupplierBy,
} from "./inbox";

/**
 * 請求書の受信箱への取り込みと AI の読み取り (サーバーだけ。src/lib/bills/inbox.ts)
 * ------------------------------------------------------------
 * - 取り込み (intakeBill): メール・FAX・画面から。PDF・JPEG・PNG・WebP、1 ファイル 15 MB まで (画面からは 150 MB・300 ページまで。
 *   まとめてスキャンした 50 通ほどの PDF を 1 回で取り込む。お客様のご要望 2026-12-13)。PDF はスクリプト・埋め込みファイルがないかを確かめる (maps/pdf.ts)。
 *   元のファイルのまま証憑に保存する (evidence。消さない)。1 つの PDF に何通もの請求書があれば、ページの文字 (pdftotext) で請求書ごとに分ける (split.ts)。
 *   分けられないとき (文字のないスキャンなど) は 1 通のまま「分け方の確認が必要」にし、AI の読み取りのときにページごとの向き・種類・請求元を
 *   AI に聞いて (ai-pages.ts) 請求書ごとに分ける (page-split.ts の決まり)。横向き・逆さまのページは正しい向きに回した PDF にする (証憑の元のファイルはそのまま)。
 *   人も直せる (resplitBill)。
 *   同じ元 (メール・FAX) と同じファイル (sha256) は 2 回取り込まない
 * - 読み取り (readBillDoc): AI の書類の読取 (ocr.ts の supplier_invoice) を 3 通ずつ並べて。文字のない PDF (スキャン) はページを 200 dpi の画像にして渡す
 *   (PDF のまま渡すと AI のサービスが小さな画像にして読み、金額・日付の読み違いが多かった。2026-12-12)。和暦の年の読み違いは date-fix.ts で直す。
 *   AI のキーがなければ読み取らずに「読み取れません」とし、
 *   値を作らない (手入力で登録する)。読み取ったら仕入先を照合し (登録番号 → メールアドレス → 前回と同じ差出人 → ドメイン → 会社名)、
 *   店舗を自動で決めた請求書はその仕入先のいつもの店舗にする
 * - Web で受け取る請求書のお知らせ (intakeBillNotice): お知らせ 1 通 = 1 件。本文を証憑 (bill_notice) にし、取得が必要な一覧に出す
 */

export const BILL_FILE_MAX = 15 * 1024 * 1024;
/** 画面から取り込むファイルの上限 (まとめてスキャンした PDF。画面は 8 MB ずつに分けて送る = /api/bills/upload-part) */
export const BILL_UPLOAD_MAX = 150 * 1024 * 1024;
/** 1 つの PDF のページの上限 (50 通 × 数ページ) */
export const BILL_MAX_PAGES = 300;
const MAX_FILES = 10;
const MAX_SPLIT_PAGES = BILL_MAX_PAGES;
/** 読み取りで AI に渡す 1 通のページの上限 (文字のない PDF を画像にして渡すとき) */
const READ_PAGES = 8;
const TEXT_MAX = 3000;

const TYPES: Record<string, { ext: string; type: string; photo: boolean }> = {
  pdf: { ext: "pdf", type: "application/pdf", photo: false },
  jpg: { ext: "jpg", type: "image/jpeg", photo: true },
  png: { ext: "png", type: "image/png", photo: true },
  webp: { ext: "webp", type: "image/webp", photo: true },
};

/** ファイルの中身から種類を確かめる (拡張子だけを信じない) */
export function sniffBill(bytes: Buffer): (typeof TYPES)[string] | null {
  if (bytes.subarray(0, 1024).toString("latin1").includes("%PDF-")) return TYPES.pdf;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return TYPES.jpg;
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return TYPES.png;
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return TYPES.webp;
  return null;
}

const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/** PDF のページごとの文字 (pdftotext。改ページの文字で分ける)。読めなければ空の配列 */
export function pdfPageTexts(bytes: Buffer, pages: number): Promise<string[]> {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bill-inbox-"));
    const file = path.join(dir, "in.pdf");
    fs.writeFileSync(file, bytes);
    execFile("pdftotext", ["-enc", "UTF-8", "-l", String(Math.min(pages, MAX_SPLIT_PAGES)), file, "-"], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => {
      fs.rmSync(dir, { recursive: true, force: true });
      if (err) return resolve([]);
      resolve(String(stdout).split("\f").slice(0, Math.min(pages, MAX_SPLIT_PAGES)));
    });
  });
}

/** PDF をページの範囲ごとの PDF にする。rotations = 元の PDF のページごとに時計回りに足す回転 (横向き・逆さまにスキャンしたページを正しい向きに) */
export async function splitPdf(bytes: Buffer, ranges: [number, number][], rotations?: number[]): Promise<Buffer[]> {
  const src = await PDFDocument.load(bytes, { updateMetadata: false });
  const out: Buffer[] = [];
  for (const [a, b] of ranges) {
    const doc = await PDFDocument.create();
    const idx = Array.from({ length: b - a + 1 }, (_, i) => a - 1 + i);
    const pages = await doc.copyPages(src, idx);
    pages.forEach((p, i) => {
      const add = rotations?.[idx[i]] ?? 0;
      if (add) p.setRotation(degrees((((p.getRotation().angle + add) % 360) + 360) % 360));
      doc.addPage(p);
    });
    out.push(Buffer.from(await doc.save()));
  }
  return out;
}

export interface IncomingBill {
  via: BillInboxVia;
  /** 取り込んだ元の印 (メール = mail_<UIDVALIDITY>_<UID> / FAX = fax_<ID> / 画面 = 省略でファイルごと) */
  sourceKey?: string;
  receivedAt?: string;
  from?: string;
  fromAddress?: string;
  faxNumber?: string;
  subject?: string;
  /** メールの本文 (証憑に本文の文字も保存する) */
  body?: string;
  links?: string[];
  supplierId?: string;
  supplierBy?: SupplierBy;
  /** 送信元の確認 (DMARC) に失敗したメールの理由。差出人のアドレスで仕入先を決めない (src/lib/bills/mail.ts) */
  spoofed?: string;
  /** 人が選んだ店舗 (なければ仕入先のいつもの店舗 → 本部) */
  storeId?: StoreId;
  noticeId?: string;
  files: { name: string; bytes: Buffer }[];
  userId?: string;
}

export interface IntakeResult {
  ids: string[];
  /** 取り込めなかったファイルの理由 */
  skipped: string[];
  /** すでに受信箱にあった請求書 */
  existing: string[];
  evidenceIds: string[];
}

interface PreparedPart {
  file: { name: string; bytes: Buffer; type: (typeof TYPES)[string] };
  meta: Omit<BillInboxMeta, "via" | "sourceKey" | "receivedAt" | "evidenceId" | "attachmentId" | "supplierId" | "supplierBy" | "storeAuto">;
}

const baseName = (n: string) => n.replace(/\.[a-z0-9]{2,5}$/i, "");

/** 1 つのファイルを請求書ごとの部分にする (PDF の文字で分ける) */
async function prepareFile(name: string, bytes: Buffer, skipped: string[], maxBytes: number): Promise<PreparedPart[] | null> {
  const type = sniffBill(bytes);
  if (!type) {
    skipped.push(`${name}: PDF・写真 (JPEG・PNG・WebP) ではないため取り込んでいません`);
    return null;
  }
  if (bytes.length > maxBytes) {
    skipped.push(`${name}: ${(bytes.length / 1048576).toFixed(1)} MB あります (1 ファイル ${Math.round(maxBytes / 1048576)} MB まで)`);
    return null;
  }
  const origSha = sha256(bytes);
  const fileName = name.normalize("NFKC").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(-120) || `請求書.${type.ext}`;
  if (type.ext !== "pdf") return [{ file: { name: fileName, bytes, type }, meta: { origName: fileName, origSha, part: 1, parts: 1, split: "single" } }];
  const ins = await inspectPdf(bytes, maxBytes);
  if (!ins.ok) {
    skipped.push(`${name}: ${ins.error}`);
    return null;
  }
  const total = ins.pages ?? 1;
  if (total > BILL_MAX_PAGES) {
    skipped.push(`${name}: ${total} ページあります (1 つの PDF は ${BILL_MAX_PAGES} ページまで。いくつかの PDF に分けてください)`);
    return null;
  }
  const texts = await pdfPageTexts(bytes, total);
  const plan = total > MAX_SPLIT_PAGES ? { ranges: [[1, total]] as [number, number][], method: "unclear" as const } : splitPages(texts.length === Math.min(total, MAX_SPLIT_PAGES) ? texts : Array.from({ length: total }, () => ""));
  const textOf = ([a, b]: [number, number]) => texts.slice(a - 1, b).join("\n").replace(/[ \t]+/g, " ").trim().slice(0, TEXT_MAX) || undefined;
  if (plan.ranges.length > 1 && !ins.encrypted) {
    try {
      const parts = await splitPdf(bytes, plan.ranges);
      return parts.map((b, i) => ({
        file: { name: `${baseName(fileName)} (${i + 1}-${plan.ranges.length}).pdf`, bytes: b, type },
        meta: { origName: fileName, origSha, part: i + 1, parts: plan.ranges.length, pages: plan.ranges[i], totalPages: total, split: "text", text: textOf(plan.ranges[i]) },
      }));
    } catch (err) {
      console.warn("[bills] split failed:", name, (err as Error).message);
    }
  }
  const split: BillSplit = total <= 1 ? "single" : plan.ranges.length > 1 || plan.method === "unclear" ? "unclear" : "text";
  return [{ file: { name: fileName, bytes, type }, meta: { origName: fileName, origSha, part: 1, parts: 1, pages: [1, total], totalPages: total, split, text: textOf([1, total]) } }];
}

/** 受信箱に入れる (同じ元・同じファイルは入れない)。読み取りは readBillsLater で */
export async function intakeBill(input: IncomingBill): Promise<IntakeResult> {
  const userId = input.userId ?? "system";
  const result: IntakeResult = { ids: [], skipped: [], existing: [], evidenceIds: [] };
  await syncDb();
  const db0 = getDb();
  if (isAeonSpamMail({ fromName: input.from, fromAddress: input.fromAddress, subject: input.subject })) {
    result.skipped.push("請求書ではないメールのため、請求書の受信箱には入れません");
    return result;
  }
  const sourceKey = input.sourceKey;
  if (sourceKey && billDocs(db0).some((d) => billMeta(d)!.sourceKey === sourceKey)) {
    result.existing = billDocs(db0).filter((d) => billMeta(d)!.sourceKey === sourceKey).map((d) => d.id);
    return result;
  }
  const receivedAt = input.receivedAt ?? nowIso();
  const files = input.files.slice(0, MAX_FILES);
  if (input.files.length > MAX_FILES) result.skipped.push(`ファイルは 1 回 ${MAX_FILES} 個までです (${input.files.length - MAX_FILES} 個は取り込んでいません)`);
  const prepared: { name: string; bytes: Buffer; parts: PreparedPart[] }[] = [];
  for (const f of files) {
    const parts = await prepareFile(f.name, f.bytes, result.skipped, input.via === "upload" ? BILL_UPLOAD_MAX : BILL_FILE_MAX);
    if (!parts) continue;
    const sha = parts[0].meta.origSha;
    const known = billDocs(db0).filter((d) => billMeta(d)!.origSha === sha);
    if (known.length) {
      result.existing.push(...known.map((d) => d.id));
      continue;
    }
    if (prepared.some((p) => p.parts[0].meta.origSha === sha)) continue;
    prepared.push({ name: f.name, bytes: f.bytes, parts });
  }
  if (!prepared.length) return result;
  const key = sourceKey ?? `up_${prepared[0].parts[0].meta.origSha.slice(0, 16)}`;
  // 送信元を確かめられなかったメールは差出人で仕入先を決めない・差出人を覚えない (なりすましのアドレスを仕入先に結び付けない)
  const senderKey = input.spoofed ? undefined : senderKeyOf(input.via, { fromAddress: input.fromAddress, faxNumber: input.faxNumber });
  const month = jstDay(receivedAt).slice(0, 7);
  // 証憑 (元のファイルのまま + メールの本文)。同じ元の証憑がすでにあれば、ファイルを保存し直さない
  const evRef = `bill:${key}`;
  const source: EvidenceSource = input.via === "upload" ? "upload" : input.via;
  let evidenceId = evidenceDocs(db0).find((d) => !d.deleted && d.sourceRef === evRef)?.id;
  let evFiles: EvidenceFile[] = [];
  if (!evidenceId) {
    evidenceId = newId("ev");
    const body = input.via === "mail" ? [textFile("メールの本文.txt", [`件名: ${input.subject ?? ""}`, `差出人: ${input.from ?? ""} <${input.fromAddress ?? ""}>`, `受信: ${receivedAt}`, "", input.body ?? "", ...(input.links?.length ? ["", "リンク:", ...input.links] : [])].join("\n"))] : [];
    const put = await putEvidenceFiles(evidenceId, month, [...prepared.map((p) => ({ name: p.parts[0].meta.origName, bytes: p.bytes })), ...body], { maxBytes: input.via === "upload" ? BILL_UPLOAD_MAX : undefined });
    evFiles = put.files;
    result.skipped.push(...put.skipped);
  }
  // 請求書ごとのファイル (添付。仕入請求書に登録すると仕入請求書の添付に移る)
  const stored: { part: PreparedPart; att: Attachment; docId: string }[] = [];
  const now = nowIso();
  try {
    for (const p of prepared) {
      for (const part of p.parts) {
        const attId = newId("att");
        const storageKey = `document/${now.slice(0, 7)}/${attId}.${part.file.type.ext}`;
        await putObject(storageKey, part.file.bytes);
        stored.push({ part, docId: newId("doc"), att: { id: attId, parentType: "document", parentId: "", storeId: "hq", kind: part.file.type.photo ? "photo" : "file", fileName: part.file.name.slice(0, 200), contentType: part.file.type.type, size: part.file.bytes.length, storageKey, uploadedBy: userId, uploadedAt: now } });
      }
    }
    await mutate((db) => {
      const ev = addEvidence(db, { id: evidenceId!, month, kind: "supplier_invoice", title: `仕入先の請求書 ${input.subject ? `「${input.subject.slice(0, 60)}」` : prepared.map((p) => p.parts[0].meta.origName).join("・").slice(0, 80)}`, counterparty: input.from, source, sourceRef: evRef, receivedAt, files: evFiles, ...(input.storeId ? { storeId: input.storeId } : {}), note: input.via === "mail" ? `メール: ${input.fromAddress ?? ""}` : input.via === "fax" ? `FAX: ${input.faxNumber ?? ""}` : undefined }, userId, now);
      result.evidenceIds.push(ev.doc.id);
      for (const s of stored) {
        // ほかの取り込みと重ならないように、書き込む前にもう一度確かめる
        if (db.documents.some((d) => billMeta(d)?.origSha === s.part.meta.origSha && billMeta(d)?.part === s.part.meta.part)) continue;
        const match = matchSupplier(db, { supplierId: input.supplierId, supplierBy: input.supplierBy, text: s.part.meta.text, fromAddress: input.spoofed ? undefined : input.fromAddress, senderKey });
        const learned = match.supplierId ? suggestFor(db, match.supplierId) : undefined;
        const storeId: StoreId = input.storeId ?? learned?.storeId ?? "hq";
        const meta: BillInboxMeta = { via: input.via, sourceKey: key, receivedAt, ...(input.from ? { from: input.from.slice(0, 120) } : {}), ...(input.fromAddress ? { fromAddress: input.fromAddress } : {}), ...(input.subject ? { subject: input.subject.slice(0, 200) } : {}), ...(input.body ? { body: input.body.slice(0, 1000) } : {}), ...s.part.meta, evidenceId: ev.doc.id, attachmentId: s.att.id, ...(match.supplierId ? { supplierId: match.supplierId, supplierBy: match.by } : {}), ...(senderKey ? { senderKey } : {}), ...(input.spoofed ? { spoofed: input.spoofed.slice(0, 200) } : {}), ...(input.noticeId ? { noticeId: input.noticeId } : {}), storeAuto: !input.storeId };
        const doc: CapturedDocument = { id: s.docId, kind: "supplier_invoice", fileName: s.part.file.name.slice(0, 200), uploadedBy: userId, storeId, uploadedAt: now, status: "uploaded", extracted: { _inbox: meta } };
        db.documents.push(doc);
        db.attachments.push({ ...s.att, parentId: doc.id, storeId });
        linkEvidence(db, ev.doc.id, { type: "document", id: doc.id, label: doc.fileName }, userId, now);
        result.ids.push(doc.id);
      }
      if (input.noticeId && result.ids.length) setNoticeStatus(db, input.noticeId, "done", userId, now, { docIds: result.ids });
      if (result.ids.length) {
        const parts = prepared.reduce((a, p) => a + p.parts.length, 0);
        addAudit(db, { userId, action: "create", entity: "document", entityId: result.ids[0], entityLabel: prepared[0].parts[0].meta.origName, summary: `請求書の受信箱に取り込み (${input.via === "mail" ? `メール ${input.from ?? input.fromAddress ?? ""}` : input.via === "fax" ? `FAX ${input.from ?? input.faxNumber ?? ""}` : "画面から追加"} / ${prepared.length} ファイル${parts > prepared.length ? ` → ${parts} 通に分けました` : ""})`, storeId: input.storeId ?? "hq" });
      }
    });
  } catch (err) {
    await removeObjects(stored.map((s) => s.att.storageKey)).catch(() => undefined);
    throw err;
  }
  const unused = stored.filter((s) => !result.ids.includes(s.docId)).map((s) => s.att.storageKey);
  if (unused.length) await removeObjects(unused).catch(() => undefined);
  return result;
}

/* ---------------- 読み取り ---------------- */

const AI_FAIL_NO_KEY = "AI に接続できないため読み取れません。内容を見ながら手入力で登録してください。";

function toExtracted(result: OcrResult): Record<string, unknown> {
  return {
    ...result.extracted,
    _provider: result.provider,
    _model: result.model,
    _warnings: result.warnings,
    _aiWarnings: result.warnings,
    _error: result.error,
    _ms: result.ms,
    _readAt: nowIso(),
    ...(result.provider === "claude" || result.provider === "openai" ? { _ai: result.extracted } : {}),
  };
}

/**
 * ページの範囲で分け直す (分ける前の元のファイルは証憑から読む)。登録済みの請求書のある元は分け直さない。戻り値 = 新しい請求書の ID。
 * rotations = 元の PDF のページごとに時計回りに回す角度 (AI がページを見分けたとき。分けた PDF だけを回し、証憑の元のファイルは変えない)。
 * unclear = 分け方を決め直すために 1 通に戻す (AI にページを見分け直させる。src/lib/bills/reread.ts)
 */
export async function resplitBill(docId: string, ranges: [number, number][], method: "ai" | "manual" | "unclear", userId: string, opts: { rotations?: number[] } = {}): Promise<{ ids?: string[]; error?: string }> {
  await syncDb();
  const db0 = getDb();
  const doc = db0.documents.find((d) => d.id === docId);
  const m = doc ? billMeta(doc) : undefined;
  if (!doc || !m) return { error: "請求書が見つかりません。" };
  const group = billDocs(db0).filter((d) => billMeta(d)!.origSha === m.origSha);
  if (group.some((d) => d.status === "confirmed" || d.linkedId)) return { error: "この PDF の請求書はもう仕入請求書に登録しています。分け直せません。" };
  const total = m.totalPages ?? 1;
  if (ranges.reduce((a, [x, y]) => a + (y - x + 1), 0) !== total) return { error: `全部で ${total} ページです。すべてのページをちょうど 1 回ずつ分けてください。` };
  const ev = m.evidenceId ? findEvidence(db0, m.evidenceId) : undefined;
  const idx = ev ? ev.files.findIndex((f) => f.sha256 === m.origSha) : -1;
  const orig = ev && idx >= 0 ? await readEvidenceFile(ev, idx) : null;
  if (!orig) return { error: "元の PDF が見つかりません。" };
  const rotations = opts.rotations?.some((r) => r % 360 !== 0) ? opts.rotations : undefined;
  let parts: Buffer[];
  try {
    parts = ranges.length === 1 && !rotations ? [orig.bytes] : await splitPdf(orig.bytes, ranges, rotations);
  } catch (err) {
    return { error: `PDF を分けられませんでした (${(err as Error).message.slice(0, 80)})。` };
  }
  const texts = await pdfPageTexts(orig.bytes, total);
  const now = nowIso();
  const fresh: { att: Attachment; docId: string; bytes: Buffer; range: [number, number] }[] = [];
  for (const [i, b] of parts.entries()) {
    const attId = newId("att");
    const storageKey = `document/${now.slice(0, 7)}/${attId}.pdf`;
    await putObject(storageKey, b);
    const name = ranges.length === 1 ? m.origName : `${baseName(m.origName)} (${i + 1}-${ranges.length}).pdf`;
    fresh.push({ bytes: b, range: ranges[i], docId: newId("doc"), att: { id: attId, parentType: "document", parentId: "", storeId: doc.storeId, kind: "file", fileName: name.slice(0, 200), contentType: "application/pdf", size: b.length, storageKey, uploadedBy: userId, uploadedAt: now } });
  }
  const oldIds = group.map((d) => d.id);
  let oldKeys: string[] = [];
  try {
    await mutate((db) => {
      const cur = billDocs(db).filter((d) => billMeta(d)!.origSha === m.origSha);
      if (cur.some((d) => d.status === "confirmed" || d.linkedId)) throw new Error("registered");
      oldKeys = db.attachments.filter((a) => a.parentType === "document" && oldIds.includes(a.parentId)).map((a) => a.storageKey);
      db.attachments = db.attachments.filter((a) => !(a.parentType === "document" && oldIds.includes(a.parentId)));
      const keep = cur[0] ?? doc;
      db.documents = db.documents.filter((d) => !oldIds.includes(d.id));
      const base = billMeta(keep)!;
      // 証憑の、分け直す前の請求書へのひも付けを外す (証憑そのもの・元のファイルは残す)
      const evDoc = base.evidenceId ? findEvidence(db, base.evidenceId) : undefined;
      if (evDoc) evDoc.refs = evDoc.refs.filter((r) => !(r.type === "document" && oldIds.includes(r.id)));
      for (const [i, f] of fresh.entries()) {
        const text = texts.slice(f.range[0] - 1, f.range[1]).join("\n").replace(/[ \t]+/g, " ").trim().slice(0, TEXT_MAX) || undefined;
        const turned = rotations ? rotations.slice(f.range[0] - 1, f.range[1]).filter((r) => r % 360 !== 0).length : 0;
        const meta: BillInboxMeta = { ...base, part: i + 1, parts: fresh.length, pages: f.range, totalPages: total, split: method, text, attachmentId: f.att.id, readAttempts: 0 };
        delete meta.readError;
        delete meta.readAt;
        delete meta.discarded;
        delete meta.habitsApplied;
        if (method === "ai") meta.pagesChecked = true;
        else delete meta.pagesChecked;
        if (turned) meta.rotatedPages = turned;
        else delete meta.rotatedPages;
        if (base.supplierBy !== "manual") {
          delete meta.supplierId;
          delete meta.supplierBy;
          const match = matchSupplier(db, { text, fromAddress: base.spoofed ? undefined : base.fromAddress, senderKey: base.senderKey });
          if (match.supplierId) Object.assign(meta, { supplierId: match.supplierId, supplierBy: match.by });
        }
        db.documents.push({ id: f.docId, kind: "supplier_invoice", fileName: f.att.fileName, uploadedBy: keep.uploadedBy, storeId: keep.storeId, uploadedAt: keep.uploadedAt, status: "uploaded", extracted: { _inbox: meta } });
        db.attachments.push({ ...f.att, parentId: f.docId, storeId: keep.storeId });
        if (base.evidenceId) linkEvidence(db, base.evidenceId, { type: "document", id: f.docId, label: f.att.fileName }, userId, now);
      }
      const turnedAll = rotations ? rotations.filter((r) => r % 360 !== 0).length : 0;
      addAudit(db, { userId, action: "update", entity: "document", entityId: fresh[0].docId, entityLabel: m.origName, summary: method === "unclear" ? `請求書の受信箱の PDF を分け直すため 1 通に戻しました (${total} ページ。AI がページを見分け直します)` : `請求書の受信箱の PDF を${method === "ai" ? " AI で" : ""}分け直しました (${total} ページ → ${fresh.length} 通: ${ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(" / ")}${turnedAll ? `・${turnedAll} ページを正しい向きに回しました` : ""})`, storeId: keep.storeId });
    });
  } catch (err) {
    await removeObjects(fresh.map((f) => f.att.storageKey)).catch(() => undefined);
    if ((err as Error).message === "registered") return { error: "この PDF の請求書はもう仕入請求書に登録しています。分け直せません。" };
    throw err;
  }
  if (oldKeys.length) await removeObjects(oldKeys).catch(() => undefined);
  return { ids: fresh.map((f) => f.docId) };
}

/** 1 通を AI で読み取る (読み取り待ち・確認待ち・読み取れなかった請求書)。戻り値 = 読み取った (分け直したときは新しい) 請求書の ID */
/** 後ろで読む (画面を待たせない) ときの AI を待つ時間の上限。明細の多い 2 ページの請求書が 50 秒では読み終わらなかった (2026-12-19 佐藤株式会社) */
export const BACKGROUND_READ_DEADLINE_MS = 170_000;

export async function readBillDoc(id: string, userId = "system", opts: { deadlineMs?: number } = {}): Promise<{ ids: string[]; error?: string; queued?: boolean }> {
  await syncDb();
  const db0 = getDb();
  const doc = db0.documents.find((d) => d.id === id);
  const m = doc ? billMeta(doc) : undefined;
  if (!doc || !m) return { ids: [], error: "請求書が見つかりません。" };
  if (doc.status === "confirmed" || doc.status === "discarded" || doc.linkedId) return { ids: [], error: "登録済み・破棄した請求書は読み取りません。" };
  const fail = async (message: string) => {
    await mutate((db) => {
      const x = db.documents.find((d) => d.id === id);
      const xm = x ? billMeta(x) : undefined;
      if (!x || !xm || x.status === "confirmed" || x.status === "discarded") return;
      x.status = "failed";
      x.extracted = { ...(x.extracted ?? {}), _inbox: { ...xm, readError: message, readAttempts: (xm.readAttempts ?? 0) + 1, readAt: nowIso() } };
    });
    return { ids: [id], error: message };
  };
  if (!aiEnabled()) return fail(AI_FAIL_NO_KEY);
  const att = db0.attachments.find((a) => a.id === m.attachmentId) ?? db0.attachments.find((a) => a.parentType === "document" && a.parentId === id);
  const bytes = att ? await readObject(att.storageKey) : null;
  if (!att || !bytes) return fail("請求書のファイルが見つかりません。");
  const isPdf = att.contentType === "application/pdf";
  const total = m.totalPages ?? 1;
  // この請求書のファイルが元の PDF まるごとか (ページを見分けて分け直せるのは、まるごとのときだけ)
  const whole = m.parts === 1 && (!m.pages || (m.pages[0] === 1 && m.pages[1] === total));
  // 文字のない PDF (スキャン) で、まだページを見分けていない: AI にページごとの向き・種類・請求元を聞いて請求書ごとに分け、正しい向きに回す
  if (isPdf && whole && !m.pagesChecked && (m.split === "unclear" || !m.text)) {
    const cp = await withAiContext({ kind: "bill_inbox", userId }, () => classifyPages(bytes, total, att.fileName));
    if (cp.pages) {
      const g = groupPages(cp.pages, total);
      const turned = g.rotations.some((r) => r !== 0);
      if (g.ranges.length > 1 || turned) {
        const re = await resplitBill(id, g.ranges, "ai", userId, { rotations: g.rotations });
        if (re.ids?.length === 1) return readBillDoc(re.ids[0], userId, opts);
        if (re.ids?.length) {
          // 何通にも分けたときは 1 通ずつ順に読み取る (画面の「読み取る」から呼んでも待たせない)
          readBillsLater(re.ids, userId);
          return { ids: re.ids, queued: true };
        }
        if (re.error) return fail(re.error);
      } else {
        await mutate((db) => {
          const x = db.documents.find((d) => d.id === id);
          const xm = x ? billMeta(x) : undefined;
          if (x && xm) x.extracted = { ...(x.extracted ?? {}), _inbox: { ...xm, pagesChecked: true, ...(xm.split === "unclear" ? { split: "ai" as const } : {}) } };
        });
      }
    } else if (m.split === "unclear" && total > READ_PAGES) {
      // 何通も入った大きな PDF を 1 通として読んでも意味がない: 人が分け方を決める
      return fail(`ページの分け方を AI で決められませんでした (${cp.error ?? "不明"})。「ページの分け方」で請求書ごとのページを入れてください (例: 1-2, 3, 4-6)。`);
    }
  }
  // 読み取る前に仕入先が確かに分かっていれば (登録番号・送信元・FAX 番号・手で選択)、その仕入先で担当者が直した点を AI に伝える
  const habits = m.supplierId && m.supplierBy && HABIT_TRUSTED_BY.has(m.supplierBy) ? readingHabits(db0, m.supplierId) : [];
  const hint = habitPrompt(habits);
  // 文字のない PDF (スキャン) はページを 200 dpi の画像にして渡す (8 ページまで)。画像にできなければ PDF のまま
  let images: { mediaType: string; base64: string }[] | undefined;
  const pageNotes: string[] = [];
  const myPages = m.pages ? m.pages[1] - m.pages[0] + 1 : total;
  if (isPdf && !m.text) {
    try {
      images = await renderPdfPages(bytes, 1, Math.min(myPages, READ_PAGES), { dpi: 200, quality: 80 });
      if (!images.length) images = undefined;
      else if (myPages > READ_PAGES) pageNotes.push(`${myPages} ページのうち、はじめの ${READ_PAGES} ページを読み取りました。残りのページの内容は請求書を開いて確かめてください。`);
    } catch (err) {
      console.warn("[bills] page images failed:", id, (err as Error).message);
      images = undefined;
    }
  }
  const result = await withAiContext({ kind: "bill_inbox", userId }, () => extractDocument({ kind: "supplier_invoice", fileName: att.fileName, mimeType: att.contentType, base64: bytes.toString("base64"), ...(images ? { images } : {}), products: db0.products, storeId: doc.storeId, ...(hint ? { hint } : {}), ...(opts.deadlineMs ? { deadlineMs: opts.deadlineMs } : {}) }));
  if (result.provider === "mock" || (result.provider === "error" && !result.error)) return fail(AI_FAIL_NO_KEY);
  // 和暦の年の読み違い (令和 8 年を 1996 年・2018 年など) を受け取った日から直す
  if (!result.error) {
    const ref = m.receivedAt || nowIso();
    for (const [k, label, ahead] of [["invoiceDate", "請求日", 31], ["dueDate", "支払期限", 120]] as const) {
      const v = result.extracted[k];
      if (typeof v !== "string" || !v) continue;
      const fx = fixBillDate(v, ref, { label, ahead });
      if (fx.fixed) result.extracted[k] = fx.date;
      if (fx.warning) result.warnings.push(fx.warning);
    }
    result.warnings.push(...pageNotes);
  }
  await mutate((db) => {
    const x = db.documents.find((d) => d.id === id);
    const xm = x ? billMeta(x) : undefined;
    if (!x || !xm || x.status === "confirmed" || x.status === "discarded" || x.linkedId) return;
    const now = nowIso();
    const meta: BillInboxMeta = { ...xm, readAttempts: (xm.readAttempts ?? 0) + 1, readAt: now };
    if (hint) meta.habitsApplied = habits.map((h) => h.kind);
    else delete meta.habitsApplied;
    if (result.error) meta.readError = result.error;
    else delete meta.readError;
    x.extracted = { ...toExtracted(result), _inbox: meta };
    x.confidence = result.confidence;
    x.status = result.error ? "failed" : "extracted";
    if (result.error) return;
    const f = billFields(x);
    if (xm.supplierBy !== "manual") {
      const trusted = xm.supplierBy && xm.supplierBy !== "name" ? xm.supplierId : undefined;
      const match = matchSupplier(db, { supplierId: trusted, supplierBy: xm.supplierBy, registration: f.registration, text: xm.text, fromAddress: xm.spoofed ? undefined : xm.fromAddress, senderKey: xm.senderKey, supplierName: f.supplierName });
      if (match.supplierId) Object.assign(meta, { supplierId: match.supplierId, supplierBy: match.by });
      else {
        delete meta.supplierId;
        delete meta.supplierBy;
      }
    }
    // 店舗を自動で決めた請求書: 請求書の宛名の店舗 (お客様のご要望 2026-12-13「■1」) → 仕入先のいつもの店舗 (明細の店舗名が分かればその店舗)
    if (meta.storeAuto) {
      const byAddressee = storeOfAddressee(db.stores, f.addressee);
      const s = meta.supplierId ? suggestFor(db, meta.supplierId, f.items, f.amount) : undefined;
      const target = (s?.byItems ? undefined : byAddressee) ?? s?.storeId ?? byAddressee;
      if (target && target !== x.storeId) {
        x.storeId = target;
        for (const a of db.attachments) if (a.parentType === "document" && a.parentId === x.id) a.storeId = target;
      }
    }
    // 証憑の取引の年月日・金額・取引先 (1 通だけの証憑で、まだ空の項目だけ)
    const ev = meta.evidenceId ? findEvidence(db, meta.evidenceId) : undefined;
    if (ev && !ev.deleted) {
      const single = ev.refs.filter((r) => r.type === "document").length <= 1;
      const supplierName = meta.supplierId ? db.suppliers.find((s) => s.id === meta.supplierId)?.name : f.supplierName;
      const patch = { ...(single && !ev.date && f.invoiceDate ? { date: f.invoiceDate } : {}), ...(single && ev.amount === undefined && f.amount !== undefined ? { amount: Math.round(f.amount) } : {}), ...(supplierName && ev.counterparty !== supplierName && (!ev.counterparty || ev.counterparty === xm.from) ? { counterparty: supplierName } : {}) };
      if (Object.keys(patch).length) updateEvidence(db, ev.id, patch, "system", "請求書の受信箱で読み取った内容を入れました", now);
    }
    x.extracted._inbox = meta;
    // 問題のない請求書は、そのまま仕入請求書に登録して支払依頼を出す (お客様のご要望 2026-12-17「■1」。src/lib/bills/auto.ts)
    const auto = billAutoSettings(db);
    if (auto.enabled) {
      const check = checkBillAuto(db, x, toDateKey(new Date()));
      if (check.ok) {
        // 支払依頼は 1 通ずつ知らせない (まとめてスキャンした 50 通で 50 回届かないように)。承認の数はヘッダーのアイコンと「まとめて承認」に出る
        registerCheckedBill(db, x, check, SYSTEM_ACTOR, now, { approve: auto.approve, via: "auto" });
      }
    }
  });
  return { ids: [id] };
}

const g = globalThis as typeof globalThis & { __ichijoyaBillQueue?: { ids: { id: string; userId: string }[]; running: number } };
const queue = (g.__ichijoyaBillQueue ??= { ids: [], running: 0 });
if (typeof queue.running !== "number") queue.running = 0;
/** 同時に読み取る数 (50 通をまとめて取り込んだとき、1 通ずつでは 30 分ほどかかる。AI のサービスの上限を考えて 3 つ) */
const READERS = 3;

async function worker(): Promise<void> {
  queue.running++;
  try {
    while (queue.ids.length) {
      const job = queue.ids.shift()!;
      await readBillDoc(job.id, job.userId, { deadlineMs: BACKGROUND_READ_DEADLINE_MS }).catch((err) => console.warn("[bills] read failed:", job.id, (err as Error).message));
    }
  } finally {
    queue.running--;
  }
}

function drain(): Promise<void> {
  const start = Math.min(READERS - queue.running, queue.ids.length);
  return Promise.all(Array.from({ length: Math.max(0, start) }, worker)).then(() => undefined);
}

/**
 * 応答のあとに順に読み取る (同じサーバーの中で 3 通ずつ。メールで何通も届いても AI を一度にたくさん呼ばない)。
 * AI のキーがなければ何もしない (読み取り待ちのまま。画面の「読み取る」で「読み取れません」と手入力の案内)
 */
export function readBillsLater(ids: string[], userId = "system"): void {
  if (!ids.length || !aiEnabled()) return;
  for (const id of ids) if (!queue.ids.some((x) => x.id === id)) queue.ids.push({ id, userId });
  const run = () => drain();
  try {
    after(run);
  } catch {
    void run();
  }
}

export const billQueueLength = () => queue.ids.length + queue.running;

/* ---------------- Web で受け取る請求書のお知らせ ---------------- */

export interface IncomingNotice {
  sourceKey: string;
  receivedAt: string;
  fromAddress?: string;
  fromName?: string;
  subject?: string;
  text: string;
  links: string[];
  supplierId?: string;
  /** 送信元の確認 (DMARC) に失敗したメールの理由 (差出人で仕入先を決めない・リンクを開けない) */
  spoofed?: string;
}

/**
 * お知らせを記録する (同じメールは 1 件)。本文を証憑 (bill_notice) に保存する。
 * 同じ帳票の再送のお知らせ (「まだダウンロードされていません」) は前のお知らせに足すだけ (取得が必要な一覧に重ねない)
 */
export async function intakeBillNotice(input: IncomingNotice): Promise<{ id?: string; created: boolean; reminderOf?: string }> {
  await syncDb();
  if (isAeonSpamMail(input)) return { created: false };
  const db0 = getDb();
  const same = noticeOfSource(db0, input.sourceKey);
  if (same) return { id: same.id, created: false };
  const docKeys = noticeDocKeys(input.text);
  const fromAddress = input.spoofed ? undefined : input.fromAddress;
  const reminderTo = (db: Database) => (input.spoofed ? undefined : sameDocNotice(db, { docKeys, supplierId: input.supplierId, fromAddress }));
  const prior = reminderTo(db0);
  if (prior) {
    await mutate((db) => {
      const n = reminderTo(db);
      if (n) addNoticeReminder(db, n, { sourceKey: input.sourceKey, receivedAt: input.receivedAt }, "system", nowIso());
    });
    return { id: prior.id, created: false, reminderOf: prior.id };
  }
  const month = jstDay(input.receivedAt).slice(0, 7);
  const service = billService({ fromAddress: input.fromAddress, fromName: input.fromName, subject: input.subject, text: input.text });
  const links = noticeLinks(input.text, input.links);
  const issuer = noticeIssuer(input.subject, input.text);
  const senderKey = input.spoofed ? undefined : senderKeyOf("mail", { fromAddress: input.fromAddress });
  const evId = newId("ev");
  const evRef = `bill_notice:${input.sourceKey}`;
  const known = evidenceDocs(db0).find((d) => !d.deleted && d.sourceRef === evRef);
  const put = known ? { files: [] } : await putEvidenceFiles(evId, month, [textFile("請求書の発行のお知らせ.txt", [`件名: ${input.subject ?? ""}`, `差出人: ${input.fromName ?? ""} <${input.fromAddress ?? ""}>`, `受信: ${input.receivedAt}`, "", input.text, ...(links.length ? ["", "リンク:", ...links] : [])].join("\n"))]);
  const id = newId("bn");
  let created = false;
  await mutate((db) => {
    if (noticeOfSource(db, input.sourceKey)) return;
    const guess = guessNoticeSupplier(db, { supplierId: input.spoofed ? undefined : input.supplierId, fromAddress: input.spoofed ? undefined : input.fromAddress, senderKey, issuer, serviceVia: service?.via, text: `${input.subject ?? ""}\n${input.text}` });
    const storeId: StoreId = (guess.supplierId ? suggestFor(db, guess.supplierId)?.storeId : undefined) ?? "hq";
    const now = nowIso();
    const supplierName = guess.supplierId ? db.suppliers.find((s) => s.id === guess.supplierId)?.name : issuer;
    const ev = addEvidence(db, { id: known?.id ?? evId, month, kind: "bill_notice", title: `請求書の発行のお知らせ${input.subject ? ` 「${input.subject.slice(0, 80)}」` : ""}`, counterparty: supplierName ?? service?.name ?? input.fromName, source: "mail", sourceRef: evRef, receivedAt: input.receivedAt, files: put.files, storeId, note: service ? `${service.name} のお知らせ` : undefined }, "system", now);
    const n: BillNotice = { id, month, sourceKey: input.sourceKey, receivedAt: input.receivedAt, ...(service ? { service: service.name } : {}), ...(input.fromName ? { fromName: input.fromName.slice(0, 120) } : {}), ...(input.fromAddress ? { fromAddress: input.fromAddress } : {}), ...(input.subject ? { subject: input.subject.slice(0, 200) } : {}), text: input.text.slice(0, 1500), links, ...(docKeys.length ? { docKeys } : {}), ...(guess.supplierId ? { supplierId: guess.supplierId, supplierBy: guess.by } : {}), ...(!guess.supplierId && (guess.guess ?? issuer) ? { supplierGuess: (guess.guess ?? issuer)!.slice(0, 60) } : {}), ...(input.spoofed ? { spoofed: input.spoofed.slice(0, 200) } : {}), storeId, evidenceId: ev.doc.id, status: "open" };
    created = addNotice(db, n, "system", now).created;
    if (created) {
      linkEvidence(db, ev.doc.id, { type: "bill_notice", id, label: input.subject?.slice(0, 60) }, "system", now);
      addAudit(db, { userId: "system", action: "create", entity: "document", entityId: id, entityLabel: input.subject?.slice(0, 60) ?? "請求書の発行のお知らせ", summary: `Web で受け取る請求書のお知らせを記録 (${service?.name ?? input.fromName ?? input.fromAddress ?? ""}${supplierName ? ` / ${supplierName}` : ""})`, storeId });
    }
  });
  return { id, created };
}

/** 画面の一覧: 読み取り待ちのうち、AI の読み取りを始めていないもの (読み取りの再開) */
export function waitingBills(db: Pick<Database, "documents">, ids?: string[]): string[] {
  return billDocs(db)
    .filter((d) => d.status === "uploaded" && (!ids || ids.includes(d.id)))
    .map((d) => d.id);
}
