import type { Database, StoreId } from "@/lib/db/types";
import { receivablesAsOf } from "@/lib/ar-ap";
import { awaitsCompletion, invoiceOrderIds, isRecognizedSale } from "@/lib/billing";
import { cashlessMatch } from "@/lib/cashless/match";
import { uncollectedAsOf } from "@/lib/settlements";
import { uncollectedAmount } from "@/lib/payment-status";
import { UNMATCHED, compassCustomerResolver, type CompassMatchBy } from "@/lib/ar-opening-match";
import type { ArOpening, ArOpeningRow, CompassArRow } from "@/lib/ar-opening";

/**
 * コンパスの売掛一覧 (月末の当残) から、以前の売掛残高として引き継ぐ額を決める (お客様のご依頼 2026-12-05 の売掛の引継ぎ)
 * ------------------------------------------------------------
 * 新システムで登録した売上 (請求書・入金を新システムで管理) はコンパスの売掛一覧にも入っているので、そのまま引き継ぐと二重になる。
 * お客様ごとに: 引き継ぐ額 = コンパスの当残 − 新システムが月末に持っている残高 (売掛金 + 未収入金 = コンパスと同じ銀行の入金日の数え方)。
 * これで 新システムの残高 + 引き継いだ残高 = コンパスの当残 (お客様ごと) になる。新システムの残高のほうが多いお客様 (コンパスでは入金済み)・
 * 新システムだけに残高のあるお客様は、入金の記録の違いとして「確かめること」に出し、引き継ぐ額をマイナスにしない。
 * 引き継ぐ額のうち、12/1 より前のカード・PayPay の決済 (以前の売上 = cashless の legacy) でまだ銀行に入金されていない分は未収入金の行に分ける。
 * 決済のお客様は 売上計上日・金額の同じ移行した受注のお客様 → (決まらなければ) 残高が決済の額と同じ行が 1 つだけのとき (金額から推定)。
 * 何も書かない (計画だけ)。書くのは ar-opening-import.ts
 */

export type PlanDb = Pick<Database, "customers" | "orders" | "invoices" | "payments" | "quotes" | "schedule" | "settings"> & Partial<Pick<Database, "auditLogs">>;

export interface PlanTxn {
  id: string;
  date: string;
  amount: number;
  storeId?: StoreId;
}

export interface PlanWaiting {
  kind: "card" | "paypay";
  amount: number;
  storeId?: StoreId;
  txns: PlanTxn[];
  /** order = 移行した受注のお客様 / amount = 残高と決済の額が同じ (推定) */
  by: "order" | "amount";
}

export interface PlanRow {
  /** 取り込み直すときに同じ行を見分ける (得意先コード、なければ名前) */
  key: string;
  compass: CompassArRow;
  customerId?: string;
  customerName?: string;
  matchedBy?: CompassMatchBy;
  storeId?: StoreId;
  /** 新システムの売上 (月末まで・月内) */
  systemSales: number;
  systemMonthSales: number;
  /** 月末の新システムの売掛金 (決済の日の数え方)・未収入金・その月の入金でコンパスが処理していないとみなした分 (この行に使った分) */
  systemOpen: number;
  systemWaiting: number;
  systemUnprocessed: number;
  /** 当残のうち新システムで管理している額 (差し引く額) */
  systemShare: number;
  /** 引き継ぐ額 (当残 − systemShare) */
  opening: number;
  /** うち売掛金・未収入金 */
  receivable: number;
  waiting: PlanWaiting[];
  /** 確かめること */
  checks: string[];
}

export interface ArOpeningPlan {
  month: string;
  monthEnd: string;
  rows: PlanRow[];
  totals: { compass: number; systemShare: number; opening: number; receivable: number; waiting: number; card: number; paypay: number };
  parsedTotal: number;
  fileTotal?: number;
  linked: number;
  /** 未収入金に分けられなかった以前の売上の決済 (お客様の決まらない・コンパスの残高のない) */
  unassigned: (PlanTxn & { provider: "card" | "paypay"; reason: string })[];
  /** 新システムだけに月末の残高があるお客様 (コンパスの当残がない = コンパスでは入金済み。その月のコンパスの売上・入金があれば compass) */
  systemOnly: { customerId: string; name: string; open: number; waiting: number; compass?: { code: string; sales: number; receipts: number } }[];
  /** 取り込む前に止める理由 */
  problems: string[];
  checkCount: number;
}

