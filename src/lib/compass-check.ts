import type { Database, Order, StoreId } from "@/lib/db/types";
import { SLIP_START, parseSalesCsv, slipGross, slipTaxIncluded } from "@/lib/sales-ledger";
import { slipNosOf } from "@/lib/sales-relink";
import { isLedgerOnly } from "@/lib/sales-reconcile";
import { compareStoreIds } from "@/lib/store-order";
import type { XCell, XSheet } from "@/lib/xlsx-write";

/**
 * コンパス (以前の販売管理ソフト) と新システムの売上の照合 (お客様のご要望 2026-12-04「コンパスと新システムの年度別・月別・店舗別の売上を照合し、
 * 差異がある場合は、その理由が分かる状態に」)
 * ------------------------------------------------------------
 * コンパスの数字 = 最後に出力していただいた売上明細の伝票 (2026-11-30 まで) の税込の金額。月の合計は「月間合計売上実績」(集計表) とも比べる。
 * コンパスには店舗の区分がないため、伝票の店舗は、その伝票を持っている新システムの受注の店舗 (売上台帳と同じ売上は売上台帳の店舗) で数える。
 * 新システムの数字 = 経営ダッシュボードと同じ (売上日 (売上計上日) のある受注・取消を除く・税込)。
 * 差 (新システム − コンパス) を、次の理由に分けて、どの売上の差かまで出す (理由の合計 = 差):
 *  - ledger_only: 売上台帳だけの売上 (コンパスに伝票がない。台帳に書いて伝票を起こさなかった売上)
 *  - system_only: 新システムで登録した売上でコンパスに伝票がないもの (12 月からはすべて)
 *  - import_only: 移行した売上で、コンパスの伝票が見つからないもの (コンパスの最後の明細にない伝票など)
 *  - date: 売上日の違い (コンパスの売上日と新システムの売上日で月がずれた売上。売上台帳の日付で残した売上など)
 *  - amount: 金額の違い (売上台帳の金額で残した売上・消費税の扱い・伝票の訂正)
 *  - rounding: 端数の違い (1 件で 100 円以下。消費税の端数の計算のちがい)
 *  - unsold: 新システムでまだ売上日のない受注にひも付いた伝票 (施工完了の前)
 *  - cancelled: 新システムで取り消した売上 (二重登録の取り消し・キャンセル) の伝票
 *  - not_found: 新システムのどの受注にもない伝票
 *  - before_start: コンパスの使い始め (SLIP_START) より前の日付の伝票 (繰越の売掛など。取り込まない = お客様のご連絡 2026-12-03「■2」)
 * 会社全体の月・年度の行は、コンパスの集計表と伝票の合計の差 (端数) も summary として出す。
 * 計算だけ (書き込まない)。コンパスのデータの保存は compass-store.ts
 */

/** コンパスの伝票 (売上明細の 1 枚) */
export interface CompassSlip {
  no: string;
  /** 売上日 (YYYY-MM-DD) */
  date: string;
  /** 税込の金額 */
  gross: number;
  /** 消費税の扱い (税込・税抜) を明細から決められなかった伝票 (税抜として消費税を足した) */
  taxGuess?: boolean;
  /** 得意先 (表示用) */
  name?: string;
}

/** コンパスの「月間合計売上実績」の 1 か月 */
export interface CompassMonthTotal {
  month: string;
  /** 売上金額 (税抜) */
  net: number;
  /** 税込売上金額 */
  gross: number;
}

export interface CompassData {
  slips: CompassSlip[];
  monthly: CompassMonthTotal[];
  /** 元のファイルの説明 (いつの出力か) */
  source?: string;
  savedAt?: string;
}

export const COMPASS_REASONS = ["ledger_only", "system_only", "import_only", "date", "amount", "rounding", "unsold", "cancelled", "not_found", "before_start", "summary"] as const;
export type CompassReason = (typeof COMPASS_REASONS)[number];

export const COMPASS_REASON_LABEL: Record<CompassReason, string> = {
  ledger_only: "売上台帳だけの売上",
  system_only: "新システムで登録した売上",
  import_only: "移行した売上 (コンパスに伝票なし)",
  date: "売上日の違い",
  amount: "金額の違い",
  rounding: "端数の違い",
  unsold: "新システムで売上日が未確定",
  cancelled: "新システムで取り消した売上",
  not_found: "新システムにない伝票",
  before_start: "コンパスの使い始めより前の伝票",
  summary: "コンパスの集計表と伝票の差",
};

