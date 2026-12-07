import type { Database } from "@/lib/db/types";
import { ACCOUNTING_LABEL, accountingSettings, buildJournal } from "@/lib/accounting";
import { usedAccounts } from "@/lib/accounting-epson";
import { toDateKey } from "@/lib/format";

/**
 * エプソンの科目コードを入れる対象: システムの仕訳に出てくる科目と部門 (accounting-epson-master.ts の突き合わせ・記入用の一覧)
 * 科目 = 会計の設定の科目 (消費税の区分を除く) + 直近 13 か月の仕訳に出てきた科目、部門 = 店舗名
 */
export function epsonSystemNames(db: Database, today = new Date()): { accounts: string[]; departments: string[] } {
  const s = accountingSettings(db);
  const names = new Set<string>();
  for (const k of Object.keys(ACCOUNTING_LABEL) as (keyof typeof ACCOUNTING_LABEL)[]) {
    if (k.startsWith("tax")) continue;
    const v = s[k];
    if (typeof v === "string" && v.trim()) names.add(v.trim());
  }
  const from = toDateKey(new Date(today.getFullYear(), today.getMonth() - 12, 1));
  for (const n of usedAccounts(buildJournal(db, { from, to: toDateKey(today) }))) names.add(n);
  return {
    accounts: [...names].sort((a, b) => a.localeCompare(b, "ja")),
    departments: db.stores.map((st) => st.name),
  };
}
