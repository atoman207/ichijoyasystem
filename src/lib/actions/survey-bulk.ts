"use server";

import { revalidatePath } from "next/cache";
import { BACKEND, addAudit, getDb, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import { missingTables, recheckMissingTables } from "@/lib/db/supabase";
import { getSessionUser } from "@/lib/auth/session";
import { canAccessStore } from "@/lib/auth/permissions";
import { storeFile } from "@/lib/attachments";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { extractDocument } from "@/lib/ai/ocr";
import { splitPostcards } from "@/lib/ai/postcard-split";
import { withAiContext } from "@/lib/ai/usage";
import { pdfPageToPng } from "@/lib/maps/render";
import { postcardNoKey, postcardNoMismatch } from "@/lib/postcard-layout";
import type { Attachment, User } from "@/lib/db/types";
import { POSTCARD_KEY_RE, postcardUploadKey, type PostcardUpload } from "@/lib/survey-bulk-upload";
import { postcardRow, staffNameHint } from "@/lib/survey-bulk";
import { registerSurveyFromDoc, SurveyRegisterError } from "@/lib/survey-register";
import { isSurveyStore, surveyPostcardOpen } from "@/lib/survey-link";
import { defaultCountMonth, parseCountMonth } from "@/lib/survey-count";

/**
 * アンケートはがきをまとめて読み取る (お客様のご要望 2026-12-10「■9」。画面 /kpi/surveys/bulk)。
 * 1. 画面がファイルを /api/kpi/postcards に預ける (写真・PDF。PDF は 1 ページずつ)
 * 2. splitPostcardPage が写真・ページを はがき 1 枚ずつの画像に分ける (何枚か並べて撮影・スキャンしたもの。お客様のご要望 2026-12-13。
 *    src/lib/ai/postcard-split.ts)。分けた画像は一時保存 (<キー>.p<ページ>c<番号>.jpg) に置く。分けられなければ写真・ページ全体を 1 枚として読む
 * 3. readPostcardPage が 1 枚ずつ AI で読み取り、取込書類 (kind = survey_postcard) と はがきの画像を保存する (書類取込と同じ記録)
 * 4. 一覧で確かめて registerPostcards がまとめて登録する (書類取込の「アンケートとして登録」と同じ決まり = src/lib/survey-register.ts)
 * 一時保存は、読み取りの終わり (途中でやめたときも) に画面が cancelPostcardUpload で消す。どれも画面を移らずに { ok, message } を返す
 */

export interface PostcardActionResult {
  ok: boolean;
  message: string;
  docId?: string;
  failed?: boolean;
}

const PAGE_WIDTH = 1400;
/** 何枚か並べてスキャンしたページを分けるときの画像の幅 (はがき 1 枚を細かく読めるように大きく) */
const SPLIT_PAGE_WIDTH = 3000;
const ORIGINAL_MAX = 3.9 * 1024 * 1024;
const MIME: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
/** 1 つの写真・ページから分ける はがきの上限 */
const MAX_CARDS = 30;

/** 写真・ページを分けた結果 (一時保存の <キー>.p<ページ>.json) */
interface PageSplit {
  cards: number;
  /** 写真・ページ全体の注意 (はがき 1 枚ずつの読み取りの注意の前に付ける) */
  warnings: string[];
  /** はがきごとの注意と、区切りを決めたときに見た No. */
  items: { no: string; warnings: string[] }[];
}

/** 読み取りを分けた はがきに付ける AI への注意 */
const CROPPED_HINT = "■ この画像は、何枚かのはがきを並べて撮影・スキャンした写真から 1 枚分を切り出したものです。中央に大きく写っているはがき 1 枚だけを読み、画像の端に少し写っている隣のはがきの文字・○は読まないでください。";

async function actionUser(): Promise<User | null> {
  const user = await getSessionUser();
  if (!user) return null;
  await syncDb();
  return user;
}

async function loadUpload(user: User, key: string, page: number): Promise<{ meta: PostcardUpload } | { error: string }> {
  if (!POSTCARD_KEY_RE.test(key) || !Number.isInteger(page) || page < 1) return { error: "ファイルが見つかりません。もう一度選んでください。" };
  const metaBuf = await readObject(postcardUploadKey(user.id, key, "json"));
  if (!metaBuf) return { error: "預けたファイルが見つかりません (時間がたって消えた可能性があります)。もう一度選んでください。" };
  const meta = JSON.parse(metaBuf.toString("utf8")) as PostcardUpload;
  if (page > meta.pages) return { error: "ページが見つかりません。" };
  if (!canAccessStore(user, meta.storeId)) return { error: "この店舗のアンケートを登録する権限がありません。" };
  return { meta };
}

async function readSplit(user: User, key: string, page: number): Promise<PageSplit | null> {
  const buf = await readObject(postcardUploadKey(user.id, key, `p${page}.json`));
  if (!buf) return null;
  try {
    return JSON.parse(buf.toString("utf8")) as PageSplit;
  } catch {
    return null;
  }
}

/** 前に分けた結果を消す (同じページを分け直すとき。一時保存は上書きできないため) */
async function clearSplit(user: User, key: string, page: number): Promise<void> {
  const old = await readSplit(user, key, page);
  if (!old) return;
  const keys = [postcardUploadKey(user.id, key, `p${page}.json`)];
  for (let c = 1; c <= Math.min(old.cards, MAX_CARDS); c++) keys.push(postcardUploadKey(user.id, key, `p${page}c${c}.jpg`));
  await removeObjects(keys).catch(() => undefined);
}

export interface SplitPageResult {
  ok: boolean;
  /** 分けた はがきの枚数 (0 = 分けずに写真・ページ全体を 1 枚として読む) */
  cards: number;
  message: string;
}

/**
 * 預けたファイルの 1 ページ (写真は page = 1) を、はがき 1 枚ずつの画像に分ける (何枚か並べて撮影・スキャンしたもの)。
 * 分けた画像は一時保存に置き、画面が readPostcardPage(key, page, 番号) で 1 枚ずつ読み取る
 */
export async function splitPostcardPage(key: string, page: number): Promise<SplitPageResult> {
  const user = await actionUser();
  if (!user) return { ok: false, cards: 0, message: "ログインし直してください。" };
  const up = await loadUpload(user, key, page);
  if ("error" in up) return { ok: false, cards: 0, message: up.error };
  const { meta } = up;
  const src = await readObject(postcardUploadKey(user.id, key, meta.ext));
  if (!src) return { ok: false, cards: 0, message: "預けたファイルが見つかりません。もう一度選んでください。" };
  const label = `「${meta.name}」${meta.pages > 1 ? `の ${page} ページ目` : ""}`;
  await clearSplit(user, key, page);
  const save = async (split: PageSplit) => putObject(postcardUploadKey(user.id, key, `p${page}.json`), Buffer.from(JSON.stringify(split)));
  let result: Awaited<ReturnType<typeof splitPostcards>>;
  try {
    const image = meta.ext === "pdf" ? await pdfPageToPng(src, page, SPLIT_PAGE_WIDTH) : src;
    result = await withAiContext({ kind: "postcard_split", userId: user.id }, () => splitPostcards(image));
  } catch (err) {
    console.warn("[survey-bulk] split failed:", (err as Error).message);
    await save({ cards: 0, warnings: ["はがきの区切りを確かめられなかったため、写真・ページ全体を 1 枚として読みました。何枚か写っている場合は、撮り直すか外してください。"], items: [] });
    return { ok: true, cards: 0, message: `${label}は、はがきの区切りを確かめられなかったため、全体を 1 枚として読みます。` };
  }
  if (!result.cards.length) {
    const why = result.error ? [`はがきの区切りを確かめられなかったため (${result.error})、写真・ページ全体を 1 枚として読みました。何枚か写っている場合は、撮り直すか外してください。`] : [];
    await save({ cards: 0, warnings: [...why, ...result.warnings], items: [] });
    const message = result.error ? `${label}は、はがきの区切りを確かめられなかったため、全体を 1 枚として読みます。` : result.ai ? `${label}: ${result.warnings[0] ?? "はがきが見つかりませんでした。"} 全体を 1 枚として読みます。` : "";
    return { ok: true, cards: 0, message };
  }
  const cards = result.cards.slice(0, MAX_CARDS);
  const warnings = [...result.warnings];
  if (result.cards.length > MAX_CARDS) warnings.unshift(`1 枚の写真・ページから読み取るはがきは ${MAX_CARDS} 枚までです。${result.cards.length - MAX_CARDS} 枚は読み取っていません。`);
  for (let i = 0; i < cards.length; i++) await putObject(postcardUploadKey(user.id, key, `p${page}c${i + 1}.jpg`), cards[i].bytes);
  await save({ cards: cards.length, warnings, items: cards.map((c) => ({ no: c.box.no, warnings: c.warnings })) });
  return { ok: true, cards: cards.length, message: cards.length > 1 ? `${label}に ${cards.length} 枚のはがきが写っています。1 枚ずつ読み取ります。` : "" };
}

/**
 * 預けたファイルの 1 ページ (写真は page = 1) を読み取って取込書類にする。
 * card = splitPostcardPage で分けた はがきの番号 (1 から)。なければ写真・ページ全体を 1 枚として読む
 */
export async function readPostcardPage(key: string, page: number, card?: number): Promise<PostcardActionResult> {
  const user = await actionUser();
  if (!user) return { ok: false, message: "ログインし直してください。" };
  const up = await loadUpload(user, key, page);
  if ("error" in up) return { ok: false, message: up.error };
  const { meta } = up;
  if (card !== undefined && (!Number.isInteger(card) || card < 1 || card > MAX_CARDS)) return { ok: false, message: "はがきが見つかりません。もう一度選んでください。" };
  const split = await readSplit(user, key, page);
  const base = meta.name.replace(/\.[^.]+$/, "");
  let file: { name: string; type: string; bytes: Buffer };
  /** 区切りの注意 (読み取りの注意の前に付ける) */
  let splitWarnings: string[] = split?.warnings ?? [];
  let seenNo = "";
  if (card !== undefined) {
    const bytes = split && card <= split.cards ? await readObject(postcardUploadKey(user.id, key, `p${page}c${card}.jpg`)) : null;
    if (!bytes || !split) return { ok: false, message: "分けたはがきの画像が見つかりません。もう一度選んでください。" };
    file = { name: `${base}${meta.pages > 1 ? ` p${page}` : ""} (${card}／${split.cards}).jpg`, type: "image/jpeg", bytes };
    splitWarnings = [...(split.items[card - 1]?.warnings ?? []), ...split.warnings];
    seenNo = split.items[card - 1]?.no ?? "";
  } else {
    const src = await readObject(postcardUploadKey(user.id, key, meta.ext));
    if (!src) return { ok: false, message: "預けたファイルが見つかりません。もう一度選んでください。" };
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
  }
  const db = getDb();
  const hint = [staffNameHint(db.users), ...(card !== undefined ? [CROPPED_HINT] : [])].join("\n");
  const result = await withAiContext({ kind: "survey_postcard", userId: user.id }, () =>
    extractDocument({ kind: "survey_postcard", fileName: file.name, mimeType: file.type, base64: file.bytes.toString("base64"), products: db.products, storeId: meta.storeId, hint }),
  );
  // 区切りを決めたときに見た No. と、切り出して読んだ No. が違えば、隣のはがきと取り違えていないか確かめてもらう
  if (result.provider !== "error" && postcardNoMismatch(seenNo, result.extracted.postcardNo)) {
    splitWarnings = [`写真の中では No.${postcardNoKey(seenNo)} に見えたはがきを、No.${postcardNoKey(result.extracted.postcardNo)} と読みました。元の写真と見比べてください。`, ...splitWarnings];
  }
  const warnings = [...splitWarnings, ...result.warnings];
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
        _warnings: warnings,
        _aiWarnings: warnings,
        _error: result.error,
        _ms: result.ms,
        _readAt: nowIso(),
        _bulk: true,
        _countMonth: parseCountMonth(meta.countMonth) ?? defaultCountMonth(),
        ...(card !== undefined && split ? { _split: { file: meta.name, page, card, of: split.cards } } : {}),
        ...(result.provider === "claude" || result.provider === "openai" ? { _ai: result.extracted } : {}),
      },
      confidence: result.confidence,
    });
    addAudit(d, { userId: user.id, action: "create", entity: "document", entityId: id, entityLabel: file.name, summary: `アンケートはがきを取込・AI読取 (まとめて読み取り${failed ? `: ${result.error}` : ""})`, storeId: meta.storeId });
  });
  if (card !== undefined) await removeObjects([postcardUploadKey(user.id, key, `p${page}c${card}.jpg`)]).catch(() => undefined);
  return failed ? { ok: true, failed: true, docId: id, message: `「${file.name}」は読み取れませんでした (${result.error ?? "原因不明"})。` } : { ok: true, docId: id, message: `「${file.name}」を読み取りました。` };
}

