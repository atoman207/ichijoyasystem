import type { Database, MaterialKind, Order, StoreId } from "@/lib/db/types";
import { salesFacts } from "@/lib/assistant/facts";
import { exTax, type Rounding } from "./decimal";
import { ruleAt } from "./rules";
import { mainCategory, orderCategorySales } from "./categories";
import { adjustmentDate, ADJ_KIND_LABEL, orderTaxStatus, ratePct } from "./attribution";
import { autoUsage, costingReady, countedUsageIndex, STAGE_LABEL, type CostingLine, type PlannedUsage } from "./costing";
import type { OrderFact } from "@/lib/assistant/facts";
import { productionNoteIndex } from "./doko";
import { COST_TYPE_LABEL, linesExTax } from "./purchase-lines";
import { MOVE_KIND_LABEL } from "./stock";
import { COMMON_ACCOUNTS, defaultExpenseClass } from "./expense-class";
import { splitsOf } from "@/lib/payables/book";
import { isClosed } from "./close";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { mgmtPurchases } from "@/lib/payables/partial";
import { autoCostsOrder, tatamiCostDefaults, usesLegacyTatamiCost } from "./tatami-auto";

/**
 * 管理会計の元帳 (店舗別損益のすべての数字の元)
 * ------------------------------------------------------------
 * 売上・調整・材料費・外注費・経費・手入力を 1 行ずつの「元帳の行」にし、どの記録から来た数字かを持たせる (計算の根拠)。
 * 店舗別損益・品目別損益・案分の基準の粗利益は、すべてこの行を足し合わせて作る。金額は設定 pnl.basis (既定: 税抜)。
 *
 * 数え方:
 * - 外部売上: 受注 (キャンセルを除く) の売上計上日 (施工完了) で、受注の店舗 (= 売上帰属店舗) に計上。品目は categories.ts の内訳。
 *   税抜で表示するとき、免税 (輸出など)・非課税・不課税の受注 (売上の帰属の税区分) は消費税を引かない
 * - 店舗間の調整: 内部受注・本部の特殊配分・手入力 (依頼元 +・施工店舗 −。合計 0)。受注にひも付く行は受注の売上計上日
 * - 材料費: 材料の使用の行 (受注ごとに一番進んだ段階) → なければ移行データの畳原価 (Order.tatamiCost。「自動計算を始める月」(既定 2026-11)
 *   より前の移行した受注だけ) → なければ材料構成からの自動計算 (costing.ts の autoUsage。材料構成のない畳の明細は明細の銘柄 = tatami-auto.ts。
 *   移行した受注は「自動計算を始める月」から経過メモの明細で計算)。受注の売上計上日に施工店舗で計上
 *   + 仕入明細の振り分け (材料費) + 手入力の差額調整 (畳表の差額など) + 店舗間の材料移動 (原価の振替。渡した店舗 −・受け取った店舗 +)。
 *   在庫の受入・在庫の店舗間の移動は材料費にしない (使ったときに原価)
 * - 外注費: 仕入明細の振り分け (外注費)
 * - 振り分けの済んでいない仕入 (明細の振り分けの行がない) は、勘定科目で 外注費 / 材料費 / 案分経費 / 店舗独自経費 に入れ「未振り分け」として暫定にする
 * - 経費: 承認済み・精算済みの経費。経費の区分 (登録した区分 → なければ expense-class.ts の既定) が案分経費なら案分の対象 (common_pool)、それ以外は店舗独自経費
 */

export type LedgerMetric =
  | "sales"
  | "adj_internal"
  | "adj_hq"
  | "adj_manual"
  | "material"
  | "outsource"
  | "labor"
  | "own_expense"
  | "common_pool"
  | "allocated"
  | "other_mgmt"
  | "budget";

export const METRIC_LABEL: Record<LedgerMetric, string> = {
  sales: "外部売上",
  adj_internal: "内部受注の配分",
  adj_hq: "本部の特殊配分",
  adj_manual: "手入力の売上調整",
  material: "材料費",
  outsource: "外注費",
  labor: "人件費",
  own_expense: "店舗独自経費",
  common_pool: "共通経費 (案分前)",
  allocated: "共通経費の案分額",
  other_mgmt: "その他管理経費",
  budget: "予算",
};

