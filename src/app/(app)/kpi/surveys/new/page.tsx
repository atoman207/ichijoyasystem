import { deliveryStaffOf, workStaffOf } from "@/lib/work-staff";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore } from "@/lib/auth/permissions";
import { createSurvey } from "@/lib/actions/kpi";
import { kpiSettings } from "@/lib/kpi-settings";
import { recentOrderOptions, staffOptions } from "@/lib/kpi-options";
import { SurveyForm } from "@/components/kpi/SurveyForm";
import { isSurveyStore } from "@/lib/survey-link";
import { readingFiscalYears } from "@/lib/survey-count";
import { Card, Flash, Note, PageHeader } from "@/components/ui";

export default async function NewSurveyPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const order = sp.orderId ? db.orders.find((o) => o.id === sp.orderId && canAccessStore(user, o.storeId)) : undefined;
  // 作業の担当 (施工完了で確定した実績。src/lib/work-staff.ts) をはがきの ②③ の担当の初期値にする
  const ws = order ? workStaffOf(db, order) : undefined;
  const storeId = order?.storeId ?? user.storeId;
  const start = kpiSettings(db).fiscalStartMonth;
  const years = readingFiscalYears(start);
  return (
    <div className="max-w-5xl">
      <Flash err={sp.err} />
      <PageHeader title="アンケートを手入力で登録" back={{ href: order ? `/orders/${order.id}` : "/kpi/surveys", label: order ? "案件に戻る" : "アンケート一覧" }} />
      <Note tone="accent">はがきの写真があるときは「アンケート読み込み」で撮影すると AI が読み取ります。同じ店舗・同じ年度で、はがき No. も記入内容も同じものは、二重に集計しないよう登録できません。番号が同じでも記入内容が違うときは、別のはがきとしてそれぞれ登録できます。営業担当・工事担当は複数選べます。案件は受注番号で決めてください。</Note>
      <Card className="mt-4">
        <SurveyForm
          action={createSurvey}
          orderRef={order?.number}
          orderOptions={recentOrderOptions(db, user)}
          users={staffOptions(db, storeId)}
          stores={db.stores.filter((s) => isSurveyStore(db, s.id) && canAccessStore(user, s.id))}
          defaults={{ storeId: order && isSurveyStore(db, order.storeId) ? order.storeId : "", clerkUserId: kpiSettings(db).clerkByStore[storeId], salesUserIds: ws?.survey?.length ? ws.survey : order?.createdBy ? [order.createdBy] : [], deliveryUserIds: ws ? deliveryStaffOf(ws) : order?.workerIds }}
          cancelHref={order ? `/orders/${order.id}` : "/kpi/surveys"}
          submitLabel="登録する"
          year={{ value: years[years.length - 1], options: years, startMonth: start }}
        />
      </Card>
    </div>
  );
}
