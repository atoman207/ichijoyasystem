import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canSeeAllStores } from "@/lib/auth/permissions";
import { aiStatus } from "@/lib/ai/provider";
import { markListDuplicates, pendingPostcards, postcardRow } from "@/lib/survey-bulk";
import { isSurveyStore } from "@/lib/survey-link";
import { kpiSettings } from "@/lib/kpi-settings";
import { defaultCountMonth, recentFiscalYears } from "@/lib/survey-count";
import { Badge, Card, CardHeader, LinkButton, Note, PageHeader } from "@/components/ui";
import { KpiTabs } from "@/components/kpi/KpiTabs";
import { PostcardBulk } from "@/components/kpi/PostcardBulk";

export const maxDuration = 60;

/**
 * アンケートはがきをまとめて読み取る (お客様のご要望 2026-12-10「■9」)。
 * 読み取り済みでまだ登録していないはがき (直近 90 日) を一覧にし、確かめてからまとめて登録する。
 * 決まり (案件・担当・二重登録) は書類取込の「アンケートとして登録」と同じ (src/lib/survey-bulk.ts・src/lib/survey-register.ts)
 */
export default async function PostcardBulkPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const ai = aiStatus();
  const rows = markListDuplicates(pendingPostcards(db, user).map((d) => postcardRow(db, user, d)));
  const names = Object.fromEntries(db.users.map((u) => [u.id, u.name]));
  const storeNames = Object.fromEntries(db.stores.map((s) => [s.id, s.name]));
  // 読み取るときの店舗: 本部の社員は「はがき No. から自動で決める」が既定 (本部ははがきの店舗にしない。お客様のご連絡 2026-12-15「■3」)
  const ownIsSurveyStore = isSurveyStore(db, user.storeId);
  const stores = canSeeAllStores(user)
    ? [
        ...(ownIsSurveyStore ? [] : [{ id: user.storeId, name: "はがき No. から自動で決める" }]),
        ...db.stores.filter((s) => s.kind !== "hq" && canAccessStore(user, s.id)).map((s) => ({ id: s.id, name: s.name })),
      ]
    : undefined;
  const defaultStoreId = user.storeId;
  // 一覧の行で選び直せる店舗 (合志店・中央店・西店・玉名店など。本部は除く)
  const rowStores = db.stores.filter((s) => s.kind !== "hq" && canAccessStore(user, s.id)).map((s) => ({ id: s.id, name: s.name }));
  const fiscalStartMonth = kpiSettings(db).fiscalStartMonth;
  const fiscalYears = recentFiscalYears(fiscalStartMonth);
  const countMonth = defaultCountMonth();

  return (
    <div>
      <PageHeader
        title="KPI · はがきをまとめて読み取る"
        description="お客様アンケートのはがきの写真・スキャンした PDF をまとめて読み取り、案件・担当者を確かめてから一度に登録します (何枚か並べて撮った写真・スキャンも 1 枚ずつに分けて読みます)"
        badge={<Badge tone={ai.enabled ? "good" : "neutral"}>{ai.enabled ? `AI 読取: ${ai.label}` : "AI 読取: 未接続"}</Badge>}
        actions={
          <>
            <LinkButton href="/kpi/surveys" variant="secondary" size="sm">アンケートの一覧へ</LinkButton>
            <LinkButton href="/capture?kind=survey_postcard" variant="ghost" size="sm">1 枚ずつ撮影して登録</LinkButton>
          </>
        }
      />
      <KpiTabs current="/kpi/surveys" sp={sp} user={user} />
      {!ai.enabled && <Note tone="warn">AI の読み取りが使えないため、はがきを読み取れません。1 枚ずつ「手入力で登録」してください。</Note>}
      <Card>
        <CardHeader
          title="1. はがきを読み取る → 2. 確かめる → 3. まとめて登録"
          description="「登録できます」のはがきは、はじめから選んだ状態です。「要確認」は担当や店舗が決まらないときなど、本当に確かめが要るときだけ出します。一覧は左上のナンバー順です。登録すると返信率・評価・KPI・インセンティブの集計に入ります。"
        />
        <PostcardBulk rows={rows} names={names} storeNames={storeNames} stores={stores} rowStores={rowStores} defaultStoreId={defaultStoreId} fiscalStartMonth={fiscalStartMonth} fiscalYears={fiscalYears} defaultCountMonth={countMonth} />
      </Card>
    </div>
  );
}
