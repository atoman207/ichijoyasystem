import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canPay } from "@/lib/auth/permissions";
import { toDateKey, yen } from "@/lib/format";
import { writeXlsx } from "@/lib/xlsx-write";
import { monthEndPlan } from "@/lib/payables/month-end";
import { monthEndSheets } from "@/lib/payables/month-end-xlsx";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 今月末の支払一覧の Excel: /api/payables/month-end?month=YYYY-MM。本部スタッフ・管理者。出力は変更履歴に残す */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new NextResponse(null, { status: 204 });
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!canPay(user)) return NextResponse.json({ error: "今月末の支払一覧は本部スタッフ・管理者が出力します。" }, { status: 403 });
  const raw = new URL(req.url).searchParams.get("month") ?? "";
  const today = toDateKey(new Date());
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(raw) ? raw : today.slice(0, 7);
  const db = await syncDb();
  const plan = monthEndPlan(db, month, today);
  const buf = writeXlsx(monthEndSheets(db, plan));
  await mutate((d) => {
    addAudit(d, { userId: user.id, action: "export", entity: "accounting", entityId: `month_end:${month}`, entityLabel: `今月末の支払一覧 ${month}`, summary: `今月末の支払一覧を出力 (${month} / ${plan.totals.suppliers} 社 ${yen(plan.totals.payAmount)})`, storeId: "hq" });
  });
  const name = `monthend_payments_${month.replace("-", "")}.xlsx`;
  return new NextResponse(new Uint8Array(buf), { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(`${month}末の振込一覧.xlsx`)}`, "Cache-Control": "no-store" } });
}
