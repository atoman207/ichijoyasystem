import type { Database, StoreId, User } from "@/lib/db/types";
import { canAccessStore, canManageCompanyCard, canViewPurchase } from "@/lib/auth/permissions";
import { arMonthly } from "@/lib/ar-monthly";
import { awaitsCompletion, batchTerms, closingDateFor, invoiceOrderIds, isRecognizedSale } from "@/lib/billing";
import { sendIndex } from "@/lib/invoice-send";
import { expectedCash } from "@/lib/cash-expected";
import { unlinkedCashReceipts } from "@/lib/cash-ar-match";
import { cashBalance, bookStartOf } from "@/lib/cashbook";
import { cashCountsOf } from "@/lib/cash-count";
import { apMonthly, monthEnd } from "@/lib/payables/ap-monthly";
import { arrivalRows } from "@/lib/payables/arrival";
import { recurringRows } from "@/lib/payables/recurring";
import { salesSummary } from "@/lib/sales-summary";
import { payDateOf } from "@/lib/suppliers";
import { cardLines } from "@/lib/company-card/card";

/**
 * 月末の確認 (経理の第 1 段階 2026-12-03)
 * ------------------------------------------------------------
 * 税理士へ渡す前に確かめることを 1 つの画面に: 売上の確定もれ・請求書の発行もれ・未送付・未入金・決済会社などの入金待ち・残高の不一致・
 * 現金出納帳・仕入の請求書の未着・支払の漏れ。システムが判定できるものは 一致 / 要確認 を自動で出し、人が確かめたら「確認済み」にする
 * (settings の id = month_close:<YYYY-MM>)
 */

export const MONTH_CLOSE_PREFIX = "month_close:";

export interface CloseMark {
  by: string;
  at: string;
  note?: string;
}
export function closeMarks(settings: Database["settings"] | undefined, month: string): Record<string, CloseMark> {
  const v = (settings ?? []).find((s) => s.id === `${MONTH_CLOSE_PREFIX}${month}`)?.value as { checks?: Record<string, CloseMark> } | undefined;
  return v?.checks && typeof v.checks === "object" ? v.checks : {};
}

export type CloseGroup = "sales" | "receivable" | "cash" | "payable";
export const CLOSE_GROUP_LABEL: Record<CloseGroup, string> = { sales: "売上・請求", receivable: "入金・売掛金・未収入金", cash: "現金出納帳", payable: "仕入・支払" };

export interface CloseCheck {
  id: string;
  group: CloseGroup;
  label: string;
  /** ok = 問題なし / todo = 要確認 (直すか、確かめて「確認済み」に) / info = 数字の確認だけ */
  state: "ok" | "todo" | "info";
  count: number;
  amount?: number;
  detail: string;
  href: string;
  /** 内訳 (先頭だけ) */
  items: { label: string; href: string }[];
}

const MAX_ITEMS = 8;

