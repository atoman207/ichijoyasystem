import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canViewPromoPlan } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { toDateKey } from "@/lib/format";
import { writeXlsx } from "@/lib/xlsx-write";
import { promoPlanExport } from "@/lib/promo-plan/export";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 販促の計画・町別反応率の Excel (/api/promotions/plan?kind=individual|plan|orders|reaction&pfy=&store=[&sheet=業者|配布日|種類])。
 * 画面・印刷と同じ計算 (src/lib/promo-plan/export.ts)。見る範囲は経営の数字の閲覧の範囲
 */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new Response(null, { status: 204 });
  const sessionUser = await getSessionUser();
  if (!sessionUser) return new Response("ログインしてください。", { status: 401 });
  const db = await syncDb();
  const user = policyReader(db, sessionUser);
  if (!canViewPromoPlan(user)) return new Response("販促の計画を見る権限がありません。", { status: 403 });
  const sp = Object.fromEntries(new URL(req.url).searchParams.entries());
  const today = toDateKey(new Date());
  const { kind, label, scope, sheets } = promoPlanExport(db, user, sp, today);
  if (!scope.storeIds.length) return new Response("見られる店舗がありません。", { status: 403 });
  if (!sheets.length) return new Response("出力する表がありません。", { status: 404 });
  const buf = writeXlsx(sheets);
  await mutate((d) => {
    addAudit(d, { userId: sessionUser.id, action: "export", entity: "data", entityId: `promo_plan_${kind}`, entityLabel: label, summary: `データを書き出し: ${label} (${scope.fy}年度${scope.store ? `・${scope.storeName(scope.store)}` : ""}・Excel)` });
  });
  const file = `${label}_${scope.fy}年度${scope.store ? `_${scope.storeName(scope.store)}` : ""}.xlsx`;
  return new Response(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="promo-plan.xlsx"; filename*=UTF-8''${encodeURIComponent(file)}`,
      "Cache-Control": "private, no-store",
    },
  });
}
