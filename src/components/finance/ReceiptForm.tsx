"use client";

import { useState } from "react";
import clsx from "clsx";
import { Receipt } from "lucide-react";
import type { ReceiptPart } from "@/lib/db/types";
import { issueReceipt } from "@/lib/actions/receipts";
import { Button } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { HeadingFields, PartsAlerts, PartsFieldset, RecordExtras, receiptYen as yen, usePartRows } from "./receipt-fields";

/**
 * 領収書の発行 (支払方法ごとの内訳。お客様のご要望 2026-11-25「⑧」): 現金・商品券・カード・電子決済・振込・その他 (自由記載) の金額を入れ、
 * 合計が領収金額と合わないときは赤く知らせて発行できない。請求書の残り (二重発行) を超えるときも知らせる (サーバーでも確かめる)。
 * 宛名・敬称・但し書きはいつも出して直せる (お客様のご要望 2026-11-30「宛名が名字のみになっていたり」。名字だけのようなら nameHint で知らせる)
 */

export interface ReceiptFormProps {
  invoiceId: string;
  invoiceNumber: string;
  returnTo: string;
  total: number;
  paidAmount: number;
  /** あと何円まで発行できるか */
  remaining: number;
  amount: number;
  parts: ReceiptPart[];
  beforePayment: boolean;
  addressee: string;
  honorific: "様" | "御中";
  purpose: string;
  today: string;
  compact?: boolean;
  /** 「現金以外の入金も記録する」を出す (請求書の店舗の社員・本部・管理者)。現金は現金出納帳への記帳で確定 (2026-12-02) */
  canRecord?: boolean;
  /** 宛名が名字だけのよう (src/lib/receipts.ts の addresseeLooksPartial) */
  nameHint?: boolean;
  /** お客様の画面 (登録のお名前を直す) */
  customerHref?: string;
}

export function ReceiptForm(p: ReceiptFormProps) {
  const st = usePartRows(p.amount, p.parts, p.remaining);
  const { amount, changeAmount, parts } = st;
  // 現金以外の入金も記録する (まだ入金の記録が請求額に届いていないときの初期値はオン)。現金は現金出納帳に記帳したときに入金が確定する
  const [record, setRecord] = useState(Boolean(p.canRecord) && p.paidAmount < p.total);
  const hasCash = parts.some((x) => x.method === "cash" && x.amount > 0);
  const hasOther = parts.some((x) => x.method !== "cash" && x.amount > 0);

  if (p.remaining <= 0) return <p className="text-xs text-ink-3">この請求書 ({yen(p.total)}) の領収書はすべて発行済みです。作り直すときは、発行した領収書を取り消してから発行してください。</p>;

  return (
    <form action={issueReceipt} className={clsx("@container space-y-2.5", p.compact && "text-sm")} data-testid="receipt-form">
      <NoEnterSubmit />
      <input type="hidden" name="invoiceId" value={p.invoiceId} />
      <input type="hidden" name="returnTo" value={p.returnTo} />
      <input type="hidden" name="parts" value={JSON.stringify(parts)} />
      {p.beforePayment && <p className="rounded-lg bg-info-soft px-3 py-1.5 text-[11px] text-info-ink">入金の確定の前に発行します (納品・施工の日にお渡しする領収書)。現金は、お預かりしたあと現金出納帳に記帳すると入金が確定します。</p>}
      <HeadingFields addressee={p.addressee} honorific={p.honorific} purpose={p.purpose} nameHint={p.nameHint} customerHref={p.customerHref} />
      <div className="flex flex-wrap items-end gap-2">
        <label className="block">
          <span className="label">領収金額 (税込)</span>
          <input name="amount" inputMode="numeric" value={amount} onChange={(e) => changeAmount(e.target.value)} required className="field w-36 text-right tnum" aria-label="領収金額" />
        </label>
        <label className="block">
          <span className="label">領収日</span>
          <input type="date" name="issueDate" defaultValue={p.today} required className="field w-auto" />
        </label>
        <span className="pb-2 text-[11px] text-ink-3">
          請求 {yen(p.total)} · 入金の記録 {yen(p.paidAmount)} · 発行できる残り {yen(p.remaining)}
        </span>
      </div>

      <PartsFieldset st={st} />
      <PartsAlerts st={st} max={p.remaining} />

      {hasCash && (
        <p className="rounded-lg border border-warn/40 bg-warn-soft px-3 py-1.5 text-[11px] leading-relaxed text-warn-ink" data-testid="receipt-cash-plan">
          現金は領収書を発行しても入金予定のままです (後日集金・支払方法の変更があるため)。お預かりした現金を現金出納帳に記帳したときに、入金が確定して売掛金が消し込まれます。
        </p>
      )}
      {p.canRecord && p.paidAmount < p.total && hasOther && (
        <div className="rounded-lg border border-line bg-subtle/40 p-2 text-sm" data-testid="receipt-record">
          <label className="flex items-start gap-2">
            <input type="checkbox" name="alsoRecord" value="1" checked={record} onChange={(e) => setRecord(e.target.checked)} className="mt-1" />
            <span>
              現金以外 (カード・電子決済・商品券・振込など) の入金も記録する
              <span className="block text-[11px] text-ink-3">あとで領収書を取り消し・修正しても入金は記録し直さないので、二重に計上しません (内訳を直すときは入金の記録も一緒に直せます)。</span>
            </span>
          </label>
          {record && <RecordExtras parts={parts} cash={false} />}
        </div>
      )}

      <Button type="submit" size="sm" disabled={st.invalid} data-testid="receipt-submit">
        <Receipt />
        {record && hasOther ? `領収書を発行して入金を記録 (${p.invoiceNumber})` : `領収書を発行 (${p.invoiceNumber})`}
      </Button>
    </form>
  );
}
