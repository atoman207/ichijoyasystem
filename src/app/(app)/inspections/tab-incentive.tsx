import Link from "@/components/ui/Link";
import { canViewInspectionIncentiveOf } from "@/lib/auth/permissions";
import { incentiveRange, inspectionCounts, readIncentiveAdjust } from "@/lib/hr/incentive-month";
import { attendanceMonthOf, attendanceSettings, shiftMonth } from "@/lib/hr/timecard";
import { inspectionEventsIn } from "@/lib/inspections/visit";
import { AutoApplyForm } from "@/components/schedule/AutoApplyForm";
import { Badge, Card, CardHeader, EmptyRow, Note, Select, Table, Td, Th, Tr } from "@/components/ui";
import { ymd, type Ctx } from "./parts";

const ymLabel = (ym: string) => `${Number(ym.slice(0, 4))}年${Number(ym.slice(5, 7))}月分`;

/**
 * 点検のインセンティブ (勤怠 → インセンティブ と同じ数え方 = src/lib/hr/incentive-month.ts の inspectionCounts)。
 * 点検 1 件 = 予定表の点検の予定で「点検の電話をした人」のあるもの × 予定の日が過ぎた (伺った) もの。「伺えなかった」とした点検は数えない
 */
export function IncentiveTab({ ctx }: { ctx: Ctx }) {
  const { db, user, sp, today } = ctx;
  const cur = attendanceMonthOf(db, today);
  const months = Array.from({ length: 13 }, (_, i) => shiftMonth(cur, 1 - i));
  const ym = sp.month && months.includes(sp.month) ? sp.month : cur;
  const rule = attendanceSettings(db).incentives.inspection;
  const ir = incentiveRange(db, ym, rule.period);
  const counts = inspectionCounts(db, ir.from, ir.to, today);
  const adjust = readIncentiveAdjust(db, ym);
  const events = inspectionEventsIn(db, ir.from, ir.to, today).filter(({ event }) => {
    const u = db.users.find((x) => x.id === event.inspectionBy);
    return u ? canViewInspectionIncentiveOf(user, u) : false;
  });
  const callOf = new Map(db.inspectionCalls.filter((c) => c.eventId).map((c) => [c.eventId!, c]));
  const people = [...new Set([...counts.keys(), ...events.map((e) => e.event.inspectionBy!), ...Object.keys(adjust).filter((id) => adjust[id].inspection !== undefined)])]
    .map((id) => db.users.find((u) => u.id === id))
    .filter((u): u is NonNullable<typeof u> => Boolean(u) && canViewInspectionIncentiveOf(user, u!))
    .sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const yen = (n: number) => `￥${n.toLocaleString("ja-JP")}`;

  return (
    <div className="space-y-4">
      <AutoApplyForm action="/inspections" label="勤務表の月" className="flex flex-wrap items-end gap-2" testId="inspection-incentive-month">
        <input type="hidden" name="tab" value="incentive" />
        {ctx.scope.campaign && <input type="hidden" name="campaign" value={ctx.scope.campaign.id} />}
        <label className="block">
          <span className="label">勤務表の月</span>
          <Select name="month" defaultValue={ym} className="w-auto">
            {months.map((m) => (
              <option key={m} value={m}>
                {ymLabel(m)}
              </option>
            ))}
          </Select>
        </label>
        <p className="pb-2 text-xs text-ink-3">
          点検の期間: {ir.label} ({ymd(ir.from)}〜{ymd(ir.to)}) · 1 件 {yen(rule.yen)} · {rule.pay === "cash" ? "インセンティブ (現金)" : "インセンティブ (成果給)"}
        </p>
      </AutoApplyForm>
      {!rule.enabled && <Note tone="warn">点検のインセンティブは、勤怠の設定で「使わない」になっています。</Note>}
      <Note>
        点検 1 件 = 予定表の点検の予定のうち、「点検の電話をした人」を入れて、予定の日が過ぎた (お客様宅に伺った) もの。点検電話の画面で「伺えなかった」とした点検は数えません。金額は勤怠 → インセンティブ と同じで、勤務表の手入力の件数があればそちらを使います。
      </Note>

      <Card>
        <CardHeader title={`電話をした人ごと (${ymLabel(ym)})`} />
        <Table minWidth="min-w-[560px]">
          <thead>
            <tr>
              <Th>電話をした人</Th>
              <Th align="right">伺った点検</Th>
              <Th align="right">勤務表の手入力</Th>
              <Th align="right">金額</Th>
            </tr>
          </thead>
          <tbody>
            {people.length === 0 && <EmptyRow colSpan={4}>この期間の点検はありません</EmptyRow>}
            {people.map((u) => {
              const n = counts.get(u.id) ?? 0;
              const a = adjust[u.id]?.inspection;
              const use = a ?? n;
              return (
                <Tr key={u.id}>
                  <Td>{u.name}</Td>
                  <Td align="right">{n}</Td>
                  <Td align="right">{a !== undefined ? a : ""}</Td>
                  <Td align="right">{rule.enabled && use > 0 ? yen(use * rule.yen) : ""}</Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
      </Card>

      <Card>
        <CardHeader title={`点検の予定 (${ir.label})`} />
        {events.length === 0 ? (
          <Note>この期間の点検の予定はありません。</Note>
        ) : (
          <ul className="divide-y divide-line text-sm">
            {events.map(({ event: e, state }) => {
              const call = callOf.get(e.id);
              return (
                <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <span className="min-w-0">
                    <Link href={`/schedule/${e.id}`} className="text-accent hover:underline">
                      {ymd(e.date).slice(5)} {e.title}
                    </Link>
                    {call && (
                      <Link href={`/inspections/${call.id}`} className="ml-2 text-xs text-ink-3 hover:underline">
                        点検電話の記録
                      </Link>
                    )}
                  </span>
                  <span className="flex items-center gap-2 text-xs text-ink-2">
                    電話: {ctx.userName(e.inspectionBy!)}
                    {state === "upcoming" ? <Badge tone="info">まだ</Badge> : state === "missed" ? <Badge tone="neutral">伺えなかった (数えない)</Badge> : <Badge tone="good">伺った</Badge>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
