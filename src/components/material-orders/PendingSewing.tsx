import Link from "@/components/ui/Link";
import type { Database, User } from "@/lib/db/types";
import { canAccessStore, canManagePurchaseOrders, canViewPurchaseOrder } from "@/lib/auth/permissions";
import { pendingSewing, sewingHref, sewingSupplierId } from "@/lib/curtain-sewing";
import { fmtDate } from "@/lib/format";
import { buttonClass } from "@/components/ui";

/**
 * 縫製の発注がまだのカーテンの生地 (お客様のご要望 2026-12-21「■5 ②」: 生地だけ先に発注し、採寸のあとに縫製を発注する)。
 * 受注・案件の画面 (orderIds) と材料発注の一覧 (見られる店舗すべて) で共通
 */
export function PendingSewing({ db, user, orderIds, storeId, title = "縫製の発注がまだのカーテンの生地" }: { db: Database; user: User; orderIds?: string[]; storeId?: string; title?: string }) {
  const ids = orderIds ? new Set(orderIds) : undefined;
  const list = pendingSewing(db, { storeIds: (s) => canAccessStore(user, s) && (!storeId || s === storeId) })
    .filter((p) => canViewPurchaseOrder(user, p.fabric))
    .filter((p) => !ids || p.fabric.orderIds.some((o) => ids.has(o)));
  if (!list.length) return null;
  const sewer = db.suppliers.find((s) => s.id === sewingSupplierId(db));
  const canCreate = canManagePurchaseOrders(user);
  return (
    <div className="mt-3 rounded-xl border border-warn/50 bg-warn-soft/40 px-3 py-2" data-testid="pending-sewing">
      <div className="text-sm font-semibold text-ink">{title} ({list.length} 件)</div>
      <ul className="mt-1 space-y-1.5">
        {list.map(({ fabric, fabrics }) => {
          const cases = fabric.orderIds.map((id) => db.orders.find((o) => o.id === id)).filter((o): o is NonNullable<typeof o> => Boolean(o));
          return (
            <li key={fabric.id} className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-2">
              <span className="min-w-0">
                生地 <Link href={`/purchase-orders/${fabric.id}`} className="font-mono text-accent hover:underline">{fabric.number}</Link> ({db.suppliers.find((s) => s.id === fabric.supplierId)?.name ?? "-"} · {fmtDate(fabric.issuedOn)}) · {fabrics}
                {!orderIds && cases.length > 0 && (
                  <>
                    {" · "}
                    {cases.map((o) => (
                      <Link key={o.id} href={`/orders/${o.id}`} className="font-mono text-accent hover:underline">{o.number}</Link>
                    ))}
                  </>
                )}
              </span>
              {canCreate && (
                <Link href={sewingHref(fabric.id)} className={buttonClass("secondary", "sm")} data-testid="pending-sewing-create">
                  {sewer ? `${sewer.name}へ` : ""}縫製を発注
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
