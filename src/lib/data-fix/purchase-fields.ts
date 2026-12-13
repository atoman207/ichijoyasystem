import type { Database, PurchaseInvoice, StoreId, User } from "@/lib/db/types";
import { addAudit, diffChanges } from "@/lib/db/store";
import { dueDateFor, supplierTermsOrDefault } from "@/lib/suppliers";

/**
 * 仕入請求書の請求日・店舗・支払期限の訂正 (開発担当の data-fix `purchase-fields`。お客様のご連絡 2026-12-13「■1」:
 * AP-2026-0001 の請求日が読み取った日 (12/12) に・店舗が本部になっていた)。
 * 本文 = { purchases: [{ purchase: ID か番号, invoiceDate?, storeId?, dueDate? (省略 = 新しい請求日から支払サイトで計算), reason }] }。
 * 受領・照会中 (まだ支払依頼の前) の請求書だけ。変えた項目は変更履歴に残す。何度送っても同じ
 */
export interface PurchaseFieldFix {
  purchase: string;
  invoiceDate?: string;
  storeId?: StoreId;
  dueDate?: string;
  reason: string;
}

export interface PurchaseFieldPlan {
  purchase: string;
  id?: string;
  number?: string;
  changes: Record<string, { before: unknown; after: unknown }>;
  problems: string[];
}

const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
const EDITABLE: PurchaseInvoice["status"][] = ["received", "disputed"];

export function planPurchaseFields(db: Pick<Database, "purchases" | "suppliers" | "stores">, fixes: PurchaseFieldFix[]): PurchaseFieldPlan[] {
  return fixes.map((f) => {
    const problems: string[] = [];
    const p = db.purchases.find((x) => x.id === f.purchase || x.number === f.purchase);
    if (!p) return { purchase: f.purchase, changes: {}, problems: ["仕入請求書が見つかりません"] };
    if (!EDITABLE.includes(p.status)) problems.push(`状態が「${p.status}」のため直せません (受領・照会中だけ)`);
    if (!String(f.reason ?? "").trim()) problems.push("理由を書いてください");
    if (f.invoiceDate !== undefined && !isDate(f.invoiceDate)) problems.push("invoiceDate は YYYY-MM-DD で");
    if (f.dueDate !== undefined && !isDate(f.dueDate)) problems.push("dueDate は YYYY-MM-DD で");
    if (f.storeId !== undefined && !db.stores.some((s) => s.id === f.storeId)) problems.push(`店舗 ${f.storeId} がありません`);
    const invoiceDate = f.invoiceDate ?? p.invoiceDate;
    const dueDate = f.dueDate ?? (f.invoiceDate ? dueDateFor(invoiceDate, supplierTermsOrDefault(db.suppliers.find((s) => s.id === p.supplierId))) : p.dueDate);
    const after = { invoiceDate, dueDate, storeId: f.storeId ?? p.storeId };
    const changes: PurchaseFieldPlan["changes"] = {};
    for (const k of ["invoiceDate", "dueDate", "storeId"] as const) if (after[k] !== p[k]) changes[k] = { before: p[k], after: after[k] };
    if (p.splits?.length && f.storeId && p.splits.some((s) => s.storeId !== f.storeId)) problems.push("店舗・科目の内訳があります。画面で内訳を直してください");
    return { purchase: f.purchase, id: p.id, number: p.number, changes, problems };
  });
}

export function applyPurchaseFields(db: Database, user: Pick<User, "id">, fixes: PurchaseFieldFix[], now: string): string[] {
  const plans = planPurchaseFields(db, fixes);
  const bad = plans.filter((x) => x.problems.length);
  if (bad.length) throw new Error(bad.map((x) => `${x.purchase}: ${x.problems.join(" / ")}`).join("\n"));
  const out: string[] = [];
  plans.forEach((plan, i) => {
    const p = db.purchases.find((x) => x.id === plan.id)!;
    if (!Object.keys(plan.changes).length) {
      out.push(`${p.number}: 変更なし`);
      return;
    }
    const before = { invoiceDate: p.invoiceDate, dueDate: p.dueDate, storeId: p.storeId };
    for (const [k, v] of Object.entries(plan.changes)) (p as unknown as Record<string, unknown>)[k] = v.after;
    p.updatedAt = now;
    if (plan.changes.storeId) {
      for (const a of db.attachments) if (a.parentType === "purchase" && a.parentId === p.id) a.storeId = p.storeId;
      for (const d of db.documents) if (d.linkedId === p.id) d.storeId = p.storeId;
    }
    addAudit(db, { userId: user.id, action: "update", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `仕入請求書の請求日・店舗・支払期限を訂正 (${fixes[i].reason})`, storeId: p.storeId, changes: diffChanges(before, { invoiceDate: p.invoiceDate, dueDate: p.dueDate, storeId: p.storeId }, ["invoiceDate", "dueDate", "storeId"]) });
    out.push(`${p.number}: ${Object.entries(plan.changes).map(([k, v]) => `${k} ${String(v.before)} → ${String(v.after)}`).join(" / ")}`);
  });
  return out;
}
