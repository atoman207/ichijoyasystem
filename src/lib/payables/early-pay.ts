import type { Database } from "@/lib/db/types";
import { bankLines } from "@/lib/bank/lines";
import { lineLooksLike } from "@/lib/payables/carryover";

/**
 * 支払条件より早く個別に振り込んだ支払の二重払いを防ぐ (お客様のご質問 2026-12-13「■7」)
 * ------------------------------------------------------------
 * 個別の振込は、銀行の明細を取り込んで照合したときに仕入請求書が支払完了になり、支払予定表・総合振込の候補から外れる。
 * 照合の前 (明細をまだ取り込んでいない・取り込んだが照合していない) は外れないため、総合振込を作る画面で
 *  ① 取り込んだ銀行の明細の最後の日が古い
 *  ② 候補の仕入先の名前に近い、まだ照合していない出金がある
 * を知らせる。
 */
export interface EarlyPayWarning {
  /** 取り込んだ銀行の明細の最後の日 (なければ undefined) */
  bankUntil?: string;
  stale: boolean;
  /** 仕入先ごとの、まだ照合していない出金 */
  suppliers: { supplierId: string; name: string; lines: { date: string; amount: number; text: string }[] }[];
}

const BULK_WORDS = /総合振込|ソウゴウフリコミ|フリコミブン|振込分/;
const FEE_LINE = /手数料|テスウリヨウ|テスウリョウ/;
const dayGap = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

export function earlyPayWarnings(db: Pick<Database, "suppliers" | "settings">, candidates: { supplierId: string; name: string; invoices: { invoiceDate: string }[] }[], today: string, staleDays = 3): EarlyPayWarning {
  const all = bankLines(db.settings).filter((l) => l.date <= today);
  const bankUntil = all.reduce((m, l) => (l.date > m ? l.date : m), "") || undefined;
  const stale = !bankUntil || dayGap(bankUntil, today) > staleDays;
  const out: EarlyPayWarning["suppliers"] = [];
  for (const c of candidates) {
    const s = db.suppliers.find((x) => x.id === c.supplierId);
    const from = c.invoices.map((i) => i.invoiceDate).sort()[0];
    if (!s || !from) continue;
    const lines = all
      .filter((l) => l.dir === "out" && !l.match && l.date >= from)
      .filter((l) => {
        const text = `${l.payer ?? ""} ${l.description}`.normalize("NFKC");
        return !BULK_WORDS.test(text) && !FEE_LINE.test(text) && lineLooksLike(l, s);
      })
      .map((l) => ({ date: l.date, amount: l.amount, text: (l.payer || l.description).trim() }));
    if (lines.length) out.push({ supplierId: c.supplierId, name: c.name, lines });
  }
  return { ...(bankUntil ? { bankUntil } : {}), stale, suppliers: out };
}
