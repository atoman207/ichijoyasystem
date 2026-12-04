import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageCashless, canManageFinance, canSeeAllStores } from "@/lib/auth/permissions";
import type { StoreId } from "@/lib/db/types";
import type { CashlessCtx } from "./ctx";
import { cashlessMatch, payoutSettled } from "@/lib/cashless/match";
import { cashlessImports, cashlessPayouts, cashlessSettings, cashlessTxns, PROVIDER_LABEL } from "@/lib/cashless/model";
import { yen } from "@/lib/format";
import { LinkButton, LinkTabs, PageHeader, Stat } from "@/components/ui";
import { ImportTab } from "./tab-import";
import { MatchTab } from "./tab-match";
import { PayoutsTab } from "./tab-payouts";
import { IssuesTab } from "./tab-issues";
import { SettingsTab } from "./tab-settings";

export const dynamic = "force-dynamic";

/**
 * PayPay・カードの決済の取込と照合 (経理の第 2 段階): 決済会社の明細・PayPay のお知らせのメールの取引を、請求書の入金の記録とひも付け、
 * 銀行への入金 (振込) ごとに手数料を確かめて消し込む。店長は自店舗の取引だけ
 */
export default async function CashlessPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canManageCashless(user)) redirect("/finance?err=" + encodeURIComponent("PayPay・カードの照合は店長・本部スタッフ・管理者が行います。"));
  const db = getDb();
  const all = canSeeAllStores(user);
  const hq = canManageFinance(user);
  const tabs = ["import", "match", "payouts", "issues", ...(hq ? ["settings"] : [])];
  const tab = tabs.includes(sp.tab ?? "") ? sp.tab! : "match";
  const inScope = (storeId: StoreId | undefined) => all || (storeId !== undefined && storeId === user.storeId);

  const set = cashlessSettings(db);
  const match = cashlessMatch(db);
  const views = match.views.filter((v) => inScope(v.storeId) || (v.invoice && inScope(v.invoice.storeId)));
  const unmatchedPayments = match.unmatchedPayments.filter((u) => inScope(u.invoice.storeId));
  const issues = views.filter((v) => v.issues.length > 0 && v.state !== "ignored");
  const unmapped = [...new Set(cashlessTxns(db).filter((t) => !set.stores[t.storeKey]).map((t) => t.storeKey))];
  const payouts = cashlessPayouts(db);
  const openPayouts = payouts.filter((p) => !payoutSettled(db, p));
  const linked = views.filter((v) => v.state === "linked");
  const candidates = views.filter((v) => v.state === "candidate" || v.state === "none");
  const legacy = views.filter((v) => v.state === "legacy");
  const base = "/finance/cashless";
  const ctx: CashlessCtx = { db, user, sp, set, match, views, unmatchedPayments, base, inScope, hq };

  return (
    <div>
      <PageHeader
        title="PayPay・カードの照合"
        description="決済会社の明細・PayPay のお知らせのメールの決済を、請求書の入金の記録とひも付けます。入金の記録のない決済は、同じ金額の未入金の請求書を候補に出します。銀行への入金 (振込) ごとに、手数料を確かめてまとめて消し込みます"
        back={{ href: "/finance?tab=settlement", label: "決済会社・商品券の入金待ち (消込)" }}
        actions={<LinkButton href="/finance?tab=settlement" variant="secondary">入金待ちの一覧</LinkButton>}
      />
      <div className="mb-6 grid grid-cols-2 gap-3 @3xl:grid-cols-4">
        <Stat label="入金の記録とひも付いた決済" value={`${linked.length} 件`} sub={`${yen(linked.reduce((a, v) => a + v.effective, 0))}${legacy.length ? ` · 以前の売上 ${legacy.length} 件` : ""}`} tone="good" href={`${base}?tab=match&state=linked`} />
        <Stat label="入金の記録のない決済" value={`${candidates.length} 件`} sub={`候補どおりに記録できる ${views.filter((v) => v.best).length} 件`} tone={candidates.length ? "warn" : undefined} href={`${base}?tab=match&state=open`} />
        <Stat label="合わない取引・入金" value={`${issues.length + unmatchedPayments.length} 件`} sub={`明細に決済のない入金 ${unmatchedPayments.length} 件`} tone={issues.length + unmatchedPayments.length ? "critical" : undefined} href={`${base}?tab=issues`} />
        <Stat label="消し込んでいない入金 (振込)" value={`${openPayouts.length} 件`} sub={openPayouts.length ? `${openPayouts.map((p) => PROVIDER_LABEL[p.provider]).filter((x, i, a) => a.indexOf(x) === i).join("・")}` : "なし"} href={`${base}?tab=payouts`} />
      </div>
      {hq && unmapped.length > 0 && (
        <p className="mb-4 rounded-xl border border-warn/40 bg-warn-soft px-4 py-2 text-sm text-warn-ink" data-testid="cashless-unmapped">
          決済会社の店舗のうち {unmapped.length} 件は、システムのどの店舗か決まっていません。<a href={`${base}?tab=settings`} className="font-medium underline">設定のタブで店舗を選んでください</a> (決めるまでは、同じ日の入金の記録だけを候補にします)。
        </p>
      )}
      <LinkTabs
        current={`${base}?tab=${tab}`}
        items={[
          { href: `${base}?tab=import`, label: "取込", count: cashlessImports(db).length || undefined },
          { href: `${base}?tab=match`, label: "取引の照合", count: candidates.length || undefined },
          { href: `${base}?tab=payouts`, label: "入金 (振込) と手数料", count: openPayouts.length || undefined },
          { href: `${base}?tab=issues`, label: "合わない取引", count: issues.length + unmatchedPayments.length || undefined },
          ...(hq ? [{ href: `${base}?tab=settings`, label: "設定 (店舗の対応・手数料率)", count: unmapped.length || undefined }] : []),
        ]}
      />
      {tab === "import" && <ImportTab {...ctx} />}
      {tab === "match" && <MatchTab {...ctx} />}
      {tab === "payouts" && <PayoutsTab {...ctx} />}
      {tab === "issues" && <IssuesTab {...ctx} />}
      {tab === "settings" && hq && <SettingsTab {...ctx} />}
    </div>
  );
}
