import type { Metadata } from "next";
import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canUseSupplierTalk } from "@/lib/auth/permissions";
import { lineGroups } from "@/lib/line-groups";
import { talkSuppliers } from "@/lib/supplier-talk";
import { Badge, Card, EmptyState, Flash, Input, LinkButton, PageHeader, Table, Td, Th, Tr } from "@/components/ui";

export const metadata: Metadata = { title: "発注のトーク" };
export const dynamic = "force-dynamic";

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "-");

/**
 * 発注のトーク: 仕入先・協力業者ごとの発注とやりとりの一覧 (お客様のご要望 2026-12-09「■1」。全社員。src/lib/supplier-talk.ts)。
 * お客様とのやりとり (顧客・問い合わせの画面) とは別の画面
 */
export default async function SupplierTalkListPage({ searchParams }: { searchParams: Promise<{ q?: string; msg?: string; err?: string }> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canUseSupplierTalk(user)) redirect("/");
  const db = getDb();
  const groupSuppliers = new Set(lineGroups(db).filter((g) => g.status === "joined" && g.supplierId).map((g) => g.supplierId!));
  const q = (sp.q ?? "").trim();
  let rows = talkSuppliers(db, groupSuppliers);
  if (q) rows = rows.filter((r) => `${r.supplier.name} ${r.supplier.kana ?? ""}`.includes(q));
  const others = q ? db.suppliers.filter((s) => s.active !== false && `${s.name} ${s.kana ?? ""}`.includes(q) && !rows.some((r) => r.supplier.id === s.id)) : [];

  return (
    <div className="max-w-5xl">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="発注のトーク"
        description="仕入先・協力業者ごとに、どの店舗の誰が何を発注したかと、仕入先様とのやりとり (LINE・メール・FAX) をまとめて見られます。全社員が見られます。仕入先様からの返信は、発注した社員にだけ通知します (お客様とのやりとりは顧客・問い合わせの画面)"
        back={{ href: "/purchase-orders", label: "発注書" }}
        actions={<LinkButton href="/purchase-orders/new">+ 発注書を作成</LinkButton>}
      />
      <form action="/purchase-orders/talk" className="mb-3 flex gap-2">
        <div className="w-full @xl:w-72"><Input name="q" defaultValue={q} placeholder="仕入先の名前で探す" aria-label="仕入先" /></div>
      </form>
      {rows.length === 0 && others.length === 0 ? (
        <Card><EmptyState title="まだやりとりはありません" description="発注書を送るか、仕入先の LINE を連携すると、ここに並びます。仕入先の名前で探すと、ほかの仕入先も開けます。" /></Card>
      ) : (
        <Card padded={false}>
          <Table minWidth="min-w-[640px]">
            <thead>
              <tr><Th>仕入先・協力業者</Th><Th>連絡の方法</Th><Th align="right">発注</Th><Th>最後のやりとり</Th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Tr key={r.supplier.id}>
                  <Td>
                    <Link href={`/purchase-orders/talk/${r.supplier.id}`} className="font-medium text-accent hover:underline">{r.supplier.name}</Link>
                    {r.replied && <Badge tone="warn" dot={false} className="ml-2">仕入先様から返信</Badge>}
                  </Td>
                  <Td className="text-xs text-ink-2">{[r.line ? "LINE" : "", r.email ? "メール" : "", r.fax ? "FAX" : ""].filter(Boolean).join("・") || "-"}</Td>
                  <Td align="right" className="tnum">{r.orders}</Td>
                  <Td className="text-xs text-ink-2 tnum">{when(r.lastAt)}</Td>
                </Tr>
              ))}
              {others.map((s) => (
                <Tr key={s.id}>
                  <Td><Link href={`/purchase-orders/talk/${s.id}`} className="text-accent hover:underline">{s.name}</Link></Td>
                  <Td className="text-xs text-ink-2">{[s.lineId ? "LINE" : "", s.email ? "メール" : "", s.fax ? "FAX" : ""].filter(Boolean).join("・") || "-"}</Td>
                  <Td align="right">0</Td>
                  <Td className="text-xs text-ink-3">まだありません</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}
