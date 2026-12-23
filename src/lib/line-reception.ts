import "server-only";
import type { AttachmentParent, Database, StoreId } from "@/lib/db/types";
import { addAudit, nowIso } from "@/lib/db/store";
import { isPendingReception, receptionFieldsOf, receptionMetaOf, ruleReception } from "@/lib/reception";
import { newReceptionDoc, pushReceptionDoc } from "@/lib/reception-docs";

/**
 * 未登録のお客様からの LINE (お客様のご要望 2026-12-23「■4」「■5」)
 * ------------------------------------------------------------
 * - 問い合わせを本部で自動登録せず、問合せ登録の確認待ちに入れる (担当店舗は確認の画面で選ぶ)
 * - 同じお客様の続きのメッセージは、同じ受付 (または登録済みの問い合わせ) にまとめる
 * - 受付を閉じたあとのメッセージは、新しい確認待ちにする
 */

const SYSTEM_USER = "system";

export function lineUserKey(userId: string): string {
  return userId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
}

export function lineReceptionDocId(userId: string): string {
  return `doc_line_${lineUserKey(userId)}`;
}

export function lineConversationHref(userId: string): string {
  return `/notices/inbound/line/${encodeURIComponent(lineUserKey(userId))}`;
}

export function lineUserIdOfDoc(doc: { extracted?: Record<string, unknown> | null }): string | undefined {
  const v = doc.extracted?._lineUserId;
  return typeof v === "string" && v ? v : undefined;
}

export interface LineTalkRecord {
  from: string;
  ref: string;
  storeId: StoreId;
  mediaParentType: Extract<AttachmentParent, "inquiry" | "document">;
  mediaParentId: string;
}

/** 未登録の LINE を確認待ちの受付に入れる・続きを追記する (mutate の中で呼ぶ) */
export function recordUnregisteredLine(db: Database, p: { userId: string; msgId: string; at: string; text: string; plain: string; fileName?: string }): LineTalkRecord {
  const stamp = p.at.slice(0, 16).replace("T", " ");
  const id = lineReceptionDocId(p.userId);
  const existing = db.documents.find((d) => d.id === id && d.kind === "reception");
  if (existing && isPendingReception(existing)) {
    appendLineToReception(existing, stamp, p.text, p.plain);
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "document", entityId: existing.id, entityLabel: existing.fileName, summary: "LINE の続きのメッセージを受付に追記", storeId: existing.storeId });
    return { from: "LINE のお客様 (未登録)", ref: "問合せ登録の確認待ち", storeId: existing.storeId, mediaParentType: "document", mediaParentId: existing.id };
  }
  const body = `${p.text}\n\nLINE ユーザー ID: ${p.userId} (お客様を登録するときは、確認の画面でお客様に紐付けるか新規登録してください。担当店舗もこの画面で選びます)`;
  const read = { fields: ruleReception(body), provider: "rules" as const, model: "", warnings: ["LINE から届いた内容です。お名前・担当店舗を確かめてから登録してください。"], confidence: 0.4, ms: 0 };
  if (existing) {
    existing.status = "extracted";
    existing.uploadedAt = nowIso();
    existing.storeId = "hq";
    existing.fileName = `LINE の受付 ${stamp}`;
    existing.extracted = {
      ...read.fields,
      _source: "line",
      _channel: "line",
      _text: body.slice(0, 30_000),
      _lineUserId: p.userId,
      _provider: "rules",
      _warnings: read.warnings,
      _aiWarnings: read.warnings,
      _reg: { media: "sns" },
    };
    existing.linkedType = undefined;
    existing.linkedId = undefined;
    addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "document", entityId: existing.id, entityLabel: existing.fileName, summary: "LINE から届いた内容を問合せ登録の確認待ちに入れました", storeId: "hq" });
    return { from: "LINE のお客様 (未登録)", ref: "問合せ登録の確認待ち", storeId: "hq", mediaParentType: "document", mediaParentId: existing.id };
  }
  const doc = newReceptionDoc({ id, uploadedBy: SYSTEM_USER, storeId: "hq", source: "line", channel: "line", fileName: `LINE の受付 ${stamp}`, text: body, read });
  doc.extracted = { ...(doc.extracted ?? {}), _lineUserId: p.userId, _reg: { media: "sns" } };
  pushReceptionDoc(db, doc, SYSTEM_USER);
  return { from: "LINE のお客様 (未登録)", ref: "問合せ登録の確認待ち", storeId: "hq", mediaParentType: "document", mediaParentId: doc.id };
}

function appendLineToReception(doc: { extracted?: Record<string, unknown> | null }, stamp: string, text: string, plain: string) {
  const f = receptionFieldsOf(doc as never);
  const meta = receptionMetaOf(doc as never);
  const prev = meta.text || f.detail || "";
  const nextText = `${prev}\n\n[${stamp}] ${text}`.slice(0, 30_000);
  const detail = `${f.detail}\n\n[${stamp}] ${plain}`.slice(0, 4000);
  doc.extracted = {
    ...(doc.extracted ?? {}),
    ...f,
    detail,
    summary: f.summary || plain.split(/\r?\n/)[0]?.slice(0, 60) || "LINE のメッセージ",
    _text: nextText,
  };
}
