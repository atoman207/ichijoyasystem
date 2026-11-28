import type { Database, Order } from "@/lib/db/types";
import { buildCaseMap } from "@/lib/case-group";
import { ADD_KIND, addKindOf, type AddKind } from "@/lib/add-kind";

export { ADD_KIND, ADD_KINDS, addKindOf, guessAddKind, parseAddKind, type AddKind } from "@/lib/add-kind";

/**
 * 進行中の案件への追加の問い合わせ (お客様のご要望 2026-11-28「■5」)
 * ------------------------------------------------------------
 * 案件が進み始めてから施工完了までに、お客様から追加のご連絡が入る (施工内容の追加・変更・一部キャンセル・気になっていること・要望・注意事項・日程の変更)。
 * 問い合わせとして登録して進行中の案件に追加すると (Inquiry.caseId)、予定表の予定を押した画面の現場情報の近くに「追加問い合わせ」として赤字で出す。
 * 種類 (Inquiry.addKind) で出し方と次の操作を変える:
 * - note    連絡・要望・注意事項           → 赤字で出す (現場の社員が見落とさないように)
 * - change  施工内容の追加・変更・一部キャンセル → 赤字で出す + 見積の明細を直す (予定表の画面の「明細を直す」)
 * - schedule 時間・日程の変更               → 出さない (予定表の日時を変えて対応。問い合わせ・写真は案件の履歴に残る)
 * - extra   別の日の追加工事               → 赤字で出す + 同じ案件に見積 (追加工事) と予定を足す
 * 施工が終わった案件 (受注がすべて施工完了・請求済・入金済) には出さない。種類を選んでいない以前の問い合わせは文から推定する
 */

export interface CaseAddition {
  id: string;
  number: string;
  receivedAt: string;
  kind: AddKind;
  kindLabel: string;
  summary: string;
  detail?: string;
  href: string;
  /** 種類を自分で選んでいない (文から推定) */
  guessed: boolean;
}

const DONE: Order["status"][] = ["completed", "invoiced", "paid"];

/** 案件 (どの記録の ID からでも) の追加問い合わせ (現場情報の近くに出すもの。新しい順)。日程の変更・削除済み・施工が終わった案件は出さない */
export function caseAdditions(db: Pick<Database, "inquiries" | "quotes" | "orders">, recordId: string | undefined, opts: { includeSchedule?: boolean } = {}): CaseAddition[] {
  if (!recordId) return [];
  const map = buildCaseMap(db);
  const caseId = map.caseOf(recordId);
  const m = caseId ? map.members(caseId) : undefined;
  if (!m) return [];
  const live = m.orders.filter((o) => o.status !== "cancelled");
  if (live.length && live.every((o) => DONE.includes(o.status))) return [];
  // 追加の問い合わせ = 案件の最初の問い合わせ以外 (ほかの案件に追加した問い合わせ = caseId、同じ案件の 2 件目以降)
  const first = m.inquiries.find((i) => !i.caseId) ?? m.inquiries[0];
  return m.inquiries
    .filter((i) => i.id !== first?.id && !i.deleted && i.id !== caseId)
    .map((i) => {
      const kind = addKindOf(i);
      return { id: i.id, number: i.number, receivedAt: i.receivedAt, kind, kindLabel: ADD_KIND[kind].label, summary: i.summary || "(内容の記入なし)", detail: i.detail && i.detail !== i.summary ? i.detail.slice(0, 300) : undefined, href: `/inquiries/${i.id}`, guessed: !i.addKind };
    })
    .filter((a) => opts.includeSchedule || a.kind !== "schedule")
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}
