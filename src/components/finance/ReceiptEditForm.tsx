"use client";

import { useState } from "react";
import clsx from "clsx";
import { PencilLine } from "lucide-react";
import type { ReceiptPart } from "@/lib/db/types";
import { sameParts } from "@/lib/receipts";
import { reviseReceipt } from "@/lib/actions/receipts";
import { Button } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { HeadingFields, PartsAlerts, PartsFieldset, RecordExtras, receiptYen as yen, usePartRows } from "./receipt-fields";

/**
 * 発行した領収書の修正 (お客様のご要望 2026-11-30「宛名が名字のみ・支払いの内訳の誤り → 発行後も宛名・支払い内訳等を編集」)。
 * 宛名・敬称・但し書き・領収日・領収金額・お支払の内訳・備考。まだ印刷していなければ同じ番号のまま、印刷していれば新しい番号で発行し直す
 * (処理は src/lib/actions/receipts.ts の reviseReceipt)。領収書の内訳で記録した入金は、権限があれば一緒に直す
 */

export interface ReceiptEditProps {
  receiptId: string;
  number: string;
  returnTo: string;
  addressee: string;
  honorific: "様" | "御中";
  purpose: string;
  issueDate: string;
  amount: number;
  parts: ReceiptPart[];
  note?: string;
  /** この領収書で発行できる上限 (請求書の金額 − ほかの有効な領収書) */
  max: number;
  /** 印刷 (出力) した回数。0 = 同じ番号のまま直す */
  printed: number;
  /** この領収書の内訳で記録した入金 */
  links?: { total: number; text: string; methods: string[] };
  /** 入金の記録も一緒に直せるか (金額が同じとき / 金額を変えるとき) */
  fix?: { same: boolean; changed: boolean; reason?: string };
  nameHint?: boolean;
  customerHref?: string;
  defaultOpen?: boolean;
}

export function ReceiptEditForm(p: ReceiptEditProps) {
  const [open, setOpen] = useState(Boolean(p.defaultOpen));
  return (
    <details open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)} className="w-full text-[11px]" data-testid="receipt-edit">
      <summary className="cursor-pointer font-medium text-accent">
        <PencilLine className="mr-1 inline h-3.5 w-3.5" aria-hidden />
        宛名・内訳・金額を直す
      </summary>
      {open && <EditBody {...p} />}
    </details>
  );
}

function EditBody(p: ReceiptEditProps) {
  const st = usePartRows(p.amount, p.parts, p.max);
  const money = st.total !== p.amount || !sameParts(st.parts, p.parts);
  const amountChanged = Number.isFinite(st.total) && st.total !== p.amount;
  const canFix = p.links ? (amountChanged ? p.fix?.changed : p.fix?.same) : false;
  const [fixOn, setFixOn] = useState(true);
  return (
    <form action={reviseReceipt.bind(null, p.receiptId)} className="@container mt-1.5 space-y-2.5 rounded-lg bg-subtle/60 p-2.5 text-sm">
      <NoEnterSubmit />
      <input type="hidden" name="returnTo" value={p.returnTo} />
      <input type="hidden" name="parts" value={JSON.stringify(st.parts)} />
      <p className={clsx("rounded-lg px-3 py-1.5 text-[11px] leading-relaxed", p.printed ? "bg-warn-soft text-warn-ink" : "bg-info-soft text-info-ink")}>
        {p.printed
          ? `この領収書 (${p.number}) は印刷済み (${p.printed} 回) のため、直すと前の領収書を取り消して新しい番号で発行し直します。お客様にお渡しした前の領収書は回収してください。`
          : `まだ印刷していないため、同じ番号 (${p.number}) のまま直します。`}
      </p>
      <HeadingFields addressee={p.addressee} honorific={p.honorific} purpose={p.purpose} nameHint={p.nameHint} customerHref={p.customerHref} />
      <div className="flex flex-wrap items-end gap-2">
        <label className="block">
          <span className="label">領収金額 (税込)</span>
          <input name="amount" inputMode="numeric" value={st.amount} onChange={(e) => st.changeAmount(e.target.value)} required className="field w-36 text-right tnum" aria-label="領収金額" />
        </label>
        <label className="block">
          <span className="label">領収日</span>
          <input type="date" name="issueDate" defaultValue={p.issueDate} required className="field w-auto" />
        </label>
        <span className="pb-2 text-[11px] text-ink-3">この領収書で発行できる上限 {yen(p.max)}</span>
      </div>
      <PartsFieldset st={st} />
      <PartsAlerts st={st} max={p.max} />
      <label className="block">
        <span className="label">備考 (社内のメモ。印字しません)</span>
        <input name="note" defaultValue={p.note ?? ""} maxLength={200} className="field" />
      </label>

      {p.links && money && (
        <div className="rounded-lg border border-line bg-panel p-2 text-[13px]" data-testid="receipt-edit-payments">
          <p className="text-[11px] text-ink-2">この領収書の内訳で記録した入金: {p.links.text} (合計 {yen(p.links.total)})</p>
          {canFix ? (
            <>
              <label className="mt-1 flex items-start gap-2">
                <input type="checkbox" name="fixPayments" value="1" checked={fixOn} onChange={(e) => setFixOn(e.target.checked)} className="mt-1" />
                <span>
                  入金の記録もこの内訳に直す
                  <span className="block text-[11px] text-ink-3">前の入金を取り消して、新しい内訳で記録し直します (現金出納帳に記帳した現金は打ち消しの行を入れ、記録し直す現金は今日の日付で記帳します)。</span>
                </span>
              </label>
              {fixOn && <RecordExtras parts={st.parts} cash={!p.links.methods.includes("cash")} voucher={!p.links.methods.includes("voucher")} />}
            </>
          ) : (
            <p className="mt-1 text-[11px] text-warn-ink">入金の記録はそのままになります。{p.fix?.reason ?? ""} 請求書の画面の入金履歴で取り消して登録し直してください (店長・本部・管理者)。</p>
          )}
        </div>
      )}

      <Button type="submit" size="sm" disabled={st.invalid} data-testid="receipt-edit-submit">
        {p.printed ? "直した内容で発行し直す" : "直した内容で保存する"}
      </Button>
    </form>
  );
}
