import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { approverRole, canApplyCustomerChange, canEditCaseStore } from "@/lib/auth/permissions";
import { updateCustomer } from "@/lib/actions/customers";
import { approvalSettings } from "@/lib/approval-rules";
import { customerNoticeAudience } from "@/lib/customer-change-notice";
import { CustomerForm } from "@/components/features/CustomerForm";
import { Card, Flash, Note, PageHeader } from "@/components/ui";

export default async function EditCustomerPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string; err?: string; returnTo?: string }> }) {
  const { id } = await params;
  const { msg, err, returnTo: rawReturn } = await searchParams;
  const returnTo = rawReturn && /^\/(?!\/)[^\s\\]*$/.test(rawReturn) ? rawReturn : undefined;
  const user = await requireUser();
  const db = getDb();
  const customer = db.customers.find((c) => c.id === id);
  if (!customer) notFound();
  // 店長はほかの店舗のお客様も編集できる (permissions.ts の canEditCaseStore)
  if (!canEditCaseStore(user, customer.storeId)) redirect("/customers?err=" + encodeURIComponent("この顧客を編集する権限がありません。"));
  const needsApproval = approvalSettings(db).customerChange && !canApplyCustomerChange(user, customer.storeId);
  // 承認者: 店長 (店長の申請・承認できる店長がいない店舗は管理者。actions/customers.ts と同じ approverRole)
  const approver = needsApproval ? approverRole(db.users, customer.storeId, false, user.id) : "admin";
  const pending = db.approvals.some((a) => a.type === "customer_change" && a.targetId === customer.id && a.status === "pending");
  // 承認なしのとき: 重要な情報の変更を知らせる相手 (店舗スタッフ → 担当店舗の店長・本部・管理者 / 店長 → 本部・管理者。src/lib/customer-change-notice.ts)
  const audience = needsApproval ? undefined : customerNoticeAudience(db, user);
  return (
    <div className="max-w-3xl">
      <Flash msg={msg} err={err} />
      <PageHeader title={`${customer.name} の情報を編集`} back={returnTo ? { href: returnTo, label: "元の画面" } : { href: `/customers/${id}`, label: "顧客詳細" }} />
      {pending && <Note tone="warn">重要情報の変更が承認待ちです。承認・差戻しの後に、もう一度変更してください (氏名・電話・住所などの欄は承認待ちの間は変えられません)。</Note>}
      <Card className="mt-4">
        <CustomerForm
          action={updateCustomer.bind(null, id)}
          customer={customer}
          stores={db.stores}
          users={db.users.filter((u) => u.active)}
          user={user}
          cancelHref={returnTo ?? `/customers/${id}`}
          returnTo={returnTo}
          changeNote={needsApproval ? `氏名・フリガナ・区分・電話・メール・郵便番号・住所の変更は、${approver === "admin" ? "管理者" : "店長"}の承認後に反映されます。ほかの項目はすぐに反映されます。` : undefined}
          noticeNote={audience ? `変更はすぐに反映され、変更前と変更後が変更履歴に残ります。氏名・フリガナ・区分・電話 (ほかの電話番号を含む)・メール・郵便番号・住所を変えたときは、${audience}にお知らせします。` : undefined}
        />
      </Card>
    </div>
  );
}
