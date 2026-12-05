import "server-only";
import type { Approval, Database } from "@/lib/db/types";
import { addAudit, newId, nextNumber } from "@/lib/db/store";
import { SUPPLIER_KIND_LABEL } from "@/lib/constants";
import { applyOpenings, applySuppliers, type TakeoverPlan } from "./takeover";

/**
 * 仕入先と以前の買掛残高の引き継ぎの書き込み (mutate の中で呼ぶ。画面の「取り込む」と開発担当の data-fix の payables-takeover で共通)。
 * 以前の買掛残高は確定した残高なので、支払承認済み (支払待ち) で登録し、誰が引き継いだかを承認の記録・変更履歴に残す
 */
export function writeTakeover(db: Database, plan: TakeoverPlan, userId: string, now: string, opts: { openings: boolean }): { created: number; filled: number; count: number; amount: number } {
  const from = plan.source === "ledger" ? "買掛一覧・支払予定表" : "買掛支払管理";
  const w = applySuppliers(db, plan, () => newId("sup"), now);
  for (const s of w.created) addAudit(db, { userId, action: "create", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `${SUPPLIER_KIND_LABEL[s.kind ?? "supplier"]}を登録 (${s.name} / 取引先コード ${s.payProfile?.code} / ${from}の表から)`, storeId: "hq" });
  for (const f of w.filled) addAudit(db, { userId, action: "update", entity: "supplier", entityId: f.supplier.id, entityLabel: f.supplier.name, summary: `${from}の表から空の項目を入れました (${f.fills.join("・")})`, storeId: "hq" });
  let amount = 0;
  let count = 0;
  if (opts.openings) {
    const list = applyOpenings(db, plan, userId, now, (d) => nextNumber(db, "AP", db.purchases, d));
    for (const p of list) {
      const name = db.suppliers.find((s) => s.id === p.supplierId)?.name ?? "";
      const fx = plan.openings.find((o) => o.id === p.id)?.fixed;
      addAudit(db, { userId, action: "create", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `以前の買掛残高を支払承認済みで引き継ぎ (${name} ¥${p.amount.toLocaleString("ja-JP")} / 支払予定日 ${p.scheduledPayDate}${fx ? ` / 残高を表の ¥${fx.table.toLocaleString("ja-JP")} から手直し: ${fx.reason}` : ""})`, storeId: p.storeId });
      const a: Approval = { id: newId("ap"), type: "purchase", targetId: p.id, title: `${p.number} ${name}`, amount: p.amount, storeId: p.storeId, requestedBy: userId, requiredRole: "admin", status: "approved", requestComment: `${p.description} · 支払予定日 ${p.scheduledPayDate}`, decidedBy: userId, decidedAt: now, decisionComment: "確定した以前の買掛残高のため、支払承認済みで登録", createdAt: now };
      db.approvals.push(a);
      amount += p.amount;
      count += 1;
    }
  }
  return { created: w.created.length, filled: w.filled.length, count, amount };
}