export interface LedgerRow {
  date: string;
  month: string;
  storeId: StoreId;
  metric: LedgerMetric;
  itemCategory: string;
  amount: number;
  /** 元の記録 (種類・ID・表示・画面のリンク) */
  source: { kind: string; id: string; label: string; href?: string };
  /** 暫定の理由 (未確定の設定・要確認・未振り分けなど) */
  provisional?: string;
  /** 予算の指標 */
  budgetMetric?: string;
  /** 材料の種類 (材料の使用の行。畳表の仮原価と実仕入の差額の計算に使う) */
  materialKind?: MaterialKind;
}



const MATERIAL_ACCOUNTS = /仕入|材料|原材料|商品/;
const OUTSOURCE_ACCOUNTS = /外注/;
/** 広告宣伝費・販売促進費 (店舗を指定した分は店舗独自経費、本部 (本部按分) の分は案分経費。お客様のご要望 2026-12-17「■3」) */
const AD_ACCOUNTS_RE = /広告|宣伝|販促|販売促進/;

/** 仕入請求書の内訳 1 行の元帳の区分 (振り分けを確定していない明細) */
export function purchaseMetricOf(account: string | undefined, storeId: string): LedgerMetric {
  if (OUTSOURCE_ACCOUNTS.test(account ?? "")) return "outsource";
  if (!account || MATERIAL_ACCOUNTS.test(account)) return "material";
  if (storeId === "hq") return "common_pool";
  if (AD_ACCOUNTS_RE.test(account)) return "own_expense";
  return COMMON_ACCOUNTS.test(account) ? "common_pool" : "own_expense";
}

