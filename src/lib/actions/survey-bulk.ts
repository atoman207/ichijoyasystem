"use server";

import { revalidatePath } from "next/cache";
import { BACKEND, addAudit, getDb, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";
import { getSessionUser } from "@/lib/auth/session";
import { canAccessStore } from "@/lib/auth/permissions";
import { storeFile } from "@/lib/attachments";
import { readObject, removeObjects } from "@/lib/storage";
import { extractDocument } from "@/lib/ai/ocr";
import { pdfPageToPng } from "@/lib/maps/render";
import type { Attachment, User } from "@/lib/db/types";
import { POSTCARD_KEY_RE, postcardUploadKey, type PostcardUpload } from "@/lib/survey-bulk-upload";
import { postcardRow, staffNameHint } from "@/lib/survey-bulk";
import { registerSurveyFromDoc, SurveyRegisterError } from "@/lib/survey-register";

/**
 * アンケートはがきをまとめて読み取る (お客様のご要望 2026-12-10「■9」。画面 /kpi/surveys/bulk)。
 * 1. 画面がファイルを /api/kpi/postcards に預ける (写真 1 枚 = 1 枚、PDF は 1 ページ = 1 枚)
 * 2. readPostcardPage が 1 枚ずつ AI で読み取り、取込書類 (kind = survey_postcard) と元の画像を保存する (書類取込と同じ記録)
 * 3. 一覧で確かめて registerPostcards がまとめて登録する (書類取込の「アンケートとして登録」と同じ決まり = src/lib/survey-register.ts)
 * どれも画面を移らずに { ok, message } を返す
 */

export interface PostcardActionResult {
  ok: boolean;
  message: string;
  docId?: string;
  failed?: boolean;
}

const PAGE_WIDTH = 1400;
const ORIGINAL_MAX = 3.9 * 1024 * 1024;
const MIME: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

async function actionUser(): Promise<User | null> {
  const user = await getSessionUser();
  if (!user) return null;
  await syncDb();
  return user;
}

/** 預けたファイルの 1 ページ (写真は page = 1) を読み取って取込書類にする */
export async function readPostcardPage(key: string, page: number): Promise<PostcardActionResult> {
  const user = await actionUser();
  if (!user) return { ok: false, message: "ログインし直してください。" };
  if (!POSTCARD_KEY_RE.test(key) || !Number.isInteger(page) || page < 1) return { ok: false, message: "ファイルが見つかりません。もう一度選んでください。" };
  const metaBuf = await readObject(postcardUploadKey(user.id, key, "json"));
  if (!metaBuf) return { ok: false, message: "預けたファイルが見つかりません (時間がたって消えた可能性があります)。もう一度選んでください。" };
  const meta = JSON.parse(metaBuf.toString("utf8")) as PostcardUpload;
  if (page > meta.pages) return { ok: false, message: "ページが見つかりません。" };
  if (!canAccessStore(user, meta.storeId)) return { ok: false, message: "この店舗のアンケートを登録する権限がありません。" };
  const src = await readObject(postcardUploadKey(user.id, key, meta.ext));
  if (!src) return { ok: false, message: "預けたファイルが見つかりません。もう一度選んでください。" };
  const base = meta.name.replace(/\.[^.]+$/, "");
  let file: { name: string; type: string; bytes: Buffer };
  try {
    if (meta.ext === "pdf") {
      // PDF はページごとに画像にして読む (複合機でまとめてスキャンしたはがき。元の画像も 1 枚ずつ残す)
      let png = await pdfPageToPng(src, page, PAGE_WIDTH);
      if (png.length > ORIGINAL_MAX) png = await pdfPageToPng(src, page, 1000);
      file = { name: `${base}${meta.pages > 1 ? ` p${page}` : ""}.png`, type: "image/png", bytes: png };
    } else {
      file = { name: meta.name, type: MIME[meta.ext] ?? "image/jpeg", bytes: src };
    }
  } catch (err) {
    console.warn("[survey-bulk] render failed:", (err as Error).message);
    return { ok: false, message: `「${meta.name}」の ${page} ページ目を画像にできませんでした。` };
  }
  const db = getDb();
  const result = await extractDocument({ kind: "survey_postcard", fileName: file.name, mimeType: file.type, base64: file.bytes.toString("base64"), products: db.products, storeId: meta.storeId, hint: staffNameHint(db.users) });
  const id = newId("doc");
  let original: Attachment | undefined;
  const noTable = BACKEND === "supabase" && missingTables().includes("attachments") && (await recheckMissingTables()).includes("attachments");
  if (!noTable) {
    try {
      original = await storeFile({ user, parent: { type: "document", id, storeId: meta.storeId, label: `取込書類 ${file.name}`, href: `/capture?doc=${id}`, entity: "document" }, file });
    } catch (err) {
      console.warn("[survey-bulk] original not stored:", (err as Error).message);
    }
  }
  const failed = result.provider === "error";
  await mutate((d) => {
    if (original) d.attachments.push(original);
    d.documents.push({
      id,
      kind: "survey_postcard",
      fileName: file.name,
      uploadedBy: user.id,
      storeId: meta.storeId,
      uploadedAt: nowIso(),
      status: failed ? "failed" : "extracted",
      extracted: {
        ...result.extracted,
        _provider: result.provider,
        _model: result.model,
        _warnings: result.warnings,
        _aiWarnings: result.warnings,
        _error: result.error,
        _ms: result.ms,
        _readAt: nowIso(),
        _bulk: true,
        ...(result.provider === "claude" || result.provider === "openai" ? { _ai: result.extracted } : {}),
      },
      confidence: result.confidence,
    });
    addAudit(d, { userId: user.id, action: "create", entity: "document", entityId: id, entityLabel: file.name, summary: `アンケートはがきを取込・AI読取 (まとめて読み取り${failed ? `: ${result.error}` : ""})`, storeId: meta.storeId });
  });
  if (page >= meta.pages) await removeObjects([postcardUploadKey(user.id, key, meta.ext), postcardUploadKey(user.id, key, "json")]).catch(() => undefined);
  revalidatePath("/kpi/surveys/bulk");
  return failed ? { ok: true, failed: true, docId: id, message: `「${file.name}」は読み取れませんでした (${result.error ?? "原因不明"})。` } : { ok: true, docId: id, message: `「${file.name}」を読み取りました。` };
}

/** 一時保存したファイルを消す (読み取りを途中でやめたとき) */
export async function cancelPostcardUpload(key: string): Promise<void> {
  const user = await actionUser();
  if (!user || !POSTCARD_KEY_RE.test(key)) return;
  const metaBuf = await readObject(postcardUploadKey(user.id, key, "json"));
  const ext = metaBuf ? (JSON.parse(metaBuf.toString("utf8")) as PostcardUpload).ext : undefined;
  await removeObjects([postcardUploadKey(user.id, key, "json"), ...(ext ? [postcardUploadKey(user.id, key, ext)] : [])]).catch(() => undefined);
}

export interface RegisterPostcardsResult {
  ok: boolean;
  message: string;
  registered: number;
  skipped: { docId: string; reason: string }[];
}

/**
 * 選んだはがきをまとめてアンケートとして登録する。
 * 二重 (同じはがき No.)・読み取れなかったはがき・権限のない店舗のはがきは登録しない。要確認のはがきは、画面で選んだときだけ登録する
 */
export async function registerPostcards(ids: string[]): Promise<RegisterPostcardsResult> {
  const user = await actionUser();
  if (!user) return { ok: false, message: "ログインし直してください。", registered: 0, skipped: [] };
  const want = [...new Set(ids.filter((v) => typeof v === "string" && v))].slice(0, 200);
  if (!want.length) return { ok: false, message: "登録するはがきを選んでください。", registered: 0, skipped: [] };
  if (BACKEND === "supabase" && missingTables().includes("survey_responses") && (await recheckMissingTables()).includes("survey_responses")) {
    return { ok: false, message: "データベースにアンケートの表がまだありません。システムの更新のあとに登録できるようになります。", registered: 0, skipped: [] };
  }
  let registered = 0;
  const skipped: { docId: string; reason: string }[] = [];
  await mutate((d) => {
    for (const id of want) {
      const doc = d.documents.find((x) => x.id === id);
      if (!doc || doc.kind !== "survey_postcard" || !canAccessStore(user, doc.storeId)) {
        skipped.push({ docId: id, reason: "はがきが見つかりません" });
        continue;
      }
      if (doc.status !== "extracted" || doc.linkedId) {
        skipped.push({ docId: id, reason: doc.status === "confirmed" ? "登録済みです" : "読み取れていないはがきです" });
        continue;
      }
      const row = postcardRow(d, user, doc);
      if (row.status === "duplicate" || row.status === "blocked" || row.status === "failed") {
        skipped.push({ docId: id, reason: row.reasons[0] ?? "登録できません" });
        continue;
      }
      try {
        registerSurveyFromDoc(d, user, doc, doc.extracted ?? {}, {
          clerkUserId: row.clerkUserId,
          salesUserId: row.salesUserId,
          deliveryUserIds: row.deliveryUserIds,
          canAccess: (storeId) => canAccessStore(user, storeId),
          via: "はがきをまとめて読み取り",
        });
        registered += 1;
      } catch (e) {
        if (e instanceof SurveyRegisterError) skipped.push({ docId: id, reason: e.message });
        else throw e;
      }
    }
  });
  revalidatePath("/kpi");
  revalidatePath("/kpi/surveys");
  revalidatePath("/kpi/surveys/bulk");
  revalidatePath("/capture");
  const message = registered ? `${registered} 枚のアンケートを登録しました。返信率・評価・KPI に反映されています。${skipped.length ? ` (${skipped.length} 枚は登録していません)` : ""}` : "登録したはがきはありません。理由を確かめてください。";
  return { ok: registered > 0, message, registered, skipped };
}

/** 選んだはがきを破棄する (撮り直し・はがきでないもの。書類取込の「破棄」と同じ) */
export async function discardPostcards(ids: string[]): Promise<{ ok: boolean; message: string }> {
  const user = await actionUser();
  if (!user) return { ok: false, message: "ログインし直してください。" };
  let n = 0;
  await mutate((d) => {
    for (const id of new Set(ids)) {
      const doc = d.documents.find((x) => x.id === id);
      if (!doc || doc.kind !== "survey_postcard" || doc.status === "confirmed" || doc.status === "discarded" || !canAccessStore(user, doc.storeId)) continue;
      doc.status = "discarded";
      n += 1;
      addAudit(d, { userId: user.id, action: "status", entity: "document", entityId: id, entityLabel: doc.fileName, summary: "取込書類を破棄 (はがきをまとめて読み取り)", storeId: doc.storeId });
    }
  });
  revalidatePath("/kpi/surveys/bulk");
  revalidatePath("/capture");
  return n ? { ok: true, message: `${n} 枚を一覧から外しました。` } : { ok: false, message: "外せるはがきがありません。" };
}
