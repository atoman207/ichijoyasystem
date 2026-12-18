import type { Database, StoreId, Supplier, SupplierBillRow } from "@/lib/db/types";
import { nameScore } from "./inbox";

/**
 * 仕入先ごとの請求書の振り分けの行 (店舗 × 科目。仕入先の payProfile.billRows。src/lib/bills/allocate.ts が使う)
 * ------------------------------------------------------------
 * - 買掛一覧 (従来の Excel) の「仕入先 × 店舗 × 科目」の行から登録する (`planBillRows`)。店舗「本部按分」= 本部 + 按分の印、「本部」= 本部、空欄 = 本部
 * - 画面では 1 行「仕入先, 店舗, 科目」の文で直す (`parseBillRowsText` / `billRowsText`)。仕入先は取引先コードか名前
 * - 科目は使える科目 (仕入の科目) だけ。「消耗品」は「消耗品費」に読み替える
 */

export interface LedgerRowInput {
  code?: string;
  name: string;
  storeRaw: string;
  account: string;
  /** 月ごとの仕入 (買掛一覧の「N月仕入」。行の割合 share の計算に使う) */
  months?: Record<string, { bill: number }>;
}

export interface BillRowsPlan {
  suppliers: { supplierId: string; name: string; rows: SupplierBillRow[]; before: SupplierBillRow[] }[];
  /** 仕入先マスタに見つからない仕入先 (買掛一覧の名前) */
  unmatched: string[];
  /** 使えない科目 (読み替えても見つからない) */
  badAccounts: string[];
}

const ACCOUNT_ALIAS: Record<string, string> = { 消耗品: "消耗品費", 事務用品: "事務用品費", 支払手数料: "支払手数料", 運賃: "運賃" };
const SKIP_ACCOUNTS = new Set(["未払金", "買掛金"]);

export function normalizeBillAccount(raw: string, accounts: readonly string[]): string | undefined {
  const a = raw.normalize("NFKC").replace(/\s+/g, "").replace(/（/g, "(").replace(/）/g, ")");
  if (!a || SKIP_ACCOUNTS.has(a)) return undefined;
  const hit = accounts.find((x) => x.normalize("NFKC") === a) ?? (ACCOUNT_ALIAS[a] && accounts.includes(ACCOUNT_ALIAS[a]) ? ACCOUNT_ALIAS[a] : undefined);
  return hit;
}

/** 店舗の書き方 (「本部按分」「本部」「合志」「玉名店」) → 店舗。空欄は本部 */
export function billRowStore(stores: Pick<Database["stores"][number], "id" | "name" | "shortName" | "kind">[], raw: string): { storeId?: StoreId; alloc?: boolean } {
  const t = raw.normalize("NFKC").replace(/\s+/g, "");
  const hq = stores.find((s) => s.kind === "hq")?.id;
  if (!t || t.startsWith("本部") || t === "本社") return { storeId: hq, ...(t.includes("按分") || t.includes("案分") ? { alloc: true } : {}) };
  const s = stores.find((x) => x.kind !== "hq" && (x.name === t || x.shortName === t || x.name.startsWith(t) || (x.shortName && x.shortName.startsWith(t)) || t.startsWith(x.shortName || x.name)));
  return s ? { storeId: s.id } : {};
}

/** 買掛一覧の名前・コード → 仕入先 (取引先コード → 名前が一番近い仕入先。2 社が同じくらい近ければ決めない) */
export function supplierOfLedgerRow(suppliers: Supplier[], row: { code?: string; name: string }): Supplier | undefined {
  const code = (row.code ?? "").trim();
  if (code) {
    const byCode = suppliers.filter((s) => (s.payProfile?.code ?? "").trim() === code);
    if (byCode.length === 1) return byCode[0];
  }
  const scored = suppliers.map((s) => ({ s, v: Math.max(nameScore(s.name, row.name), s.formalName ? nameScore(s.formalName, row.name) : 0) })).filter((x) => x.v >= 0.85).sort((a, b) => b.v - a.v);
  if (!scored.length) return undefined;
  if (scored.length > 1 && scored[1].v >= scored[0].v - 0.02) return undefined;
  return scored[0].s;
}

const rowKey = (r: SupplierBillRow) => `${r.storeId}|${r.account}|${r.alloc ? 1 : 0}`;

function addRow(list: SupplierBillRow[], r: SupplierBillRow) {
  if (!list.some((x) => rowKey(x) === rowKey(r))) list.push(r);
}

const billOf = (l: LedgerRowInput) => Object.values(l.months ?? {}).reduce((a, m) => a + Math.max(0, Number(m?.bill) || 0), 0);

