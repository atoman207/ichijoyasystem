import "server-only";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { Attachment, Database, User } from "@/lib/db/types";
import { canUseCosting } from "@/lib/auth/permissions";
import { buildCaseMap } from "@/lib/case-group";
import { resolveParent, type ParentInfo } from "@/lib/attachments";
import { putObject } from "@/lib/storage";
import { inspectPdf, sha256 } from "@/lib/maps/pdf";
import { sheetOf, type CostingSheet } from "@/lib/costing/store";
import { DOC_KIND_LABEL, findMaker, guessKind, hostOf, makerOfUrl, type DocKind } from "./partno";
import { sniffDoc } from "./fetch";
import { makerDocsOf, makerTerms, putMakerDocs, type MakerDoc } from "./store";
import { docsView, type MakerDocView } from "./view";

/**
 * 商品資料を案件の資料に登録する (メーカーのサイトから取り込んだ資料・手元のファイル・協力業者様から見積書と一緒に届いた資料で共通)。
 * 種類と安全性 (PDF のスクリプト・埋め込みファイル) を確かめ、案件の 受注 → 見積 → 問い合わせ → お客様 の資料に登録し、出典・取り込んだ日を残す
 */

export interface MakerResult<T> {
  ok: boolean;
  error?: string;
  data?: T;
}

export const MAX_DOC = 20 * 1024 * 1024;

export function makerGuard(db: Database, user: User, costingId: string): CostingSheet | string {
  const s = sheetOf(db, costingId);
  if (!s) return "原価・粗利の計算が見つかりません。";
  if (!canUseCosting(user, s.storeId)) return "この計算の資料を扱う権限がありません (担当店舗の社員・店長・本部・管理者)。";
  return s;
}

/** 資料を登録する記録 (案件の 受注 → 見積 → 問い合わせ、なければお客様) */
export function makerParentOf(db: Database, s: CostingSheet): ParentInfo | null {
  const map = buildCaseMap(db);
  const m = s.caseId ? map.members(s.caseId) : undefined;
  const q = s.quoteId ? db.quotes.find((x) => x.id === s.quoteId) : undefined;
  const order = (q ? db.orders.find((o) => o.quoteId === q.id && o.status !== "cancelled") : undefined) ?? m?.orders.filter((o) => o.status !== "cancelled").at(-1);
  if (order) return resolveParent(db, "order", order.id);
  const quote = q ?? m?.quotes.at(-1);
  if (quote) return resolveParent(db, "quote", quote.id);
  const inq = m?.inquiries.at(-1);
  if (inq) return resolveParent(db, "inquiry", inq.id);
  return resolveParent(db, "customer", s.customerId);
}

/** 取り込んで案件の資料に登録する (bytes = 取ってきた・アップロードしたファイル) */
export async function registerMakerDoc(user: User, costingId: string, input: { /** 協力業者様から届いた資料: 差出人 (説明に残す) */ from?: string; bytes: Buffer; fileName: string; url?: string; pageUrl?: string; title: string; kind?: DocKind; maker?: string; partNo?: string; lineId?: string }): Promise<MakerResult<MakerDocView[]>> {
  const t = sniffDoc(input.bytes);
  if (!t || t.ext === "gif") return { ok: false, error: "PDF・写真 (JPEG・PNG・WebP) だけ取り込めます。" };
  if (input.bytes.length > MAX_DOC) return { ok: false, error: `${(input.bytes.length / 1048576).toFixed(1)} MB あります (20 MB まで)。` };
  if (t.ext === "pdf") {
    const chk = await inspectPdf(input.bytes, MAX_DOC);
    if (!chk.ok) return { ok: false, error: chk.error ?? "PDF を確かめられませんでした。" };
  }
  const hash = sha256(input.bytes);
  const db = getDb();
  const s = makerGuard(db, user, costingId);
  if (typeof s === "string") return { ok: false, error: s };
  const dup = makerDocsOf(db, costingId).docs.find((d) => d.sha256 === hash && db.attachments.some((a) => a.id === d.attachmentId));
  if (dup) return { ok: false, error: `同じ資料をすでに取り込んでいます (「${dup.title}」)。` };
  const parent = makerParentOf(db, s);
  if (!parent) return { ok: false, error: "資料を登録する記録が見つかりません。" };
  const makers = makerTerms(db);
  const term = (input.url ? makerOfUrl(input.url, makers) : undefined) ?? findMaker(input.maker, makers);
  const now = nowIso();
  const attId = newId("att");
  const key = `${parent.type}/${now.slice(0, 7)}/${attId}.${t.ext}`;
  await putObject(key, input.bytes);
  const kind = input.kind ?? guessKind(`${input.title} ${input.url ?? input.fileName}`, t.type);
  const host = input.url ? hostOf(input.url) : "";
  const caption = `${[input.maker || term?.name, input.partNo].filter(Boolean).join(" ")} ${DOC_KIND_LABEL[kind]}（${host ? `出典: ${host}・` : input.from ? `${input.from.slice(0, 60)} から・` : ""}${now.slice(0, 10)} 取り込み）`.trim().slice(0, 200);
  const base = (input.fileName || `${kind}.${t.ext}`).replace(/[\\/:*?"<>|]/g, "_").replace(/\.[a-z0-9]{2,5}$/i, "").slice(0, 80) || "資料";
  const att: Attachment = {
    id: attId,
    parentType: parent.type,
    parentId: parent.id,
    customerId: parent.customerId,
    storeId: parent.storeId,
    kind: t.type.startsWith("image/") ? "photo" : "file",
    fileName: `${base}.${t.ext}`,
    contentType: t.type,
    size: input.bytes.length,
    storageKey: key,
    caption,
    category: "doc",
    uploadedBy: user.id,
    uploadedAt: now,
  };
  const doc: MakerDoc = {
    id: newId("md"),
    attachmentId: attId,
    ...(input.url ? { url: input.url } : {}),
    ...(input.pageUrl ? { pageUrl: input.pageUrl } : {}),
    title: input.title.slice(0, 160) || base,
    kind,
    ...(input.maker || term?.name ? { maker: (input.maker || term?.name || "").slice(0, 60) } : {}),
    ...(input.partNo ? { partNo: input.partNo.slice(0, 80) } : {}),
    fetchedAt: now,
    by: user.id,
    sha256: hash,
    contentType: t.type,
    size: input.bytes.length,
    present: term?.present ?? "unknown",
    ...(input.lineId ? { lineId: input.lineId.slice(0, 40) } : {}),
  };
  let view: MakerDocView[] = [];
  await mutate((d) => {
    d.attachments.push(att);
    const rec = makerDocsOf(d, costingId);
    rec.docs.unshift(doc);
    putMakerDocs(d, rec, user.id, now);
    addAudit(d, { userId: user.id, action: "create", entity: parent.entity, entityId: parent.id, entityLabel: parent.label, summary: `商品資料を取り込み (${doc.title}${doc.url ? ` · 出典 ${doc.url.slice(0, 120)}` : input.from ? ` · ${input.from.slice(0, 60)} から届いた資料` : " · ファイルから"})`, storeId: parent.storeId });
    view = docsView(d, costingId);
  });
  revalidatePath(`/quotes/costing/${costingId}`);
  return { ok: true, data: view };
}

