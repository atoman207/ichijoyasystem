import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canSeeAllStoreFigures, canViewReports } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { readCompassData } from "@/lib/compass-store";
import { compassCheck, compassCheckSheets } from "@/lib/compass-check";
import { writeXlsx } from "@/lib/xlsx-write";
import { toDateKey } from "@/lib/format";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** コンパスとの売上の照合 (/data/compass-check) の Excel (年度別・月別・店舗別・差の明細)。全店舗の売上を見られる人だけ */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new Response(null, { status: 204 });
  const sessionUser = await getSessionUser();
  if (!sessionUser) return new Response("ログインしてください。", { status: 401 });
  const db = await syncDb();
  const user = policyReader(db, sessionUser);
  if (!canViewReports(user) || !canSeeAllStoreFigures(user)) return new Response("全店舗の売上を見られる方だけが出力できます。", { status: 403 });
  const data = await readCompassData();
  if (!data) return new Response("コンパスの売上のデータが登録されていません。", { status: 404 });
  const check = compassCheck(db, data);
  const names = new Map(db.stores.map((s) => [s.id, s.name]));
  const buf = writeXlsx(compassCheckSheets(check, (id) => names.get(id) ?? id));
  await mutate((d) => {
    addAudit(d, { userId: user.id, action: "export", entity: "data", entityId: "compass_check", entityLabel: "コンパスとの売上の照合", summary: "データを書き出し: コンパスとの売上の照合 (Excel)" });
  });
  const file = `コンパスと新システムの売上の照合_${toDateKey(new Date())}.xlsx`;
  return new Response(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="compass-check.xlsx"; filename*=UTF-8''${encodeURIComponent(file)}`,
      "Cache-Control": "private, no-store",
    },
  });
}