export function monthClose(db: Database, user: User, month: string, today: string, storeId?: StoreId): CloseCheck[] {
  const inScope = (id: StoreId) => canAccessStore(user, id) && (!storeId || id === storeId);
  const to = monthEnd(month);
  // 月の途中で開いたときは、日が過ぎたもの・期限を過ぎたものを今日の時点で数える (これからの予定・期限前の請求書を「もれ」にしない)
  const passed = today < to ? today : to;
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const name = (id: string) => customers.get(id)?.name ?? "";
  const orderMap = new Map(db.orders.map((o) => [o.id, o]));
  const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
  const out: CloseCheck[] = [];
  const q = storeId ? `&store=${storeId}` : "";
  const push = (c: Omit<CloseCheck, "state" | "items"> & { state?: CloseCheck["state"]; items?: CloseCheck["items"] }) => out.push({ ...c, state: c.state ?? (c.count ? "todo" : "ok"), items: (c.items ?? []).slice(0, MAX_ITEMS) });

  // 売上・請求
  const unconfirmed = db.orders.filter((o) => o.source !== "import" && ["confirmed", "scheduled", "in_progress"].includes(o.status) && Boolean(o.scheduledEnd) && (passed < to ? o.scheduledEnd! < passed : o.scheduledEnd! <= to) && inScope(o.storeId));
  push({ id: "unconfirmed", group: "sales", label: "売上の確定もれ (引取・納品・施工の日が過ぎて、施工完了の登録がない案件)", count: unconfirmed.length, amount: unconfirmed.reduce((a, o) => a + o.total, 0), detail: unconfirmed.length ? "施工が終わっていれば売上を確定してください。終わっていなければ日程を直してください" : "ありません", href: "/orders?status=in_progress", items: unconfirmed.map((o) => ({ label: `${o.number} ${name(o.customerId)} ${o.title} (${o.scheduledEnd!.slice(5).replace("-", "/")}) ${yen(o.total)}`, href: `/orders/${o.id}/sales` })) });
  const covered = new Set<string>();
  for (const i of db.invoices) if (i.status !== "void") for (const id of invoiceOrderIds(i)) covered.add(id);
  const uninvoiced = db.orders.filter((o) => {
    if (o.status !== "completed" || !isRecognizedSale(o) || o.salesDate! > to || !inScope(o.storeId) || covered.has(o.id)) return false;
    const t = batchTerms(customers.get(o.customerId));
    return !t || closingDateFor(o.salesDate!, t) <= to;
  });
  push({ id: "uninvoiced", group: "sales", label: "請求書の発行もれ (施工完了・締め日を過ぎて請求書がない案件)", count: uninvoiced.length, amount: uninvoiced.reduce((a, o) => a + o.total, 0), detail: uninvoiced.length ? "「今日の請求・送付」から発行してください" : "ありません", href: `/invoices/today${storeId ? `?store=${storeId}` : ""}`, items: uninvoiced.map((o) => ({ label: `${o.number} ${name(o.customerId)} ${yen(o.total)}`, href: `/orders/${o.id}` })) });
  const stateOf = sendIndex(db);
  const unsent = db.invoices.filter((i) => i.issueDate <= to && inScope(i.storeId) && i.total > i.paidAmount && stateOf(i) === "unsent" && !awaitsCompletion(i, (id) => orderMap.get(id)));
  push({ id: "unsent", group: "sales", label: "未送付の請求書", count: unsent.length, amount: unsent.reduce((a, i) => a + i.total, 0), detail: unsent.length ? "送ったら「送付済み」にしてください" : "ありません", href: `/invoices/today${storeId ? `?store=${storeId}` : ""}#unsent`, items: unsent.map((i) => ({ label: `${i.number} ${name(i.customerId)} ${yen(i.total)}`, href: `/invoices/${i.id}` })) });

  // 売掛・入金
  const m = arMonthly(db, month, inScope);
  push({ id: "ar_diff", group: "receivable", label: "売掛金・未収入金の残高の一致 (計算した残高 = 一覧の残高)", count: m.diff === 0 ? m.mismatches.length : Math.max(1, m.mismatches.length), amount: Math.abs(m.diff), detail: m.diff === 0 && !m.mismatches.length ? `一致 (${yen(m.closing.total)})` : `不一致 ${yen(m.diff)}。「一致しないお客様」を確かめてください`, href: `/finance?tab=monthly&month=${month}${q}`, items: m.mismatches.map((x) => ({ label: `${x.name} 差 ${yen(x.diff)}`, href: `/customers/${x.customerId}#billing` })) });
  // 集計表には移行した受注 (売掛はコンパスで管理) の売上も入るので、売掛一覧と同じ範囲の arGross で比べる
  // (移行した受注のない月は arGross = 集計表の税込合計。sales-summary.ts)
  const s = salesSummary(db, month, inScope);
  const migratedNote = s.migrated.gross || s.migratedInvoiceGross ? `。集計表はこのほかに移行した売上 ${yen(s.migrated.gross)} (${s.migrated.orders} 件・売掛はコンパスで管理) を含みます${s.migratedInvoiceGross ? ` (移行した受注の請求書 ${yen(s.migratedInvoiceGross)} は受注で数えます)` : ""}` : "";
  push({ id: "sales_match", group: "receivable", label: "月別売上集計表と売掛一覧の当月売上の一致", count: s.arGross === m.sales ? 0 : 1, amount: s.total.gross, detail: (s.arGross === m.sales ? `一致 (税込 ${yen(m.sales)})` : `集計表 (移行した売上を除く) ${yen(s.arGross)} / 売掛一覧 ${yen(m.sales)}`) + migratedNote, href: `/finance/month?month=${month}&view=sales${q}` });
  const paidUntil = new Map<string, number>();
  for (const p of db.payments) if (p.date <= to) paidUntil.set(p.invoiceId, (paidUntil.get(p.invoiceId) ?? 0) + p.amount);
  const overdue = db.invoices.filter((i) => i.status !== "void" && i.status !== "draft" && inScope(i.storeId) && (passed < to ? i.dueDate < passed : i.dueDate <= to) && i.total - (paidUntil.get(i.id) ?? 0) > 0 && !awaitsCompletion(i, (id) => orderMap.get(id)));
  push({ id: "unpaid", group: "receivable", label: passed < to ? "支払期限を過ぎた未入金 (今日の時点)" : "支払期限を過ぎた未入金 (月末の時点)", count: overdue.length, amount: overdue.reduce((a, i) => a + i.total - (paidUntil.get(i.id) ?? 0), 0), detail: overdue.length ? "入金の登録もれ・督促を確かめてください" : "ありません", href: "/invoices?status=overdue", items: overdue.map((i) => ({ label: `${i.number} ${name(i.customerId)} ${yen(i.total - (paidUntil.get(i.id) ?? 0))} (期限 ${i.dueDate.slice(5).replace("-", "/")})`, href: `/invoices/${i.id}` })) });
  // 決済会社などの入金待ち: 受け取りから 45 日を過ぎたものは要確認
  const oldest = new Date(Date.parse(`${to}T00:00:00Z`) - 45 * 86_400_000).toISOString().slice(0, 10);
  const late = m.uncollected.closingItems.filter((x) => x.payment.date < oldest);
  push({ id: "uncollected", group: "receivable", label: "決済会社・商品券などの入金待ち (未収入金)", state: late.length ? "todo" : "info", count: m.uncollected.closingItems.length, amount: m.closing.uncollected, detail: late.length ? `受け取りから 45 日を過ぎたもの ${late.length} 件。入金の確認 (消込) のもれを確かめてください` : "通帳の入金と照らして、消込のもれがないか確かめてください", href: "/finance?tab=settlement", items: (late.length ? late : m.uncollected.closingItems).map((x) => ({ label: `${x.invoiceNumber} ${name(x.customerId)} ${yen(x.amount)} (${x.payment.date.slice(5).replace("-", "/")})`, href: `/invoices/${x.invoiceId}` })) });

  // 現金出納帳
  const stores = db.stores.filter((x) => inScope(x.id));
  const unlinked = stores.flatMap((x) => unlinkedCashReceipts(db, x.id).filter((c) => c.date <= to).map((c) => ({ store: x, c })));
  push({ id: "cash_unlinked", group: "cash", label: "売掛金に反映されていない現金の入金", count: unlinked.length, amount: unlinked.reduce((a, r) => a + r.c.amount, 0), detail: unlinked.length ? "現金出納帳の画面で請求書を選んで消し込んでください" : "ありません", href: "/cashbook#cash-unlinked", items: unlinked.map((r) => ({ label: `${r.store.shortName} ${r.c.number} ${r.c.counterparty ?? ""} ${yen(r.c.amount)}`, href: `/cashbook?store=${r.store.id}#cash-unlinked` })) });
  const waiting = stores.flatMap((x) => expectedCash(db, x.id).filter((e) => e.basis === "receipt" && e.date <= to).map((e) => ({ store: x, e })));
  push({ id: "cash_expected", group: "cash", label: "領収書を発行したが、現金出納帳に記帳していない現金", count: waiting.length, amount: waiting.reduce((a, r) => a + r.e.amount, 0), detail: waiting.length ? "受け取った現金を記帳してください" : "ありません", href: "/cashbook#cash-expected", items: waiting.map((r) => ({ label: `${r.store.shortName} ${r.e.number} ${name(r.e.customerId)} ${yen(r.e.amount)}`, href: `/cashbook?store=${r.store.id}#cash-expected` })) });
  const counts = cashCountsOf(db.settings);
  const checked = stores.filter((x) => bookStartOf(db.cashEntries, x.id) || db.cashEntries.some((c) => c.storeId === x.id)).map((x) => {
    const list = Object.values(counts[x.id] ?? {}).filter((c) => c.date.startsWith(month)).sort((a, b) => b.date.localeCompare(a.date));
    const last = list[0];
    return { store: x, last, diff: last ? last.total - cashBalance(db.cashEntries, x.id, last.date) : undefined };
  });
  const bad = checked.filter((r) => !r.last || r.diff !== 0);
  push({ id: "cash_count", group: "cash", label: "金種表 (数えた現金) と帳簿の残高の一致", count: bad.length, detail: bad.length ? "今月の金種表がない店舗・差のある店舗があります" : "一致しています", href: "/cashbook", items: bad.map((r) => ({ label: `${r.store.shortName}: ${r.last ? `${r.last.date.slice(5).replace("-", "/")} の差 ${yen(r.diff ?? 0)}` : "今月の金種表がありません"}`, href: `/cashbook?store=${r.store.id}&month=${month}` })) });
  const negative = stores.filter((x) => cashBalance(db.cashEntries, x.id, to) < 0);
  push({ id: "cash_negative", group: "cash", label: "現金の残高がマイナスの店舗", count: negative.length, detail: negative.length ? "記帳のもれ・日付の誤りを確かめてください" : "ありません", href: "/cashbook", items: negative.map((x) => ({ label: `${x.shortName} ${yen(cashBalance(db.cashEntries, x.id, to))}`, href: `/cashbook?store=${x.id}&month=${month}` })) });

  // 仕入・支払
  const canView = (p: Parameters<typeof canViewPurchase>[1]) => canViewPurchase(user, p) && (!storeId || p.storeId === storeId);
  if (!storeId) {
    const arrival = arrivalRows(db, month, today);
    const missing = arrival.filter((r) => r.state === "missing" || (r.state === "waiting" && passed >= to) || r.state === "arrived");
    push({ id: "bills", group: "payable", label: "毎月届く請求書の未着・到着前", count: missing.length, detail: arrival.length ? (missing.length ? "登録するか、「取引なし」「確認済み」にしてください" : `${arrival.length} 社すべて確認できています`) : "毎月届く仕入先が未登録です (仕入先の「いつもの請求の時期」)", href: `/payables?tab=arrival&month=${month}`, items: missing.map((r) => ({ label: `${r.supplier.name} (${r.state === "missing" ? "未着" : r.state === "arrived" ? "届いた・未登録" : "到着前"})`, href: r.state === "arrived" ? r.arrived![0].href : `/suppliers/${r.supplier.id}` })) });
  }
  const pending = db.purchases.filter((p) => canView(p) && p.invoiceDate <= to && ["received", "disputed"].includes(p.status));
  push({ id: "purchase_pending", group: "payable", label: "支払依頼をしていない仕入請求書", count: pending.length, amount: pending.reduce((a, p) => a + p.amount, 0), detail: pending.length ? "内容を確かめて支払依頼をしてください" : "ありません", href: "/purchases?view=list&status=received", items: pending.map((p) => ({ label: `${p.number} ${db.suppliers.find((x) => x.id === p.supplierId)?.name ?? ""} ${yen(p.amount)}`, href: `/purchases/${p.id}` })) });
  const lateP = db.purchases.filter((p) => canView(p) && p.invoiceDate <= to && p.status !== "rejected" && (passed < to ? payDateOf(p) < passed : payDateOf(p) <= to) && !(p.status === "paid" && p.paidAt && p.paidAt <= to));
  push({ id: "purchase_late", group: "payable", label: `支払予定日を過ぎて、支払済みになっていない請求書 (${passed < to ? "今日" : "月末"}の時点)`, count: lateP.length, amount: lateP.reduce((a, p) => a + p.amount, 0), detail: lateP.length ? "支払ったものは支払完了に、まだのものは支払予定日を直してください" : "ありません", href: "/payables?state=late", items: lateP.map((p) => ({ label: `${p.number} ${db.suppliers.find((x) => x.id === p.supplierId)?.name ?? ""} ${yen(p.amount)} (予定 ${payDateOf(p).slice(5).replace("-", "/")})`, href: `/purchases/${p.id}` })) });
  const rec = recurringRows(db, month, month, inScope).filter((r) => r.status === "planned" && !r.purchase && (passed < to ? r.date < passed : r.date <= to));
  push({ id: "recurring", group: "payable", label: "定期の支払 (口座振替など) の記録もれ", count: rec.length, amount: rec.reduce((a, r) => a + r.amount, 0), detail: rec.length ? "引き落とされた日と金額を記録してください" : "ありません", href: `/payables?tab=recurring&month=${month}`, items: rec.map((r) => ({ label: `${r.item.name} ${r.date.slice(5).replace("-", "/")} ${r.amount ? yen(r.amount) : "(金額は毎回)"}`, href: `/payables?tab=recurring&month=${month}` })) });
  const ap = apMonthly(db, month, { scope: "payable", storeId, canView: (p) => canViewPurchase(user, p) });
  push({ id: "ap_check", group: "payable", label: "買掛一覧の月末残と未払いの一覧の一致", count: ap.check.diff === 0 ? 0 : 1, amount: ap.check.closing, detail: ap.check.diff === 0 ? `一致 (${yen(ap.check.closing)})` : `差 ${yen(ap.check.diff)}`, href: `/payables?tab=ap&month=${month}${q}` });
  push({ id: "ap_unset", group: "payable", label: "支払方法が未設定の仕入先 (未払いの請求書あり)", count: ap.unset, detail: ap.unset ? "仕入先の「いつもの支払方法」を設定してください (買掛一覧の総合振込の分に入りません)" : "ありません", href: "/finance?tab=ap&method=unset" });
  // 会社のカードの利用明細 (取り込んだ月までの振り分け待ち。店舗が決まる前の行なので、全店舗を見るときだけ)
  if (!storeId && canManageCompanyCard(user)) {
    const openCard = cardLines(db).filter((l) => l.status === "open" && l.date <= to);
    push({ id: "card_open", group: "payable", label: "会社のカードの利用明細の振り分け待ち", count: openCard.length, amount: openCard.reduce((a, l) => a + l.amount, 0), detail: openCard.length ? "店舗・勘定科目を選んで経費として登録するか、対象外にしてください" : "ありません (利用明細を取り込んだ分)", href: "/expenses/card", items: openCard.map((l) => ({ label: `${l.date.slice(5).replace("-", "/")} ${l.merchant} ${yen(l.amount)}`, href: `/expenses/card?month=${l.date.slice(0, 7)}` })) });
  }
  return out;
}