export const COMPASS_REASON_NOTE: Record<CompassReason, string> = {
  ledger_only: "売上台帳に書かれていて、コンパスに伝票がない売上です (新システムだけに入っています)",
  system_only: "新システムで登録した売上で、コンパスに伝票がないものです (12月からの売上はすべてここに入ります)",
  import_only: "以前のデータから移した売上で、コンパスの伝票が見つからないものです",
  date: "同じ売上ですが、コンパスと新システムで売上日の月が違います (売上台帳の日付で残した売上など)。前の月と次の月で打ち消し合います",
  amount: "同じ売上ですが、金額が違います (売上台帳の金額で残した売上・消費税の扱いが明細から決まらない伝票など。1件で100円を超える差)",
  rounding: "同じ売上ですが、1件で100円以下の差があります (消費税の端数の計算のちがい)",
  unsold: "コンパスでは売上ですが、新システムではまだ売上日 (施工完了) が入っていない受注です",
  cancelled: "コンパスでは売上ですが、新システムでは二重登録・キャンセルとして取り消した売上です",
  not_found: "コンパスの伝票で、新システムのどの受注にも入っていないものです",
  before_start: "コンパスを使い始めた2006年4月より前の日付の伝票です (繰越の売掛金など)。新システムには取り込んでいません",
  summary: "コンパスの月の集計表と、伝票1枚ごとの金額の合計との差です (消費税の端数・消費税の扱いが明細から決まらない伝票など。2006年4月は集計表が明細より大きくなっています)。会社全体の行だけに出ます",
};

export interface CompassCell {
  /** コンパス (伝票の合計。会社全体の行は集計表の金額があればその金額) */
  compass: number;
  compassCount: number;
  /** 新システム */
  system: number;
  systemCount: number;
  /** 新システム − コンパス */
  diff: number;
  reasons: Record<CompassReason, number>;
}

export interface CompassRow extends CompassCell {
  /** 月 (YYYY-MM) か年度 (FY2025 = 2025年7月〜2026年6月) */
  key: string;
  label: string;
  /** 店舗 → 数字 (店舗の分からない伝票は "") */
  byStore: Record<string, CompassCell>;
  /** コンパスの伝票の合計 (集計表と比べる前) */
  compassSlips: number;
  /** コンパスの集計表の税込の金額 (ない月は null) */
  compassSummary: number | null;
}

export interface CompassDetail {
  reason: CompassReason;
  /** 差の入る月 (売上日の違いは新システムの月) */
  month: string;
  /** 売上日の違いで、コンパスの月 */
  compassMonth?: string;
  storeId: string;
  orderId?: string;
  orderNumber?: string;
  customer?: string;
  slipNos: string[];
  compassDate?: string;
  salesDate?: string;
  compassAmount: number;
  systemAmount: number;
  /** 新システム − コンパス (この行の差) */
  diff: number;
  note?: string;
}

export interface CompassCheck {
  months: CompassRow[];
  years: CompassRow[];
  totals: CompassRow;
  stores: string[];
  details: CompassDetail[];
  /** 消費税の扱いを決められなかった伝票 */
  taxGuessed: { count: number; amount: number };
  /** コンパスの明細の期間 */
  period: { from: string; to: string };
}

const emptyReasons = (): Record<CompassReason, number> => Object.fromEntries(COMPASS_REASONS.map((r) => [r, 0])) as Record<CompassReason, number>;
const emptyCell = (): CompassCell => ({ compass: 0, compassCount: 0, system: 0, systemCount: 0, diff: 0, reasons: emptyReasons() });

/** 年度 (7 月〜翌 6 月。お客様の売上集計表と同じ) */
export function fiscalYearOfMonth(month: string): number {
  const y = Number(month.slice(0, 4));
  return Number(month.slice(5, 7)) >= 7 ? y : y - 1;
}
export const fiscalLabel = (fy: number) => `${fy}年度（${fy}年7月〜${fy + 1}年6月）`;
const monthLabel = (m: string) => `${m.slice(0, 4)}年${Number(m.slice(5, 7))}月`;

/** 端数の違いとみる差 (1 件。円) */
const ROUNDING = 100;

