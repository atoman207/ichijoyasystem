import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { searchCustomers } from "@/lib/link-search";
import { canLinkToCustomer } from "@/lib/customer-link";
import { buildCaseMap } from "@/lib/case-group";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

/**
 * 共有の表の「お客様・案件」の列の候補。?q= = お客様の検索 (顧客の検索と同じ・閲覧の範囲の設定どおり) / ?customer=<ID> = そのお客様の案件
 */
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  const url = new URL(req.url);
  const db = await syncDb();
  const customerId = url.searchParams.get("customer");
  if (customerId) {
    const c = db.customers.find((x) => x.id === customerId);
    if (!c || !canLinkToCustomer(db, user, c)) return NextResponse.json({ cases: [] }, { headers: NO_STORE });
    const map = buildCaseMap(db);
    const cases = map
      .all()
      .filter((m) => [...m.inquiries, ...m.quotes, ...m.orders].some((r) => r.customerId === c.id && !("deleted" in r && r.deleted)))
      .map((m) => {
        const first = m.orders[0] ?? m.quotes[0] ?? m.inquiries[0];
        const title = m.orders[0]?.title ?? m.quotes[0]?.title ?? m.inquiries[0]?.summary ?? "";
        const at = [...m.inquiries.map((x) => x.receivedAt), ...m.quotes.map((x) => x.createdAt), ...m.orders.map((x) => x.createdAt)].sort().pop() ?? "";
        return { id: m.id, label: `${first?.number ?? m.id} ${title}`.trim().slice(0, 80), at };
      })
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 30)
      .map(({ id, label }) => ({ id, label }));
    return NextResponse.json({ cases }, { headers: NO_STORE });
  }
  const q = (url.searchParams.get("q") ?? "").slice(0, 60);
  const items = searchCustomers(db, user, q, 15).map((c) => ({ id: c.id, label: `${c.name}${c.code ? ` (${c.code})` : ""}`, sub: [c.address, c.phone, c.storeName].filter(Boolean).join(" / ") }));
  return NextResponse.json({ items }, { headers: NO_STORE });
}
