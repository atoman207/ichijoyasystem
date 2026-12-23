import { deliveryStaffOf, workStaffOf } from "@/lib/work-staff";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore } from "@/lib/auth/permissions";
import { createSurvey } from "@/lib/actions/kpi";
import { kpiSettings } from "@/lib/kpi-settings";
import { recentOrderOptions, staffOptions } from "@/lib/kpi-options";
import { SurveyForm } from "@/components/kpi/SurveyForm";
import { isSurveyStore } from "@/lib/survey-link";
import { Card, Flash, Note, PageHeader } from "@/components/ui";

export default async function NewSurveyPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const order = sp.orderId ? db.orders.find((o) => o.id === sp.orderId && canAccessStore(user, o.storeId)) : undefined;
  // 作業の担当 (施工完了で確定した実績。src/lib/work-staff.ts) をはがきの ②③ の担当の初期値にする
  const ws = order ? workStaffOf(db, order) : undefined;
  const storeId = order?.storeId ?? user.storeId;
  return (
    <div className="max-w-5xl">
      <Flash err={sp.err} />
      <PageHeader title="アンケートを手入力で登録" back={{ href: order ? `/orders/${order.id}` : "/kpi/surveys", label: order ? "案件に戻る" : "アンケート一覧" }} />
      <Note tone="accent">はがきの写真があるときは「書類取込」で撮影すると AI が読み取ります。はがき No. が同じ店舗で同じ年度に登録済みのときは、二重に集計しないよう登録できません。西店のはがき No. 13336〜13351 は、別のお客様に同じ番号が使われているため、同じ番号でも別のお客様のはがきとして登録できます。案件は受注番号で決めてください。</Note>
      <Card className="mt-4">
        <SurveyForm
          action={createSurvey}
          orderRef={order?.number}
          orderOptions={recentOrderOptions(db, user)}
          users={staffOptions(db, storeId)}
          stores={db.stores.filter((s) => isSurveyStore(db, s.id) && canAccessStore(user, s.id))}
          defaults={{ storeId: order && isSurveyStore(db, order.storeId) ? order.storeId : "", clerkUserId: kpiSettings(db).clerkByStore[storeId], salesUserId: ws?.survey[0] ?? order?.createdBy, deliveryUserIds: ws ? deliveryStaffOf(ws) : order?.workerIds }}
          cancelHref={order ? `/orders/${order.id}` : "/kpi/surveys"}
          submitLabel="登録する"
        />
      </Card>
    </div>
  );
}
