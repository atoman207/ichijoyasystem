import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canManageBank, canManageFinance, canPay, canRegisterPurchase, canSeeAllStores, canViewPurchase } from "@/lib/auth/permissions";
import { toDateKey, yen } from "@/lib/format";
import type { StoreId } from "@/lib/db/types";
import { missingBills } from "@/lib/payables/arrival";
import { billDocs, billNotices, billState, canSeeBillDoc, canSeeNotice } from "@/lib/bills/inbox";
import { overduePurchases } from "@/lib/payables/match";
import { recurringRows } from "@/lib/payables/recurring";
import { Flash, LinkButton, LinkTabs, PageHeader, Stat } from "@/components/ui";
import { LedgerTab } from "./tab-ledger";
import { ArrivalTab } from "./tab-arrival";
import { RecurringTab } from "./tab-recurring";
import { ApTab } from "./tab-ap";
import { ScheduleTab } from "./tab-schedule";
import { TransferTab } from "./tab-transfer";
import { SourcesTab } from "./tab-sources";
import { MonthEndTab } from "./tab-monthend";

/** 支払の管理 (経理の第 1 段階): 支払の台帳・請求書の到着チェック・定期の支払・月の買掛一覧・支払予定表・総合振込 */
export default async function PayablesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canRegisterPurchase(user)) redirect("/?err=" + encodeURIComponent("支払の管理は店長・本部スタッフ・管理者が閲覧できます。"));
  const db = getDb();
  const today = toDateKey(new Date());
  const all = canSeeAllStores(user);
  const manage = canManageFinance(user);
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month ?? "") ? sp.month! : today.slice(0, 7);
  const store = all && db.stores.some((s) => s.id === sp.store) ? (sp.store as StoreId) : undefined;
  const TABS = ["ledger", "arrival", "sources", "recurring", "ap", "schedule", ...(canPay(user) ? ["monthend", "transfer"] : [])];
  const tab = TABS.includes(sp.tab ?? "") ? sp.tab! : "ledger";
  const late = overduePurchases(db, today).filter((p) => canViewPurchase(user, p));
  const missing = manage ? missingBills(db, today) : [];
  const recLate = recurringRows(db, today.slice(0, 7), today.slice(0, 7), (id) => canAccessStore(user, id)).filter((r) => r.status === "planned" && !r.purchase && r.date < today);
  const open = db.purchases.filter((p) => canViewPurchase(user, p) && p.status !== "paid" && p.status !== "rejected");
  const q = store ? `&store=${store}` : "";
  // 請求書の受信箱の未処理 (届いて未登録の請求書 + 取得が必要な Web の請求書。src/lib/bills/)
  const inbox = billDocs(db).filter((d) => canSeeBillDoc(user, d) && ["waiting", "review"].includes(billState(d))).length + billNotices(db).filter((n) => n.status === "open" && canSeeNotice(user, n)).length;
  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="支払の管理"
        description="仕入・経費・口座振替・カード・店舗の現金の支払を 1 つにまとめ、請求書の未着・支払の漏れ・二重払いを防ぎます"
        back={{ href: "/purchases", label: "仕入・買掛" }}
        actions={<>{canPay(user) && <LinkButton href="/payables?tab=monthend">今月末の支払</LinkButton>}<LinkButton href="/payables/inbox" variant="secondary">請求書の受信箱{inbox ? ` (未処理 ${inbox})` : ""}</LinkButton>{manage && <LinkButton href="/payables/takeover" variant="secondary">仕入先・買掛残高の引き継ぎ</LinkButton>}{canManageBank(user) && <LinkButton href="/finance/bank?tab=out" variant="secondary">銀行の明細と照合</LinkButton>}<LinkButton href="/finance/month" variant="secondary">月末の確認と月次の資料</LinkButton><LinkButton href="/purchases/new">+ 仕入請求書を登録</LinkButton></>}
      />
      <div className="mb-6 grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label="未払いの仕入請求書" value={yen(open.reduce((a, p) => a + p.amount, 0))} sub={`${open.length} 件`} href="/payables?tab=ledger&kind=purchase" />
        <Stat label="支払予定日を過ぎた未払い" value={yen(late.reduce((a, p) => a + p.amount, 0))} sub={`${late.length} 件`} tone={late.length ? "critical" : undefined} href="/payables?tab=ledger&state=late" />
        {manage && <Stat label="請求書の未着 (先々月・先月)" value={`${missing.length} 社`} tone={missing.length ? "warn" : undefined} href={`/payables?tab=arrival&month=${missing[0]?.month ?? month}`} />}
        <Stat label="定期の支払の記録もれ (今月)" value={`${recLate.length} 件`} tone={recLate.length ? "warn" : undefined} href="/payables?tab=recurring" />
      </div>
      <LinkTabs
        current={`/payables?tab=${tab}${q}`}
        items={[
          { href: `/payables?tab=ledger${q}`, label: "支払の台帳" },
          ...(manage ? [{ href: `/payables?tab=arrival${q}`, label: "請求書の到着チェック", count: missing.length }, { href: `/payables?tab=sources${q}`, label: "請求書の受け取り方" }] : []),
          { href: `/payables?tab=recurring${q}`, label: "定期の支払" },
          { href: `/payables?tab=ap${q}`, label: "買掛一覧 (月)" },
          { href: `/payables?tab=schedule${q}`, label: "支払予定表" },
          ...(canPay(user) ? [{ href: `/payables?tab=monthend${q}`, label: "今月末の支払 (総合振込)" }, { href: `/payables?tab=transfer${q}`, label: "総合振込" }] : []),
        ]}
      />
      {tab === "ledger" && <LedgerTab db={db} user={user} sp={sp} today={today} store={store} />}
      {tab === "arrival" && manage && <ArrivalTab db={db} month={/^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month ?? "") ? month : undefined} today={today} />}
      {tab === "sources" && manage && <SourcesTab db={db} />}
      {tab === "recurring" && <RecurringTab db={db} user={user} month={month} today={today} store={store} edit={sp.edit} />}
      {tab === "ap" && <ApTab db={db} user={user} month={month} store={store} scope={sp.scope} />}
      {tab === "schedule" && <ScheduleTab db={db} user={user} month={month} store={store} />}
      {tab === "monthend" && <MonthEndTab db={db} user={user} month={month} today={today} />}
      {tab === "transfer" && <TransferTab db={db} month={month} today={today} />}
    </div>
  );
}
