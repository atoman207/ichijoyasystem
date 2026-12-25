import "server-only";
import type { CapturedDocument, Database, StoreId, SurveyResponse, User } from "@/lib/db/types";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import { relinkDocumentAttachments } from "@/lib/attachments";
import { chosenPostcardStore, fillSurveyStaff, postcardStoreOf, surveyFromExtracted, surveyOrderOf } from "@/lib/survey-link";
import { kpiSettings } from "@/lib/kpi-settings";
import { countMonthOf, defaultCountMonth, parseCountMonth } from "@/lib/survey-count";

/**
 * 読み取ったはがき (取込書類) をアンケートとして登録する (書類取込の確認の画面「アンケートとして登録」と、はがきをまとめて読み取る画面で共通)。
 * 案件: 入力された受注番号 → はがきに書いた受注番号 → はがき No. と売上台帳の「ハガキ」欄 (お客様のご確認 2026-11-30)。
 * 担当: 選んだ担当 (はがきに書かれた名前) > 確定した作業の担当 > 予定の担当者。記入内容も同じはがきは登録しない。番号が同じでも記入内容が違うときは、確かめてからそれぞれ登録できる。
 * 断るときは SurveyRegisterError (mutate の中で投げると書き込みを取り消す)
 */

export class SurveyRegisterError extends Error {}

export interface SurveyRegisterInput {
  /** 画面で入れた受注番号 (空なら はがきの受注番号 → はがき No.) */
  orderRef?: string;
  clerkUserId?: string;
  salesUserId?: string;
  salesUserIds?: string[];
  deliveryUserIds?: string[];
  /** 同じ番号で記入内容の違うはがきを、別のはがきとして登録する */
  allowSharedNo?: boolean;
  /** 記入内容まで同じはがきを、見比べたうえで別のはがきとして登録する (西店の同じ番号だけ) */
  allowSameCard?: boolean;
  /** 画面で選んだはがきの店舗 (空なら 一覧で選んだ店舗 → はがき No. の決まり → 案件 → 取り込んだときの店舗) */
  storeId?: string;
  /** 案件の店舗を操作できるか (assertStore と同じ判定) */
  canAccess: (storeId: StoreId) => boolean;
  /** 変更履歴の「どこから」(例: はがきの写真から / はがきをまとめて読み取り) */
  via?: string;
  /** 取込書類に集計月がないとき (反映前に読み取ったはがき) に使う消印の月 */
  countMonth?: string;
}

export function registerSurveyFromDoc(d: Database, user: User, doc: CapturedDocument, extracted: Record<string, unknown>, input: SurveyRegisterInput): SurveyResponse {
  const chosenStore = input.storeId || chosenPostcardStore(doc.extracted) || chosenPostcardStore(extracted);
  // 店舗を選んでいれば、売上台帳のはがき No. はその店舗の案件だけ
  const countMonth = countMonthOf(extracted) ?? countMonthOf(doc.extracted) ?? parseCountMonth(input.countMonth) ?? defaultCountMonth();
  const found = surveyOrderOf(d, { ...extracted, _countMonth: countMonth }, input.orderRef, chosenStore);
  if (found.refMissing) throw new SurveyRegisterError(`受注番号「${(input.orderRef ?? "").trim()}」が見つかりません。番号を確認してください。`);
  const order = found.order;
  if (order && !input.canAccess(order.storeId)) throw new SurveyRegisterError("この案件の店舗のアンケートを登録する権限がありません。");
  const users = new Set(d.users.map((u) => u.id));
  const pickUser = (v: string | undefined) => (v && users.has(v) ? v : undefined);
  const no = extracted.postcardNo as string | undefined;
  // 店舗 (本部は使わない。お客様のご連絡 2026-12-15「■3」)
  const st = postcardStoreOf(d, { chosen: chosenStore, order, no, uploadStore: doc.storeId });
  if (!st.storeId) throw new SurveyRegisterError("はがきの店舗が決まりません。はがきの店舗 (合志店・中央店・西店・玉名店) を選んでから登録してください。");
  if (!input.canAccess(st.storeId)) throw new SurveyRegisterError("この店舗のアンケートを登録する権限がありません。");
  const sv = surveyFromExtracted(d, {
    extracted,
    order,
    storeId: st.storeId,
    clerkUserId: pickUser(input.clerkUserId ?? kpiSettings(d).clerkByStore[st.storeId]),
    // 担当を選んでいない欄は受注の作業の担当から (はがきに担当者の名前がなくても ②③ の担当と KPI に入る)
    ...fillSurveyStaff(d, order, { salesUserId: pickUser(input.salesUserId), salesUserIds: (input.salesUserIds ?? []).filter((v) => users.has(v)), deliveryUserIds: (input.deliveryUserIds ?? []).filter((v) => users.has(v)) }),
    documentId: doc.id,
    userId: user.id,
    countMonth,
    allowSharedNo: input.allowSharedNo || extracted._sameNoOk === true,
    allowSameCard: input.allowSameCard,
  });
  if ("error" in sv) throw new SurveyRegisterError(sv.error);
  d.surveys.push(sv.survey);
  doc.status = "confirmed";
  doc.linkedType = "survey";
  doc.linkedId = sv.survey.id;
  if (order) {
    relinkDocumentAttachments(d, doc.id, { type: "order", id: order.id, customerId: order.customerId, storeId: order.storeId });
    if (!order.postcardNo && sv.survey.postcardNo) order.postcardNo = sv.survey.postcardNo;
    order.progressNotes.push({ id: newId("pn"), at: nowIso(), userId: user.id, kind: "note", body: `お客様アンケートを登録 (はがき No.${sv.survey.postcardNo ?? "-"} / ①${sv.survey.phoneScore ?? "-"} ②${sv.survey.salesScore ?? "-"} ③${sv.survey.craftsmanScore ?? "-"} ④${sv.survey.finishScore ?? "-"})` });
    order.updatedAt = nowIso();
  }
  addAudit(d, { userId: user.id, action: "create", entity: "survey", entityId: sv.survey.id, entityLabel: `はがき No.${sv.survey.postcardNo ?? "-"}`, summary: `お客様アンケートを登録 (${input.via ?? "はがきの写真から"}${order ? ` / 受注 ${order.number}` : " / 案件未設定"})`, storeId: sv.survey.storeId });
  return sv.survey;
}
