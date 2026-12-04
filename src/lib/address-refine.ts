import { addressMatch, addressParts } from "@/lib/customer-match";

/**
 * 既存のお客様に紐付けたときの住所の補完 (お客様のご要望 2026-12-04「■6」)
 * ------------------------------------------------------------
 * 最初の問い合わせではお名前・電話番号・町名までしか分からず、次の問い合わせで番地まで分かったとき、紐付けたお客様の
 * 登録の住所を新しく分かった住所で補う。
 *   fill    = 登録の住所が空欄 / 番地のない同じ町名 (「合志市野々島」→「野々島5525-1」) / 同じ番地で号が足りない (「5525」→「5525-1」) /
 *             同じ番地で部屋番号がない → 確認なしで補う
 *   differs = 登録の住所と違う (別の番地・別の町名) → 画面で確認してから更新する
 *   undefined = 同じ住所・聞いた住所のほうが大まか (町名だけ・号の省略) → 何もしない
 * データは変えない (純粋関数。画面の部品からも読める)。補う処理は src/lib/customer-basics-update.ts の applyCustomerBasics
 */
export type AddressRefine = "fill" | "differs";

export function addressRefine(current: string | undefined | null, incoming: string | undefined | null): AddressRefine | undefined {
  const inc = (incoming ?? "").trim();
  const pi = addressParts(inc);
  if (!inc || (!pi.town && !pi.num)) return undefined;
  const cur = (current ?? "").trim();
  if (!cur) return "fill";
  const pc = addressParts(cur);
  const m = addressMatch(cur, inc);
  if (m === "exact") return pi.room && !pc.room ? "fill" : undefined;
  // 聞いた住所に番地がない (町名だけ) → 番地のある登録の住所を町名だけにはしない。何もしない
  if (!pi.num) return undefined;
  if (m === "town" && !pc.num) return "fill";
  if (m === "partial") return pi.num.length > pc.num.length ? "fill" : undefined;
  return "differs";
}
