"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { settlePaymentsBulk } from "@/lib/actions/payments";
import { PendingButton } from "@/components/ui/PendingButton";
import { buttonClass } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/**
 * 決済会社からの入金・商品券の換金のまとめての消込 (お客様のご要望 2026-11-29「■1 入金状況・消込処理」)
 * 決済会社 (カード・電子決済) は複数の案件分をまとめて振り込むので、通帳の 1 回の入金に含まれる案件を選んで一度に消し込む。
 * 手数料は案件ごとに登録しない。選んだ合計 (入金の対象額) と実際に通帳に入った金額の差 = 支払手数料などとして、1 回の振込の記録に残す
 * (src/lib/settlements.ts。お客様のご要望 2026-12-02「■6」: 対象額・手数料・実際の銀行入金額が分かること)
 */
export interface SettleRow {
  id: string;
  date: string;
  invoiceId: string;
  invoiceNumber: string;
  customer: string;
  store: string;
  method: "card" | "paypay" | "voucher" | "premium";
  methodLabel: string;
  amount: number;
  canSettle: boolean;
}

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const GROUPS: { id: "all" | "card" | "paypay" | "voucher" | "premium"; label: string }[] = [
  { id: "all", label: "すべて" },
  { id: "card", label: "クレジットカード" },
  { id: "paypay", label: "電子決済 (PayPay など)" },
  { id: "voucher", label: "商品券 (換金待ち)" },
  { id: "premium", label: "商品券のプレミアム分" },
];

export function SettleBulk({ rows, today, returnTo }: { rows: SettleRow[]; today: string; returnTo: string }) {
  const [group, setGroup] = useState<(typeof GROUPS)[number]["id"]>("all");
  const [until, setUntil] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [deposit, setDeposit] = useState("");
  const shown = useMemo(() => rows.filter((r) => (group === "all" || r.method === group) && (!until || r.date <= until)), [rows, group, until]);
  const sel = shown.filter((r) => picked.has(r.id));
  const sum = sel.reduce((a, r) => a + r.amount, 0);
  const dep = Number(deposit.normalize("NFKC").replace(/[,，円¥\s]/g, ""));
  const fee = deposit.trim() && Number.isFinite(dep) ? sum - dep : undefined;
  const toggle = (id: string) => setPicked((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });
  const allOn = shown.length > 0 && shown.every((r) => !r.canSettle || picked.has(r.id));
  if (!rows.length) return <p className="rounded-xl border border-line bg-panel px-4 py-6 text-center text-sm text-ink-3">決済会社からの入金待ち・換金待ちの入金はありません。</p>;
  return (
    <form action={settlePaymentsBulk} className="space-y-3" data-testid="settle-bulk">
      <NoEnterSubmit />
      <input type="hidden" name="returnTo" value={returnTo} />
      {sel.map((r) => (
        <input key={r.id} type="hidden" name="paymentId" value={r.id} />
      ))}
      <div className="flex flex-wrap items-end gap-2 rounded-xl border border-line bg-panel p-3">
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="方法">
          {GROUPS.map((g) => (
            <button key={g.id} type="button" role="radio" aria-checked={group === g.id} onClick={() => setGroup(g.id)} className={`h-8 rounded-full border px-3 text-xs font-medium ${group === g.id ? "border-accent bg-accent text-white" : "border-line bg-panel text-ink hover:bg-subtle"}`}>
              {g.label} ({rows.filter((r) => g.id === "all" || r.method === g.id).length})
            </button>
          ))}
        </div>
        <label className="block">
          <span className="text-[11px] text-ink-3">受領日がこの日まで (決済会社の締め日など)</span>
          <input type="date" value={until} onChange={(e) => setUntil(e.target.value)} className="field h-8 w-auto py-1 text-sm" />
        </label>
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-panel">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-subtle text-left text-xs text-ink-3">
            <tr>
              <th className="px-3 py-2">
                <input type="checkbox" checked={allOn} onChange={() => setPicked(allOn ? new Set() : new Set(shown.filter((r) => r.canSettle).map((r) => r.id)))} aria-label="表示している入金をすべて選ぶ" />
              </th>
              <th className="px-3 py-2">受領日</th>
              <th className="px-3 py-2">請求番号</th>
              <th className="px-3 py-2">お客様</th>
              <th className="px-3 py-2">店舗</th>
              <th className="px-3 py-2">方法</th>
              <th className="px-3 py-2 text-right">金額</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id} className={`border-t border-line ${picked.has(r.id) ? "bg-accent-soft/40" : ""}`}>
                <td className="px-3 py-1.5">{r.canSettle && <input type="checkbox" checked={picked.has(r.id)} onChange={() => toggle(r.id)} aria-label={`${r.invoiceNumber} を選ぶ`} />}</td>
                <td className="px-3 py-1.5 text-xs tnum">{r.date.replaceAll("-", "/")}</td>
                <td className="px-3 py-1.5 font-mono text-xs">
                  <Link href={`/invoices/${r.invoiceId}`} className="text-accent hover:underline">
                    {r.invoiceNumber}
                  </Link>
                </td>
                <td className="px-3 py-1.5">{r.customer}</td>
                <td className="px-3 py-1.5 text-xs">{r.store}</td>
                <td className="px-3 py-1.5 text-xs">{r.methodLabel}</td>
                <td className="px-3 py-1.5 text-right tnum">{yen(r.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-accent/40 bg-accent-soft/30 p-3">
        <div className="text-sm">
          選んだ入金 <span className="font-semibold tnum">{sel.length} 件 {yen(sum)}</span>
        </div>
        <label className="block">
          <span className="label">通帳に入った日</span>
          <input type="date" name="settledOn" defaultValue={today} className="field w-auto" />
        </label>
        <label className="block">
          <span className="label">実際に通帳に入った金額</span>
          <input name="deposit" inputMode="numeric" value={deposit} onChange={(e) => setDeposit(e.target.value)} placeholder="例: 600000" className="field w-36 text-right tnum" />
        </label>
        <label className="block">
          <span className="label">メモ (任意)</span>
          <input name="memo" maxLength={200} placeholder="例: 11 月後半分の支払明細" className="field w-56" />
        </label>
        {fee !== undefined && (
          <div className={`text-xs ${fee === 0 ? "text-good-ink" : fee < 0 ? "font-medium text-critical-ink" : "text-warn-ink"}`} data-testid="settle-fee">
            {fee === 0 ? "入金の対象額と一致 (手数料なし)" : fee < 0 ? `通帳の金額が選んだ合計より ${yen(-fee)} 多くなっています (選び忘れた入金がないか確かめてください)` : `入金の対象額 ${yen(sum)} − 銀行入金額 ${yen(dep)} = 支払手数料など ${yen(fee)} (記録に残し、月次の表・会計データに出します)`}
          </div>
        )}
        <PendingButton type="submit" disabled={!sel.length} className={buttonClass("primary", "md")}>
          選んだ入金をまとめて消し込む
        </PendingButton>
      </div>
    </form>
  );
}