/** 買掛一覧の行 → 仕入先ごとの振り分けの行 (何も書かない) */
export function planBillRows(db: Pick<Database, "suppliers" | "stores">, lines: LedgerRowInput[], accounts: readonly string[]): BillRowsPlan {
  const active = db.suppliers.filter((s) => s.active !== false);
  const by = new Map<string, SupplierBillRow[]>();
  const unmatched = new Set<string>();
  const badAccounts = new Set<string>();
  for (const l of lines) {
    if (!l.name.trim()) continue;
    const sup = supplierOfLedgerRow(active, l);
    if (!sup) {
      unmatched.add(l.code ? `${l.code} ${l.name}` : l.name);
      continue;
    }
    const account = normalizeBillAccount(l.account, accounts);
    if (!account) {
      if (l.account.trim() && !SKIP_ACCOUNTS.has(l.account.normalize("NFKC").trim())) badAccounts.add(l.account);
      continue;
    }
    const st = billRowStore(db.stores, l.storeRaw);
    if (!st.storeId) {
      unmatched.add(`${l.name} (店舗「${l.storeRaw}」)`);
      continue;
    }
    const list = by.get(sup.id) ?? [];
    const row: SupplierBillRow = { storeId: st.storeId, account, ...(st.alloc ? { alloc: true } : {}) };
    const same = list.find((x) => rowKey(x) === rowKey(row));
    if (same) same.share = (same.share ?? 0) + billOf(l);
    else list.push({ ...row, share: billOf(l) });
    by.set(sup.id, list);
  }
  // 行の割合 (この仕入先の請求額のうち。仕入のない行は 0。仕入が 1 円もなければ割合を持たない)
  for (const list of by.values()) {
    const total = list.reduce((a, r) => a + (r.share ?? 0), 0);
    for (const r of list) {
      if (total > 0) r.share = Math.round(((r.share ?? 0) / total) * 1000) / 1000;
      else delete r.share;
    }
  }
  return {
    suppliers: [...by.entries()].map(([supplierId, rows]) => {
      const s = db.suppliers.find((x) => x.id === supplierId)!;
      return { supplierId, name: s.name, rows, before: s.payProfile?.billRows ?? [] };
    }),
    unmatched: [...unmatched],
    badAccounts: [...badAccounts],
  };
}

/** 登録済みの行に足す (同じ店舗・科目の行は新しい行の割合。ほかの登録済みの行は残す。ファイルを 1 つずつ読み込むとき) */
export function mergeBillRows(before: SupplierBillRow[], next: SupplierBillRow[]): SupplierBillRow[] {
  const out = next.map((r) => ({ ...r }));
  for (const r of before) addRow(out, r);
  return out;
}

/** 振り分けの行を書く (mutate の中で呼ぶ)。変えた仕入先の数 */
export function applyBillRows(db: Pick<Database, "suppliers">, rows: { supplierId: string; rows: SupplierBillRow[] }[], now: string): string[] {
  const changed: string[] = [];
  for (const r of rows) {
    const s = db.suppliers.find((x) => x.id === r.supplierId);
    if (!s) continue;
    const before = JSON.stringify(s.payProfile?.billRows ?? []);
    const next = r.rows.slice(0, 40);
    if (before === JSON.stringify(next)) continue;
    s.payProfile = { ...(s.payProfile ?? {}), ...(next.length ? { billRows: next } : {}) };
    if (!next.length) delete s.payProfile.billRows;
    s.updatedAt = now;
    changed.push(s.id);
  }
  return changed;
}

export const billRowLabel = (db: Pick<Database, "stores">, r: SupplierBillRow): string => {
  const st = db.stores.find((s) => s.id === r.storeId);
  if (st?.kind === "hq") return r.alloc ? "本部按分" : "本部";
  return st?.shortName || st?.name || r.storeId;
};

/** 画面の文 (1 行「仕入先, 店舗, 科目」。取引先コードの順) */
export function billRowsText(db: Pick<Database, "suppliers" | "stores">): string {
  return db.suppliers
    .filter((s) => (s.payProfile?.billRows ?? []).length)
    .sort((a, b) => (Number(a.payProfile?.code) || 9999) - (Number(b.payProfile?.code) || 9999) || a.name.localeCompare(b.name, "ja"))
    .flatMap((s) => (s.payProfile!.billRows ?? []).map((r) => `${s.name}, ${billRowLabel(db, r)}, ${r.account}`))
    .join("\n");
}

/** 画面の文 → 仕入先ごとの行 (誤りの行は errors。書かれていない仕入先は含まない) */
export function parseBillRowsText(db: Pick<Database, "suppliers" | "stores">, text: string, accounts: readonly string[]): { rows: Map<string, SupplierBillRow[]>; errors: string[] } {
  const rows = new Map<string, SupplierBillRow[]>();
  const errors: string[] = [];
  const active = db.suppliers.filter((s) => s.active !== false);
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const parts = line.split(/[,，、\t]/).map((x) => x.trim());
    if (parts.length < 3) return void errors.push(`${i + 1} 行目: 「仕入先, 店舗, 科目」の形で書いてください`);
    const [name, storeRaw, accountRaw] = parts;
    const sup = active.find((s) => s.name === name || (s.payProfile?.code ?? "") === name) ?? supplierOfLedgerRow(active, { name });
    if (!sup) return void errors.push(`${i + 1} 行目: 仕入先「${name}」が見つかりません`);
    const st = billRowStore(db.stores, storeRaw);
    if (!st.storeId) return void errors.push(`${i + 1} 行目: 店舗「${storeRaw}」が分かりません`);
    const account = normalizeBillAccount(accountRaw, accounts);
    if (!account) return void errors.push(`${i + 1} 行目: 科目「${accountRaw}」は使えません`);
    const list = rows.get(sup.id) ?? [];
    const row: SupplierBillRow = { storeId: st.storeId, account, ...(st.alloc ? { alloc: true } : {}) };
    // 登録済みの行の割合 (買掛一覧から登録したときの share) は残す
    const prev = (sup.payProfile?.billRows ?? []).find((x) => rowKey(x) === rowKey(row));
    addRow(list, prev?.share !== undefined ? { ...row, share: prev.share } : row);
    rows.set(sup.id, list);
  });
  return { rows, errors };
}
