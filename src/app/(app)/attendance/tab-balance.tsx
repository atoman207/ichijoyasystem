import Link from "@/components/ui/Link";
import { canSeeAllStores, canViewLeaveBalanceOf } from "@/lib/auth/permissions";
import { fmtDate } from "@/lib/format";
import { compLedger, fmtDays, hrSettings, LEAVE_SLOT, md, paidBalance, staffLeaveRows, type GrantState, type StaffLeaveRow } from "@/lib/hr/leave";
import { attendanceEmployees } from "@/lib/hr/timecard";
import { Badge, Card, CardHeader, Note, Stat, StoreTag, Table, Td, Th, Tr, buttonClass } from "@/components/ui";
import type { Ctx } from "./parts";

/**
 * 残日数 (有給・振休をいつでも分かりやすく。お客様のご要望 2026-12-01「■6」)。
 * 本人 = 自分の分 (当年度分・繰越分・期限・振休の休日出勤ごと)。本部・管理者 = 全員の一覧 (上限を超えた振休・期限の近い有給・年 5 日 が分かる)
 */
export function BalanceTab({ ctx }: { ctx: Ctx }) {
  const { db, user, today } = ctx;
  const all = canSeeAllStores(user);
  const hr = hrSettings(db);
  const mine = staffLeaveRows(db, [user], today)[0];
  const rows = all ? staffLeaveRows(db, attendanceEmployees(db), today) : [];
  return (
    <div className="space-y-4">
      <MyBalance row={mine} ctx={ctx} limit={hr.compLimit} />
      {all && (
        <Card padded={false}>
          <div className="p-4 pb-0">
            <CardHeader title="全員の残日数" description={`今日 (${fmtDate(today)}) の残り。承認済みの先の休暇も差し引いています。振休の上限は ${fmtDays(hr.compLimit)}。ほかの社員の残日数が見えるのは本部・管理者だけです`} />
          </div>
          <Table className="rounded-none border-0 shadow-none" minWidth="min-w-[880px]">
            <thead>
              <tr>
                <Th>社員</Th>
                <Th align="right">有給の残り</Th>
                <Th align="right">当年度分</Th>
                <Th align="right">繰越分</Th>
                <Th>期限の近い有給</Th>
                <Th align="right">振休の残り</Th>
                <Th>年 5 日の取得</Th>
                <Th>次の付与</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const { current, carry } = splitPaid(paidBalance(db, r.user.id, today).grants);
                return (
                  <Tr key={r.user.id}>
                    <Td>
                      <Link href={`/leave?tab=me&user=${r.user.id}`} className="text-sm font-medium text-ink hover:text-accent">{r.user.name}</Link>
                      <div className="mt-0.5"><StoreTag store={db.stores.find((s) => s.id === r.user.storeId)} short /></div>
                    </Td>
                    <Td align="right" className="text-base font-semibold tnum">{fmtDays(r.paid.remaining)}{r.paid.pending > 0 && <div className="text-[11px] font-normal text-ink-3">申請中 {fmtDays(r.paid.pending)}</div>}</Td>
                    <Td align="right" className="tnum">{fmtDays(current)}</Td>
                    <Td align="right" className="tnum">{fmtDays(carry)}</Td>
                    <Td className="text-xs">{r.paid.expiring.length ? r.paid.expiring.map((e) => <div key={e.expiresOn} className="text-warn-ink">{fmtDate(e.expiresOn)} までに {fmtDays(e.days)}</div>) : <span className="text-ink-3">-</span>}</Td>
                    <Td align="right" className={`text-base font-semibold tnum ${r.comp.overLimit ? "text-critical-ink" : ""}`}>
                      {fmtDays(r.comp.remaining)}
                      {r.comp.planned > 0 && <div className="text-[11px] font-normal text-ink-3">予定 {fmtDays(r.comp.planned)}</div>}
                      {r.comp.overLimit && <div className="text-[11px] font-normal">上限を超えています</div>}
                      {r.comp.shortage > 0 && <div className="text-[11px] font-normal text-critical-ink">休日出勤のない振休 {fmtDays(r.comp.shortage)}</div>}
                    </Td>
                    <Td className="text-xs">{r.obligation ? r.obligation.met ? <span className="text-good-ink">取得済み</span> : <span className="text-warn-ink">{fmtDate(r.obligation.deadline)} まであと {fmtDays(r.obligation.required - r.obligation.taken)}</span> : <span className="text-ink-3">-</span>}</Td>
                    <Td className="text-xs">{r.next && hr.profiles[r.user.id]?.noAutoGrant ? <span className="text-ink-3">自動で付与しない</span> : r.next ? <span className={r.next.due ? "font-medium text-critical-ink" : "text-ink-2"}>{fmtDate(r.next.date)}{r.next.days !== undefined ? ` ${r.next.days} 日` : ""}{r.next.due ? " (付与日を過ぎています)" : ""}</span> : <span className="text-ink-3">基準日が未登録</span>}</Td>
                  </Tr>
                );
              })}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}