export const monthEndOf = (month: string): string => {
  const [y, m] = month.split("-").map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
};

export const compassKey = (r: Pick<CompassArRow, "code" | "name">): string => r.code || r.name;

/** お客様ごとの新システムの売上 (売掛一覧・会計データと同じ数え方: 計上した受注は売上計上日、受注で計上できない請求書は発行日) */
export function systemSalesByCustomer(db: Pick<Database, "orders" | "invoices">, monthStart: string, monthEnd: string): Map<string, { total: number; month: number }> {
  const out = new Map<string, { total: number; month: number }>();
  const add = (cid: string, date: string, amount: number) => {
    const x = out.get(cid) ?? { total: 0, month: 0 };
    x.total += amount;
    if (date >= monthStart) x.month += amount;
    out.set(cid, x);
  };
  const recognized = new Set<string>();
  for (const o of db.orders) {
    if (!isRecognizedSale(o)) continue;
    recognized.add(o.id);
    if (o.salesDate! <= monthEnd) add(o.customerId, o.salesDate!, o.total);
  }
  const orderMap = new Map(db.orders.map((o) => [o.id, o]));
  for (const i of db.invoices) {
    if (i.status === "void" || !(i.total > 0) || i.issueDate > monthEnd || invoiceOrderIds(i).some((id) => recognized.has(id)) || awaitsCompletion(i, (id) => orderMap.get(id))) continue;
    add(i.customerId, i.issueDate, i.total);
  }
  return out;
}

/** お客様のいつもの店舗 (月末までの一番新しい受注の店舗 → お客様の店舗) */
function storeIndex(db: Pick<Database, "orders" | "customers">, monthEnd: string): (cid: string) => StoreId | undefined {
  const latest = new Map<string, { date: string; storeId: StoreId }>();
  for (const o of db.orders) {
    if (o.deleted || o.status === "cancelled") continue;
    const d = o.salesDate ?? o.createdAt?.slice(0, 10) ?? "";
    if (!d || d > monthEnd) continue;
    const cur = latest.get(o.customerId);
    if (!cur || d > cur.date) latest.set(o.customerId, { date: d, storeId: o.storeId });
  }
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  return (cid) => latest.get(cid)?.storeId ?? customers.get(cid)?.storeId;
}

/**
 * お客様ごとの新システムの数字 (コンパスと同じ銀行の入金日の数え方に直すための材料):
 * open = 月末の売掛金 (決済の日の数え方) / waiting = 月末の未収入金 (銀行への入金待ち) /
 * received = その月の入金 (現金・振込などは入金の日、カード・PayPay・商品券の換金などは銀行に入った日 = 消込の日)
 */
export interface SystemBalance {
  open: number;
  waiting: number;
  received: number;
}

export function systemBankBalances(db: Pick<Database, "orders" | "invoices" | "payments" | "customers">, month: string): Map<string, SystemBalance> {
  const monthEnd = monthEndOf(month);
  const monthStart = `${month}-01`;
  const inMonth = (d: string | undefined) => Boolean(d && d >= monthStart && d <= monthEnd);
  const out = new Map<string, SystemBalance>();
  const get = (cid: string) => out.get(cid) ?? (out.set(cid, { open: 0, waiting: 0, received: 0 }), out.get(cid)!);
  for (const c of receivablesAsOf(db, monthEnd).customers) get(c.customerId).open += c.balance;
  for (const x of uncollectedAsOf(db, monthEnd).items) get(x.customerId).waiting += x.amount;
  const inv = new Map(db.invoices.map((i) => [i.id, i]));
  for (const p of db.payments) {
    const i = inv.get(p.invoiceId);
    if (!i || i.status === "void" || p.date > monthEnd) continue;
    const deferred = uncollectedAmount(p);
    let r = 0;
    if (inMonth(p.date)) r += p.amount - deferred;
    if (deferred && inMonth(p.settledOn)) r += deferred;
    if (r) get(i.customerId).received += r;
  }
  return out;
}