/** 売上に数える受注 (経営ダッシュボードと同じ) */
const counts = (o: Order) => o.status !== "cancelled" && Boolean(o.salesDate);

/** 受注が持っているコンパスの伝票の番号 (伝票から作った受注 o_s… と、経過メモ pn_s<伝票№>_…) */
function slipsOfOrder(o: Order): string[] {
  const out = new Set(slipNosOf(o));
  if (o.id.startsWith("o_s")) out.add(o.id.slice(3));
  return [...out];
}

export function compassCheck(db: Pick<Database, "orders" | "customers">, data: CompassData): CompassCheck {
  const slipByNo = new Map(data.slips.map((s) => [s.no, s]));
  const custName = new Map(db.customers.map((c) => [c.id, c.name]));
  // 伝票 → 持っている受注 (売上に数える受注を優先)
  const holder = new Map<string, Order>();
  for (const o of db.orders) {
    for (const no of slipsOfOrder(o)) {
      if (!slipByNo.has(no)) continue;
      const cur = holder.get(no);
      if (!cur || (!counts(cur) && counts(o)) || (!counts(cur) && cur.status === "cancelled" && o.status !== "cancelled")) holder.set(no, o);
    }
  }
  const monthMap = new Map<string, { cell: CompassCell; byStore: Map<string, CompassCell> }>();
  const at = (month: string, store: string) => {
    const m = monthMap.get(month) ?? monthMap.set(month, { cell: emptyCell(), byStore: new Map() }).get(month)!;
    const s = m.byStore.get(store) ?? m.byStore.set(store, emptyCell()).get(store)!;
    return [m.cell, s] as const;
  };
  const addCompass = (month: string, store: string, amount: number) => {
    for (const c of at(month, store)) {
      c.compass += amount;
      c.compassCount++;
    }
  };
  const addSystem = (month: string, store: string, amount: number) => {
    for (const c of at(month, store)) {
      c.system += amount;
      c.systemCount++;
    }
  };
  const addReason = (month: string, store: string, reason: CompassReason, amount: number) => {
    if (!amount) return;
    for (const c of at(month, store)) c.reasons[reason] += amount;
  };
  const details: CompassDetail[] = [];
  const person = (o: Order) => custName.get(o.customerId) ?? "";

  // 新システムの売上 (受注ごと)
  for (const o of db.orders) {
    if (!counts(o)) continue;
    const month = o.salesDate!.slice(0, 7);
    const store = o.storeId;
    addSystem(month, store, o.total);
    const nos = slipsOfOrder(o).filter((n) => holder.get(n) === o);
    if (!nos.length) {
      const reason: CompassReason = o.source !== "import" ? "system_only" : isLedgerOnly(o) ? "ledger_only" : "import_only";
      addReason(month, store, reason, o.total);
      if (o.total) details.push({ reason, month, storeId: store, orderId: o.id, orderNumber: o.number, customer: person(o), slipNos: [], salesDate: o.salesDate, compassAmount: 0, systemAmount: o.total, diff: o.total });
      continue;
    }
    let slipSum = 0;
    for (const no of nos) {
      const s = slipByNo.get(no)!;
      const sm = s.date.slice(0, 7);
      addCompass(sm, store, s.gross);
      slipSum += s.gross;
      if (sm !== month) {
        addReason(month, store, "date", s.gross);
        addReason(sm, store, "date", -s.gross);
        details.push({ reason: "date", month, compassMonth: sm, storeId: store, orderId: o.id, orderNumber: o.number, customer: person(o), slipNos: [no], compassDate: s.date, salesDate: o.salesDate, compassAmount: s.gross, systemAmount: s.gross, diff: 0, note: `コンパス ${monthLabel(sm)} → 新システム ${monthLabel(month)}` });
      }
    }
    const gap = o.total - slipSum;
    if (gap) {
      const reason: CompassReason = Math.abs(gap) <= ROUNDING ? "rounding" : "amount";
      addReason(month, store, reason, gap);
      const s0 = slipByNo.get(nos[0])!;
      details.push({ reason, month, storeId: store, orderId: o.id, orderNumber: o.number, customer: person(o), slipNos: nos, compassDate: s0.date, salesDate: o.salesDate, compassAmount: slipSum, systemAmount: o.total, diff: gap, note: nos.some((n) => slipByNo.get(n)?.taxGuess) ? "コンパスの伝票の消費税の扱いが明細から決まらない伝票を含みます" : undefined });
    }
  }

  // 売上に数えていない受注にある伝票・どの受注にもない伝票
  for (const s of data.slips) {
    const o = holder.get(s.no);
    if (o && counts(o)) continue;
    const sm = s.date.slice(0, 7);
    const store = o?.storeId ?? "";
    addCompass(sm, store, s.gross);
    const reason: CompassReason = !o ? (s.date < SLIP_START ? "before_start" : "not_found") : o.status === "cancelled" ? "cancelled" : "unsold";
    addReason(sm, store, reason, -s.gross);
    if (s.gross) details.push({ reason, month: sm, storeId: store, orderId: o?.id, orderNumber: o?.number, customer: o ? person(o) : s.name, slipNos: [s.no], compassDate: s.date, salesDate: o?.salesDate, compassAmount: s.gross, systemAmount: 0, diff: -s.gross, note: o?.deleted?.reason });
  }

  // 月 → 行 (会社全体はコンパスの集計表と比べる)
  const summaryOf = new Map(data.monthly.map((m) => [m.month, m.gross]));
  const allStores = new Set<string>();
  const months: CompassRow[] = [...monthMap.keys()]
    .concat([...summaryOf.keys()].filter((k) => !monthMap.has(k)))
    .sort()
    .map((key) => {
      const m = monthMap.get(key) ?? { cell: emptyCell(), byStore: new Map<string, CompassCell>() };
      const summary = summaryOf.has(key) ? summaryOf.get(key)! : null;
      const cell = { ...m.cell, reasons: { ...m.cell.reasons } };
      const compassSlips = cell.compass;
      if (summary !== null) {
        cell.reasons.summary = compassSlips - summary;
        cell.compass = summary;
      }
      cell.diff = cell.system - cell.compass;
      const byStore: Record<string, CompassCell> = {};
      for (const [st, c] of m.byStore) {
        allStores.add(st);
        byStore[st] = { ...c, reasons: { ...c.reasons }, diff: c.system - c.compass };
      }
      return { key, label: monthLabel(key), ...cell, byStore, compassSlips, compassSummary: summary };
    });
  const sumRows = (key: string, label: string, rows: CompassRow[]): CompassRow => {
    const out: CompassRow = { key, label, ...emptyCell(), byStore: {}, compassSlips: 0, compassSummary: null };
    for (const r of rows) {
      out.compass += r.compass;
      out.compassCount += r.compassCount;
      out.system += r.system;
      out.systemCount += r.systemCount;
      out.compassSlips += r.compassSlips;
      if (r.compassSummary !== null) out.compassSummary = (out.compassSummary ?? 0) + r.compassSummary;
      for (const k of COMPASS_REASONS) out.reasons[k] += r.reasons[k];
      for (const [st, c] of Object.entries(r.byStore)) {
        const t = (out.byStore[st] ??= emptyCell());
        t.compass += c.compass;
        t.compassCount += c.compassCount;
        t.system += c.system;
        t.systemCount += c.systemCount;
        for (const k of COMPASS_REASONS) t.reasons[k] += c.reasons[k];
      }
    }
    out.diff = out.system - out.compass;
    for (const c of Object.values(out.byStore)) c.diff = c.system - c.compass;
    return out;
  };
  const byYear = new Map<number, CompassRow[]>();
  for (const r of months) {
    const fy = fiscalYearOfMonth(r.key);
    byYear.set(fy, [...(byYear.get(fy) ?? []), r]);
  }
  const years = [...byYear].sort((a, b) => a[0] - b[0]).map(([fy, rows]) => sumRows(`FY${fy}`, fiscalLabel(fy), rows));
  const totals = sumRows("total", "合計", months);
  const guessed = data.slips.filter((s) => s.taxGuess);
  const dates = data.slips.map((s) => s.date).sort();
  details.sort((a, b) => a.month.localeCompare(b.month) || compareStoreIds(a.storeId as StoreId, b.storeId as StoreId) || COMPASS_REASONS.indexOf(a.reason) - COMPASS_REASONS.indexOf(b.reason) || (a.orderNumber ?? "").localeCompare(b.orderNumber ?? ""));
  return {
    months,
    years,
    totals,
    stores: [...allStores].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : compareStoreIds(a as StoreId, b as StoreId))),
    details,
    taxGuessed: { count: guessed.length, amount: guessed.reduce((a, s) => a + s.gross, 0) },
    period: { from: dates[0] ?? "", to: dates.at(-1) ?? "" },
  };
}

