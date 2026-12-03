import type { AuditChange, Database, OrderAmounts } from "@/lib/db/types";
import { closedReason } from "@/lib/mgmt/close";
import { linkedSlips } from "@/lib/sales-cutover";
import { slipAmounts, slipTaxIncluded, slipTitle, taxRate, type SalesSlip } from "@/lib/sales-ledger";

/**
 * 移行した過去の売上の消費税の直し (お客様のご連絡 2026-12-03「■9 過去の消費税の二重計上 → 修正をお願いします」)
 * ------------------------------------------------------------
 * 以前の売上明細の CSV には消費税の欄がなく、税込・税抜を日付などから決めていたため、税込の金額にさらに消費税を加えた売上があった (主に 2006〜2014 年)。
 * 最終の CSV の消費税の額から決め直す (slipTaxIncluded)。直すのは次をすべて満たす売上だけ:
 * - 伝票から登録した受注 (o_s<伝票№>)。売上台帳とまとめた受注は台帳の金額のまま
 * - 消費税の額から税込・税抜が 1 つに決まる伝票
 * - 今の金額が、以前の取込のままの金額 (人が直した売上・請求書のある売上は変えない)
 * - 管理会計で月次確定していない月
 * 経過メモの「明細 (税込|税抜)」の言葉と金額をそろえる (伝票の番号・指紋・売上日・お客様・担当は変えない)。何度実行しても同じ。
 * データの書き込みは applySlipTax (mutate の中で呼ぶ)
 */

export interface SlipTaxRow {
  no: string;
  orderId: string;
  number: string;
  date: string;
  before: number;
  after: number;
  /** 直したあとの書き方 (伝票の金額が税込か) */
  inclusive: boolean;
  noteId: string;
  amounts: OrderAmounts;
}

export interface SlipTaxPlan {
  rows: SlipTaxRow[];
  /** 今のままで正しい */
  same: number;
  /** 消費税の額から決められない */
  undecided: number;
  /** 売上台帳とまとめた受注 (台帳の金額のまま) */
  ledger: number;
  /** 取り込んでいない伝票 */
  missing: number;
  /** 変えないもの (理由つき) */
  left: { no: string; number: string; reason: string }[];
}

const LABEL = { true: "明細 (税込)", false: "明細 (税抜)" } as const;
const sumOf = (a: OrderAmounts) => Object.values(a).reduce((x, v) => x + v, 0);
const amountsOf = (s: SalesSlip, inclusive: boolean) => slipAmounts([s], inclusive ? 1 : 1 + taxRate(s.date));

export function planSlipTax(db: Database, slips: SalesSlip[]): SlipTaxPlan {
  const plan: SlipTaxPlan = { rows: [], same: 0, undecided: 0, ledger: 0, missing: 0, left: [] };
  const linked = linkedSlips(db);
  const billed = new Set(db.invoices.filter((i) => i.status !== "void").flatMap((i) => [i.orderId, ...(i.orderIds ?? [])].filter((x): x is string => Boolean(x))));
  for (const s of slips) {
    const l = linked.get(s.no);
    if (!l) {
      plan.missing++;
      continue;
    }
    const was = l.body.includes(LABEL.true) ? true : l.body.includes(LABEL.false) ? false : undefined;
    const inclusive = slipTaxIncluded(s);
    if (was === undefined || inclusive === undefined) {
      plan.undecided++;
      continue;
    }
    if (inclusive === was) {
      plan.same++;
      continue;
    }
    if (l.order.id !== `o_s${s.no}`) {
      plan.ledger++;
      continue;
    }
    const skip = (reason: string) => plan.left.push({ no: s.no, number: l.order.number, reason });
    if (l.order.source !== "import") skip("移行した売上ではない");
    else if (billed.has(l.order.id)) skip("請求書のある売上");
    else if (l.order.total !== sumOf(amountsOf(s, was))) skip("金額が以前の取込と違う");
    else if (closedReason(db, l.order.salesDate)) skip("月次確定した月の売上");
    else {
      const amounts = amountsOf(s, inclusive);
      plan.rows.push({ no: s.no, orderId: l.order.id, number: l.order.number, date: l.order.salesDate ?? s.date, before: l.order.total, after: sumOf(amounts), inclusive, noteId: l.noteId, amounts });
    }
  }
  return plan;
}

type AuditFn = (e: { action: "update" | "import"; entity: "order" | "data"; entityId: string; entityLabel: string; summary: string; storeId?: string; changes?: AuditChange[] }) => void;

/** 計画どおりに書く (db を直接書き換える)。limit = 1 回に書く件数 (続きはもう一度実行する) */
export function applySlipTax(db: Database, slips: SalesSlip[], opts: { now: string; audit: AuditFn; limit?: number }): { orders: number; net: number; rest: number } {
  const all = planSlipTax(db, slips).rows;
  const rows = all.slice(0, opts.limit ?? all.length);
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  let net = 0;
  for (const r of rows) {
    const o = orders.get(r.orderId)!;
    const note = o.progressNotes.find((n) => n.id === r.noteId);
    if (note) note.body = note.body.replace(LABEL[String(!r.inclusive) as "true" | "false"], LABEL[String(r.inclusive) as "true" | "false"]);
    const { title, category } = slipTitle(r.amounts);
    Object.assign(o, { amounts: r.amounts, total: r.after, title, category, updatedAt: opts.now });
    net += r.after - r.before;
    opts.audit({
      action: "update",
      entity: "order",
      entityId: o.id,
      entityLabel: o.number,
      summary: `過去の売上の消費税を修正: 伝票№${r.no} の金額は${r.inclusive ? "税込 (消費税を二重に加えていました)" : "税抜 (消費税を加えていませんでした)"}。コンパスの最終のデータの消費税の額から`,
      storeId: o.storeId,
      changes: [{ field: "total", before: r.before, after: r.after }],
    });
  }
  if (rows.length)
    opts.audit({ action: "import", entity: "data", entityId: "slip-tax", entityLabel: "過去の売上の消費税の修正", summary: `過去の売上 ${rows.length.toLocaleString("ja-JP")} 件の金額を、コンパスの最終のデータの消費税の額から修正 (差し引き ${net.toLocaleString("ja-JP")} 円)` });
  return { orders: rows.length, net, rest: all.length - rows.length };
}

const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;

/** 一覧 (確認用の CSV。Excel で開ける) */
export function slipTaxCsv(db: Database, plan: SlipTaxPlan): string {
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const stores = new Map(db.stores.map((s) => [s.id, s.name]));
  const rows: unknown[][] = [["伝票№", "売上日", "受注番号", "店舗", "お客様", "件名", "修正前の金額 (税込)", "修正後の金額 (税込)", "差額", "伝票の金額"]];
  for (const r of plan.rows) {
    const o = orders.get(r.orderId)!;
    const c = customers.get(o.customerId);
    rows.push([r.no, r.date, r.number, stores.get(o.storeId) ?? o.storeId, `${c?.code ?? ""} ${c?.name ?? ""}`.trim(), o.title, r.before, r.after, r.after - r.before, r.inclusive ? "税込" : "税抜"]);
  }
  return `﻿${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}
