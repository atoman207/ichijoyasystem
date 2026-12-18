import type { Database, PurchaseAccountSplit, PurchaseInvoice, StoreId } from "@/lib/db/types";
import { splitsOf } from "@/lib/payables/book";
import { followsNeighbor, rememberLines } from "./account-words";
import type { BillAllocation } from "./allocate";

/**
 * 人が直した店舗・科目を明細ごとに覚える (お客様のご指示 2026-12-18「■1」: 人が確認・修正した内容は、次回以降の振り分けに反映し、同じ確認を繰り返さない)。
 * ------------------------------------------------------------
 * 受信箱の明細の欄で選んだ店舗・科目は保存のときに覚えている (src/lib/actions/bill-auto.ts の saveBillLines)。
 * ここは、仕入請求書の登録の画面・登録のあとの内訳の変更で人が直した「店舗 × 科目」の内訳から、明細ごとの店舗・科目を逆にたどって覚える:
 *   - 内訳が 1 つ = すべての明細がその店舗・科目
 *   - 自動の振り分けの店舗・科目が内訳に残っている明細はそのまま (覚えない = 自動のまま当たる)
 *   - 自動の店舗・科目が内訳にない明細 (直された明細・決まらなかった明細) は、どの明細の自動の店舗・科目でもない内訳が 1 つだけのとき、その内訳
 * 送料・手数料・値引きの行・金額のない行は覚えない (同じ請求書のほかの明細に合わせるため)。覚えた数を返す (mutate の中で呼ぶ)
 */
export function learnFromSplits(db: Database, alloc: BillAllocation | undefined, supplierId: string | undefined, splits: PurchaseAccountSplit[], userId: string, now: string): number {
  if (!alloc || !supplierId || !splits.length) return 0;
  const key = (s: { storeId?: StoreId; account?: string }) => `${s.storeId}|${s.account}`;
  const finals = new Set(splits.map(key));
  const lines = alloc.lines.filter((l) => l.amount !== 0 && !followsNeighbor(l.name) && l.name.trim() && l.storeWhy !== "選択");
  const explained = new Set(lines.filter((l) => l.storeId && l.account && finals.has(key(l))).map(key));
  const rest = [...finals].filter((k) => !explained.has(k));
  const rows: { name: string; storeId: StoreId; account: string }[] = [];
  for (const l of lines) {
    const auto = l.storeId && l.account ? key(l) : "";
    if (auto && finals.has(auto)) continue;
    const target = finals.size === 1 ? [...finals][0] : rest.length === 1 ? rest[0] : undefined;
    if (!target) continue;
    const [storeId, ...acc] = target.split("|");
    rows.push({ name: l.name, storeId, account: acc.join("|") });
  }
  rememberLines(db, supplierId, rows, userId, now);
  return rows.length;
}

/** 仕入請求書の最終の内訳で覚える (取込書類の明細から。受信箱の請求書でなければ何もしない) */
export function learnFromPurchase(db: Database, alloc: BillAllocation | undefined, p: Pick<PurchaseInvoice, "supplierId" | "splits" | "storeId" | "account" | "amount">, userId: string, now: string): number {
  return learnFromSplits(db, alloc, p.supplierId, splitsOf(p), userId, now);
}