/** 整数の合計を割合で分ける (端数は大きい順に 1 円ずつ。合計は必ず total。マイナスの合計も同じ向きで分ける) */
function shareInt(total: number, weights: number[]): number[] {
  const w = weights.map((x) => Math.max(0, x));
  const sum = w.reduce((a, x) => a + x, 0);
  if (sum <= 0) return weights.map((_, i) => (i === 0 ? total : 0));
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const out = w.map((x) => Math.floor((abs * x) / sum));
  let rest = abs - out.reduce((a, x) => a + x, 0);
  const order = w.map((x, i) => [x, i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; rest > 0; k = (k + 1) % order.length, rest--) out[order[k][1]]++;
  return out.map((x) => x * sign);
}

export function inRange(d: string | null | undefined, from: string, to: string): d is string {
  return Boolean(d) && d! >= from && d! <= to;
}

/** 税込 → 表示の金額 (設定 pnl.basis。税抜のときは その日の税率で税抜に直す) */
export function basisAmount(db: Database, amountIncl: number, date: string): number {
  if (ruleAt(db, "pnl.basis", date).value === "tax_included") return amountIncl;
  return exTax(amountIncl, ratePct(date), ruleAt(db, "tax.exclusion_rounding", date).value as Rounding);
}

/** 税抜 → 表示の金額 */
export function basisFromExTax(db: Database, amountEx: number, date: string): number {
  if (ruleAt(db, "pnl.basis", date).value !== "tax_included") return amountEx;
  return amountEx + Math.floor((amountEx * ratePct(date)) / 100);
}

/**
 * 受注ごとに、仕入で計上した畳の材料費 (仕入明細を案件の「材料費」で振り分けたもの・案件にひも付いた振り分け前の材料の仕入)。
 * 材料が分かる振り分けは材料の種類 (kinds)、分からない畳の材料費・振り分け前の仕入は any
 */
export function purchaseMaterialCoverage(db: Database): Map<string, { kinds: Set<MaterialKind>; any: boolean }> {
  const out = new Map<string, { kinds: Set<MaterialKind>; any: boolean }>();
  const get = (id: string) => out.get(id) ?? out.set(id, { kinds: new Set(), any: false }).get(id)!;
  const materials = new Map((db.materials ?? []).map((m) => [m.id, m]));
  const confirmedLines = new Set<string>();
  for (const a of db.purchaseLineAllocs ?? []) {
    if (a.status !== "confirmed") continue;
    confirmedLines.add(`${a.purchaseId}|${a.itemId}`);
    for (const sp of a.splits) {
      if (!sp.orderId || sp.costType !== "material") continue;
      const m = sp.materialId ? materials.get(sp.materialId) : undefined;
      if (m) get(sp.orderId).kinds.add(m.kind);
      else if (sp.itemCategory === "tatami") get(sp.orderId).any = true;
    }
  }
  for (const p of mgmtPurchases(db)) {
    if (p.status === "rejected" || !p.orderId || OUTSOURCE_ACCOUNTS.test(p.account ?? "") || (p.account && !MATERIAL_ACCOUNTS.test(p.account))) continue;
    if (linesExTax(p).some((l) => !confirmedLines.has(`${p.id}|${l.itemId}`))) get(p.orderId).any = true;
  }
  return out;
}

export interface OrderAutoCost {
  storeId: StoreId;
  usages: PlannedUsage[];
  unmatched: CostingLine[];
  /** 仕入で畳の材料費を計上しているため自動計算をやめた理由 (あれば) */
  stopped?: string;
}

/**
 * 原価の行を登録していない受注 (新システムの受注と、「自動計算を始める月」からの移行した受注) の自動計算の材料原価。
 * 元帳と月次確定 (確定時に行として保存) で同じものを使う。
 * 仕入で同じ材料を計上した受注は二重に数えない (材料の種類が分かればその種類だけ、分からなければ自動計算をやめて要確認)
 */
export function orderAutoCost(db: Database, o: Order, fact: OrderFact | undefined, ctx: { notes: Map<string, string>; coverage: Map<string, { kinds: Set<MaterialKind>; any: boolean }> }): OrderAutoCost | null {
  if (!o.salesDate || !autoCostsOrder(tatamiCostDefaults(db), o) || !costingReady(db)) return null;
  const storeId = db.orderAttributions?.find((a) => a.orderId === o.id)?.workStoreId ?? o.storeId;
  const auto = autoUsage(db, o, fact, o.salesDate, ctx.notes.get(o.id) ?? "");
  if (!auto.usages.length && !auto.unmatched.length) return null;
  const cov = ctx.coverage.get(o.id);
  if (cov?.any) return { storeId, usages: [], unmatched: [], stopped: "仕入で畳の材料費を計上しているため、材料構成からの自動計算をやめました (仕入の振り分けの材料を確かめてください)" };
  return { storeId, usages: auto.usages.filter((u) => !cov?.kinds.has(u.materialKind)), unmatched: auto.unmatched };
}

/** 期間の元帳の行 (案分額 allocated は含まない。allocation.ts / pnl.ts で足す) */
export function baseLedger(db: Database, from: string, to: string): LedgerRow[] {
  const rows: LedgerRow[] = [];
  const push = (r: Omit<LedgerRow, "month">) => {
    if (r.amount) rows.push({ ...r, month: r.date.slice(0, 7) });
  };
  const { byId } = salesFacts(db);
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const usage = countedUsageIndex(db);
  const atts = new Map((db.orderAttributions ?? []).map((a) => [a.orderId, a]));
  // 消費税の扱い: 税区分の登録 (免税・非課税・不課税) → 見積・請求書の消費税が 0 円 (未登録の輸出など)
  const taxCache = new Map<string, ReturnType<typeof orderTaxStatus>>();
  const taxOf = (orderId: string | undefined) => {
    if (!orderId) return undefined;
    let t = taxCache.get(orderId);
    if (!t) {
      const o = orders.get(orderId);
      if (!o) return undefined;
      taxCache.set(orderId, (t = orderTaxStatus(db, o, atts.get(orderId))));
    }
    return t;
  };
  const noTax = (orderId: string | undefined) => Boolean(taxOf(orderId)?.noTax);
  // 税込 → 表示の金額 (消費税のかからない売上は税込 = 税抜)
  const salesBasis = (incl: number, date: string, orderId?: string) => (noTax(orderId) ? incl : basisAmount(db, incl, date));
  let notes: Map<string, string> | undefined;
  let coverage: Map<string, { kinds: Set<MaterialKind>; any: boolean }> | undefined;
  let ready: boolean | undefined;
  const tatamiDefaults = tatamiCostDefaults(db);
  const catCache = new Map<string, Record<string, number>>();
  const salesOf = (o: Order) => {
    let c = catCache.get(o.id);
    if (!c) catCache.set(o.id, (c = orderCategorySales(db, o, byId.get(o.id), o.salesDate ?? o.contractDate)));
    return c;
  };

  // 外部売上と材料費 (受注)
  for (const o of db.orders) {
    if (o.status === "cancelled" || !inRange(o.salesDate, from, to)) continue;
    const date = o.salesDate!;
    const cats = salesOf(o);
    const src = { kind: "order", id: o.id, label: `受注 ${o.number} ${o.title}`, href: `/orders/${o.id}` };
    const tax = taxOf(o.id);
    const taxNote = tax?.noTax ? (tax.source === "zero" ? "見積・請求書の消費税が 0 円のため税を引かない" : "消費税のかからない売上 (税区分の登録どおり)") : undefined;
    const taxProvisional = tax?.source === "zero" ? "税区分が未登録 (見積・請求書の消費税が 0 円。売上配分のタブで免税などを登録)" : undefined;
    for (const [cat, incl] of Object.entries(cats)) push({ date, storeId: o.storeId, metric: "sales", itemCategory: cat, amount: salesBasis(incl, date, o.id), source: taxNote ? { ...src, label: `${src.label} (${taxNote})` } : src, provisional: taxProvisional });
    const used = usage.get(o.id);
    const costHref = `/management?tab=cost&order=${o.id}`;
    if (used?.length) {
      for (const u of used) {
        const review = u.needsReview || u.amount === undefined;
        const usageSrc = { kind: "usage", id: u.id, label: `${STAGE_LABEL[u.stage]} ${o.number} ${u.productLabel ?? ""}`.trim(), href: costHref };
        if (review) {
          // 要確認の材料は金額 0 の行で残す (件数・理由を画面に出す。推測の金額は入れない)
          rows.push({ date, month: date.slice(0, 7), storeId: u.storeId, metric: "material", itemCategory: u.itemCategory, amount: 0, source: { ...usageSrc, label: `要確認: ${usageSrc.label} ${u.reviewNote ?? ""}`.trim() }, provisional: "要確認の材料 (金額なし)", materialKind: u.materialKind });
          continue;
        }
        push({
          date,
          storeId: u.storeId,
          metric: "material",
          itemCategory: u.itemCategory,
          amount: basisFromExTax(db, u.amount ?? 0, date),
          source: usageSrc,
          provisional: u.stage !== "actual" ? `${STAGE_LABEL[u.stage]} (実績ではない)` : u.spec?.inferred?.includes("既定") ? "畳床などを既定の仕様で計算" : undefined,
          materialKind: u.materialKind,
        });
      }
    } else if (usesLegacyTatamiCost(tatamiDefaults, o)) {
      push({ date, storeId: o.storeId, metric: "material", itemCategory: "tatami", amount: basisFromExTax(db, Math.round(o.tatamiCost!), date), source: { ...src, kind: "tatami_cost", label: `畳原価 (売上台帳から移行) ${o.number}` } });
    } else if (autoCostsOrder(tatamiDefaults, o) && !isClosed(db, date.slice(0, 7)) && (ready ??= costingReady(db))) {
      // 月次確定した月は自動計算しない (確定のときに行として保存した材料原価だけを数える。freeze.ts)
      // 原価の行を登録していない受注 (新システムで登録した受注): 売上明細の商品・数量と材料構成から自動で計算する (施工店舗に計上)。
      // 販売管理ソフトから移行した受注は、「自動計算を始める月」(既定 2026-11) から経過メモの明細で同じように計算する (移行した畳原価は使わない)。
      // それより前の月は売上台帳の畳原価 (あれば) のまま (今の材料構成・単価で過去の数字を書き換えない)
      notes ??= productionNoteIndex(db);
      coverage ??= purchaseMaterialCoverage(db);
      const auto = orderAutoCost(db, o, byId.get(o.id), { notes, coverage });
      if (!auto) continue;
      const workStore = auto.storeId;
      if (auto.stopped) rows.push({ date, month: date.slice(0, 7), storeId: workStore, metric: "material", itemCategory: "tatami", amount: 0, source: { kind: "usage_auto", id: `${o.id}:stopped`, label: `要確認: ${o.number} ${auto.stopped}`, href: costHref }, provisional: "要確認の材料 (金額なし)" });
      for (const u of auto.usages) {
        const autoSrc = { kind: "usage_auto", id: `${o.id}:${u.lineKey}`, label: `自動計算 ${o.number} ${u.productLabel ?? ""}`.trim(), href: costHref };
        if (u.needsReview || u.amount === undefined) {
          rows.push({ date, month: date.slice(0, 7), storeId: workStore, metric: "material", itemCategory: u.itemCategory, amount: 0, source: { ...autoSrc, label: `要確認: ${autoSrc.label} ${u.reviewNote ?? ""}`.trim() }, provisional: "要確認の材料 (金額なし)", materialKind: u.materialKind });
          continue;
        }
        push({ date, storeId: workStore, metric: "material", itemCategory: u.itemCategory, amount: basisFromExTax(db, u.amount, date), source: autoSrc, provisional: u.assumed ? "畳床などを既定の仕様で計算" : undefined, materialKind: u.materialKind });
      }
      for (const l of auto.unmatched) {
        rows.push({ date, month: date.slice(0, 7), storeId: workStore, metric: "material", itemCategory: l.itemCategory, amount: 0, source: { kind: "usage_auto", id: `${o.id}:${l.key}`, label: `要確認: 材料の分からない畳の明細 ${o.number} ${l.label} ×${l.qty}`, href: costHref }, provisional: "要確認の材料 (金額なし)" });
      }
    }
  }

  // 店舗間の売上調整
  for (const a of db.salesAdjustments ?? []) {
    const date = adjustmentDate(db, a, orders);
    if (!inRange(date, from, to)) continue;
    const o = a.orderId ? orders.get(a.orderId) : undefined;
    const cat = o ? mainCategory(salesOf(o), "other") : "other";
    const amt = a.base === "tax_included" ? salesBasis(a.amount, date, a.orderId) : basisFromExTax(db, a.amount, date);
    const metric: LedgerMetric = a.kind === "internal_order" ? "adj_internal" : a.kind === "hq_special" ? "adj_hq" : "adj_manual";
    const label = `${ADJ_KIND_LABEL[a.kind]} ${a.number}${a.reversalOf ? " (取消し)" : ""}${o ? ` ${o.number}` : ""}`;
    const provisional = a.provisional ? "暫定の設定で計算" : a.kind === "hq_special" && (a.treatment ?? "unset") === "unset" ? "会計上の扱いが未確定" : undefined;
    const src = { kind: "adjustment", id: a.id, label, href: `/management?tab=sales&adj=${a.id}` };
    if (a.kind === "hq_special" && a.treatment === "cost_only") continue; // 原価のみ計上: 売上は動かさない (原価は仕入の振り分け・材料の使用で施工店舗に)
    push({ date, storeId: a.fromStoreId, metric, itemCategory: cat, amount: amt, source: src, provisional });
    push({ date, storeId: a.toStoreId, metric, itemCategory: cat, amount: -amt, source: src, provisional });
  }

  // 仕入: 明細の振り分け (確定・未確定) と、振り分けのない仕入
  const allocsByPurchase = new Map<string, NonNullable<Database["purchaseLineAllocs"]>>();
  for (const a of db.purchaseLineAllocs ?? []) (allocsByPurchase.get(a.purchaseId) ?? allocsByPurchase.set(a.purchaseId, []).get(a.purchaseId)!).push(a);
  // 一部支払で分けた請求書は、元の請求書 1 枚を分ける前の金額で数える (明細は元の請求書だけが持つ)
  for (const p of mgmtPurchases(db)) {
    if (p.status === "rejected" || isOpeningPurchase(p) || !inRange(p.invoiceDate, from, to)) continue;
    const date = p.invoiceDate;
    const allocs = allocsByPurchase.get(p.id) ?? [];
    const href = `/management?tab=purchases&purchase=${p.id}`;
    const ex = linesExTax(p);
    const confirmed = new Set(allocs.filter((a) => a.status === "confirmed").map((a) => a.itemId));
    for (const a of allocs.filter((x) => x.status === "confirmed")) {
      for (const s of a.splits) {
        const metric: LedgerMetric | null = s.costType === "material" ? "material" : s.costType === "outsource" ? "outsource" : s.costType === "store_expense" ? "own_expense" : s.costType === "common_expense" ? "common_pool" : s.costType === "other" ? "other_mgmt" : null;
        if (!metric) continue; // 在庫の受入は原価にしない
        push({ date, storeId: s.storeId, metric, itemCategory: s.itemCategory, amount: basisFromExTax(db, s.amount, date), source: { kind: "purchase_line", id: a.id, label: `仕入 ${p.number} ${a.lineNo} 行目 ${a.ocr.name} (${COST_TYPE_LABEL[s.costType]})`, href } });
      }
    }
    // 確定していない明細 (振り分け待ち) は、仕入請求書の店舗 × 科目の内訳 (なければ店舗・勘定科目) で仮に入れる (お客様のご要望 2026-12-17「■2」: 税理士の買掛一覧と同じ内訳)
    const open = ex.filter((line) => !confirmed.has(line.itemId));
    if (open.length) {
      const order = p.orderId ? orders.get(p.orderId) : undefined;
      const cat = order ? mainCategory(salesOf(order), "other") : "other";
      const exTotal = open.reduce((a, l) => a + l.exTax, 0);
      const parts = splitsOf(p);
      const shares = parts.length > 1 ? shareInt(exTotal, parts.map((x) => x.amount)) : [exTotal];
      parts.forEach((sp, i) => {
        if (!shares[i]) return;
        push({ date, storeId: sp.storeId, metric: purchaseMetricOf(sp.account, sp.storeId), itemCategory: cat, amount: basisFromExTax(db, shares[i], date), source: { kind: "purchase", id: p.id, label: `仕入 ${p.number} (明細の振り分け前: ${sp.account ?? "勘定科目なし"}${parts.length > 1 ? ` / 内訳 ${i + 1}` : ""})`, href }, provisional: "仕入明細の振り分けが未確定" });
      });
    }
  }

  // 経費 (承認済み・精算済み)
  const classes = new Map((db.expenseClasses ?? []).map((c) => [c.expenseId, c]));
  for (const e of db.expenses) {
    if ((e.status !== "approved" && e.status !== "paid") || !inRange(e.date, from, to)) continue;
    const cls = classes.get(e.id);
    const allocClass = cls?.allocClass ?? defaultExpenseClass(e).allocClass;
    const amount = basisFromExTax(db, e.amount - (e.taxAmount ?? 0), e.date);
    push({ date: e.date, storeId: e.storeId, metric: allocClass === "common" ? "common_pool" : "own_expense", itemCategory: "other", amount, source: { kind: "expense", id: e.id, label: `経費 ${e.number} ${e.account} ${e.vendor}${cls ? "" : ` (区分は勘定科目から自動: ${allocClass === "common" ? "案分経費" : "店舗独自経費"})`}`, href: `/expenses/${e.id}` } });
  }

  // 店舗間の材料移動 (原価の振替): 渡した店舗の材料費 −・受け取った店舗の材料費 + (全社の材料費は変わらない)
  for (const t of db.materialTransfers ?? []) {
    if (!inRange(t.date, from, to)) continue;
    const sign = t.reversalOf ? -1 : 1;
    const amt = basisFromExTax(db, t.amount, t.date) * sign;
    const src = { kind: "material_transfer", id: t.id, label: `材料移動 ${t.number} ${t.name} ×${t.qty}${t.reversalOf ? " (取消し)" : ""}`, href: `/management?tab=stock&month=${t.date.slice(0, 7)}` };
    push({ date: t.date, storeId: t.fromStoreId, metric: "material", itemCategory: t.itemCategory, amount: -amt, source: src });
    push({ date: t.date, storeId: t.toStoreId, metric: "material", itemCategory: t.itemCategory, amount: amt, source: src });
  }

  // 手入力 (人件費・管理経費・共通経費・材料の差額調整・予算)
  // 月単位の行は、期間にかかる月の分をそのまま数える (取り消した行も数え、取消しの行と相殺する)
  for (const m of db.mgmtEntries ?? []) {
    if (m.month < from.slice(0, 7) || m.month > to.slice(0, 7)) continue;
    const date = `${m.month}-01`;
    const metric: LedgerMetric = m.kind === "labor" ? "labor" : m.kind === "store_expense" ? "own_expense" : m.kind === "common_expense" ? "common_pool" : m.kind === "material_adjust" ? "material" : m.kind === "budget" ? "budget" : "other_mgmt";
    push({ date, storeId: m.storeId, metric, itemCategory: m.itemCategory ?? "other", amount: m.amount, budgetMetric: m.metric, source: { kind: "entry", id: m.id, label: `手入力 ${m.note ?? ""}${m.reversalOf ? " (取消し)" : ""}`.trim(), href: `/management?tab=entries&month=${m.month}` } });
  }

  // 在庫の廃棄・棚卸の調整 (その他管理経費。会計上の扱いは要確認)
  for (const s of db.stockMoves ?? []) {
    if (s.status === "draft" || (s.kind !== "dispose" && s.kind !== "adjust") || !inRange(s.date, from, to)) continue;
    const loss = s.kind === "dispose" || s.toLoc === "adjust" ? 1 : -1;
    const sign = s.reversalOf ? -loss : loss;
    const storeId = (s.kind === "adjust" && s.fromLoc === "adjust" ? s.toLoc : s.fromLoc)?.replace(/^store:/, "") as StoreId;
    push({ date: s.date, storeId, metric: "other_mgmt", itemCategory: "other", amount: basisFromExTax(db, sign * s.amount, s.date), source: { kind: "stock", id: s.id, label: `${MOVE_KIND_LABEL[s.kind]} ${s.number}`, href: `/management?tab=stock` }, provisional: "廃棄・棚卸差異の会計上の扱いは要確認" });
  }
  return rows;
}
