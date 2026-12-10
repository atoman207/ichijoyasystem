import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canReadStoreRecords, canViewPostingKpi } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { defaultPostingWeek, postingKpiReport, postingWeek } from "@/lib/posting-kpi";
import { postingKpiSheets } from "@/lib/posting-kpi-xlsx";
import { writeXlsx } from "@/lib/xlsx-write";
import { toDateKey } from "@/lib/format";

export const dynamic = "force-dynamic";

/** ポスティングの KPI の Excel (/api/kpi/posting?week=YYYY-MM-DD)。画面・印刷と同じ集計 (src/lib/posting-kpi.ts) */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new Response(null, { status: 204 });
  const sessionUser = await getSessionUser();
  if (!sessionUser) return new Response("ログインしてください。", { status: 401 });
  if (!canViewPostingKpi(sessionUser)) return new Response("ポスティングの KPI を見る権限がありません。", { status: 403 });
  const db = await syncDb();
  const today = toDateKey(new Date());
  const raw = new URL(req.url).searchParams.get("week") ?? "";
  const week = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? postingWeek(raw).from : defaultPostingWeek(today).from;
  const report = postingKpiReport(db, week);
  const reader = policyReader(db, sessionUser);
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const users = new Map(db.users.map((u) => [u.id, u]));
  const buf = writeXlsx(
    postingKpiSheets(
      report,
      {
        store: (id) => stores.get(id)?.shortName ?? stores.get(id)?.name ?? id,
        user: (id) => users.get(id)?.name ?? "-",
        userStore: (id) => {
          const s = stores.get(users.get(id)?.storeId ?? "");
          return s ? (s.shortName ?? s.name) : "";
        },
        customerVisible: (storeId) => canReadStoreRecords(reader, storeId),
      },
      today,
    ),
  );
  await mutate((d) => {
    addAudit(d, { userId: sessionUser.id, action: "export", entity: "data", entityId: "posting_kpi", entityLabel: "ポスティングの KPI", summary: `データを書き出し: ポスティングの KPI (${report.from} の週・Excel)` });
  });
  const file = `ポスティングKPI_${report.from.replaceAll("-", "")}-${report.to.replaceAll("-", "")}.xlsx`;
  return new Response(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="posting-kpi.xlsx"; filename*=UTF-8''${encodeURIComponent(file)}`,
      "Cache-Control": "private, no-store",
    },
  });
}
