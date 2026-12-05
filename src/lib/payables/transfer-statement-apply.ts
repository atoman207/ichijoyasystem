import "server-only";
import type { Database } from "@/lib/db/types";
import { addAudit, nowIso } from "@/lib/db/store";
import { linkedRefs } from "@/lib/bank/lines";
import { markPaidByTransfer, unpayTransferBatch } from "@/lib/payables/pay";
import { TRANSFER_PREFIX, transferBatches, type TransferBatch, type TransferRow } from "@/lib/payables/transfer";
import { bankLabel } from "@/lib/payables/zengin";
import { isStatementBatch, planStatement, type StatementPlan, type TransferStatement } from "@/lib/payables/transfer-statement";

/**
 * 銀行の総合振込の明細の書き込み (mutate の中で呼ぶ。計画は transfer-statement.ts)
 * - banks: 仕入先の空の口座・振込手数料・負担を明細の値で入れる (登録済みの値は変えない)
 * - batch: 支払完了の総合振込として記録し、決まった請求書を振込指定日に支払完了にする。もう一度実行すると、決まっていなかった行だけを決め直す
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

export interface StatementApplyResult {
  error?: string;
  plan: StatementPlan;
  filled: number;
  conflicts: number;
  paid: number;
  no?: string;
  created?: boolean;
}

export function applyStatement(db: Database, st: TransferStatement, userId: string, opts: { file: string; assign?: Record<string, string>; banks: boolean; batch: boolean }): StatementApplyResult {
  const plan = planStatement(db, st, { assign: opts.assign });
  const out: StatementApplyResult = { plan, filled: 0, conflicts: plan.rows.filter((r) => r.bankFill === "conflict").length, paid: 0 };
  if (opts.batch && plan.blocked) return { ...out, error: plan.blocked };
  const now = nowIso();
  if (opts.banks) {
    const done = new Set<string>();
    for (const r of plan.rows) {
      if (!r.supplierId || done.has(r.supplierId) || r.state === "supplier" || r.state === "ambiguous" || r.state === "confirm") continue;
      const s = db.suppliers.find((x) => x.id === r.supplierId);
      if (!s) continue;
      // 同じ仕入先に違う口座の行が 2 つあれば入れない
      const others = plan.rows.filter((x) => x.supplierId === s.id && x !== r);
      if (others.some((x) => x.bank.number !== r.bank.number || x.bank.bankCode !== r.bank.bankCode || x.bank.branchCode !== r.bank.branchCode)) continue;
      done.add(s.id);
      const changes: { field: string; before: string; after: string }[] = [];
      const profile = { ...(s.payProfile ?? {}) };
      if (!profile.bank && r.bankFill === "fill") {
        profile.bank = r.bank;
        changes.push({ field: "振込先の口座", before: "未登録", after: bankLabel(r.bank) });
      }
      if (profile.fee === undefined && r.feeFill.fee !== undefined) {
        profile.fee = r.feeFill.fee;
        changes.push({ field: "振込手数料", before: "未登録", after: yen(r.feeFill.fee) });
      }
      if (profile.feeBearer === undefined && r.feeFill.feeBearer) {
        profile.feeBearer = r.feeFill.feeBearer;
        changes.push({ field: "振込手数料の負担", before: "未登録", after: r.feeFill.feeBearer === "theirs" ? "先方" : "当方" });
      }
      if (!changes.length) continue;
      s.payProfile = profile;
      s.updatedAt = now;
      addAudit(db, { userId, action: "update", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `銀行の総合振込の明細 (振込指定日 ${st.date}) から空の項目を入れました (${changes.map((c) => c.field).join("・")})`, storeId: "hq", changes });
      out.filled += 1;
    }
  }
  if (!opts.batch) return out;
  // 記録 (口座を入れたあとの値で計画し直す = 口座の照合が使える)
  const p2 = opts.banks ? planStatement(db, st, { assign: opts.assign }) : plan;
  out.plan = p2;
  if (p2.blocked) return { ...out, error: p2.blocked };
  const rows: TransferRow[] = p2.rows.map((r) => ({ supplierId: r.supplierId ?? "", name: r.supplierName ?? r.row.kanji ?? r.row.kana, purchaseIds: r.purchaseIds, invoiced: r.invoiced, offset: r.offset, add: r.add, adjustIds: r.adjustIds, fee: r.row.fee, feeBearer: r.row.feeBearer, amount: r.row.amount, bank: r.bank, books: r.books, no: r.row.no, pay: r.row.pay }));
  const fresh = new Set(p2.rows.filter((r) => r.state === "matched").flatMap((r) => r.purchaseIds));
  const existing = p2.existing;
  const batch: TransferBatch = {
    id: p2.batchId,
    no: p2.no,
    month: st.date.slice(0, 7),
    date: st.date,
    rows,
    count: rows.length,
    total: rows.reduce((a, r) => a + r.amount, 0),
    by: existing?.by ?? userId,
    at: existing?.at ?? now,
    outputs: existing?.outputs ?? [],
    paid: existing?.paid ?? { date: st.date, by: userId, at: now },
    statement: { file: opts.file.slice(0, 120), pay: p2.totals.pay, feeOurs: p2.totals.feeOurs, feeTheirs: p2.totals.feeTheirs, recordedBy: existing?.statement?.recordedBy ?? userId, recordedAt: existing?.statement?.recordedAt ?? now, ...(existing ? { updatedAt: now } : {}) },
  };
  if (!existing && !fresh.size && !rows.length) return { ...out, error: "記録する行がありません。" };
  out.paid = markPaidByTransfer(db, userId, fresh, st.date, batch.no, now, " · 銀行の総合振込の明細から");
  const id = `${TRANSFER_PREFIX}${batch.id}`;
  const row = db.settings.find((s) => s.id === id);
  if (row) Object.assign(row, { value: batch, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id, value: batch as unknown as Record<string, unknown>, updatedBy: userId, updatedAt: now });
  const open = p2.rows.filter((r) => r.state !== "matched" && r.state !== "recorded");
  addAudit(db, { userId, action: existing ? "update" : "create", entity: "accounting", entityId: batch.id, entityLabel: `総合振込 ${batch.no}`, summary: `銀行の総合振込の明細から${existing ? "記録し直し" : "記録"} (${batch.no} / 振込指定日 ${st.date} / ${batch.count} 件 振込金額 ${yen(batch.total)}・支払金額 ${yen(p2.totals.pay)}・手数料 当方 ${yen(p2.totals.feeOurs)} 先方 ${yen(p2.totals.feeTheirs)} / 支払完了にした請求書 ${out.paid} 枚${open.length ? ` / 請求書・仕入先の決まらない行 ${open.length} 件` : ""} / ${opts.file})`, storeId: "hq" });
  return { ...out, no: batch.no, created: !existing };
}

/** 明細から記録した振込を取り消す (請求書を支払待ちに戻し、記録を消す)。銀行の明細に結び付けていれば断る。仕入先に入れた口座は残す */
export function undoStatementBatch(db: Database, userId: string, batchId: string, reason: string): { error?: string; no?: string; count?: number } {
  const b = transferBatches(db.settings).find((x) => x.id === batchId);
  if (!b || !isStatementBatch(b)) return { error: "銀行の明細から記録した総合振込が見つかりません。" };
  const at = linkedRefs(db.settings).get(`transfer_batch:${b.id}`);
  if (at) return { error: `総合振込 ${b.no} は銀行の入出金明細に結び付けています。先に「銀行の明細」でその照合を取り消してください。` };
  const count = b.rows.reduce((a, r) => a + r.purchaseIds.length, 0);
  const u = unpayTransferBatch(db, userId, b.id, `銀行の明細から記録した総合振込の取り消し: ${reason}`);
  if (u.error) return { error: u.error };
  db.settings = db.settings.filter((s) => s.id !== `${TRANSFER_PREFIX}${b.id}`);
  addAudit(db, { userId, action: "delete", entity: "accounting", entityId: b.id, entityLabel: `総合振込 ${b.no}`, summary: `銀行の明細から記録した総合振込を取り消し (${b.no} / ${b.date} / ${b.count} 件 ${yen(b.total)} / 請求書 ${count} 枚を支払待ちに戻した / 理由: ${reason})`, storeId: "hq" });
  return { no: b.no, count };
}
