import type { Database, PurchaseAccountSplit, PurchaseInvoice, StoreId, Supplier, SupplierFixedLine } from "@/lib/db/types";

/**
 * 毎月定額で請求書のない支払 (お客様のご説明 2026-12-05「栄工業団地は、ダスキン・ALSOK・ガスの代金に、毎月定額の一般賦課金 35,000 円と
 * 固定資産税 4,676 円を合算した金額を、買掛支払管理ファイルに入力している」)
 * ------------------------------------------------------------
 * - 仕入先の payProfile.fixedLines に 名前・金額 (税込)・勘定科目・店舗 を持つ (仕入先の画面の「毎月定額の支払 (請求書なし)」)
 * - 毎月、請求書の到着チェックに「定額分」の行を出し、「定額分を登録」で仕入請求書の登録の画面に 明細・金額・科目の内訳 を入れて開く
 *   (登録・支払の承認・支払は ふつうの仕入請求書と同じ)。届いた請求書と同じ仕入先なので、支払予定表・総合振込では 1 つの振込にまとまる
 * - 登録済みかは、請求書番号 (定額-YYYY-MM) で見る
 * import は型だけ (画面・テストから使う)
 */

export const FIXED_REF_PREFIX = "定額-";
export const fixedRef = (month: string) => `${FIXED_REF_PREFIX}${month}`;

export const fixedTotal = (lines: SupplierFixedLine[] | undefined) => (lines ?? []).reduce((a, l) => a + l.amount, 0);

/** 画面の欄の文字 (1 行 1 件「名前, 金額, 勘定科目[, 店舗]」) */
export function fixedLinesText(lines: SupplierFixedLine[] | undefined, stores: Pick<Database["stores"][number], "id" | "name">[] = []): string {
  return (lines ?? []).map((l) => [l.label, l.amount, l.account, l.storeId ? stores.find((s) => s.id === l.storeId)?.name ?? l.storeId : ""].filter((x) => x !== "").join(", ")).join("\n");
}

/** 欄の文字を読む (読めない行は bad に) */
export function parseFixedLines(text: string, accounts: readonly string[], stores: Pick<Database["stores"][number], "id" | "name" | "shortName">[] = []): { lines: SupplierFixedLine[]; bad: string[] } {
  const lines: SupplierFixedLine[] = [];
  const bad: string[] = [];
  for (const raw of (text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    // 区切りのカンマと金額の桁区切り (35,000) を分ける: 数字 1〜3 桁の次が 3 桁の数字なら 1 つの金額
    const tokens = line.split(/[,，、\t]/).map((x) => x.trim());
    const parts: string[] = [];
    for (const t of tokens) {
      const prev = parts[parts.length - 1];
      if (prev !== undefined && /^[¥￥]?\d{1,3}(,\d{3})*$/.test(prev.normalize("NFKC")) && /^\d{3}円?$/.test(t.normalize("NFKC"))) parts[parts.length - 1] = `${prev},${t}`;
      else parts.push(t);
    }
    const label = parts[0]?.slice(0, 40);
    const amount = Number((parts[1] ?? "").normalize("NFKC").replace(/[,円¥\s]/g, ""));
    const account = parts[2] ?? "";
    const storeName = parts[3] ?? "";
    const store = storeName ? stores.find((s) => s.id === storeName || s.name === storeName || s.shortName === storeName || s.name.replace(/店$/, "") === storeName.replace(/店$/, "")) : undefined;
    if (!label || !Number.isInteger(amount) || amount <= 0 || amount > 100_000_000 || !accounts.includes(account) || (storeName && !store)) {
      bad.push(line);
      continue;
    }
    lines.push({ label, amount, account, ...(store ? { storeId: store.id } : {}) });
  }
  if (lines.length > 10) bad.push("11 行目から (10 行まで)");
  return { lines: lines.slice(0, 10), bad };
}

const monthEnd = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/** 仕入請求書の登録の画面の初期値 (その月の末日の請求日・明細 = 定額の行・内訳 = 店舗 × 科目) */
export function fixedDraft(s: Pick<Supplier, "id" | "name" | "payProfile">, month: string, defaultStore: StoreId): { supplierId: string; invoiceDate: string; supplierInvoiceNo: string; amount: number; description: string; storeId: StoreId; account: string; items: { name: string; qty: number; unit: string; unitPrice: number }[]; splits?: PurchaseAccountSplit[] } | undefined {
  const lines = s.payProfile?.fixedLines ?? [];
  if (!lines.length) return undefined;
  const group = new Map<string, PurchaseAccountSplit>();
  for (const l of lines) {
    const storeId = l.storeId ?? defaultStore;
    const k = `${storeId}|${l.account}`;
    const g = group.get(k) ?? group.set(k, { storeId, account: l.account, amount: 0 }).get(k)!;
    g.amount += l.amount;
  }
  const splits = [...group.values()];
  const head = splits.reduce((a, x) => (x.amount > a.amount ? x : a), splits[0]);
  return {
    supplierId: s.id,
    invoiceDate: monthEnd(month),
    supplierInvoiceNo: fixedRef(month),
    amount: fixedTotal(lines),
    description: `毎月定額 (請求書なし): ${lines.map((l) => l.label).join("・")}`,
    storeId: head.storeId,
    account: head.account,
    items: lines.map((l) => ({ name: l.label, qty: 1, unit: "式", unitPrice: l.amount })),
    ...(splits.length > 1 ? { splits } : {}),
  };
}

export interface FixedRow {
  supplier: Supplier;
  total: number;
  /** その月の定額分の仕入請求書 (請求書番号 定額-YYYY-MM) */
  purchase?: PurchaseInvoice;
}

/** その月の定額分の状況 (定額の行のある有効な仕入先) */
export function fixedRows(db: Pick<Database, "suppliers" | "purchases">, month: string): FixedRow[] {
  const ref = fixedRef(month);
  return db.suppliers
    .filter((s) => s.active !== false && (s.payProfile?.fixedLines?.length ?? 0) > 0)
    .map((s) => ({ supplier: s, total: fixedTotal(s.payProfile!.fixedLines), purchase: (db.purchases as PurchaseInvoice[]).find((p) => p.supplierId === s.id && p.status !== "rejected" && p.supplierInvoiceNo === ref) }));
}
