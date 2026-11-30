import Link from "@/components/ui/Link";
import type { Database, User } from "@/lib/db/types";
import { canUseCosting } from "@/lib/auth/permissions";
import { kouteisOf, planOf } from "@/lib/costing/koutei-store";
import { mdOf } from "@/lib/costing/koutei";
import { Badge, Card, EmptyRow, StoreTag, Table, Td, Th, Tr } from "@/components/ui";

/** 工程表の一覧 (原価・粗利の計算の画面のタブ) */
export function KouteiTab({ db, user }: { db: Database; user: User }) {
  const list = kouteisOf(db).filter((k) => canUseCosting(user, k.storeId));
  const customers = new Map(db.customers.map((c) => [c.id, c.name]));
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  return (
    <Card padded={false}>
      <Table minWidth="min-w-[860px]">
        <thead>
          <tr>
            <Th>更新</Th>
            <Th>お客様・工事名</Th>
            <Th>店舗</Th>
            <Th>工期</Th>
            <Th align="right">工程</Th>
            <Th>状態</Th>
          </tr>
        </thead>
        <tbody>
          {list.length === 0 && <EmptyRow colSpan={6}>まだ工程表はありません。原価・粗利の計算・見積・案件の画面の「工程表を作る」から作ります。</EmptyRow>}
          {list.map((k) => {
            const p = planOf(db, k);
            const order = k.confirmed ? db.orders.find((o) => o.id === k.confirmed!.orderId) : undefined;
            return (
              <Tr key={k.id}>
                <Td className="whitespace-nowrap text-xs text-ink-3">{k.updatedAt.slice(0, 10)}<br />{users.get(k.updatedBy) ?? ""}</Td>
                <Td>
                  <Link href={`/quotes/koutei/${k.id}`} className="font-medium text-accent hover:underline">{k.title}</Link>
                  <div className="text-xs text-ink-2">{customers.get(k.customerId) ?? ""} 様</div>
                </Td>
                <Td><StoreTag store={db.stores.find((s) => s.id === k.storeId)} short /></Td>
                <Td className="whitespace-nowrap tnum">{p.start && p.end ? `${mdOf(p.start)} 〜 ${mdOf(p.end)} (${p.workdays} 日)` : "―"}</Td>
                <Td align="right">{k.state.tasks.length}</Td>
                <Td>{k.confirmed ? <Badge tone="good">確定 ({order?.number ?? ""})</Badge> : <Badge tone="neutral">案</Badge>}</Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
    </Card>
  );
}