/**
 * 当残のうち新システムで管理している額。売掛金 → 未収入金 → (新システムのその月の入金のうち、コンパスの当月入金で説明できない分 = unprocessed) の順に、当残まで。
 * 新システムで入金を記録した売上がコンパスで入金の処理をされずに当残に残っていると、引き継ぐと二重になるため。left は使った分を減らす
 */
function takeShare(left: Map<string, { open: number; waiting: number; unprocessed: number }>, cid: string, balance: number): { open: number; waiting: number; unprocessed: number; share: number; bank: number } {
  const b = left.get(cid) ?? { open: 0, waiting: 0, unprocessed: 0 };
  const bank = Math.max(0, b.open) + Math.max(0, b.waiting);
  let rest = Math.max(0, balance);
  const open = Math.min(Math.max(0, b.open), rest);
  rest -= open;
  const waiting = Math.min(Math.max(0, b.waiting), rest);
  rest -= waiting;
  const unprocessed = Math.min(Math.max(0, b.unprocessed), rest);
  left.set(cid, { open: b.open - open, waiting: b.waiting - waiting, unprocessed: b.unprocessed - unprocessed });
  return { open, waiting, unprocessed, share: open + waiting + unprocessed, bank };
}

/** お客様ごとの残り (コンパスの当月入金を引いた、コンパスで処理していないとみなす入金) */
function leftBalances(sys: Map<string, SystemBalance>, compassReceipts: Map<string, number>): Map<string, { open: number; waiting: number; unprocessed: number }> {
  const out = new Map<string, { open: number; waiting: number; unprocessed: number }>();
  for (const [cid, b] of sys) out.set(cid, { open: b.open, waiting: b.waiting, unprocessed: Math.max(0, b.received - (compassReceipts.get(cid) ?? 0)) });
  return out;
}

