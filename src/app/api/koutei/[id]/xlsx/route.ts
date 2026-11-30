import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canUseCosting } from "@/lib/auth/permissions";
import { documentSettings } from "@/lib/doc-settings";
import { ganttPages } from "@/lib/costing/koutei";
import { closedOf, kouteiOf, planOf } from "@/lib/costing/koutei-store";
import { kouteiXlsx } from "@/lib/costing/koutei-xlsx";

export const dynamic = "force-dynamic";

/** 工程表の .xlsx (お客様の工程表の書式)。工程表を見られる人 (担当店舗の社員・店長・本部・管理者) だけ */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const { id } = await params;
  const db = await syncDb();
  const sheet = kouteiOf(db, id);
  if (!sheet || !canUseCosting(user, sheet.storeId)) return new Response("見つかりません。", { status: 404 });
  const plan = planOf(db, sheet);
  const pages = ganttPages(sheet.state, plan, closedOf(db));
  if (!pages.length) return new Response("工程がありません。", { status: 400 });
  const customer = db.customers.find((c) => c.id === sheet.customerId);
  const order = sheet.confirmed ? db.orders.find((o) => o.id === sheet.confirmed!.orderId) : sheet.quoteId ? db.orders.find((o) => o.quoteId === sheet.quoteId && o.status !== "cancelled") : undefined;
  const name = customer?.type === "corporate" ? customer.name : (customer?.name ?? "").split(/[\s　]+/)[0];
  const buf = kouteiXlsx(pages, { customer: name, site: sheet.site, orderNumber: order?.number, staff: sheet.staffName, remarks: sheet.state.remarks, company: documentSettings(db).companyName.replace(/^株式会社\s*/, "株式会社　") });
  const file = `工程表_${name || "お客様"}_${plan.start ?? ""}.xlsx`;
  return new Response(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="koutei.xlsx"; filename*=UTF-8''${encodeURIComponent(file)}`,
      "Cache-Control": "private, no-store",
    },
  });
}
