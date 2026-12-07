"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { settleCashlessPayout } from "@/lib/actions/cashless";
import { PendingButton } from "@/components/ui/PendingButton";
import { buttonClass } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/**
 * 決済会社からの入金 (振込) 1 回にまとめる取引を選んで消し込む (PayPay・カードの照合)。
 * 選んだ取引の合計 (売上) と通帳の振込金額の差 = 実際の手数料、手数料率から計算した手数料と比べる
 */
export interface PayoutPickRow {
  txnId: string;
  date: string;
  time?: string;
  store: string;
  /** 請求書 (以前の売上の行にはない) */
  invoiceId?: string;
  invoiceNumber?: string;
  customer: string;
  /** 以前の売上 (このシステムを使い始める前の決済。以前のシステムで売上・売掛金を計上済み) */
  legacy?: boolean;
  amount: number;
  picked: boolean;
  canSettle: boolean;
}

const yen = (n: number) => `${n < 0 ? "−" : ""}¥${Math.abs(Math.round(n)).toLocaleString("ja-JP")}`;

export function CashlessPayoutPicker({ payoutId, deposit, statementGross, rate, tax = false, rows, returnTo }: { payoutId: string; deposit: number; statementGross?: number; rate?: number; tax?: boolean; rows: PayoutPickRow[]; returnTo: string }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(rows.filter((r) => r.picked && r.canSettle).map((r) => r.txnId)));
  const sel = rows.filter((r) => picked.has(r.txnId));
  const gross = sel.reduce((a, r) => a + r.amount, 0);
  const actualFee = gross - deposit;
  // 手数料 (税抜の率) + 消費税 (設定。model.ts の expectedFeeOf と同じ計算)
  const base = rate !== undefined ? Math.round((gross * rate) / 100) : undefined;
  const expectedFee = base !== undefined ? (tax ? base + Math.floor(base * 0.1) : base) : undefined;
  const diff = expectedFee !== undefined ? actualFee - expectedFee : undefined;
  const allOn = rows.length > 0 && rows.every((r) => !r.canSettle || picked.has(r.txnId));
  const toggle = (id: string) =>
    setPicked((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const warn = useMemo(() => {
    if (!sel.length) return "まとめる取引を選んでください。";
    if (actualFee < 0) return "通帳の振込金額が、選んだ取引の合計より多くなっています。選び忘れた取引がないか確かめてください。";
    if (statementGross !== undefined && statementGross !== gross) return `明細の売上金額 (${yen(statementGross)}) と、選んだ取引の合計が ${yen(gross - statementGross)} 違います。`;
    if (diff !== undefined && Math.abs(diff) > Math.max(10, Math.round(gross * 0.002))) return `手数料率から計算した手数料と ${yen(diff)} 違います。選んだ取引と、明細の手数料を確かめてください。`;
    return undefined;
  }, [sel.length, actualFee, statementGross, gross, diff]);

  if (!rows.length) return <p className="rounded-xl border border-line bg-panel px-4 py-6 text-center text-sm text-ink-3">この入金にまとめられる取引はありません (入金の記録とひも付いた、決済会社からの入金待ちの取引がありません)。先に「取引の照合」で入金の記録とひも付けてください。</p>;
  return (
    <form action={settleCashlessPayout} className="space-y-3" data-testid="cashless-payout-settle">
      <NoEnterSubmit />
      <input type="hidden" name="payout" value={payoutId} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {sel.map((r) => (
        <input key={r.txnId} type="hidden" name="txn" value={r.txnId} />
      ))}
      <div className="overflow-x-auto rounded-xl border border-line bg-panel">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-subtle text-left text-xs text-ink-3">
            <tr>
              <th className="px-3 py-2">
                <input type="checkbox" checked={allOn} onChange={() => setPicked(allOn ? new Set() : new Set(rows.filter((r) => r.canSettle).map((r) => r.txnId)))} aria-label="すべて選ぶ" className="h-4 w-4" />
              </th>
              <th className="px-3 py-2">決済の日時</th>
              <th className="px-3 py-2">店舗</th>
              <th className="px-3 py-2">請求書</th>
              <th className="px-3 py-2 text-right">金額</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.txnId} className="border-t border-line/60">
                <td className="px-3 py-1.5">
                  <input type="checkbox" checked={picked.has(r.txnId)} disabled={!r.canSettle} onChange={() => toggle(r.txnId)} aria-label={`${r.date} の決済を選ぶ`} className="h-4 w-4" />
                </td>
                <td className="px-3 py-1.5 text-xs tnum">
                  {r.date} {r.time ?? ""}
                </td>
                <td className="px-3 py-1.5 text-xs">{r.store}</td>
                <td className="px-3 py-1.5 text-xs">
                  {r.invoiceId ? (
                    <>
                      <Link href={`/invoices/${r.invoiceId}`} className="font-mono text-accent hover:underline">{r.invoiceNumber}</Link> {r.customer}
                    </>
                  ) : r.legacy ? (
                    <span className="text-ink-2">以前の売上 (12/1 より前の決済。以前のシステムで計上済み)</span>
                  ) : (
                    "-"
                  )}
                </td>
                <td className="px-3 py-1.5 text-right tnum">{yen(r.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <dl className="grid grid-cols-2 gap-2 rounded-xl border border-line bg-subtle p-3 text-sm @3xl:grid-cols-5" data-testid="cashless-payout-summary">
        <div>
          <dt className="text-[11px] text-ink-3">選んだ取引 ({sel.length} 件) の合計</dt>
          <dd className="font-medium tnum">{yen(gross)}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-ink-3">通帳の振込金額</dt>
          <dd className="font-medium tnum">{yen(deposit)}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-ink-3">実際の手数料など (差額)</dt>
          <dd className="font-medium tnum">{yen(actualFee)}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-ink-3">手数料率から計算した手数料{rate !== undefined ? ` (${rate}%${tax ? " + 消費税" : ""})` : ""}</dt>
          <dd className="tnum">{expectedFee !== undefined ? yen(expectedFee) : "率の設定なし"}</dd>
        </div>
        <div>
          <dt className="text-[11px] text-ink-3">差</dt>
          <dd className={`tnum ${diff ? "font-medium text-warn-ink" : ""}`}>{diff !== undefined ? yen(diff) : "-"}</dd>
        </div>
      </dl>
      {warn && <p className="text-xs text-warn-ink">{warn}</p>}
      {sel.some((r) => r.legacy) && <p className="text-xs text-ink-2">以前の売上の取引は、以前のシステムで計上した売掛金の回収として記録します (このシステムの売上・未収入金には入りません。手数料は振込 1 回分の全体)。</p>}
      <div className="flex justify-end">
        <PendingButton type="submit" disabled={!sel.length || actualFee < 0} className={buttonClass("primary")}>
          選んだ {sel.length} 件をこの入金でまとめて消込
        </PendingButton>
      </div>
    </form>
  );
}
