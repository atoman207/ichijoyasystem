import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canUseInspections } from "@/lib/auth/permissions";
import { toCsv } from "@/lib/csv";
import { writeXlsx } from "@/lib/xlsx-write";
import { toDateKey } from "@/lib/format";
import { inspectionScope } from "@/lib/inspections/view";
import { inspectionStats } from "@/lib/inspections/stats";
import { CALL_LIST_HEADERS, callListRow, inspectionSheets, type InspectionSheetNames } from "@/lib/inspections/export";
import { compareCalls } from "@/lib/inspections/model";
import { phonesOfCall } from "@/lib/inspections/targets";

export const dynamic = "force-dynamic";

const isDate = (v: string | null): v is string => Boolean(v && /^\d{4}-\d{2}-\d{2}$/.test(v));

/**
 * 点検電話の Excel・CSV (/api/inspections?campaign=&store=&from=&to=&format=xlsx|csv)。
 * 見られる行だけ (画面と同じ src/lib/inspections/view.ts)。Excel = 電話の一覧・店舗別・担当者別・日ごと、CSV = 電話の一覧
 */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new Response(null, { status: 204 });
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  if (!canUseInspections(user)) return new Response("点検電話を見る権限がありません。", { status: 403 });
  const db = await syncDb();
  const today = toDateKey(new Date());
  const q = new URL(req.url).searchParams;
  const scope = inspectionScope(db, user, { campaign: q.get("campaign") ?? undefined, store: q.get("store") ?? undefined }, today);
  if (!scope.campaign) return new Response("点検の回がありません。", { status: 404 });
  const from = isDate(q.get("from")) ? q.get("from")! : undefined;
  const to = isDate(q.get("to")) ? q.get("to")! : undefined;
  const calls = [...scope.calls].sort(compareCalls);
  const stores = new Map(db.stores.map((s) => [s.id, s]));
  const users = new Map(db.users.map((u) => [u.id, u]));
  const events = new Map(db.schedule.map((e) => [e.id, e]));
  const names: InspectionSheetNames = {
    store: (id) => stores.get(id)?.shortName ?? stores.get(id)?.name ?? id,
    user: (id) => users.get(id)?.name ?? "-",
    phones: (c) => phonesOfCall(db, c),
    eventDate: (c) => (c.eventId ? events.get(c.eventId)?.date : undefined),
  };
  const csv = q.get("format") === "csv";
  await mutate((d) => {
    addAudit(d, { userId: user.id, action: "export", entity: "data", entityId: "inspection_calls", entityLabel: "点検電話", summary: `データを書き出し: 点検電話 (${scope.campaign!.name}・${scope.store === "all" ? "すべての店舗" : names.store(scope.store)}・${calls.length} 件・${csv ? "CSV" : "Excel"})` });
  });
  const base = `点検電話_${scope.campaign.name.replace(/[\\/:*?"<>|\s]+/g, "")}_${today.replaceAll("-", "")}`;
  if (csv) {
    const body = toCsv([CALL_LIST_HEADERS, ...calls.map((c) => callListRow(c, names))]);
    return new Response(body, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="inspections.csv"; filename*=UTF-8''${encodeURIComponent(`${base}.csv`)}`,
        "Cache-Control": "private, no-store",
      },
    });
  }
  const stats = inspectionStats(scope.calls, db.schedule, today, { from, to });
  const buf = writeXlsx(inspectionSheets(scope.campaign, calls, stats, names, today, { from, to }));
  return new Response(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="inspections.xlsx"; filename*=UTF-8''${encodeURIComponent(`${base}.xlsx`)}`,
      "Cache-Control": "private, no-store",
    },
  });
}
