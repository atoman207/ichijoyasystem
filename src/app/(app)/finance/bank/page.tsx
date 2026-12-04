import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canManageBank } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { bankAccounts, bankLines, bankMonths } from "@/lib/bank/lines";
import { bulkCandidates, matchContext } from "@/lib/bank/match";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { Field, Flash, Input, LinkButton, LinkTabs, PageHeader, Select } from "@/components/ui";
import { LinesTab } from "./tab-lines";
import { AccountsTab, ImportTab, MonthTab } from "./tab-other";

/** 照合の候補を作るため */
export const maxDuration = 60;

const TABS = ["import", "in", "out", "unmatched", "month", "accounts"] as const;
type Tab = (typeof TABS)[number];

/**
 * 銀行の入出金明細 (経理の第 2 段階): 明細の取込 → 入金の照合 (お客様の振込・決済会社などの入金・現金の預け入れ) →
 * 出金の照合 (仕入の支払・総合振込・定期の支払・経費の精算・現金の引き出し) → 合わない明細 → 月の確認。本部スタッフ・管理者
 */
export default async function BankPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canManageBank(user)) redirect("/?err=" + encodeURIComponent("銀行の入出金明細は本部スタッフ・管理者が扱います。"));
  const db = getDb();
  const accounts = bankAccounts(db.settings);
  const account = accounts.some((a) => a.id === sp.account) ? sp.account : undefined;
  const months = bankMonths(db.settings, account);
  const today = toDateKey(new Date());
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.month ?? "") ? sp.month! : (months[0] ?? today.slice(0, 7));
  const tab: Tab = TABS.includes(sp.tab as Tab) ? (sp.tab as Tab) : accounts.length ? (bankLines(db.settings).some((l) => !l.match) ? "unmatched" : "import") : "accounts";
  const qs = (extra: Record<string, string | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ account, month, ...extra })) if (v) q.set(k, v);
    return q.toString();
  };
  const href = (t: Tab, extra: Record<string, string | undefined> = {}) => `/finance/bank?${qs({ tab: t, ...extra })}`;
  const here = href(tab, sp.page ? { page: sp.page } : {});
  const all = bankLines(db.settings, { accountId: account });
  const open = all.filter((l) => !l.match);
  const inMonth = all.filter((l) => l.date.startsWith(month));
  const ctx = tab === "in" || tab === "out" || tab === "unmatched" ? matchContext(db) : undefined;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="銀行の入出金明細"
        description="インターネットバンキングの入出金明細を取り込み、お客様の入金・決済会社の入金・仕入の支払などの記録と照らし合わせます。候補を確かめてボタンを押すと、入金の登録・支払完了をその場で記録します"
        back={{ href: "/finance/month", label: "月末の確認と月次の資料" }}
        actions={
          <>
            <LinkButton href="/payables" variant="secondary">支払の管理</LinkButton>
            <LinkButton href="/finance/month?view=deposits" variant="secondary">入金の内訳</LinkButton>
          </>
        }
      />
      {tab !== "import" && tab !== "accounts" && (
        <AutoApplyForm action="/finance/bank" key={`${account ?? ""}:${month}:${tab}`} className="mb-4 flex flex-wrap items-end gap-2" label="口座と月" testId="bank-filter">
          <input type="hidden" name="tab" value={tab} />
          {accounts.length > 1 && (
            <Field label="口座">
              <Select name="account" defaultValue={account ?? ""}>
                <option value="">すべての口座</option>
                {accounts.map((a) => <option key={a.id} value={a.id}>{a.nickname || a.bank}{a.last4 ? ` ****${a.last4}` : ""}</option>)}
              </Select>
            </Field>
          )}
          {tab !== "unmatched" && <Field label="月"><Input type="month" name="month" defaultValue={month} /></Field>}
          <button type="submit" className="sr-only">表示</button>
        </AutoApplyForm>
      )}
      <LinkTabs
        current={href(tab)}
        items={[
          { href: href("import"), label: "明細の取込" },
          { href: href("in"), label: "入金の照合", count: inMonth.filter((l) => l.dir === "in" && !l.match).length },
          { href: href("out"), label: "出金の照合", count: inMonth.filter((l) => l.dir === "out" && !l.match).length },
          { href: href("unmatched"), label: "合わない明細", count: open.length },
          { href: href("month"), label: "月の確認" },
          { href: href("accounts"), label: "口座", count: accounts.length },
        ]}
      />
      {tab === "import" && <ImportTab db={db} accounts={accounts} accountId={account} />}
      {(tab === "in" || tab === "out") && (
        <LinesTab
          db={db}
          ctx={ctx!}
          lines={inMonth.filter((l) => l.dir === tab)}
          bulk={bulkCandidates(ctx!, bankLines(db.settings).filter((l) => !l.match && l.dir === tab && l.date.startsWith(month)), today).filter((b) => !account || b.line.accountId === account)}
          accounts={accounts}
          here={here}
          detailHref={(id) => href(tab, { line: id, ...(sp.page ? { page: sp.page } : {}) })}
          selected={sp.line}
          page={sp.page}
          path="/finance/bank"
          sp={{ tab, account, month }}
          empty={`${month.replace("-", " 年 ")} 月の${tab === "in" ? "入金" : "出金"}の明細はありません`}
        />
      )}
      {tab === "unmatched" && (
        <LinesTab
          db={db}
          ctx={ctx!}
          lines={open}
          accounts={accounts}
          here={here}
          detailHref={(id) => href("unmatched", { line: id, ...(sp.page ? { page: sp.page } : {}) })}
          selected={sp.line}
          page={sp.page}
          path="/finance/bank"
          sp={{ tab, account }}
          empty="照合していない明細はありません"
        />
      )}
      {tab === "month" && <MonthTab db={db} accounts={account ? accounts.filter((a) => a.id === account) : accounts} month={month} />}
      {tab === "accounts" && <AccountsTab db={db} accounts={accounts} edit={sp.edit} />}
    </div>
  );
}
