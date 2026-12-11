import { Button, Card, CardHeader, EmptyRow, Input, Note, Stat, Table, Td, Th, Tr } from "@/components/ui";
import { inspectionStats, rateText, type CallStat } from "@/lib/inspections/stats";
import { ymd, type Ctx } from "./parts";

const isDate = (v?: string): v is string => Boolean(v && /^\d{4}-\d{2}-\d{2}$/.test(v));

function StatCells({ s }: { s: CallStat }) {
  return (
    <>
      <Td align="right">{s.calls}</Td>
      <Td align="right">{s.answered}</Td>
      <Td align="right">{rateText(s.answered, s.calls)}</Td>
      <Td align="right">{s.inspection}</Td>
      <Td align="right">{s.order}</Td>
      <Td align="right">{rateText(s.inspection + s.order, s.answered)}</Td>
      <Td align="right">{s.voicemail}</Td>
      <Td align="right">{s.noAnswer}</Td>
    </>
  );
}

const HEADS = ["電話件数", "出た件数", "つながった率", "点検", "受注", "点検・受注率", "留守電", "つながらない"];

/** 集計 (テレアポ結果入力シートと同じ数え方。src/lib/inspections/stats.ts) */
export function StatsTab({ ctx }: { ctx: Ctx }) {
  const { db, sp, scope, today } = ctx;
  if (!scope.campaign) return <Note>点検の回がまだありません。</Note>;
  const from = isDate(sp.from) ? sp.from : undefined;
  const to = isDate(sp.to) ? sp.to : undefined;
  const st = inspectionStats(scope.calls, db.schedule, today, { from, to });
  const users = [...st.byUser.entries()].sort((a, b) => b[1].calls - a[1].calls);
  const stores = [...st.byStore.entries()].sort((a, b) => ctx.db.stores.findIndex((s) => s.id === a[0]) - ctx.db.stores.findIndex((s) => s.id === b[0]));
  const days = [...st.byDay].reverse();

  return (
    <div className="space-y-4">
      <form action="/inspections" className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="tab" value="stats" />
        <input type="hidden" name="campaign" value={scope.campaign.id} />
        <input type="hidden" name="store" value={scope.store} />
        <label className="block">
          <span className="label">電話した日 (から)</span>
          <Input type="date" name="from" defaultValue={from ?? ""} className="w-auto" />
        </label>
        <label className="block">
          <span className="label">(まで)</span>
          <Input type="date" name="to" defaultValue={to ?? ""} className="w-auto" />
        </label>
        <Button type="submit" size="sm" variant="secondary">
          集計する
        </Button>
        <p className="pb-2 text-xs text-ink-3">空欄 = 回のすべての電話</p>
      </form>

      <div className="grid grid-cols-2 gap-2 @3xl:grid-cols-4">
        <Stat label="電話件数" value={st.total.calls} sub={`出た件数 ${st.total.answered} (${rateText(st.total.answered, st.total.calls)})`} />
        <Stat label="点検・受注" value={st.total.inspection + st.total.order} sub={`点検 ${st.total.inspection} · 受注 ${st.total.order} (出た件数の ${rateText(st.total.inspection + st.total.order, st.total.answered)})`} tone="good" />
        <Stat label="対象の残り" value={st.counts.todo + st.counts.retry} sub={`未対応 ${st.counts.todo} · かけ直し ${st.counts.retry} / 対象 ${st.counts.targets}`} tone="warn" />
        <Stat label="点検に伺った" value={st.counts.visited} sub={`点検の予定 ${st.counts.booked} · 伺えなかった ${st.counts.missed}`} />
      </div>
      <Note>
        電話件数 = 電話 1 回ずつ (かけ直しも数えます)。出た件数 = お客様と話せた電話 (つながった・点検・受注・特に対応なし)。つながった率 = 出た件数 ÷ 電話件数、点検・受注率 = (点検 + 受注) ÷ 出た件数。点検に伺った = 予定の日が過ぎた点検の予定 (「伺えなかった」は除く)。
      </Note>

      <Card>
        <CardHeader title="店舗別" />
        <Table minWidth="min-w-[760px]">
          <thead>
            <tr>
              <Th>店舗</Th>
              {HEADS.map((h) => (
                <Th key={h} align="right">
                  {h}
                </Th>
              ))}
              <Th align="right">対象</Th>
              <Th align="right">残り</Th>
              <Th align="right">点検の予定</Th>
              <Th align="right">伺った</Th>
            </tr>
          </thead>
          <tbody>
            {stores.length === 0 && <EmptyRow colSpan={13}>まだ電話の記録はありません</EmptyRow>}
            {stores.map(([id, s]) => {
              const c = st.countsByStore.get(id);
              return (
                <Tr key={id}>
                  <Td>{ctx.storeName(id)}</Td>
                  <StatCells s={s} />
                  <Td align="right">{c?.targets ?? 0}</Td>
                  <Td align="right">{(c?.todo ?? 0) + (c?.retry ?? 0)}</Td>
                  <Td align="right">{c?.booked ?? 0}</Td>
                  <Td align="right">{c?.visited ?? 0}</Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
      </Card>

      <Card>
        <CardHeader title="担当者別 (電話した人)" description="点検の予定・伺った = 予定表の「点検の電話をした人」で数えます (インセンティブと同じ)" />
        <Table minWidth="min-w-[760px]">
          <thead>
            <tr>
              <Th>電話した人</Th>
              {HEADS.map((h) => (
                <Th key={h} align="right">
                  {h}
                </Th>
              ))}
              <Th align="right">点検の予定</Th>
              <Th align="right">伺った</Th>
            </tr>
          </thead>
          <tbody>
            {users.length === 0 && <EmptyRow colSpan={11}>まだ電話の記録はありません</EmptyRow>}
            {users.map(([id, s]) => {
              const v = st.visitsByUser.get(id);
              return (
                <Tr key={id}>
                  <Td>{ctx.userName(id)}</Td>
                  <StatCells s={s} />
                  <Td align="right">{v?.booked ?? 0}</Td>
                  <Td align="right">{v?.visited ?? 0}</Td>
                </Tr>
              );
            })}
          </tbody>
        </Table>
      </Card>

      <Card>
        <CardHeader title="日ごと" description="電話した日 × 店舗 × 電話した人 (テレアポ結果入力シートの行と同じ)" />
        <Table minWidth="min-w-[820px]">
          <thead>
            <tr>
              <Th>日付</Th>
              <Th>店舗</Th>
              <Th>電話した人</Th>
              {HEADS.map((h) => (
                <Th key={h} align="right">
                  {h}
                </Th>
              ))}
            </tr>
          </thead>
          <tbody>
            {days.length === 0 && <EmptyRow colSpan={11}>まだ電話の記録はありません</EmptyRow>}
            {days.map((r) => (
              <Tr key={`${r.day}|${r.storeId}|${r.userId}`}>
                <Td>{ymd(r.day)}</Td>
                <Td>{ctx.storeName(r.storeId)}</Td>
                <Td>{ctx.userName(r.userId)}</Td>
                <StatCells s={r.stat} />
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}