/** 使える付与の残りを、当年度分 (いちばん新しい付与) と繰越分 (それより前) に分ける */
function splitPaid(grants: GrantState[]): { current: number; carry: number } {
  const active = grants.filter((g) => g.state === "active");
  const baseOf = (g: GrantState) => g.grant.baseDate ?? g.grant.grantDate;
  const latest = active.map(baseOf).sort().at(-1);
  const sum = (list: GrantState[]) => list.reduce((t, g) => t + g.remainingHalves, 0) / 2;
  return { current: sum(active.filter((g) => baseOf(g) === latest)), carry: sum(active.filter((g) => baseOf(g) !== latest)) };
}

function MyBalance({ row, ctx, limit }: { row: StaffLeaveRow; ctx: Ctx; limit: number }) {
  const { db, user, today } = ctx;
  if (!canViewLeaveBalanceOf(user, user)) return null;
  const paid = row.paid;
  const { current, carry } = splitPaid(paid.grants);
  const works = compLedger(db, user.id, { today }).works.filter((w) => w.remainingHalves > 0);
  return (
    <Card>
      <CardHeader title="自分の残日数" description="承認済みの先の休暇も差し引いた残りです" action={<Link href="/leave?tab=me" className={buttonClass("secondary", "sm")}>有給・振休を申請</Link>} />
      <div className="grid grid-cols-1 gap-3 @xl:grid-cols-3">
        <Stat label="有給の残り" value={fmtDays(paid.remaining)} sub={`当年度分 ${fmtDays(current)} · 繰越分 ${fmtDays(carry)}${paid.pending ? ` · 申請中 ${fmtDays(paid.pending)}` : ""}`} />
        <Stat label={`振休の残り (上限 ${fmtDays(limit)})`} value={fmtDays(row.comp.remaining)} tone={row.comp.overLimit ? "critical" : undefined} sub={[row.comp.planned ? `休日出勤の予定 ${fmtDays(row.comp.planned)}` : "", row.comp.pending ? `申請中 ${fmtDays(row.comp.pending)}` : "", row.comp.overLimit ? "上限を超えています。振休の日を決めてください" : ""].filter(Boolean).join(" · ") || undefined} />
        <Stat label="年 5 日の取得" value={row.obligation ? `${fmtDays(row.obligation.taken)} / 5 日` : "-"} tone={row.obligation && !row.obligation.met ? "critical" : undefined} sub={row.obligation ? (row.obligation.met ? "取得済み" : `${fmtDate(row.obligation.deadline)} まで`) : undefined} />
      </div>
      {paid.expiring.length > 0 && <div className="mt-3"><Note tone="warn">{paid.expiring.map((e) => `${fmtDate(e.expiresOn)} に ${fmtDays(e.days)}`).join("・")} の有給の期限が来ます。</Note></div>}
      {works.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5 text-xs">
          {works.map((w) => (
            <Badge key={w.work.id} tone={w.planned ? "neutral" : "info"} dot={false}>
              {w.work.kind === "opening" ? "切り替え時点の残り" : `${md(w.work.date)} ${LEAVE_SLOT[w.work.slot]}の休日出勤`}
              {w.planned ? " (予定)" : ""}: {fmtDays(w.remainingHalves / 2)}
            </Badge>
          ))}
        </div>
      )}
    </Card>
  );
}
