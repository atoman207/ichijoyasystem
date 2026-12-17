import "server-only";
import { PDFDocument } from "pdf-lib";
import type { Database, FaxMessage, StoreId, User } from "@/lib/db/types";
import { addAudit, getDb, mutate, newId, nextNumber, nowIso, syncDb } from "@/lib/db/store";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { toDateKey } from "@/lib/format";
import { canAccessStore, canSendFax } from "@/lib/auth/permissions";
import { recordOutputs, renderTarget, type PrintTarget } from "@/lib/doc-print";
import type { OutputInput } from "@/lib/doc-outputs";
import { faxConnection, faxLocalDigits } from "./adapter";
import { fmtFax, isValidFax, normFax } from "./numbers";
import { FaxError, faxEvent, sniffType } from "./inbound";
import { lineOfStore, ownFaxNumbers } from "./lines";
import { submitFax } from "./outbound";
import { pdfCompany } from "@/lib/pdf/data";
import { documentSettings } from "@/lib/doc-settings";
import { renderFaxCoverPdf } from "@/lib/pdf/fax-cover";
import { markSent } from "@/lib/invoice-send";

/**
 * 発注書以外の FAX の送信 (お客様のご要望 2026-12-08「■9」: お客様への見積書・急ぎの請求書・協力業者への発注・
 * 栄工業団地の会合の出欠のご回答など、頻度は少ないが発注書以外も FAX で送る)
 * ------------------------------------------------------------
 * 1. 画面で選んだ PDF・写真は 1 つずつ先に預ける (/api/fax/upload → fax/staging/<社員>/<ID>。写真は画面で縮小してから)
 * 2. 送るときに、預けたファイル (選んだ順) とシステムの帳票 (見積書・請求書・納品書・領収書。doc-print.ts の renderTarget =
 *    画面の PDF と同じ内容・同じ権限・出力の記録) を 1 つの PDF にまとめる。写真は A4 に収める (FAX の用紙)
 * 3. 送信の記録 (FaxMessage。発注書なし) を作り、FAX サービスへ依頼する (送信・再送・状態は発注書の FAX と同じ outbound.ts)。
 *    FAX サービスが未接続のときは「FAX 機で送った記録」(provider = manual) だけ残し、まとめた PDF を印刷して FAX 機で送る
 * 二重送信は画面の 1 回の操作ごとのキー (idempotencyKey) で防ぐ。自社 (店舗) の番号には送らない
 */

export const MAX_FAX_PAGES = 30;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
/** 預けたファイルの上限 (nginx の 10 MB に収める) */
export const MAX_STAGE_BYTES = Math.floor(9.5 * 1024 * 1024);

/** A4 (ポイント) と余白 */
const A4_W = 595.28;
const A4_H = 841.89;
const MARGIN = 24;

const STAGE_ID = /^fxs_[A-Za-z0-9_-]{4,60}$/;
const stageKey = (userId: string, id: string) => `fax/staging/${userId.replace(/[^A-Za-z0-9_-]/g, "")}/${id}`;

export interface StagedFile {
  id: string;
  name: string;
  pages: number;
  contentType: string;
}

/** 送る PDF・写真を預ける (中身で種類を確かめ、PDF は読めるか・ページ数を確かめる) */
export async function stageFaxFile(user: User, bytes: Buffer, name: string): Promise<StagedFile> {
  if (!canSendFax(user)) throw new FaxError("FAX を送る権限がありません。");
  if (!bytes.length) throw new FaxError("ファイルが空です。");
  if (bytes.length > MAX_STAGE_BYTES) throw new FaxError(`ファイルが大きすぎます (1 ファイル ${Math.floor(MAX_STAGE_BYTES / 1048576 * 10) / 10} MB まで)。`);
  const contentType = sniffType(bytes);
  if (!contentType) throw new FaxError("PDF・JPEG・PNG のファイルを選んでください。");
  let pages = 1;
  if (contentType === "application/pdf") pages = (await loadPdf(bytes, name)).getPageCount();
  if (pages > MAX_FAX_PAGES) throw new FaxError(`「${name}」は ${pages} ページあります。FAX は 1 回 ${MAX_FAX_PAGES} ページまでです。`);
  const id = newId("fxs");
  await putObject(stageKey(user.id, id), bytes);
  return { id, name: name.slice(0, 120) || "資料", pages, contentType };
}