export function planArOpening(db: PlanDb, parsed: { month?: string; rows: CompassArRow[]; total: number; fileTotal?: number; settled?: CompassArRow[] }, month: string, prev?: ArOpening): ArOpeningPlan {
  const monthEnd = monthEndOf(month);
  const monthStart = `${month}-01`;
  const resolve = compassCustomerResolver(db);
  const sales = systemSalesByCustomer(db, monthStart, monthEnd);
  const storeOf = storeIndex(db, monthEnd);
  const sys = systemBankBalances(db, month);
  const resolved = parsed.rows.map((r) => resolve(r));
  const compassReceipts = new Map<string, number>();
  resolved.forEach((m, i) => {
    if (m !== UNMATCHED) compassReceipts.set(m.customer.id, (compassReceipts.get(m.customer.id) ?? 0) + (parsed.rows[i].receipts ?? 0));
  });
  // お客様ごとに、まだ行に割り当てていない新システムの残高 (同じお客様の行が 2 つあれば前の行から使う)
  const left = leftBalances(sys, compassReceipts);
  const problems: string[] = [];
  if (parsed.month && parsed.month !== month) problems.push(`CSV の対象年月 (${parsed.month}) と選んだ月 (${month}) が違います。`);
  if (prev && prev.month !== month && prev.rows.some((r) => r.receipts.some((x) => !x.settleId))) problems.push(`${prev.month} 末の残高に回収の記録があります。別の月の残高に置き換えると記録の時点が合わなくなるため、取り込めません。`);

  const rows: PlanRow[] = [];
  const byCustomer = new Map<string, PlanRow[]>();
  let linked = 0;
  for (const [i, r] of parsed.rows.entries()) {
    const m = resolved[i];
    const checks: string[] = [];
    const row: PlanRow = { key: compassKey(r), compass: r, systemSales: 0, systemMonthSales: 0, systemOpen: 0, systemWaiting: 0, systemUnprocessed: 0, systemShare: 0, opening: r.amount, receivable: r.amount, waiting: [], checks };
    if (m === UNMATCHED) {
      checks.push("新システムのお客様が見つかりません。売掛一覧ではコンパスの名前で出します。");
    } else {
      linked += 1;
      const cid = m.customer.id;
      row.customerId = cid;
      row.customerName = m.customer.name;
      row.matchedBy = m.by;
      row.storeId = storeOf(cid);
      const s = sales.get(cid);
      row.systemSales = s?.total ?? 0;
      row.systemMonthSales = s?.month ?? 0;
      const t = takeShare(left, cid, r.amount);
      row.systemOpen = t.open;
      row.systemWaiting = t.waiting;
      row.systemUnprocessed = t.unprocessed;
      row.systemShare = t.share;
      if (t.bank > Math.max(0, r.amount)) checks.push(r.amount > 0 ? `新システムでは月末に ${t.bank.toLocaleString("ja-JP")} 円が未入金ですが、コンパスの当残は ${r.amount.toLocaleString("ja-JP")} 円です。新システムに入金の記録漏れがないか確かめてください。` : `コンパスの当残がマイナスですが、新システムでは月末に ${t.bank.toLocaleString("ja-JP")} 円が未入金です。入金の記録を確かめてください。`);
      if (t.unprocessed > 0) {
        const mm = month.slice(5).replace(/^0/, "");
        checks.push(`新システムでは ${mm} 月に ${(sys.get(cid)?.received ?? 0).toLocaleString("ja-JP")} 円の入金 (カード・PayPay などは銀行に入った日) を記録していますが、コンパスの当月入金は ${(compassReceipts.get(cid) ?? 0).toLocaleString("ja-JP")} 円です。差の ${t.unprocessed.toLocaleString("ja-JP")} 円は、コンパスで入金の処理がされずに当残に残っているとみなして差し引きました。`);
      }
      row.opening = r.amount - row.systemShare;
      row.receivable = row.opening;
      if (row.systemSales > 0 && row.opening !== 0) checks.push(`新システムの売上 (${row.systemSales.toLocaleString("ja-JP")} 円) とコンパスの残高の両方があります。引き継ぐ額がコンパスだけの売上の残りで合っているか (新システムで入金済みの売上がコンパスに残っていないか) 確かめてください。`);
      byCustomer.set(cid, [...(byCustomer.get(cid) ?? []), row]);
    }
    if (r.amount < 0) checks.push("マイナスの残高 (前受・過入金) です。");
    rows.push(row);
  }
  for (const [, list] of byCustomer) if (list.length > 1) for (const x of list) x.checks.push(`同じお客様の行がほかにもあります (${list.filter((y) => y !== x).map((y) => y.compass.code || y.compass.name).join("・")})。`);

  // 以前の売上 (12/1 より前のカード・PayPay の決済)。コンパスの残高に入っている分を未収入金の行に分ける。
  // 月末までに銀行に入った (このシステムで消し込んだ・入金の明細の入金日が月末まで) 決済も、コンパスが入金を処理していなければ残高に入っているので行に分け、消込の日の回収で 0 になる (arOpeningOf)。
  // ただし残高は、月末にまだ入金されていない決済から先に分ける (前の月の決済が月内に入金されたあと、同じお客様の新しい決済の残高を取らないように)。
  // 月末までに銀行に入った決済で、どの行にも分けられないものは入金済み (確かめることに出さない = openingChecks と同じ)
  const unassigned: ArOpeningPlan["unassigned"] = [];
  const paidIn = (v: { txn: { payoutDate?: string }; legacySettle?: { date: string } }): boolean => {
    const d = v.legacySettle?.date ?? v.txn.payoutDate;
    return !!d && d <= monthEnd;
  };
  const views = cashlessMatch(db)
    .views.filter((v) => v.state === "legacy" && v.txn.kind === "sale" && v.effective > 0 && v.txn.date <= monthEnd)
    .sort((a, b) => Number(paidIn(a)) - Number(paidIn(b)) || a.txn.date.localeCompare(b.txn.date) || a.txn.id.localeCompare(b.txn.id));
  const settledIds = new Set(views.filter(paidIn).map((v) => v.txn.id));
  const takeWaiting = (row: PlanRow, t: PlanTxn, provider: "card" | "paypay", by: PlanWaiting["by"]) => {
    const amount = Math.min(t.amount, row.receivable);
    const w = row.waiting.find((x) => x.kind === provider && x.by === by && x.storeId === (t.storeId ?? row.storeId)) ?? (row.waiting[row.waiting.push({ kind: provider, amount: 0, storeId: t.storeId ?? row.storeId, txns: [], by }) - 1] as PlanWaiting);
    w.amount += amount;
    w.txns.push({ ...t, amount });
    row.receivable -= amount;
    if (amount < t.amount) row.checks.push(`${t.date} の${provider === "paypay" ? "PayPay" : "カード"}の決済 ${t.amount.toLocaleString("ja-JP")} 円のうち、コンパスの残高に残っている ${amount.toLocaleString("ja-JP")} 円を未収入金にしました。`);
    if (by === "amount") row.checks.push(`${t.date} の${provider === "paypay" ? "PayPay" : "カード"}の決済 ${t.amount.toLocaleString("ja-JP")} 円は、残高と金額が同じことから、このお客様の入金待ちと推定しました。`);
  };
  const later: { t: PlanTxn; provider: "card" | "paypay" }[] = [];
  for (const v of views) {
    const provider = v.txn.provider === "paypay" ? "paypay" : "card";
    const t: PlanTxn = { id: v.txn.id, date: v.txn.date, amount: v.effective, ...(v.storeId ? { storeId: v.storeId } : {}) };
    const cids = [...new Set((v.legacyOrders ?? []).map((o) => o.customerId))];
    if (cids.length === 1) {
      const target = (byCustomer.get(cids[0]) ?? []).find((x) => x.receivable > 0);
      if (target) takeWaiting(target, t, provider, "order");
      else if (!settledIds.has(t.id)) unassigned.push({ ...t, provider, reason: byCustomer.has(cids[0]) ? "お客様のコンパスの残高は、ほかの決済でうまっています (入金済みとみなします)。" : "お客様のコンパスの残高がありません (月末までに入金済みとみなします)。" });
      continue;
    }
    later.push({ t, provider });
  }
  // 受注から決まらない決済は、残高が決済の額と同じ行が 1 つだけのとき (店舗が分かれば同じ店舗の行を先に)
  for (const { t, provider } of later) {
    const same = rows.filter((x) => x.receivable === t.amount && x.receivable > 0);
    const pick = same.length === 1 ? same : same.filter((x) => t.storeId && x.storeId === t.storeId);
    if (pick.length === 1) takeWaiting(pick[0], t, provider, "amount");
    else if (!settledIds.has(t.id)) unassigned.push({ ...t, provider, reason: same.length ? `残高が同じ額のお客様が ${same.length} 人います。どのお客様の決済か選んでください。` : "お客様を決められません (売上日・金額の同じ移行した受注も、同じ額の残高もありません)。" });
  }

  const systemOnly: ArOpeningPlan["systemOnly"] = [];
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const settledOf = new Map<string, CompassArRow>();
  for (const r of parsed.settled ?? []) {
    const m = resolve(r);
    if (m !== UNMATCHED && !settledOf.has(m.customer.id)) settledOf.set(m.customer.id, r);
  }
  for (const [cid, b] of left) {
    if (byCustomer.has(cid)) continue;
    const o = b.open;
    const w = b.waiting;
    const c = settledOf.get(cid);
    if (o || w) systemOnly.push({ customerId: cid, name: customers.get(cid)?.name ?? "(顧客不明)", open: o, waiting: w, ...(c ? { compass: { code: c.code, sales: c.sales ?? 0, receipts: c.receipts ?? 0 } } : {}) });
  }
  systemOnly.sort((a, b) => b.open + b.waiting - (a.open + a.waiting));

  const totals = { compass: 0, systemShare: 0, opening: 0, receivable: 0, waiting: 0, card: 0, paypay: 0 };
  for (const r of rows) {
    totals.compass += r.compass.amount;
    totals.systemShare += r.systemShare;
    totals.opening += r.opening;
    totals.receivable += r.receivable;
    for (const w of r.waiting) {
      totals.waiting += w.amount;
      totals[w.kind] += w.amount;
    }
  }
  if (parsed.fileTotal !== undefined && parsed.fileTotal !== parsed.total) problems.push(`CSV の合計の行 (${parsed.fileTotal.toLocaleString("ja-JP")} 円) と、行の合計 (${parsed.total.toLocaleString("ja-JP")} 円) が合いません。CSV を確かめてください。`);
  return { month, monthEnd, rows, totals, parsedTotal: parsed.total, ...(parsed.fileTotal !== undefined ? { fileTotal: parsed.fileTotal } : {}), linked, unassigned, systemOnly, problems, checkCount: rows.reduce((a, r) => a + r.checks.length, 0) + unassigned.length + systemOnly.length };
}

