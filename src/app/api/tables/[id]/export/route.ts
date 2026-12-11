import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canViewSharedTable } from "@/lib/auth/permissions";
import { parseStateParam } from "@/lib/shared-tables/query";
import { tableOf } from "@/lib/shared-tables/ops";
import { tableRows, viewQuery } from "@/lib/shared-tables/view";
import { exportCsv, exportFileName, exportXlsx } from "@/lib/shared-tables/export";
import { jstToday } from "@/lib/shared-tables/reminders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 共有の表の書き出し: ?format=xlsx|csv &view=<表示の ID> &state=<画面の並べ替え・絞り込み>。表を見られる人だけ (変更履歴に残す) */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getSessionUser();
  if (!user) return new NextResponse("ログインが必要です。", { status: 401 });
  const db = await syncDb();
  const t = tableOf(db, id);
  if (!t || t.deletedAt) return new NextResponse("表が見つかりません。", { status: 404 });
  if (!canViewSharedTable(user, t)) return new NextResponse("この表を見る権限がありません。", { status: 403 });
  const url = new URL(req.url);
  const format = url.searchParams.get("format") === "csv" ? "csv" : "xlsx";
  const q = parseStateParam(url.searchParams.get("state")) ?? viewQuery(t, url.searchParams.get("view") ?? undefined, user) ?? { sort: [], filters: [] };
  const { columns, rows } = tableRows(db, user, t, q);
  const name = exportFileName(t, format, jstToday());
  await mutate((d) => addAudit(d, { userId: user.id, action: "export", entity: "shared_table", entityId: t.id, entityLabel: t.name, summary: `共有の表「${t.name}」を書き出し (${format === "csv" ? "CSV" : "Excel"}・${rows.length} 行)` }));
  const body = format === "csv" ? Buffer.from(exportCsv(columns, rows), "utf8") : exportXlsx(t, columns, rows, ("totals" in q ? q.totals : undefined) ?? {});
  return new NextResponse(new Uint8Array(body), {
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    },
  });
}
