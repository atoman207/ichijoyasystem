/**
 * 請求書番号が同じ請求書かどうか (二重登録の確認で共通。import なし)
 * 毎回「1」「2」のような短い連番を書く仕入先があり、別々の現場の請求書が同じ番号になる (お客様のご連絡 2026-12-24)。
 * 3 桁までの数字だけの番号は、金額も同じときだけ同じ請求書とみなす (どちらかの金額が分からないときは同じとみなして確かめてもらう)
 */
export const isShortBillNo = (key: string) => /^\d+$/.test(key) && key.replace(/^0+/, "").length <= 3;

/** key・otherKey はそろえたあとの番号。amounts = 比べてよい金額 (今回御請求額・当月分) */
export function sameBillNo(key: string, otherKey: string, amounts: (number | undefined)[], otherAmounts: (number | undefined)[]): boolean {
  if (!key || key !== otherKey) return false;
  if (!isShortBillNo(key)) return true;
  const a = amounts.filter((x): x is number => x !== undefined);
  const b = otherAmounts.filter((x): x is number => x !== undefined);
  return !a.length || !b.length || a.some((x) => b.includes(x));
}