/**
 * 計画 → 保存する行。取り込み直しても 行の ID・回収の記録・人が選んだ店舗・お客様・入金待ちの種類 (取引から分けていない行) を残す。
 * 新しいファイルにない得意先でも、回収の記録のある行は残す (記録を消さない)
 */
export function rowsFromPlan(plan: ArOpeningPlan, prev: ArOpening | undefined, newId: () => string): ArOpeningRow[] {
  const prevRows = (prev?.rows ?? []).map((r) => ({ ...r, receipts: r.receipts.filter((x) => !x.settleId) }));
  const used = new Set<string>();
  const findPrev = (key: string, waiting: string | undefined, fromTxns: boolean) => {
    const hit = prevRows.find((r) => !used.has(r.id) && (r.code || r.name) === key && (fromTxns ? r.waiting === waiting && Boolean(r.txns?.length) : !r.txns?.length));
    if (hit) used.add(hit.id);
    return hit;
  };
  const out: ArOpeningRow[] = [];
  for (const p of plan.rows) {
    const c = p.compass;
    const base = { code: c.code, name: c.name, ...(c.kana ? { kana: c.kana } : {}), ...(c.segment ? { segment: c.segment } : {}) };
    const old = findPrev(p.key, undefined, false);
    out.push({
      id: old?.id ?? newId(),
      ...base,
      ...((old?.customerId ?? p.customerId) ? { customerId: old?.customerId ?? p.customerId } : {}),
      ...((old?.storeId ?? p.storeId) ? { storeId: old?.storeId ?? p.storeId } : {}),
      amount: p.receivable,
      ...(old?.waiting ? { waiting: old.waiting } : {}),
      receipts: old?.receipts ?? [],
      compass: { prev: c.prev ?? 0, receipts: c.receipts ?? 0, sales: c.sales ?? 0, balance: c.amount },
      systemShare: p.systemShare,
      systemSales: p.systemSales,
      ...(c.note ? { note: c.note } : {}),
    });
    for (const w of p.waiting) {
      const ow = findPrev(p.key, w.kind, true);
      out.push({
        id: ow?.id ?? newId(),
        ...base,
        ...((old?.customerId ?? p.customerId) ? { customerId: old?.customerId ?? p.customerId } : {}),
        ...((w.storeId ?? old?.storeId ?? p.storeId) ? { storeId: w.storeId ?? old?.storeId ?? p.storeId } : {}),
        amount: w.amount,
        waiting: w.kind,
        receipts: ow?.receipts ?? [],
        txns: w.txns.map((t) => ({ id: t.id, date: t.date, amount: t.amount })),
        ...(w.by === "amount" ? { note: "金額から推定した入金待ち" } : {}),
      });
    }
  }
  for (const r of prevRows) if (!used.has(r.id) && r.receipts.length) out.push(r);
  return out;
}

