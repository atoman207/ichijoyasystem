import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canManageStocktake, canViewStocktake } from "@/lib/auth/permissions";
import { isStocktakeDate, storeLabel } from "@/lib/inventory/model";
import { dateSummary, stocktakeSheets } from "@/lib/inventory/report";
import { writeXlsx } from "@/lib/xlsx-write";
import { toDateKey } from "@/lib/format";

export const dynamic = "force-dynamic";

/**
 * 棚卸の Excel (/api/inventory/xlsx?date=YYYY-MM-DD[&store=][&zero=1])。在庫なし (0) の行は載せない (zero=1 = 載せる)。シート = 表紙 (分類 × 店舗の金額・店舗の合計・総合計) と 棚卸入力 (明細)。
 * 全店舗は本部スタッフ・管理者、店舗の社員は自店舗だけ (store を付ける)
 */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new Response(null, { status: 204 });
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const q = new URL(req.url).searchParams;
  const date = q.get("date") ?? "";
  const store = q.get("store") ?? "";
  if (!isStocktakeDate(date)) return new Response("棚卸日を指定してください。", { status: 400 });
  if (store ? !canViewStocktake(user, store) : !canManageStocktake(user)) return new Response("この棚卸を見る権限がありません。", { status: 403 });
  const db = await syncDb();
  const sum = dateSummary(db, date, store ? [store] : undefined);
  if (!sum.stores.length) return new Response("この棚卸日の棚卸はありません。", { status: 404 });
  const buf = writeXlsx(stocktakeSheets(sum, toDateKey(new Date()), { zero: q.get("zero") === "1" }));
  const label = store ? storeLabel(db.stores, store) : "全店";
  await mutate((d) => {
    addAudit(d, { userId: user.id, action: "export", entity: "data", entityId: "stocktake", entityLabel: "棚卸", summary: `データを書き出し: 棚卸 (${date}・${label}・Excel)`, storeId: store || undefined });
  });
  const file = `棚卸_${date.replaceAll("-", "")}_${label}.xlsx`;
  return new Response(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="stocktake.xlsx"; filename*=UTF-8''${encodeURIComponent(file)}`,
      "Cache-Control": "private, no-store",
    },
  });
}
