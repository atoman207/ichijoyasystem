import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canSeeAllStores, scopeByStore } from "@/lib/auth/permissions";
import { customerName, userName } from "@/lib/db/queries";
import { fmtDate, yen } from "@/lib/format";
import { CATEGORY_LABEL, ORDER_STATUS } from "@/lib/constants";
import type { OrderStatus } from "@/lib/db/types";
import { receiptWaitIndex } from "@/lib/receipt-wait";
import { isActiveOrder, isUndatedOrder, orderDates } from "@/lib/order-dates";
import { flowIndex, inquiryFlow, isUndatedState } from "@/lib/inquiry-flow";
import { isLiveInquiry } from "@/lib/inquiry-delete";
import { mapIndex } from "@/lib/maps/resolve";
import { recordPlaceMark } from "@/lib/maps/list-marks";
import { MapMarkIcon } from "@/components/maps/MapMarkIcon";
import { Badge, Button, EmptyRow, Flash, Input, LinkTabs, PageHeader, Select, StatusBadge, StoreTag, Table, Td, Th, Tr, Pager, paginate } from "@/components/ui";
import { matchesSearch } from "@/lib/search-text";

const ACTIVE: OrderStatus[] = ["pending_approval", "returned", "confirmed", "scheduled", "in_progress"];