/** 計画の一覧 (CSV。お客様への報告用) */
export function planCsvRows(plan: ArOpeningPlan, storeName: (id: StoreId | undefined) => string): (string | number)[][] {
  const head = ["得意先コード", "得意先名", "新システムのお客様", "店舗", "コンパスの前残", "当月入金", "当月売上", "コンパスの当残", "新システムの売上 (月末まで)", "新システムの残高 (売掛金)", "新システムの残高 (未収入金)", "新システムだけで記録した月内の入金", "引き継ぐ額", "うち売掛金", "うち未収入金 (カード)", "うち未収入金 (PayPay)", "メモ", "確かめること"];
  const out: (string | number)[][] = [head];
  for (const r of plan.rows) {
    const k = (kind: "card" | "paypay") => r.waiting.filter((w) => w.kind === kind).reduce((a, w) => a + w.amount, 0);
    out.push([r.compass.code, r.compass.name, r.customerName ?? "", storeName(r.storeId), r.compass.prev ?? "", r.compass.receipts ?? "", r.compass.sales ?? "", r.compass.amount, r.systemSales, r.systemOpen, r.systemWaiting, r.systemUnprocessed, r.opening, r.receivable, k("card"), k("paypay"), r.compass.note ?? "", r.checks.join(" / ")]);
  }
  out.push(["", "合計", "", "", "", "", "", plan.totals.compass, "", "", "", "", plan.totals.opening, plan.totals.receivable, plan.totals.card, plan.totals.paypay, "", ""]);
  if (plan.unassigned.length) {
    out.push([], ["未収入金に分けなかった以前の売上の決済"], ["日付", "種類", "店舗", "金額", "理由"]);
    for (const t of plan.unassigned) out.push([t.date, t.provider === "paypay" ? "PayPay" : "カード", storeName(t.storeId), t.amount, t.reason]);
  }
  if (plan.systemOnly.length) {
    out.push([], ["新システムでは月末に未入金で、コンパスでは残高のないお客様 (新システムに入金の記録がない)"], ["お客様", "売掛金", "未収入金", "コンパスの得意先コード", "コンパスの当月売上", "コンパスの当月入金"]);
    for (const s of plan.systemOnly) out.push([s.name, s.open, s.waiting, s.compass?.code ?? "", s.compass?.sales ?? "", s.compass?.receipts ?? ""]);
  }
  return out;
}