async function loadPdf(bytes: Uint8Array, name: string): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    const m = (err as Error).message ?? "";
    throw new FaxError(/encrypt/i.test(m) ? `「${name}」はパスワードで保護された PDF のため送れません。保護を外した PDF を選んでください。` : `「${name}」を PDF として読めません。ファイルを確かめてください。`);
  }
}

export interface FaxPart {
  name: string;
  bytes: Uint8Array;
  contentType: string;
  /** 送付状の「送付内容」に書く名前 (帳票は番号・金額つき) */
  label?: string;
}

/** PDF・写真を 1 つの PDF にまとめる (PDF のページはそのまま、写真は A4 の縦・横に収めて中央に) */
export async function composeFaxPdf(parts: FaxPart[]): Promise<{ bytes: Uint8Array; pages: number }> {
  if (!parts.length) throw new FaxError("送る資料を選んでください。");
  const out = await PDFDocument.create({ updateMetadata: false });
  for (const p of parts) {
    if (p.contentType === "application/pdf") {
      const src = await loadPdf(p.bytes, p.name);
      const copied = await out.copyPages(src, src.getPageIndices());
      for (const page of copied) out.addPage(page);
    } else if (p.contentType === "image/jpeg" || p.contentType === "image/png") {
      const img = p.contentType === "image/png" ? await out.embedPng(p.bytes) : await out.embedJpg(p.bytes);
      const landscape = img.width > img.height;
      const [w, h] = landscape ? [A4_H, A4_W] : [A4_W, A4_H];
      const scale = Math.min((w - MARGIN * 2) / img.width, (h - MARGIN * 2) / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      const page = out.addPage([w, h]);
      page.drawImage(img, { x: (w - dw) / 2, y: (h - dh) / 2, width: dw, height: dh });
    } else {
      throw new FaxError(`「${p.name}」は送れない種類のファイルです (PDF・JPEG・PNG)。`);
    }
    if (out.getPageCount() > MAX_FAX_PAGES) throw new FaxError(`まとめると ${MAX_FAX_PAGES} ページを超えます。FAX は 1 回 ${MAX_FAX_PAGES} ページまでです (分けて送ってください)。`);
  }
  const bytes = await out.save({ useObjectStreams: false });
  if (bytes.length > MAX_TOTAL_BYTES) throw new FaxError("まとめた PDF が大きすぎます (20 MB まで)。写真の枚数を減らすか、分けて送ってください。");
  return { bytes, pages: out.getPageCount() };
}

/** 預けたファイルとシステムの帳票を読む (権限を確かめる)。帳票の出力の記録はまだ書かない */
export async function collectFaxParts(db: Database, user: User, staged: { id: string; name: string }[], docs: PrintTarget[]): Promise<{ parts: FaxPart[]; outputs: OutputInput[]; stagedKeys: string[] }> {
  const parts: FaxPart[] = [];
  const outputs: OutputInput[] = [];
  const stagedKeys: string[] = [];
  for (const t of docs) {
    const r = await renderTarget(db, user, t, "fax");
    if (!r.ok) throw new FaxError(r.error);
    parts.push({ name: r.fileName, bytes: r.bytes, contentType: "application/pdf", label: faxDocLabel(db, t) });
    outputs.push(r.input);
  }
  for (const s of staged) {
    if (!STAGE_ID.test(s.id)) throw new FaxError("選んだファイルを読み直してください (もう一度選んでください)。");
    const key = stageKey(user.id, s.id);
    const bytes = await readObject(key);
    if (!bytes) throw new FaxError(`「${s.name}」が見つかりません。もう一度選んでください。`);
    const contentType = sniffType(Buffer.from(bytes));
    if (!contentType) throw new FaxError(`「${s.name}」は送れない種類のファイルです (PDF・JPEG・PNG)。`);
    parts.push({ name: s.name, bytes, contentType });
    stagedKeys.push(key);
  }
  return { parts, outputs, stagedKeys };
}

export interface GeneralFaxInput {
  /** 送信先の FAX 番号 */
  to: string;
  /** 宛先の名前 */
  toName: string;
  /** 件名・メモ */
  subject: string;
  /** 送信元の店舗 */
  storeId: StoreId;
  supplierId?: string;
  customerId?: string;
  orderIds: string[];
  staged: { id: string; name: string }[];
  docs: PrintTarget[];
  /** 画面の 1 回の操作ごとのキー */
  key: string;
  /** send = FAX サービスで送る / manual = FAX 機で送った記録だけ残す */
  mode: "send" | "manual";
  /** FAX 送付状 (頭紙) を 1 枚目に付ける (お客様のご要望 2026-12-13「■3」) */
  cover?: FaxCoverInput;
}

export interface FaxCoverInput {
  subject: string;
  body: string;
}

function checkInput(db: Database, user: User, input: GeneralFaxInput): { to: string; existing?: FaxMessage } {
  if (!canSendFax(user)) throw new FaxError("FAX を送る権限がありません。");
  const existing = input.key ? db.faxMessages.find((f) => f.idempotencyKey === input.key) : undefined;
  if (existing) return { to: existing.remoteNumber, existing };
  const to = normFax(input.to);
  if (!isValidFax(to)) throw new FaxError("送信先の FAX 番号を確認してください (0 から始まる 10〜11 桁)。");
  if (ownFaxNumbers(db, faxLocalDigits()).has(to)) throw new FaxError("自社 (店舗) の FAX 番号には送信できません。");
  if (!db.stores.some((s) => s.id === input.storeId) || !canAccessStore(user, input.storeId)) throw new FaxError("送信元の店舗を選び直してください。");
  if (input.supplierId && !db.suppliers.some((s) => s.id === input.supplierId)) throw new FaxError("仕入先・協力業者を選び直してください。");
  if (input.customerId && !db.customers.some((c) => c.id === input.customerId)) throw new FaxError("お客様を選び直してください。");
  if (!input.staged.length && !input.docs.length) throw new FaxError("送る資料 (PDF・写真・帳票) を選んでください。");
  return { to };
}

/** 発注書以外の FAX を送る (または FAX 機で送った記録を残す)。戻り値は送信の記録 (同じ操作キーの 2 回目は最初の記録) */
export async function sendGeneralFax(user: User, input: GeneralFaxInput): Promise<FaxMessage> {
  const conn = faxConnection();
  if (input.mode === "send" && conn.mode !== "mock" && conn.mode !== "live") {
    throw new FaxError(conn.mode === "off" ? "FAX サービスが未接続のため、このシステムからは送信できません。「FAX 機で送る」を選び、まとめた PDF を印刷して FAX 機で送ってください。" : conn.detail);
  }
  await syncDb();
  const pre = checkInput(getDb(), user, input);
  if (pre.existing) return pre.existing;
  const collected = await collectFaxParts(getDb(), user, input.staged, input.docs);
  const { outputs, stagedKeys } = collected;
  const parts = input.cover ? await withCover(getDb(), user, { ...input, docs: input.docs }, pre.to, collected.parts) : collected.parts;
  const { bytes, pages } = await composeFaxPdf(parts);
  const id = newId("fax");
  const day = toDateKey(new Date());
  const fileKey = `fax/out/${day.slice(0, 4)}/${day.slice(5, 7)}/${id}.pdf`;
  await putObject(fileKey, Buffer.from(bytes));
  const subject = input.subject.trim().slice(0, 100);
  const toName = input.toName.trim().slice(0, 100);
  const manual = input.mode === "manual";
  let fax: FaxMessage;
  try {
    fax = await mutate((db) => {
      const c = checkInput(db, user, input);
      if (c.existing) return c.existing;
      const supplier = input.supplierId ? db.suppliers.find((s) => s.id === input.supplierId) : undefined;
      const customer = input.customerId ? db.customers.find((x) => x.id === input.customerId) : undefined;
      const now = nowIso();
      const name = toName || supplier?.name || customer?.name || undefined;
      const docNames = parts.map((p) => p.name).join("・").slice(0, 200);
      const f: FaxMessage = {
        id,
        number: nextNumber(db, "FX", db.faxMessages, day),
        direction: "outbound",
        status: manual ? "manual" : "queued",
        remoteNumber: c.to,
        remoteName: name,
        localNumber: lineOfStore(db, input.storeId) || faxLocalDigits() || undefined,
        at: now,
        ...(manual ? { completedAt: now } : {}),
        pages,
        fileKey,
        fileName: `FAX_${(subject || name || "送信").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40)}_${day}.pdf`,
        size: bytes.length,
        contentType: "application/pdf",
        provider: manual ? "manual" : conn.mode === "mock" || conn.mode === "live" ? conn.adapter.name : "manual",
        idempotencyKey: input.key || undefined,
        supplierId: supplier?.id,
        customerId: customer?.id,
        orderIds: [...new Set(input.orderIds)].filter((oid) => db.orders.some((o) => o.id === oid)),
        storeId: input.storeId,
        subject: subject || undefined,
        assignedUserId: user.id,
        userId: user.id,
        attempts: 0,
        events: [
          manual
            ? faxEvent("manual", `${user.name} さんが FAX 機で送信することを記録しました (${fmtFax(c.to)}・${pages} 枚: ${docNames})`, { status: "manual", userId: user.id })
            : faxEvent("queued", `送信を受け付けました (${fmtFax(c.to)}・${pages} 枚: ${docNames})`, { status: "queued", userId: user.id }),
        ],
        createdAt: now,
        updatedAt: now,
      };
      db.faxMessages.push(f);
      addAudit(db, { userId: user.id, action: "send", entity: "fax", entityId: f.id, entityLabel: f.number, summary: `FAX を${manual ? "FAX 機で送信 (記録)" : "送信"} (${name ?? ""} ${fmtFax(c.to)}${subject ? `・${subject}` : ""}・${pages} 枚${input.cover ? "・送付状つき" : ""})`, storeId: f.storeId });
      // 帳票を送ったことを、案件のやりとり・見積の「送付済」・請求書の送付の状況に残す (お客様のご要望 2026-12-13「■2」「■3」)
      noteDocsSentByFax(db, user, input.docs, f, manual, now);
      return f;
    });
  } catch (err) {
    await removeObjects([fileKey]).catch(() => undefined);
    throw err;
  }
  if (fax.id !== id) {
    await removeObjects([fileKey]).catch(() => undefined);
    return fax;
  }
  await removeObjects(stagedKeys).catch(() => undefined);
  await recordOutputs(user, outputs);
  if (manual) return fax;
  return (await submitFax(fax.id, user.id)) ?? fax;
}

/** 送る前の確かめ: まとめた PDF を作る (保存しない・出力の記録も残さない) */
export async function previewGeneralFax(user: User, staged: { id: string; name: string }[], docs: PrintTarget[], cover?: { input: FaxCoverInput; to: string; toName: string; storeId: StoreId }): Promise<Uint8Array> {
  if (!canSendFax(user)) throw new FaxError("FAX を送る権限がありません。");
  await syncDb();
  const { parts } = await collectFaxParts(getDb(), user, staged, docs);
  const all = cover ? await withCover(getDb(), user, { cover: cover.input, toName: cover.toName, storeId: cover.storeId, docs }, normFax(cover.to), parts) : parts;
  return (await composeFaxPdf(all)).bytes;
}

/** 帳票の送付状の「送付内容」の名前 (番号・金額つき) */
export function faxDocLabel(db: Database, t: PrintTarget): string {
  const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
  if (t.kind === "quote") {
    const q = db.quotes.find((x) => x.id === t.id);
    return q ? `御見積書 ${q.number} (お見積金額 ${yen(q.total)} 税込)` : "御見積書";
  }
  if (t.kind === "invoice") {
    const inv = db.invoices.find((x) => x.id === t.id);
    return inv ? `ご請求書 ${inv.number} (ご請求金額 ${yen(inv.total)} 税込)` : "ご請求書";
  }
  if (t.kind === "delivery") {
    const o = db.orders.find((x) => x.id === t.id);
    return o ? `納品書 ${o.number}` : "納品書";
  }
  const r = (db.receipts ?? []).find((x) => x.id === t.id);
  return r ? `領収書 ${r.number} (${yen(r.amount)})` : "領収書";
}

/** PDF・写真のページ数 (写真は 1 枚) */
async function partPages(p: FaxPart): Promise<number> {
  if (p.contentType !== "application/pdf") return 1;
  return (await loadPdf(p.bytes, p.name)).getPageCount();
}

/** 送付状 (頭紙) を先頭に付ける。送信元 = 送信元の店舗 (帳票の会社の情報・店舗の FAX 番号)、担当 = 送る社員 */
async function withCover(db: Database, user: User, input: Pick<GeneralFaxInput, "cover" | "toName" | "storeId"> & { docs?: PrintTarget[] }, to: string, parts: FaxPart[]): Promise<FaxPart[]> {
  if (!input.cover) return parts;
  const pages = await Promise.all(parts.map(partPages));
  // 送信元 = 設定 → 帳票 の「FAX 送付状の送信元」(お客様のご要望 2026-12-17「■4」: 会社名「一畳屋」・住所は合志店・FAX 番号は全店共通。どの店舗から送っても同じ)
  const set = documentSettings(db);
  const company = pdfCompany(db, input.storeId);
  const home = db.stores.find((s) => s.id === set.faxCoverStoreId);
  const homeFax = home ? lineOfStore(db, home.id) : undefined;
  // 施工担当店舗 = 送る帳票の案件の店舗 (帳票がなければ送信元に選んだ店舗)。本部は載せない
  const caseStoreId = (input.docs ?? []).map((t) => docStoreOf(db, t)).find(Boolean) ?? input.storeId;
  const caseStore = db.stores.find((s) => s.id === caseStoreId);
  const bytes = await renderFaxCoverPdf({
    date: toDateKey(new Date()),
    toName: input.toName.trim() || "ご担当者 様",
    toFax: fmtFax(to),
    fromCompany: set.faxCoverCompany || "一畳屋",
    caseStore: caseStore && caseStore.kind !== "hq" ? caseStore.name : undefined,
    fromPostal: home?.postalCode || company.postalCode,
    fromAddress: home?.address || company.address,
    fromTel: set.faxCoverTel || home?.phone || company.tel,
    fromFax: set.faxCoverFax || (homeFax ? fmtFax(homeFax) : company.fax),
    staffName: user.name,
    subject: input.cover.subject.trim().slice(0, 60),
    body: input.cover.body.trim().slice(0, 1200),
    items: parts.map((p, i) => ({ label: (p.label ?? p.name.replace(/\.pdf$/i, "").replace(/_/g, " ")).slice(0, 80), pages: pages[i] })),
    totalPages: 1 + pages.reduce((a, b) => a + b, 0),
  });
  return [{ name: "FAX送付状.pdf", bytes, contentType: "application/pdf", label: "FAX送付状" }, ...parts];
}

/** 帳票の案件の店舗 (見積・請求書・受注 = 納品書・領収書) */
function docStoreOf(db: Database, t: PrintTarget): StoreId | undefined {
  if (t.kind === "quote") return db.quotes.find((x) => x.id === t.id)?.storeId;
  if (t.kind === "invoice") return db.invoices.find((x) => x.id === t.id)?.storeId;
  if (t.kind === "delivery") return db.orders.find((x) => x.id === t.id)?.storeId;
  const r = (db.receipts ?? []).find((x) => x.id === t.id);
  return r ? (db.invoices.find((x) => x.id === r.invoiceId)?.storeId ?? r.storeId) : undefined;
}

/**
 * FAX で送った帳票を記録する (mutate の中): お客様のやりとり履歴 (案件の「やりとり」に出る)・見積は「送付済」・請求書は送付の状況。
 * FAX 機で送る記録 (manual) も、印刷して FAX 機で送るので同じに扱う
 */
function noteDocsSentByFax(db: Database, user: User, docs: PrintTarget[], f: FaxMessage, manual: boolean, now: string): void {
  const how = manual ? "FAX 機で送信 (記録)" : `FAX で送信 (${f.number})`;
  const to = `${f.remoteName ? `${f.remoteName} ` : ""}${fmtFax(f.remoteNumber)}`;
  for (const t of docs) {
    const label = faxDocLabel(db, t);
    let customerId: string | undefined;
    let storeId: StoreId | undefined;
    let relatedType: "quote" | "invoice" | "order" | undefined;
    let relatedId: string | undefined;
    if (t.kind === "quote") {
      const q = db.quotes.find((x) => x.id === t.id);
      if (!q) continue;
      ({ customerId, storeId } = q);
      relatedType = "quote";
      relatedId = q.id;
      if (q.status === "approved") q.status = "sent";
      q.issuedAt = q.issuedAt ?? toDateKey(new Date());
      q.sentVia = "fax";
      q.updatedAt = now;
      const inq = db.inquiries.find((i) => i.id === q.inquiryId);
      if (inq && inq.status !== "won" && inq.status !== "closed" && inq.status !== "lost") inq.status = "quoted";
    } else if (t.kind === "invoice") {
      const inv = db.invoices.find((x) => x.id === t.id);
      if (!inv) continue;
      ({ customerId, storeId } = inv);
      relatedType = "invoice";
      relatedId = inv.id;
      if (inv.status !== "void") markSent(inv, "fax", user.id, now);
    } else if (t.kind === "delivery") {
      const o = db.orders.find((x) => x.id === t.id);
      if (!o) continue;
      ({ customerId, storeId } = o);
      relatedType = "order";
      relatedId = o.id;
    } else {
      const r = (db.receipts ?? []).find((x) => x.id === t.id);
      if (!r) continue;
      ({ customerId, storeId } = r);
      relatedType = "invoice";
      relatedId = r.invoiceId;
    }
    if (!customerId && !f.customerId) continue;
    db.commLogs.push({
      id: newId("cl"),
      customerId: customerId || f.customerId,
      storeId,
      channel: "fax",
      direction: "outbound",
      subject: `${label.split(" (")[0]} FAX 送付`,
      body: `${label} を${how}しました (宛先: ${to}・${f.pages ?? 0} 枚)。`,
      at: now,
      userId: user.id,
      relatedType,
      relatedId,
    });
  }
}

/** 帳票の指定 (q:<見積>・i:<請求書>・d:<受注 = 納品書>・r:<領収書>) を読む */
export function parseDocTargets(text: string): PrintTarget[] {
  const out: PrintTarget[] = [];
  for (const raw of text.split(",")) {
    const m = raw.trim().match(/^([qidr]):([A-Za-z0-9_-]{1,80})$/);
    if (!m) continue;
    const kind = m[1] === "q" ? "quote" : m[1] === "i" ? "invoice" : m[1] === "d" ? "delivery" : "receipt";
    if (!out.some((t) => t.kind === kind && t.id === m[2])) out.push({ kind, id: m[2] });
  }
  return out.slice(0, 10);
}

/** 預けたファイルの指定 (id|名前 を改行区切り) を読む */
export function parseStaged(text: string): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = [];
  for (const line of text.split("\n")) {
    const [id, ...rest] = line.split("|");
    if (id && STAGE_ID.test(id.trim()) && !out.some((x) => x.id === id.trim())) out.push({ id: id.trim(), name: rest.join("|").trim().slice(0, 120) || "資料" });
  }
  return out.slice(0, 20);
}
