import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore } from "@/lib/auth/permissions";
import { aiStatus } from "@/lib/ai/provider";
import { markListDuplicates, pendingPostcards, postcardRow } from "@/lib/survey-bulk";
import { isSurveyStore } from "@/lib/survey-link";
import { kpiSettings } from "@/lib/kpi-settings";
import { surveyPhoto } from "@/lib/kpi-options";
import { deliveryOf, salesOf } from "@/lib/kpi";
import { countMonthLabel, fiscalMonths, readingFiscalYears } from "@/lib/survey-count";
import { SCORE_QUESTIONS } from "@/lib/survey";
import { sampleAllowed } from "@/lib/ai/sample";
import { LinkButton, Note, PageHeader } from "@/components/ui";
import { PostcardBulk, type SharedCard } from "@/components/kpi/PostcardBulk";

export const maxDuration = 60;

/**
 * アンケート読み込み (お客様のご要望 2026-12-25: 読み込みと集計の入口を分ける・読み込みは作業に特化した分かりやすい画面)。
 * 年度を選ぶ → 撮影・写真を選ぶ → はっきり読めたはがきはその場で登録 (src/lib/survey-auto.ts)。確認の要るはがき (直近 90 日) だけを一覧で直す。
 * 集計は /kpi/surveys (アンケート集計)
 */
export default async function PostcardBulkPage() {
  const user = await requireUser();
  const db = getDb();
  const ai = aiStatus();
  const rows = markListDuplicates(pendingPostcards(db, user).map((d) => postcardRow(db, user, d)));
  const start = kpiSettings(db).fiscalStartMonth;
  const years = readingFiscalYears(start)
    .reverse()
    .map((fy, i) => {
      const m = fiscalMonths(fy, start);
      return { fy, label: `${fy}年度${i === 0 ? " (今年度)" : ""}`, range: `${countMonthLabel(m[0])}〜${countMonthLabel(m[11])}` };
    });
  const nameOf = new Map(db.users.map((u) => [u.id, u.name]));
  const names = (ids: string[], raw?: string) => ids.map((id) => nameOf.get(id)).filter(Boolean).join("・") || raw || "-";
  // 同じ番号の登録済みのはがき (写真を並べて見比べる)
  const shared: Record<string, SharedCard[]> = {};
  for (const r of rows) {
    if (!r.sharedSurveyIds.length) continue;
    shared[r.docId] = r.sharedSurveyIds.flatMap((id) => {
      const s = db.surveys.find((x) => x.id === id);
      if (!s) return [];
      return [{ id, no: s.postcardNo ?? "-", scores: SCORE_QUESTIONS.map((q) => `${q.no}${s[q.key] ?? "-"}`).join(" "), staff: `営業 ${names(salesOf(s), s.salesName)} / 工事 ${names(deliveryOf(s), s.craftsmanName)}`, photoId: surveyPhoto(db, s.documentId, s.orderId)?.id }];
    });
  }
  const staff = db.users.filter((u) => u.active).sort((a, b) => a.kana.localeCompare(b.kana, "ja")).map((u) => ({ id: u.id, name: u.name, storeId: u.storeId }));
  const stores = db.stores.filter((s) => isSurveyStore(db, s.id) && canAccessStore(user, s.id)).map((s) => ({ id: s.id, name: s.name }));

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="アンケート読み込み" actions={<LinkButton href="/kpi/surveys" variant="secondary" size="sm">アンケート集計</LinkButton>} />
      {!ai.enabled && !sampleAllowed() && <Note tone="warn">AI の読み取りが使えないため、はがきを読み込めません。お急ぎのときは「手入力で登録」してください。</Note>}
      <PostcardBulk rows={rows} shared={shared} staff={staff} stores={stores} years={years} storeId={user.storeId} aiReady={ai.enabled || sampleAllowed()} />
      <details className="mt-6 text-sm text-ink-2">
        <summary className="cursor-pointer">うまく読み取れないとき</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>明るい場所で、真上から、はがきの四隅がすべて写るように撮ってください。</li>
          <li>何枚か並べるときは、少し離して重ねずに、1 枚の写真に 6 枚くらいまでにしてください。</li>
          <li>PDF は 1 つ 60 ページ・9.5 MB までです。</li>
          <li>
            写真がないときは <LinkButton href="/kpi/surveys/new" variant="ghost" size="sm">手入力で登録</LinkButton>
          </li>
        </ul>
      </details>
    </div>
  );
}