/** 一時保存したファイル (預けたファイル・分けた はがきの画像) を消す (読み取りの終わり・途中でやめたとき) */
export async function cancelPostcardUpload(key: string): Promise<void> {
  const user = await actionUser();
  if (!user || !POSTCARD_KEY_RE.test(key)) return;
  const metaBuf = await readObject(postcardUploadKey(user.id, key, "json"));
  let meta: PostcardUpload | undefined;
  try {
    meta = metaBuf ? (JSON.parse(metaBuf.toString("utf8")) as PostcardUpload) : undefined;
  } catch {
    meta = undefined;
  }
  const keys = [postcardUploadKey(user.id, key, "json")];
  if (meta) {
    keys.push(postcardUploadKey(user.id, key, meta.ext));
    for (let p = 1; p <= Math.min(meta.pages, 60); p++) {
      const split = await readSplit(user, key, p);
      if (!split) continue;
      keys.push(postcardUploadKey(user.id, key, `p${p}.json`));
      for (let c = 1; c <= Math.min(split.cards, MAX_CARDS); c++) keys.push(postcardUploadKey(user.id, key, `p${p}c${c}.jpg`));
    }
  }
  await removeObjects(keys).catch(() => undefined);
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
export async function registerPostcards(ids: string[], countMonth?: string): Promise<RegisterPostcardsResult> {
  const user = await actionUser();
  if (!user) return { ok: false, message: "ログインし直してください。", registered: 0, skipped: [] };
  const want = [...new Set(ids.filter((v) => typeof v === "string" && v))].slice(0, 200);
  const month = parseCountMonth(countMonth);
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
      if (doc.linkedId || (doc.status !== "extracted" && doc.status !== "confirmed")) {
        skipped.push({ docId: id, reason: doc.linkedId || doc.status === "confirmed" ? "登録済みです" : "読み取れていないはがきです" });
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
          salesUserIds: row.salesUserIds,
          deliveryUserIds: row.deliveryUserIds,
          canAccess: (storeId) => canAccessStore(user, storeId),
          via: "はがきをまとめて読み取り",
          countMonth: month,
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

/**
 * はがきの店舗を選ぶ・選び直す (お客様のご要望 2026-12-15「■3」: 読み取りのあとに店舗も変えられるように)。
 * 取込書類の extracted._store に残し、一覧・登録はこの店舗を最優先にする (案件の店舗・はがき No. の決まりより先)。空 = 自動に戻す
 */
export async function setPostcardStore(docId: string, storeId: string): Promise<{ ok: boolean; message: string }> {
  const user = await actionUser();
  if (!user) return { ok: false, message: "ログインし直してください。" };
  let message = "";
  await mutate((d) => {
    const doc = d.documents.find((x) => x.id === docId);
    if (!doc || doc.kind !== "survey_postcard" || !surveyPostcardOpen(doc) || !canAccessStore(user, doc.storeId)) {
      message = "はがきが見つかりません (登録済み・外したはがきは選び直せません)。";
      return;
    }
    if (storeId && (!isSurveyStore(d, storeId) || !canAccessStore(user, storeId))) {
      message = "この店舗は選べません (本部はインセンティブの対象でないため、はがきの店舗にしません)。";
      return;
    }
    const before = typeof doc.extracted?._store === "string" ? doc.extracted._store : null;
    if ((before ?? "") === storeId) return;
    const ex = { ...(doc.extracted ?? {}) };
    if (storeId) ex._store = storeId;
    else delete ex._store;
    doc.extracted = ex;
    addAudit(d, { userId: user.id, action: "update", entity: "document", entityId: docId, entityLabel: doc.fileName, summary: storeId ? `はがきの店舗を選びました: ${d.stores.find((s) => s.id === storeId)?.name ?? storeId}` : "はがきの店舗を自動 (案件・はがき No.) に戻しました", storeId: doc.storeId, changes: [{ field: "store", before, after: storeId || null }] });
  });
  if (message) return { ok: false, message };
  revalidatePath("/kpi/surveys/bulk");
  revalidatePath("/capture");
  return { ok: true, message: storeId ? "店舗を変えました。" : "店舗を自動に戻しました。" };
}

/** 選んだはがきを破棄する (撮り直し・はがきでないもの。書類取込の「破棄」と同じ) */
export async function discardPostcards(ids: string[]): Promise<{ ok: boolean; message: string }> {
  const user = await actionUser();
  if (!user) return { ok: false, message: "ログインし直してください。" };
  let n = 0;
  await mutate((d) => {
    for (const id of new Set(ids)) {
      const doc = d.documents.find((x) => x.id === id);
      if (!doc || !surveyPostcardOpen(doc) || !canAccessStore(user, doc.storeId)) continue;
      doc.status = "discarded";
      n += 1;
      addAudit(d, { userId: user.id, action: "status", entity: "document", entityId: id, entityLabel: doc.fileName, summary: "取込書類を破棄 (はがきをまとめて読み取り)", storeId: doc.storeId });
    }
  });
  revalidatePath("/kpi/surveys/bulk");
  revalidatePath("/capture");
  return n ? { ok: true, message: `${n} 枚を一覧から外しました。` } : { ok: false, message: "外せるはがきがありません。" };
}