/* ---------------- コンパスのファイルの読み取り ---------------- */

/** 売上明細の CSV (文字に直したもの) → 伝票。税込の金額 = 明細が税込ならその合計、税抜 (と決まらないもの) は消費税を足す */
export function compassSlipsFromCsv(text: string): CompassSlip[] {
  return parseSalesCsv(text).slips.map((s) => {
    const inc = slipTaxIncluded(s);
    const g = slipGross(s);
    return { no: s.no, date: s.date, gross: inc === true ? g : g + (s.tax ?? 0), ...(inc === undefined ? { taxGuess: true } : {}), name: s.customerName };
  });
}

/** 「月間合計売上実績」の CSV (文字に直したもの) */
export function compassMonthlyFromCsv(text: string): CompassMonthTotal[] {
  const out: CompassMonthTotal[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(\d{4})年(\d{1,2})月,合計,[^,]*,[^,]*,(-?\d+),(-?\d+)/);
    if (m) out.push({ month: `${m[1]}-${m[2].padStart(2, "0")}`, net: Number(m[3]), gross: Number(m[4]) });
  }
  return out;
}

/** 受け取ったデータの確かめ (data-fix・画面の保存の前) */
export function normalizeCompassData(v: unknown): CompassData | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!Array.isArray(o.slips) || !Array.isArray(o.monthly)) return null;
  const slips: CompassSlip[] = [];
  for (const x of o.slips as Record<string, unknown>[]) {
    if (!x || typeof x.no !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(String(x.date)) || !Number.isFinite(x.gross)) return null;
    slips.push({ no: x.no, date: String(x.date), gross: Math.round(Number(x.gross)), ...(x.taxGuess ? { taxGuess: true } : {}), ...(typeof x.name === "string" ? { name: x.name.slice(0, 60) } : {}) });
  }
  const monthly: CompassMonthTotal[] = [];
  for (const x of o.monthly as Record<string, unknown>[]) {
    if (!x || !/^\d{4}-\d{2}$/.test(String(x.month)) || !Number.isFinite(x.net) || !Number.isFinite(x.gross)) return null;
    monthly.push({ month: String(x.month), net: Math.round(Number(x.net)), gross: Math.round(Number(x.gross)) });
  }
  if (new Set(slips.map((s) => s.no)).size !== slips.length) return null;
  return { slips, monthly, ...(typeof o.source === "string" ? { source: o.source.slice(0, 200) } : {}) };
}

