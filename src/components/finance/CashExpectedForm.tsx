"use client";

import { useState } from "react";
import Link from "next/link";
import type { PaymentMethod } from "@/lib/db/types";
import { postCashReceipts } from "@/lib/actions/payments";
import { PendingButton } from "@/components/ui/PendingButton";
import { buttonClass } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { VoucherOwnOptions } from "./VoucherOwnOptions";

/**
 * 現金の入金予定の記帳 (現金出納帳の画面。お客様のご要望 2026-12-02「■2」「■4」「■5」)
 * 受け取った請求書を選び、現金 (現金出納帳に記帳する額) と、ほかの支払方法 (カード・電子決済・商品券・振込。2 つまで) の内訳を確かめて記帳する。
 * 例: 売上 30 万円 = 現金 10 万円 + カード 20 万円 → 現金出納帳には 10 万円だけ、カードは決済会社からの入金待ち (未収入金) になる。
 * 内訳の合計が請求の残りを超えると記帳できない (サーバーでも確かめる = src/lib/payments.ts の postExpectedCash)
 */
export interface ExpectedRow {
  invoiceId: string;
  number: string;
  customer: string;
  basis: "receipt" | "plan";
  basisText: string;
  amount: number;
  remaining: number;
  others: { method: PaymentMethod; amount: number }[];
}

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const num = (v: string) => {
  const n = Number(v.normalize("NFKC").replace(/[,，円¥\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n) : NaN;
};
const OTHER_METHODS: { id: PaymentMethod; label: string }[] = [
  { id: "card", label: "カード" },
  { id: "paypay", label: "電子決済 (PayPay など)" },
  { id: "voucher", label: "商品券" },
  { id: "transfer", label: "振込" },
  { id: "other", label: "その他" },
];

function Row({ r, canPost }: { r: ExpectedRow; canPost: boolean }) {
  const [on, setOn] = useState(false);
  const [cash, setCash] = useState(String(r.amount));
  const [parts, setParts] = useState<{ method: PaymentMethod; amount: string }[]>(() => [0, 1].map((i) => ({ method: r.others[i]?.method ?? (i === 0 ? "card" : "voucher"), amount: r.others[i] ? String(r.others[i].amount) : "" })));
  const [open, setOpen] = useState(r.others.length > 0);
  const [kind, setKind] = useState<"own" | "external">("own");
  const sum = (num(cash) || 0) + parts.reduce((a, p) => a + (num(p.amount) || 0), 0);
  const bad = [cash, ...parts.map((p) => p.amount)].some((v) => v.trim() && (Number.isNaN(num(v)) || num(v) < 0));
  const over = sum > r.remaining;
  const hasVoucher = parts.some((p) => p.method === "voucher" && num(p.amount) > 0);
  const set = (i: number, patch: Partial<{ method: PaymentMethod; amount: string }>) => setParts((ps) => ps.map((p, k) => (k === i ? { ...p, ...patch } : p)));
  return (
    <li className={`px-3 py-2 ${on ? "bg-accent-soft/30" : ""}`} data-testid="cash-expected-row">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {canPost && <input type="checkbox" name="invoiceId" value={r.invoiceId} checked={on} onChange={(e) => setOn(e.target.checked)} aria-label={`${r.number} の現金を記帳する`} />}
        <div className="min-w-0 flex-1">
          <Link href={`/invoices/${r.invoiceId}`} className="font-medium text-ink hover:underline">
            {r.customer} 様 <span className="text-xs font-normal text-ink-3">{r.number}</span>
          </Link>
          <div className="text-[11px] text-ink-3">
            <span className={r.basis === "receipt" ? "text-warn-ink" : undefined}>{r.basisText}</span> · 請求の残り {yen(r.remaining)}
          </div>
        </div>
        {canPost ? (
          <label className="flex items-center gap-1 text-xs text-ink-3">
            現金
            <input name={`amount:${r.invoiceId}`} inputMode="numeric" value={cash} onChange={(e) => { setCash(e.target.value); setOn(true); }} className="field w-28 text-right tnum" aria-label={`${r.number} の受け取った現金`} />
          </label>
        ) : (
          <span className="font-semibold tnum">{yen(r.amount)}</span>
        )}
      </div>
      {canPost && (
        <div className="mt-1 pl-6 text-xs">
          {!open ? (
            <button type="button" onClick={() => setOpen(true)} className="text-accent hover:underline">
              ＋ ほかの支払方法と組み合わせる (カード・電子決済・商品券・振込)
            </button>
          ) : (
            <div className="space-y-1.5 rounded-lg border border-line bg-subtle/40 p-2">
              <div className="text-[11px] text-ink-3">ほかの支払方法 (現金出納帳には記帳しません。カード・電子決済・換金する商品券は入金待ち = 未収入金になります)</div>
              {parts.map((p, i) => (
                <div key={i} className="flex flex-wrap items-center gap-1.5">
                  <select name={`om${i + 1}:${r.invoiceId}`} value={p.method} onChange={(e) => set(i, { method: e.target.value as PaymentMethod })} className="field h-8 w-auto py-1 text-xs" aria-label={`ほかの支払方法 ${i + 1}`}>
                    {OTHER_METHODS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <input name={`oa${i + 1}:${r.invoiceId}`} inputMode="numeric" value={p.amount} onChange={(e) => { set(i, { amount: e.target.value }); setOn(true); }} placeholder="金額" className="field h-8 w-28 py-1 text-right text-xs tnum" aria-label={`ほかの支払方法 ${i + 1} の金額`} />
                </div>
              ))}
              {hasVoucher && (
                <div className="space-y-1 border-t border-line pt-1.5">
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    <label className="flex items-center gap-1.5">
                      <input type="radio" name={`vk:${r.invoiceId}`} value="own" checked={kind === "own"} onChange={() => setKind("own")} />
                      自社の商品券 (畳プレミアム商品券など)
                    </label>
                    <label className="flex items-center gap-1.5">
                      <input type="radio" name={`vk:${r.invoiceId}`} value="external" checked={kind === "external"} onChange={() => setKind("external")} />
                      自治体などの商品券 (換金する)
                    </label>
                  </div>
                  {kind === "own" ? (
                    <>
                      <input name={`vb:${r.invoiceId}`} inputMode="numeric" placeholder="販売した額 (例: 額面 6 万円を 5 万円で販売 → 50000。空欄 = 額面)" className="field h-8 py-1 text-xs" aria-label="商品券を販売した額" />
                      <VoucherOwnOptions compact names={{ sold: `vs:${r.invoiceId}`, premium: `vp:${r.invoiceId}` }} />
                    </>
                  ) : (
                    <input name={`vi:${r.invoiceId}`} maxLength={60} placeholder="商品券の名前・発行元" className="field h-8 py-1 text-xs" aria-label="商品券の発行元" />
                  )}
                </div>
              )}
            </div>
          )}
          {on && (
            <div className={`mt-1 ${over || bad ? "font-medium text-critical-ink" : "text-ink-3"}`} data-testid="cash-expected-sum">
              {bad ? "金額は 0 以上の数字で入れてください。" : over ? `内訳の合計 ${yen(sum)} が請求の残り ${yen(r.remaining)} を超えています。` : `内訳の合計 ${yen(sum)}${sum < r.remaining ? ` (残り ${yen(r.remaining - sum)} は未入金のまま)` : " (全額 = 入金済みになります)"}`}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

export function CashExpectedForm({ rows, today, returnTo, canPost }: { rows: ExpectedRow[]; today: string; returnTo: string; canPost: boolean }) {
  return (
    <form action={postCashReceipts} className="space-y-2" data-testid="cash-expected-form">
      <NoEnterSubmit />
      <input type="hidden" name="returnTo" value={returnTo} />
      <ul className="divide-y divide-line rounded-lg border border-line text-sm">
        {rows.map((r) => (
          <Row key={r.invoiceId} r={r} canPost={canPost} />
        ))}
      </ul>
      {canPost && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="block">
            <span className="label">記帳の日 (受け取った日)</span>
            <input type="date" name="date" defaultValue={today} max={today} className="field w-auto" />
          </label>
          <PendingButton type="submit" className={buttonClass("primary", "sm")}>
            選んだ現金を確認して記帳 (入金を確定)
          </PendingButton>
        </div>
      )}
      <p className="text-[11px] leading-relaxed text-ink-3">
        受け取った分だけ選びます (後日集金・集金できなかった分はそのまま残ります)。金額・支払方法が予定と違うときは、現金の額を直し、「ほかの支払方法と組み合わせる」で内訳を入れてください。記帳のあとで間違いに気づいたときは、下の出納帳のその行の「訂正
        (取り消してやり直す)」で取り消すと、この一覧に戻ります。
      </p>
    </form>
  );
}
