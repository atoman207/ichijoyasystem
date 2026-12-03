import type { AuditChange, Database, Payment } from "@/lib/db/types";
import { AR_ACCOUNT } from "@/lib/cash-ar-match";

/**
 * 入金の記録があるのに現金出納帳の行とつながっていない現金を、手で記帳済みの行とつなぐ (お客様のご連絡 2026-12-03「■1 合志店の 9,900 円」)。
 * 行を増やさない・番号・日付・金額・残高は変えない。つないだ行は入金の行 (source = payment) になり、請求書の画面・現金出納帳の訂正で一緒に扱われる。
 * 確かめ (plan) で 1 つでも合わなければ何も書かない
 */
export interface CashLinkInput {
  /** 請求書の番号 (INV-…) */
  invoice: string;
  /** 現金出納帳の行の番号 (CASH-…。手で記帳した入金) */
  cashLine: string;
}

export interface CashLinkPlan {
  ok: boolean;
  problems: string[];
  steps: string[];
}

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

function resolve(db: Database, input: CashLinkInput) {
  const problems: string[] = [];
  const inv = db.invoices.find((i) => i.number === input.invoice);
  const line = db.cashEntries.find((c) => c.number === input.cashLine);
  if (!inv) problems.push(`請求書 ${input.invoice} が見つかりません。`);
  if (!line) problems.push(`現金出納帳の行 ${input.cashLine} が見つかりません。`);
  if (!inv || !line) return { problems };
  if (inv.status === "void") problems.push("無効にした請求書です。");
  if (line.source !== "manual" || line.direction !== "in") problems.push(`${line.number} は手で記帳した入金の行ではありません (すでにつないだ可能性があります)。`);
  if (line.account !== AR_ACCOUNT) problems.push(`${line.number} の科目が「${AR_ACCOUNT}」ではありません (${line.account})。`);
  if (line.storeId !== inv.storeId) problems.push("現金出納帳の店舗が請求書の店舗と違います。");
  const booked = new Set(db.cashEntries.filter((c) => c.source === "payment" && c.sourceId).map((c) => c.sourceId));
  const pays: Payment[] = db.payments.filter((p) => p.invoiceId === inv.id && p.method === "cash" && p.amount === line.amount && !booked.has(p.id) && !(p.heldBy && !p.depositedAt));
  if (pays.length !== 1) problems.push(pays.length ? "同じ金額の現金の入金が 2 件以上あります。" : `現金出納帳の行とつながっていない現金 ${yen(line.amount)} の入金が、この請求書にありません。`);
  return { problems, inv, line, pay: pays.length === 1 ? pays[0] : undefined };
}

export function planCashLink(db: Database, input: CashLinkInput): CashLinkPlan {
  const { problems, inv, line, pay } = resolve(db, input);
  if (problems.length || !inv || !line || !pay) return { ok: false, problems, steps: [] };
  return { ok: true, problems, steps: [`${line.number} (${line.date}・${yen(line.amount)}) を ${inv.number} の現金の入金 (${pay.date}) の行にします。番号・日付・金額・残高・請求書の入金額は変わりません。`] };
}

export function applyCashLink(
  db: Database,
  input: CashLinkInput,
  opts: { now: string; audit: (e: { action: "update"; entity: string; entityId: string; entityLabel: string; summary: string; storeId?: string; changes: AuditChange[] }) => void },
): CashLinkPlan {
  const plan = planCashLink(db, input);
  if (!plan.ok) return plan;
  const { inv, line, pay } = resolve(db, input);
  if (!inv || !line || !pay) return plan;
  const name = db.customers.find((c) => c.id === inv.customerId)?.name;
  const before = { source: line.source, sourceId: line.sourceId ?? null, description: line.description, counterparty: line.counterparty ?? null };
  line.source = "payment";
  line.sourceId = pay.id;
  line.counterparty = line.counterparty || name;
  line.description = `${inv.number} の入金${line.description ? ` (${line.description})` : ""}`.slice(0, 200);
  line.updatedAt = opts.now;
  const changes: AuditChange[] = (["source", "sourceId", "description", "counterparty"] as const).map((f) => ({ field: f, before: before[f], after: line[f] ?? null })).filter((c) => c.before !== c.after);
  opts.audit({ action: "update", entity: "cash", entityId: line.id, entityLabel: line.number, summary: `手で記帳した入金 ${yen(line.amount)} を ${inv.number} の入金の記録につなぎました (金額・残高は変わりません)`, storeId: line.storeId, changes });
  return plan;
}