/* ---------------- Excel ---------------- */

const money = (v: number): XCell => ({ v, num: true, border: true });
const head = (v: string): XCell => ({ v, bold: true, border: true, wrap: true, align: "center", fill: "DCE6F1" });
const text = (v: string | undefined): XCell => ({ v: v ?? "", border: true });
const REASON_COLS: CompassReason[] = [...COMPASS_REASONS];

function rowCells(label: string, c: CompassCell, withSummary: boolean): XCell[] {
  return [text(label), money(c.compass), money(c.system), { v: c.diff, num: true, border: true, bold: true, color: c.diff ? "C00000" : "007A3D" }, ...REASON_COLS.filter((r) => withSummary || r !== "summary").map((r) => money(c.reasons[r]))];
}

/** Excel のシート (年度別・月別・店舗別・差の明細・説明) */
export function compassCheckSheets(check: CompassCheck, storeName: (id: string) => string): XSheet[] {
  const reasonHeads = (withSummary: boolean) => REASON_COLS.filter((r) => withSummary || r !== "summary").map((r) => head(COMPASS_REASON_LABEL[r]));
  const widths = (first: number, withSummary: boolean) => [first, 15, 15, 14, ...REASON_COLS.filter((r) => withSummary || r !== "summary").map(() => 14)];
  const company = (title: string, rows: CompassRow[]): XSheet => ({
    name: title,
    rows: [
      [{ v: `コンパスと新システムの売上の照合（${title}・税込）`, bold: true, size: 13 }],
      [`差 = 新システム − コンパス。差の理由の合計 = 差です。コンパスの金額は、集計表（月間合計売上実績）のある月は集計表の金額です`],
      [],
      [head(title === "年度別" ? "年度" : "月"), head("コンパス"), head("新システム"), head("差"), ...reasonHeads(true)],
      ...rows.map((r) => rowCells(r.label, r, true)),
      rowCells("合計", check.totals, true).map((c) => (c && typeof c === "object" ? { ...c, bold: true } : c)),
    ],
    widths: widths(title === "年度別" ? 30 : 12, true),
    page: { orientation: "landscape", paper: 9, fitToWidth: true },
  });
  const storeRows: XCell[][] = [];
  for (const y of check.years) {
    for (const st of check.stores) {
      const c = y.byStore[st];
      if (!c || (!c.compass && !c.system)) continue;
      storeRows.push([text(y.label), ...rowCells(st ? storeName(st) : "店舗不明 (新システムにない伝票)", c, false)]);
    }
  }
  const storeTotal: XCell[][] = check.stores.filter((st) => check.totals.byStore[st]).map((st) => [text("全期間"), ...rowCells(st ? storeName(st) : "店舗不明 (新システムにない伝票)", check.totals.byStore[st], false)]);
  const monthStoreRows: XCell[][] = [];
  for (const m of check.months) {
    for (const st of check.stores) {
      const c = m.byStore[st];
      if (!c || (!c.compass && !c.system)) continue;
      monthStoreRows.push([text(m.label), ...rowCells(st ? storeName(st) : "店舗不明", c, false)]);
    }
  }
  const detailHead = ["理由", "差の入る月", "店舗", "受注番号", "お客様", "コンパスの伝票№", "コンパスの売上日", "新システムの売上日", "コンパスの金額", "新システムの金額", "差", "メモ"].map(head);
  const details: XCell[][] = check.details.map((d) => [
    text(COMPASS_REASON_LABEL[d.reason]),
    text(d.month),
    text(d.storeId ? storeName(d.storeId) : "店舗不明"),
    text(d.orderNumber),
    text(d.customer),
    text(d.slipNos.join("・")),
    text(d.compassDate),
    text(d.salesDate),
    money(d.compassAmount),
    money(d.systemAmount),
    money(d.reason === "date" ? 0 : d.diff),
    text(d.note),
  ]);
  return [
    {
      name: "説明",
      rows: [
        [{ v: "コンパスと新システムの売上の照合", bold: true, size: 14 }],
        [`コンパスの売上明細の期間: ${check.period.from} 〜 ${check.period.to}（伝票 ${check.months.reduce((a, r) => a + r.compassCount, 0).toLocaleString("ja-JP")} 枚）`],
        ["金額はすべて税込です。新システムの売上は、経営ダッシュボードと同じく売上日（売上計上日）の月で数え、取り消した売上は除きます。"],
        ["コンパスには店舗の区分がないため、コンパスの伝票の店舗は、その伝票を持っている新システムの売上の店舗で数えています（売上台帳と同じ売上は売上台帳の店舗）。"],
        [`年度は7月〜翌年6月です。消費税の扱いが明細から決まらない伝票 ${check.taxGuessed.count.toLocaleString("ja-JP")} 枚は、税抜として消費税を足しています。`],
        [],
        [head("差の理由"), head("説明")],
        ...REASON_COLS.map((r) => [text(COMPASS_REASON_LABEL[r]), { v: COMPASS_REASON_NOTE[r], border: true, wrap: true }]),
      ],
      widths: [30, 110],
    },
    company("年度別", check.years),
    company("月別", check.months),
    {
      name: "店舗別",
      rows: [[{ v: "コンパスと新システムの売上の照合（年度 × 店舗・税込）", bold: true, size: 13 }], [], [head("年度"), head("店舗"), head("コンパス"), head("新システム"), head("差"), ...reasonHeads(false)], ...storeRows, [], [head(""), head("店舗"), head("コンパス"), head("新システム"), head("差"), ...reasonHeads(false)], ...storeTotal],
      widths: [30, ...widths(18, false)],
      page: { orientation: "landscape", paper: 9, fitToWidth: true },
    },
    {
      name: "月別・店舗別",
      rows: [[head("月"), head("店舗"), head("コンパス"), head("新システム"), head("差"), ...reasonHeads(false)], ...monthStoreRows],
      widths: [12, ...widths(18, false)],
    },
    { name: "差の明細", rows: [detailHead, ...details], widths: [26, 10, 12, 13, 22, 16, 13, 13, 14, 14, 13, 40] },
  ];
}
