import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, syncDb } from "@/lib/db/store";
import { canViewReports } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { toCsv } from "@/lib/csv";
import { MGMT_CSV_SECTIONS, MGMT_TAX_LABEL, managementReport, mgmtCsvRows, resolvePeriod, resolveTax, staffOptions, type MgmtCsvSection } from "@/lib/management";
import type { StoreId } from "@/lib/db/types";
import { outlookCsvRows, salesOutlook } from "@/lib/sales-outlook";
import { fmtMonth } from "@/lib/format";

export const maxDuration = 60;

/**
 * 経営ダッシュボードの CSV (店長・本部スタッフ・管理者。店長は自店舗のみ)
 * /api/reports?section=summary|monthly|stores|staff|pipeline|invoices|categories|channels|expenses
 * |surveys &period=last_12m (または from=YYYY-MM-DD&to=YYYY-MM-DD) &store=koshi &staff=<社員 ID または name:<名前>>
 * 画面と同じ集計 (src/lib/management.ts)。UTF-8 (BOM 付き)
 */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new NextResponse(null, { status: 204 });
  const sessionUser = await getSessionUser();
  if (!sessionUser) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const db = await syncDb();
  // 閲覧の範囲 = 経営の数字は全社員 (既定) なら全員が全店舗 (src/lib/access-policy.ts)
  const user = policyReader(db, sessionUser);
  if (!canViewReports(user)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const sp = Object.fromEntries(new URL(req.url).searchParams.entries());
  const period = resolvePeriod(sp);
  const store = db.stores.some((s) => s.id === sp.store) ? (sp.store as StoreId) : undefined;
  const staffOption = sp.staff ? staffOptions(db, user).find((o) => o.key === sp.staff) : undefined;
  const staff = staffOption?.key;
  // 税抜 / 税込 (既定は税抜。お客様のご要望 2026-12-10「■8」)
  const tax = resolveTax(sp.tax);
  // 売上着地見込み (月別。お客様のご要望 2026-12-17「■7」。期間の指定は使わず今月から 6 か月)
  if (sp.section === "outlook") {
    const o = salesOutlook(db, user, { storeId: store, staffId: staff, tax });
    const scope = [o.stores.length === 1 ? o.stores[0].name : "全店舗", staffOption ? `担当 ${staffOption.name}` : ""].filter(Boolean).join(" · ");
    const label = `経営ダッシュボード (売上着地見込み · ${scope} · ${MGMT_TAX_LABEL[tax]})`;
    await mutate((d) => {
      addAudit(d, { userId: user.id, action: "export", entity: "data", entityId: "report_outlook", entityLabel: label, summary: `データを書き出し: ${label}`, storeId: o.stores.length === 1 ? o.stores[0].id : undefined });
    });
    const name = `report_outlook_${o.today}${o.stores.length === 1 ? `_${o.stores[0].id}` : ""}_${tax === "ex" ? "taxex" : "taxin"}.csv`;
    return new NextResponse(toCsv(outlookCsvRows(o, fmtMonth)), {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}` },
    });
  }
  const section = (sp.section ?? "summary") as MgmtCsvSection;
  if (!(section in MGMT_CSV_SECTIONS)) return NextResponse.json({ error: "unknown section" }, { status: 400 });
  const report = managementReport(db, user, { from: period.from, to: period.to, storeId: store, staffId: staff, tax });
  const scope = [report.filter.storeId ? db.stores.find((s) => s.id === report.filter.storeId)?.name : report.stores.length === 1 ? report.stores[0].name : "全店舗", staffOption ? `担当 ${staffOption.name}` : ""].filter(Boolean).join(" · ");
  const label = `経営ダッシュボード (${MGMT_CSV_SECTIONS[section]} · ${period.label} · ${scope} · ${MGMT_TAX_LABEL[tax]})`;
  await mutate((d) => {
    addAudit(d, { userId: user.id, action: "export", entity: "data", entityId: `report_${section}`, entityLabel: label, summary: `データを書き出し: ${label}`, storeId: report.stores.length === 1 ? report.stores[0].id : undefined });
  });
  const name = `report_${section}_${period.from}_${period.to}${report.stores.length === 1 ? `_${report.stores[0].id}` : ""}_${tax === "ex" ? "taxex" : "taxin"}.csv`;
  return new NextResponse(toCsv(mgmtCsvRows(report, section, period.label)), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}` },
  });
}
