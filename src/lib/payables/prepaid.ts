import type { AppSetting, Database, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { monthEnd } from "@/lib/payables/ap-monthly";

/**
 * 仕入先への前払金 (請求書が届く前に払ったお金・請求額より多く払った分)
 * ------------------------------------------------------------
 * settings の行 (id = ap_prepaid) の list に 1 件ずつ残す (表・列は増やさない)。記録する入口は
 * 仕入先の画面の「前払金」(本部・管理者 = canPay) と、銀行の明細の照合 (出金の「前払金として記録」・請求書を払って多い分)。
 * 充当 = あとで届いた仕入請求書に前払金をあてる (全額・一部。一部のときは請求書を一部支払で分ける = partial.ts)。
 *   充当した請求書は支払完了 (支払日 = 充当日・支払方法 = 前払金を払った方法・記録「前払金 PP-… を充当」)
 * 会計データ (accounting.ts): 支払った日に 前払金 / 現金・普通預金 (前払金を払った方法が会計データの対象 = accounting_scope のときだけ。ほかは通帳から仕訳)、
 *   充当した日に 買掛金 (未払金・支払時に計上は科目) / 前払金 (通帳・現金出納帳に出ない振替なので、支払方法にかかわらずいつも)
 * 買掛一覧 (月) は前払金を別の欄 (prepaidMonthly) に出し、買掛金・未払金の合計は変えない
 * 書き込みは ap-ops.ts (server-only)。ここは読むだけ
 */

export const AP_PREPAID_ID = "ap_prepaid";

/** prepaid = 請求書の前に払った / over = 請求額より多く払った分 */
export type PrepaidKind = "prepaid" | "over";
export const PREPAID_KIND_LABEL: Record<PrepaidKind, string> = { prepaid: "前払い (請求書の前)", over: "過払い (請求額より多く払った分)" };

export interface PrepaidUse {
  id: string;
  purchaseId: string;
  amount: number;
  /** 充当日 (= 請求書の支払日) */
  date: string;
  /** 一部を充当して請求書を分けたとき (partial.ts のつながり) */
  partialId?: string;
  by: string;
  at: string;
}

export interface ApPrepaid {
  id: string;
  /** PP-<年>-<4 桁> */
  number: string;
  supplierId: string;
  /** 会計データの部門・現金で払った店舗 */
  storeId: StoreId;
  /** 払った日 */
  date: string;
  amount: number;
  method: PurchasePayMethod;
  kind: PrepaidKind;
  memo: string;
  source: "form" | "bank";
  /** 銀行の明細の行 (照合で記録したとき) */
  lineId?: string;
  /** 過払い: そのとき支払った請求書 */
  purchaseIds?: string[];
  /** 現金で払った: 現金出納帳の行 */
  cashEntryId?: string;
  applied: PrepaidUse[];
  by: string;
  at: string;
  /** 取り消した (記録ごとなかったことにする。履歴のために残す) */
  voided?: { by: string; at: string; reason: string };
}

export function prepaidAll(settings: Pick<AppSetting, "id" | "value">[]): ApPrepaid[] {
  const v = settings.find((s) => s.id === AP_PREPAID_ID)?.value as { list?: ApPrepaid[] } | undefined;
  return Array.isArray(v?.list) ? v.list : [];
}

/** 取り消していない前払金 */
export function prepaidList(settings: Pick<AppSetting, "id" | "value">[]): ApPrepaid[] {
  return prepaidAll(settings).filter((x) => !x.voided);
}

export const prepaidUsed = (pp: Pick<ApPrepaid, "applied">, until?: string) => pp.applied.reduce((a, u) => a + (!until || u.date <= until ? u.amount : 0), 0);
/** まだ充当していない残り */
export const prepaidOpen = (pp: Pick<ApPrepaid, "amount" | "applied">) => pp.amount - prepaidUsed(pp);

/** 残りのある前払金 (仕入先を指定すればその仕入先だけ。払った日の古い順) */
export function openPrepaids(settings: Pick<AppSetting, "id" | "value">[], supplierId?: string): ApPrepaid[] {
  return prepaidList(settings)
    .filter((x) => (!supplierId || x.supplierId === supplierId) && prepaidOpen(x) > 0)
    .sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
}

/** 請求書 → それを支払完了にした充当 */
export function prepaidUseIndex(settings: Pick<AppSetting, "id" | "value">[]): Map<string, { pp: ApPrepaid; use: PrepaidUse }> {
  const m = new Map<string, { pp: ApPrepaid; use: PrepaidUse }>();
  for (const pp of prepaidList(settings)) for (const use of pp.applied) m.set(use.purchaseId, { pp, use });
  return m;
}

/** 前払金の番号 (年ごとの連番) */
export function nextPrepaidNumber(list: ApPrepaid[], date: string): string {
  const head = `PP-${date.slice(0, 4)}-`;
  const max = list.filter((x) => x.number.startsWith(head)).reduce((m, x) => Math.max(m, Number(x.number.slice(head.length)) || 0), 0);
  return `${head}${String(max + 1).padStart(4, "0")}`;
}

export interface PrepaidMonthRow {
  supplierId: string;
  name: string;
  /** 前月末の残り */
  opening: number;
  /** 当月に払った前払金 */
  added: number;
  /** 当月に充当した額 */
  applied: number;
  /** 月末の残り */
  closing: number;
  items: { id: string; number: string; date: string; kind: PrepaidKind; method: PurchasePayMethod; storeId: StoreId; amount: number; opening: number; added: number; applied: number; closing: number; memo: string }[];
}

export interface PrepaidMonthly {
  month: string;
  suppliers: PrepaidMonthRow[];
  totals: { opening: number; added: number; applied: number; closing: number };
}

/** 月の前払金 (仕入先ごと: 前月残・当月の前払・当月の充当・月末残)。買掛一覧の別の欄 */
export function prepaidMonthly(db: Pick<Database, "settings" | "suppliers">, month: string, opts: { storeId?: StoreId; inScope?: (storeId: StoreId) => boolean } = {}): PrepaidMonthly {
  const from = `${month}-01`;
  const to = monthEnd(month);
  const names = new Map(db.suppliers.map((s) => [s.id, s.name]));
  const by = new Map<string, PrepaidMonthRow>();
  for (const pp of prepaidList(db.settings)) {
    if (opts.storeId && pp.storeId !== opts.storeId) continue;
    if (opts.inScope && !opts.inScope(pp.storeId)) continue;
    if (pp.date > to) continue;
    const opening = pp.date < from ? pp.amount - pp.applied.reduce((a, u) => a + (u.date < from ? u.amount : 0), 0) : 0;
    const added = pp.date >= from ? pp.amount : 0;
    const applied = pp.applied.reduce((a, u) => a + (u.date >= from && u.date <= to ? u.amount : 0), 0);
    const closing = opening + added - applied;
    if (!opening && !added && !applied && !closing) continue;
    const g = by.get(pp.supplierId) ?? { supplierId: pp.supplierId, name: names.get(pp.supplierId) ?? "(仕入先不明)", opening: 0, added: 0, applied: 0, closing: 0, items: [] };
    g.opening += opening;
    g.added += added;
    g.applied += applied;
    g.closing += closing;
    g.items.push({ id: pp.id, number: pp.number, date: pp.date, kind: pp.kind, method: pp.method, storeId: pp.storeId, amount: pp.amount, opening, added, applied, closing, memo: pp.memo });
    by.set(pp.supplierId, g);
  }
  const suppliers = [...by.values()].sort((a, b) => a.name.localeCompare(b.name, "ja"));
  for (const g of suppliers) g.items.sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  const totals = suppliers.reduce((t, g) => ({ opening: t.opening + g.opening, added: t.added + g.added, applied: t.applied + g.applied, closing: t.closing + g.closing }), { opening: 0, added: 0, applied: 0, closing: 0 });
  return { month, suppliers, totals };
}
