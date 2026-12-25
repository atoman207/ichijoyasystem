import "server-only";
import type { CapturedDocument, Database, StoreId, User } from "@/lib/db/types";
import { canAccessStore } from "@/lib/auth/permissions";
import { addAudit } from "@/lib/db/store";
import { normPostcardNo } from "@/lib/survey";
import { SURVEY_SCORE_KEYS } from "@/lib/survey-score";
import { isSurveyStore, nishiSharedPostcard, surveyPostcardOpen } from "@/lib/survey-link";
import { postcardRow, type PostcardRow } from "@/lib/survey-bulk";
import { registerSurveyFromDoc, SurveyRegisterError } from "@/lib/survey-register";

/**
 * アンケート読み込み (お客様のご要望 2026-12-25「年度を選択 → 撮影・アップロード だけで完了・正確に読み取れないものだけ人が確認」)
 * ------------------------------------------------------------
 * - settlePostcard: 読み取ったはがきのうち、はっきり読めたもの (postcardRow の ready) はその場で登録し、
 *   登録済みと同じはがき (番号も記入内容も同じ) は登録せずに外す。それ以外は一覧に残す
 * - registerEditedPostcard: 一覧で直した内容で登録する (1 枚ずつ画面を開かない)
 * どちらも mutate の中で呼ぶ。案件・担当・二重の決まりは src/lib/survey-register.ts と共通
 */

export type PostcardOutcome = "registered" | "duplicate" | "check";

export interface SettledPostcard {
  outcome: PostcardOutcome;
  row: PostcardRow;
  surveyId?: string;
}

export function settlePostcard(d: Database, user: User, doc: CapturedDocument): SettledPostcard {
  const row = postcardRow(d, user, doc);
  if (row.status === "duplicate") {
    doc.status = "discarded";
    addAudit(d, { userId: user.id, action: "status", entity: "document", entityId: doc.id, entityLabel: doc.fileName, summary: `登録済みと同じはがきのため登録しませんでした (はがき No.${row.postcardNo ?? "-"})`, storeId: doc.storeId });
    return { outcome: "duplicate", row };
  }
  if (row.status !== "ready") return { outcome: "check", row };
  try {
    const sv = registerSurveyFromDoc(d, user, doc, doc.extracted ?? {}, {
      clerkUserId: row.clerkUserId,
      salesUserIds: row.salesUserIds,
      deliveryUserIds: row.deliveryUserIds,
      // 別のお客様に同じ番号が使われていると分かっている西店の番号だけ、番号の重なりを確かめずに登録する
      allowSharedNo: nishiSharedPostcard(row.postcardNo, row.storeId),
      canAccess: (storeId) => canAccessStore(user, storeId),
      via: "アンケート読み込み",
    });
    return { outcome: "registered", row, surveyId: sv.id };
  } catch (e) {
    if (e instanceof SurveyRegisterError) return { outcome: "check", row };
    throw e;
  }
}

/** 一覧で直した 1 枚分 */
export interface PostcardEdit {
  docId: string;
  postcardNo: string;
  storeId: string;
  /** ①〜④ */
  scores: number[];
  salesUserIds: string[];
  deliveryUserIds: string[];
  /** 同じ番号の登録済みのはがきと見比べた (別のはがきとして登録する) */
  compared?: boolean;
  /** 担当が空のまま登録する (はがきに書かれていない。一度知らせたあとにもう一度押したとき) */
  noStaffOk?: boolean;
}

export const NO_STAFF_MESSAGE = "を選んでください。はがきに書かれていないときは、もう一度「登録する」を押すと、担当なしで登録します。";

/** 直した内容を取込書類に残してから登録する。登録できないときも直した内容は残る。エラーは文で返す */
export function registerEditedPostcard(d: Database, user: User, edit: PostcardEdit): { surveyId?: string; error?: string } {
  const doc = d.documents.find((x) => x.id === edit.docId);
  if (!doc || !canAccessStore(user, doc.storeId)) return { error: "はがきが見つかりません。" };
  if (!surveyPostcardOpen(doc)) return { error: "このはがきは、ほかの人が登録したか、外しました。" };
  if (!isSurveyStore(d, edit.storeId)) return { error: "はがきの店舗を選んでください。" };
  if (!canAccessStore(user, edit.storeId)) return { error: "ほかの店舗のはがきです。その店舗か本部の社員が登録してください。" };
  if (edit.scores.length !== 4 || edit.scores.some((n) => !Number.isInteger(n) || n < 1 || n > 5)) return { error: "①〜④ の点数を選んでください。" };
  const active = new Set(d.users.filter((u) => u.active).map((u) => u.id));
  const before = postcardRow(d, user, doc);
  const no = normPostcardNo(edit.postcardNo);
  if (!no && !before.orderNumber) return { error: "はがき No. を入れてください。" };
  const ex: Record<string, unknown> = { ...(doc.extracted ?? {}) };
  if (no !== normPostcardNo(before.postcardNo)) ex.postcardNo = no;
  SURVEY_SCORE_KEYS.forEach((k, i) => (ex[k] = edit.scores[i]));
  // 人が見た点数はそのまま使う (すべて 1 を 5 に直さない)
  ex._surveyReviewed = true;
  if (edit.storeId !== before.storeId) ex._store = edit.storeId;
  doc.extracted = ex;
  if (doc.status === "failed") doc.status = "extracted";
  const sales = edit.salesUserIds.filter((id) => active.has(id));
  const delivery = edit.deliveryUserIds.filter((id) => active.has(id));
  const same = (a: unknown[], b: unknown[]) => JSON.stringify(a) === JSON.stringify(b);
  const changes = [
    { field: "postcardNo", before: before.postcardNo ?? null, after: no || null },
    { field: "store", before: before.storeId || null, after: edit.storeId },
    { field: "scores", before: before.scores.join("・"), after: edit.scores.join("・") },
    { field: "salesUserIds", before: before.salesUserIds, after: sales },
    { field: "deliveryUserIds", before: before.deliveryUserIds, after: delivery },
  ].filter((c) => (c.field === "postcardNo" ? normPostcardNo(String(c.before ?? "")) !== no : Array.isArray(c.before) ? !same(c.before, c.after as unknown[]) : c.before !== c.after));
  if (changes.length) addAudit(d, { userId: user.id, action: "update", entity: "document", entityId: doc.id, entityLabel: doc.fileName, summary: "読み取ったはがきを一覧で修正", storeId: doc.storeId, changes });
  if (!edit.noStaffOk) {
    // 番号を直して案件が決まったときは、案件の担当で埋まる
    const now = postcardRow(d, user, doc);
    const empty = [sales.length || now.salesUserIds.length ? "" : "営業担当", delivery.length || now.deliveryUserIds.length ? "" : "工事担当"].filter(Boolean);
    if (empty.length) return { error: `${empty.join("・")}${NO_STAFF_MESSAGE}` };
  }
  try {
    const sv = registerSurveyFromDoc(d, user, doc, ex, {
      storeId: edit.storeId,
      clerkUserId: undefined,
      salesUserIds: sales,
      deliveryUserIds: delivery,
      allowSharedNo: edit.compared === true || nishiSharedPostcard(no, edit.storeId),
      allowSameCard: edit.compared === true,
      canAccess: (s: StoreId) => canAccessStore(user, s),
      via: "アンケート読み込みの確認",
    });
    return { surveyId: sv.id };
  } catch (e) {
    if (e instanceof SurveyRegisterError) return { error: e.message };
    throw e;
  }
}