export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const allStores = canSeeAllStores(user);
  // 削除した案件の受注は出さない (src/lib/case-delete.ts)
  const scoped = scopeByStore(user, db.orders.filter((o) => !o.deleted));
  const status = sp.status ?? "active";
  // 受注済みで、引取・納品・施工の日程が決まっていない受注 (お客様のご要望 2026-12-02 夜「■1 日程未定案件の区別」。src/lib/order-dates.ts)。
  // 問い合わせの段階の日程未定 (受注前) は問い合わせ一覧で、別に数える
  const undated = scoped.filter(isUndatedOrder);
  let rows = scoped;
  if (status === "active") rows = rows.filter((o) => ACTIVE.includes(o.status));
  else if (status === "undated") rows = undated;
  else if (status !== "all" && ORDER_STATUS[status as OrderStatus]) rows = rows.filter((o) => o.status === status);
  if (allStores && sp.store) rows = rows.filter((o) => o.storeId === sp.store);
  const q = (sp.q ?? "").trim().toLowerCase();
  // お名前のスペース (全角・半角・なし) は区別しない (お客様のご要望 2026-12-11「■16」)
  if (q) rows = rows.filter((o) => matchesSearch([o.number, o.title, customerName(o.customerId), o.siteAddress], q));
  rows = [...rows].sort((a, b) =>
    status === "active"
      ? (a.scheduledStart ?? "9999").localeCompare(b.scheduledStart ?? "9999")
      : status === "undated"
        ? // 日程がまったくない受注 → 一部が未定の受注。それぞれ契約日の古い順
          Number(Boolean(a.scheduledStart)) - Number(Boolean(b.scheduledStart)) || a.contractDate.localeCompare(b.contractDate)
        : b.updatedAt.localeCompare(a.updatedAt),
  );
  const paged = paginate(rows, sp.page);
  const storeMap = new Map(db.stores.map((s) => [s.id, s]));
  // 住所と住宅地図の印 (お客様のご要望 2026-12-04「■4」: 問い合わせ一覧と同じ。受注の画面の地図の欄と同じ場所 = 施工場所、なければお客様の住所)
  const mapIdx = mapIndex(db);
  const places = new Map(paged.items.map((o) => [o.id, recordPlaceMark(db, { kind: "order", row: o }, mapIdx)]));
  const listQs = new URLSearchParams(Object.entries(sp).filter((e): e is [string, string] => Boolean(e[1]) && e[0] !== "msg" && e[0] !== "err")).toString();
  const listHref = listQs ? `/orders?${listQs}` : "/orders";
  // 入金済のうち、決済会社からの入金などがまだの受注 (お客様のご連絡 2026-12-01「■2」。src/lib/receipt-wait.ts)
  const waits = receiptWaitIndex(db);
  const count = (f: (s: OrderStatus) => boolean) => scoped.filter((o) => f(o.status)).length;
  const base = "/orders";
  // 受注前 (問い合わせ) の日程未定の件数 (問い合わせ一覧の「日程未定 (受注前)」と同じ数え方)
  const fix = flowIndex(db);
  const now = new Date();
  const preOrderUndated = scopeByStore(user, db.inquiries).filter((i) => isLiveInquiry(i) && isUndatedState(inquiryFlow(i, fix, now).state)).length;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="受注・施工管理" />
      {(undated.length > 0 || preOrderUndated > 0) && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm" data-testid="orders-undated-alert">
          <span className="text-xs text-ink-3">日程未定の案件:</span>
          <Link href={`${base}?status=undated`} className={`rounded-lg px-3 py-1.5 font-medium hover:underline ${undated.length ? "bg-warn-soft text-warn-ink" : "bg-subtle text-ink-3"}`} data-testid="orders-undated-link">
            受注済み {undated.length} 件 (引取・納品・施工の日程が未定)
          </Link>
          <Link href="/inquiries?flow=undated" className="rounded-lg bg-subtle px-3 py-1.5 text-ink-2 hover:underline" data-testid="orders-preorder-undated-link">
            受注前 (問い合わせ) {preOrderUndated} 件 → 問い合わせ一覧
          </Link>
        </div>
      )}
      <LinkTabs
        current={`${base}?status=${status}`}
        items={[
          { href: `${base}?status=active`, label: "進行中", count: count((s) => ACTIVE.includes(s)) },
          { href: `${base}?status=undated`, label: "日程未定 (受注済み)", count: undated.length },
          { href: `${base}?status=pending_approval`, label: "契約承認待ち", count: count((s) => s === "pending_approval") },
          { href: `${base}?status=returned`, label: "契約差戻し", count: count((s) => s === "returned") },
          { href: `${base}?status=scheduled`, label: "施工予定", count: count((s) => s === "scheduled") },
          { href: `${base}?status=in_progress`, label: "施工中", count: count((s) => s === "in_progress") },
          { href: `${base}?status=completed`, label: "施工完了 (未請求)", count: count((s) => s === "completed") },
          { href: `${base}?status=invoiced`, label: "請求済", count: count((s) => s === "invoiced") },
          { href: `${base}?status=paid`, label: "入金済", count: count((s) => s === "paid") },
          { href: `${base}?status=all`, label: "すべて", count: scoped.length },
        ]}
      />
      <form method="get" className="mb-4 flex flex-wrap items-end gap-2">
        <input type="hidden" name="status" value={status} />
        <div className="w-full @xl:w-64"><Input name="q" defaultValue={sp.q} placeholder="番号・件名・お客様・現場住所で検索" /></div>
        {allStores && (
          <Select name="store" defaultValue={sp.store ?? ""} className="w-auto">
            <option value="">全店舗</option>
            {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        )}
        <Button type="submit" variant="secondary">絞り込む</Button>
      </form>
      <Table>
        <thead>
          <tr>
            <Th>受注番号</Th>
            <Th>お客様 / 件名</Th>
            <Th>住所</Th>
            <Th>店舗</Th>
            <Th>契約日</Th>
            <Th>施工予定</Th>
            <Th>施工担当</Th>
            <Th align="right">金額 (税込)</Th>
            <Th>状態</Th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && <EmptyRow colSpan={9} />}
          {paged.items.map((o) => {
            // 日程未定の札 (進行中の受注だけ。施工完了・請求済・入金済には出さない)
            const dates = isActiveOrder(o) ? orderDates(o) : undefined;
            const noDates = dates?.state === "undecided";
            return (
            <Tr key={o.id} className={noDates ? "bg-warn-soft/40" : undefined}>
              <Td className="font-mono text-xs"><Link href={`/orders/${o.id}`} className="text-accent hover:underline">{o.number}</Link></Td>
              <Td>
                <Link href={`/orders/${o.id}`} className="font-medium text-ink hover:text-accent">{customerName(o.customerId)} 様</Link>
                <div className="text-xs text-ink-2">{o.title} · {CATEGORY_LABEL[o.category]}</div>
              </Td>
              <Td className="max-w-[14rem] text-xs text-ink-2">
                {(() => {
                  const pl = places.get(o.id);
                  return (
                    <>
                      {pl?.address ? <span className="line-clamp-2">{pl.site && <span className="mr-1 text-[10px] text-warn-ink">現場</span>}{pl.address}</span> : <span className="text-ink-3">-</span>}
                      {pl?.mark && <div className="mt-0.5"><MapMarkIcon mark={pl.mark} returnTo={listHref} /></div>}
                    </>
                  );
                })()}
              </Td>
              <Td><StoreTag store={storeMap.get(o.storeId)} short /></Td>
              <Td className="text-xs tnum">{fmtDate(o.contractDate)}</Td>
              <Td className="text-xs tnum">
                {o.scheduledStart ? `${fmtDate(o.scheduledStart)}${o.scheduledEnd && o.scheduledEnd !== o.scheduledStart ? `〜${fmtDate(o.scheduledEnd)}` : ""}` : dates ? null : <span className="text-ink-3">未定</span>}
                {dates && dates.state !== "fixed" && (
                  <div className={o.scheduledStart ? "mt-0.5" : undefined}>
                    <Link href={`/orders/${o.id}#handover`} title="引取・納品の日程を登録する" data-testid="order-undated-badge">
                      <Badge tone={noDates ? "critical" : "warn"}>{dates.label}</Badge>
                    </Link>
                  </div>
                )}
              </Td>
              <Td className="text-xs text-ink-2">{o.workerIds.map((w) => userName(w)).join("・") || "-"}</Td>
              <Td align="right" className="font-medium">{yen(o.total)}</Td>
              <Td>{(() => { const w = waits.order(o); return w ? <Badge tone="warn">{w.label}</Badge> : <StatusBadge value={o.status} map={ORDER_STATUS} />; })()}</Td>
            </Tr>
            );
          })}
        </tbody>
      </Table>
      <Pager paged={paged} path="/orders" sp={sp} />
    </div>
  );
}
