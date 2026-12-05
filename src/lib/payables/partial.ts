import type { AppSetting, Database, PurchaseAccountSplit, PurchaseInvoice } from "@/lib/db/types";

/**
 * 仕入請求書の一部支払 (請求額より少なく払い、残りを支払待ちに残す)
 * ------------------------------------------------------------
 * 承認済みの請求書 1 枚を「支払った分」と「残り」の 2 枚に分ける。元の請求書 (ID・番号はそのまま) の金額を支払った分にし、
 * 残りは新しい承認済みの請求書 (番号 = 元の番号 + "-2"・"-3"…、ID = 元の ID + "_r2"…。引き継いだ買掛残高 ap_open_ の残りも同じ印のまま) にする。
 * 仕入先・店舗・科目・請求日・支払期限・計上の区分は同じ。消費税と店舗・科目の内訳は金額の割合で按分 (apportion。合計は必ず元と一致)。
 * つながりは settings の行 (id = ap_partials) に残す (表・列は増やさない)。どちらの請求書の画面にも出し、変更履歴にも残す。
 * - 請求日の計上 (会計データの仕訳・経営ダッシュボード・買掛一覧の当月仕入) は 2 枚の合計 = 元の金額のまま
 * - 管理会計の明細の振り分け (明細は元の請求書だけが持つ) は、元の請求書 1 枚を分ける前の金額で数え、残りの請求書は数えない (mgmtPurchases)
 * - 元に戻す (mergePartial) = 2 枚とも支払待ちのときだけ。残りを払ったあとは分けたままにする (それぞれ 1 枚の請求書として正しい)
 * 書き込みは ap-ops.ts (server-only)。ここは読むだけ (画面・管理会計からも使う)
 */

export const AP_PARTIALS_ID = "ap_partials";

export type PartialSource = "form" | "bank" | "prepaid";
export const PARTIAL_SOURCE_LABEL: Record<PartialSource, string> = { form: "仕入請求書の画面", bank: "銀行の明細の照合", prepaid: "前払金の充当" };

export interface ApPartial {
  id: string;
  /** 支払った分 (元の請求書) */
  purchaseId: string;
  /** 残り (新しく作った請求書) */
  remainderId: string;
  remainderNumber: string;
  /** 分ける前の元の請求書 */
  before: { amount: number; taxAmount: number; splits?: PurchaseAccountSplit[] };
  /** 支払った分 (分けたあとの元の請求書の金額) */
  paid: number;
  reason: string;
  source: PartialSource;
  /** 通帳の行の ID・前払金の ID */
  sourceRef?: string;
  by: string;
  at: string;
  /** 2 枚をまとめて元に戻した */
  merged?: { by: string; at: string; reason: string };
}

export function partialsOf(settings: Pick<AppSetting, "id" | "value">[]): ApPartial[] {
  const v = settings.find((s) => s.id === AP_PARTIALS_ID)?.value as { list?: ApPartial[] } | undefined;
  return Array.isArray(v?.list) ? v.list : [];
}

export interface PartialIndex {
  active: ApPartial[];
  /** 請求書 → それを分けたつながり (この請求書が支払った分。2 回分けたときは新しいほう) */
  splitOf: Map<string, ApPartial>;
  /** 請求書 → それを作ったつながり (この請求書が残り) */
  remainderOf: Map<string, ApPartial>;
  /** 分ける前の最初の請求書 */
  rootOf: (id: string) => string;
  /** 最初の請求書から分けたすべての請求書 (最初の請求書を含む) */
  chainOf: (rootId: string) => string[];
}

export function partialIndex(settings: Pick<AppSetting, "id" | "value">[]): PartialIndex {
  const active = partialsOf(settings).filter((x) => !x.merged);
  // 同じ請求書を 2 回分けることもある (残りを払ったあとに、支払った分の支払完了を取り消してまた分けた): splitOf は新しいほう、chainOf はすべて
  const splitOf = new Map(active.map((x) => [x.purchaseId, x]));
  const children = new Map<string, ApPartial[]>();
  for (const x of active) children.set(x.purchaseId, [...(children.get(x.purchaseId) ?? []), x]);
  const remainderOf = new Map(active.map((x) => [x.remainderId, x]));
  const rootOf = (id: string) => {
    let cur = id;
    for (let i = 0; i < 50; i++) {
      const up = remainderOf.get(cur);
      if (!up) break;
      cur = up.purchaseId;
    }
    return cur;
  };
  const chainOf = (rootId: string) => {
    const out = [rootId];
    for (let i = 0; i < out.length && out.length < 200; i++) for (const c of children.get(out[i]) ?? []) if (!out.includes(c.remainderId)) out.push(c.remainderId);
    return out;
  };
  return { active, splitOf, remainderOf, rootOf, chainOf };
}

/** 残りの請求書の番号 (元の番号 + "-2"…) と ID (元の ID + "_r2"…) */
export function remainderIds(db: Pick<Database, "purchases">, ix: PartialIndex, p: Pick<PurchaseInvoice, "id" | "number">): { id: string; number: string } {
  const root = db.purchases.find((x) => x.id === ix.rootOf(p.id)) ?? p;
  const numbers = new Set(db.purchases.map((x) => x.number));
  const ids = new Set(db.purchases.map((x) => x.id));
  for (let n = 2; ; n++) {
    const number = `${root.number}-${n}`;
    const id = `${root.id}_r${n}`;
    if (!numbers.has(number) && !ids.has(id)) return { id, number };
  }
}

/**
 * 管理会計 (明細の振り分け・店舗別損益・広告宣伝費の予算) で数える仕入請求書: 一部支払の残りは数えず、
 * 元の請求書は分けた請求書の合計 (= 分ける前の金額。明細は元の請求書だけが持つ) で数える
 */
export function mgmtPurchases(db: Pick<Database, "purchases" | "settings">): PurchaseInvoice[] {
  const ix = partialIndex(db.settings);
  if (!ix.active.length) return db.purchases;
  const byId = new Map(db.purchases.map((p) => [p.id, p]));
  const out: PurchaseInvoice[] = [];
  for (const p of db.purchases) {
    if (ix.remainderOf.has(p.id)) continue;
    if (!ix.splitOf.has(p.id)) {
      out.push(p);
      continue;
    }
    let amount = 0;
    let taxAmount = 0;
    for (const id of ix.chainOf(p.id)) {
      const x = byId.get(id);
      if (!x || x.status === "rejected") continue;
      amount += x.amount;
      taxAmount += x.taxAmount;
    }
    out.push({ ...p, amount, taxAmount });
  }
  return out;
}

/** 画面に出す一部支払のつながり (この請求書が支払った分 / 残り) */
export function partialView(db: Pick<Database, "purchases" | "settings">, id: string): { split?: ApPartial; from?: ApPartial; root?: PurchaseInvoice; parts: PurchaseInvoice[] } {
  const ix = partialIndex(db.settings);
  const split = ix.splitOf.get(id);
  const from = ix.remainderOf.get(id);
  if (!split && !from) return { parts: [] };
  const rootId = ix.rootOf(id);
  const byId = new Map(db.purchases.map((p) => [p.id, p]));
  return { split, from, root: byId.get(rootId), parts: ix.chainOf(rootId).map((x) => byId.get(x)).filter((x): x is PurchaseInvoice => Boolean(x)) };
}
