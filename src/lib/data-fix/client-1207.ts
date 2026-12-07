import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import type { AuditChange, Customer } from "@/lib/db/types";
import { normalizeTerms } from "@/lib/billing";
import { duesRateOf } from "@/lib/payment-deduction";
import { cashlessMatch } from "@/lib/cashless/match";
import { applyAutoLinks, autoSummary, findTxn, txnLabel } from "@/lib/cashless/ops";

/**
 * 開発担当用の手直し (/api/cron/data-fix。お客様のご回答 2026-12-07)
 * - dues-rate: 振込のときに差し引かれる会費の率 (顧客の画面の「請求の締め・請求の方法」の「振込のときに差し引かれる会費」と同じ値)。
 *   本文 = { customers: [{ customer: 顧客の ID か名前, rate: 0.5, reason }] }。ほかの請求の条件 (まとめ請求・締め日など) は変えない
 * - cashless-rematch: PayPay・カードの照合の「照合し直す」と同じ (自動のひも付け・記録・予約)。本文なし
 * どちらも確認だけ → apply=1 で書く。何度実行しても同じ
 */

type DuesInput = { customer?: unknown; rate?: unknown; reason?: unknown };

function findCustomer(customers: Customer[], key: string): Customer[] {
  const byId = customers.filter((c) => c.id === key);
  if (byId.length) return byId;
  return customers.filter((c) => c.name === key);
}

export async function duesRateFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { customers?: DuesInput[] } | null;
  if (!Array.isArray(body?.customers) || !body.customers.length) return NextResponse.json({ error: "本文 (JSON) の customers を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const problems: string[] = [];
  const plan = body.customers.map((x) => {
    const key = String(x.customer ?? "").trim();
    const hits = findCustomer(db0.customers, key);
    const rate = duesRateOf(x.rate);
    if (hits.length !== 1) problems.push(`${key}: 顧客が${hits.length ? ` ${hits.length} 件あります (ID で指定してください)` : "見つかりません"}`);
    if (rate === undefined) problems.push(`${key}: 率は請求額の % を 0 より大きく 10 以下で入れてください (例: 0.5)`);
    if (!String(x.reason ?? "").trim()) problems.push(`${key}: 理由 (reason) を入れてください`);
    const c = hits.length === 1 ? hits[0] : undefined;
    return { key, customerId: c?.id, name: c?.name, before: c?.billingTerms?.duesRate, after: rate, same: Boolean(c && c.billingTerms?.duesRate === rate), reason: String(x.reason ?? "").trim() };
  });
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, customers: plan, problems });
  const done = await mutate((db) => {
    const res: string[] = [];
    for (const p of plan) {
      if (p.same) continue;
      const c = db.customers.find((x) => x.id === p.customerId);
      if (!c) throw new Error(`${p.key}: 顧客が見つかりません`);
      const before = c.billingTerms ? normalizeTerms(c.billingTerms) : undefined;
      const next = normalizeTerms({ ...(c.billingTerms ?? {}), duesRate: p.after });
      const changes: AuditChange[] = [{ field: "billingTerms.duesRate", before: before?.duesRate, after: next.duesRate }];
      c.billingTerms = next;
      c.updatedAt = nowIso();
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "customer", entityId: c.id, entityLabel: c.name, summary: `振込のときに差し引かれる会費を請求額の ${next.duesRate}% にしました (${p.reason})`, storeId: c.storeId, changes });
      res.push(`${c.name}: ${before?.duesRate ?? "なし"} → ${next.duesRate}%`);
    }
    return res;
  });
  return NextResponse.json({ ok: true, applied: true, done });
}

export async function cashlessRematchFix(url: URL) {
  const db0 = await syncDb();
  const m = cashlessMatch(db0);
  const label = (id: string) => {
    const t = findTxn(db0, id);
    return t ? txnLabel(t) : id;
  };
  const invNo = (id: string) => db0.invoices.find((i) => i.id === id)?.number ?? id;
  const payInv = (id: string) => {
    const p = db0.payments.find((x) => x.id === id);
    return p ? invNo(p.invoiceId) : id;
  };
  const plan = {
    links: m.autoLinks.map((l) => `${label(l.txnId)} → ${payInv(l.paymentId)} の入金の記録`),
    records: m.autoRecords.map((r) => `${label(r.txnId)} → ${invNo(r.invoiceId)} に入金を記録`),
    holds: m.autoHolds.map((h) => `${label(h.txnId)} → 受注 ${db0.orders.find((o) => o.id === h.orderId)?.number ?? h.orderId} の入金として予約`),
  };
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, ...plan });
  const summary = await mutate((db) => {
    const now = nowIso();
    const c = applyAutoLinks(db, SYSTEM_USER, now);
    const s = autoSummary(c);
    if (c.linked + c.recorded + c.held + c.applied) addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "cashless", entityId: "match", entityLabel: "決済の照合", summary: `決済の照合: ${s} (照合し直し)` });
    return s;
  });
  return NextResponse.json({ ok: true, applied: true, ...plan, summary });
}
