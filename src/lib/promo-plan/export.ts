/**
 * 販促の計画・町別反応率の表 (Excel `/api/promotions/plan` と印刷 `/print/promo-plan` で共通)。
 * 画面と同じ計算 (calc.ts・individual.ts・reaction.ts) を xlsx.ts の表にする
 */
import type { Database, User } from "@/lib/db/types";
import type { XSheet } from "@/lib/xlsx-write";
import { individualReport } from "./individual";
import { orderSheets, planTotals, storeSummaries } from "./calc";
import { allVendorAreas, readPlan, readTowns, readVendors } from "./model";
import { reactionReport } from "./reaction";
import { promoPlanScope, type PromoPlanScope } from "./view";
import { individualSheet, orderSheetXlsx, planSheets, reactionSheets } from "./xlsx";

export type PromoPlanExportKind = "individual" | "plan" | "orders" | "reaction";

export const PROMO_PLAN_EXPORT_LABEL: Record<PromoPlanExportKind, string> = { individual: "個人件数売上", plan: "年間チラシ計画", orders: "チラシの部数表", reaction: "町別反応率" };

export const exportKindOf = (v: string | undefined): PromoPlanExportKind => (v && v in PROMO_PLAN_EXPORT_LABEL ? (v as PromoPlanExportKind) : "plan");

export interface PromoPlanExport {
  kind: PromoPlanExportKind;
  label: string;
  scope: PromoPlanScope;
  sheets: XSheet[];
}

/** user = 閲覧の範囲の写し (policyReader)。sp = pfy・store・sheet (部数表の 1 枚 = 業者|配布日|種類) */
export function promoPlanExport(db: Database, user: User, sp: Record<string, string | undefined>, today: string): PromoPlanExport {
  const kind = exportKindOf(sp.kind);
  const scope = promoPlanScope(db, user, sp, today);
  let sheets: XSheet[] = [];
  if (scope.storeIds.length) {
    if (kind === "individual") sheets = [individualSheet(individualReport(db, scope.fy, scope.storeIds, scope.startMonth), scope.storeName, today)];
    else if (kind === "reaction") sheets = reactionSheets(reactionReport(db, scope.fy, scope.storeIds, today, scope.startMonth), scope.storeName, today);
    else {
      const plan = readPlan(db, scope.fy);
      const vendors = readVendors(db);
      if (kind === "orders") {
        let list = orderSheets(plan, vendors, allVendorAreas(db), scope.storeIds, readTowns(db).aliases);
        if (sp.sheet) list = list.filter((s) => `${s.vendorId}|${s.date}|${s.vendorId ? "" : s.medium}` === sp.sheet);
        sheets = orderSheetXlsx(list, scope.storeName, today);
      } else {
        const vname = new Map(vendors.map((v) => [v.id, v.name]));
        sheets = planSheets(plan, storeSummaries(plan, scope.storeIds), planTotals(plan, scope.storeIds), scope.storeName, (id) => (id ? (vname.get(id) ?? "") : ""), today);
      }
    }
  }
  return { kind, label: PROMO_PLAN_EXPORT_LABEL[kind], scope, sheets };
}