/**
 * 取り込んだあとの確かめ (画面で毎回計算): 取込のあとに新システムの月末までの売上・入金が変わって、差し引いた額 (systemShare) が
 * いまの計算と違う行と、未収入金に分けていない以前の売上の決済 (月末に銀行への入金待ち)
 */
export function openingChecks(db: PlanDb, o: ArOpening): {
  changed: { row: ArOpeningRow; saved: number; now: number }[];
  unassigned: (PlanTxn & { provider: "card" | "paypay" })[];
  totals: { compass: number; systemShare: number; opening: number };
} {
  const monthEnd = monthEndOf(o.month);
  const compassReceipts = new Map<string, number>();
  for (const r of o.rows) if (r.customerId && r.compass) compassReceipts.set(r.customerId, (compassReceipts.get(r.customerId) ?? 0) + r.compass.receipts);
  const left = leftBalances(systemBankBalances(db, o.month), compassReceipts);
  const changed: { row: ArOpeningRow; saved: number; now: number }[] = [];
  const totals = { compass: 0, systemShare: 0, opening: 0 };
  for (const r of o.rows) {
    totals.opening += r.amount;
    if (!r.compass) continue;
    totals.compass += r.compass.balance;
    totals.systemShare += r.systemShare ?? 0;
    if (!r.customerId) continue;
    const now = takeShare(left, r.customerId, r.compass.balance).share;
    if (now !== (r.systemShare ?? 0)) changed.push({ row: r, saved: r.systemShare ?? 0, now });
  }
  const taken = new Set(o.rows.flatMap((r) => (r.txns ?? []).map((t) => t.id)));
  const unassigned = cashlessMatch(db)
    .views.filter((v) => v.state === "legacy" && v.txn.kind === "sale" && v.effective > 0 && v.txn.date <= monthEnd && !((v.legacySettle?.date ?? v.txn.payoutDate ?? "9999") <= monthEnd) && !taken.has(v.txn.id))
    .map((v) => ({ id: v.txn.id, date: v.txn.date, amount: v.effective, provider: (v.txn.provider === "paypay" ? "paypay" : "card") as "card" | "paypay", ...(v.storeId ? { storeId: v.storeId } : {}) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return { changed, unassigned, totals };
}
