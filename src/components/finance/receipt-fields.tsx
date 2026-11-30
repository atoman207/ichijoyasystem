"use client";

import { useState } from "react";
import clsx from "clsx";
import { Plus, TriangleAlert, X } from "lucide-react";
import Link from "@/components/ui/Link";
import type { ReceiptMethod, ReceiptPart } from "@/lib/db/types";
import { RECEIPT_METHODS, RECEIPT_METHOD_LABEL } from "@/lib/receipts";

/**
 * 領収書の入力欄 (発行 ReceiptForm と発行のあとの修正 ReceiptEditForm で共通):
 * 宛名・敬称・但し書き (いつも出す。お客様のご要望 2026-11-30「宛名が名字のみになっていたり」) と お支払の内訳 (支払方法ごとの金額)
 */

export type PartRow = { key: number; method: ReceiptMethod; amount: string; note: string };

export const receiptYen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
export const toNum = (s: string) => {
  const n = Number(s.normalize("NFKC").replace(/[,，円¥\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n) : NaN;
};

/** 領収金額と内訳の状態 (合計の不一致・数字でない・発行できる残りを超える・その他の名前なし) */
export function usePartRows(initialAmount: number, initialParts: ReceiptPart[], max: number) {
  const [amount, setAmount] = useState(String(initialAmount || ""));
  const [rows, setRows] = useState<PartRow[]>(() => (initialParts.length ? initialParts : [{ method: "cash" as ReceiptMethod, amount: initialAmount }]).map((x, i) => ({ key: i, method: x.method, amount: String(x.amount || ""), note: x.note ?? "" })));
  const total = toNum(amount);
  const sum = rows.reduce((a, r) => a + (toNum(r.amount) || 0), 0);
  const bad = rows.some((r) => r.amount.trim() !== "" && Number.isNaN(toNum(r.amount)));
  const mismatch = Number.isFinite(total) && total > 0 && sum !== total;
  const over = Number.isFinite(total) && total > max;
  const otherNoName = rows.some((r) => r.method === "other" && toNum(r.amount) > 0 && !r.note.trim());
  const parts: ReceiptPart[] = rows.map((r) => ({ method: r.method, amount: toNum(r.amount) || 0, ...(r.method === "other" && r.note.trim() ? { note: r.note.trim() } : {}) })).filter((r) => r.amount !== 0);
  /** 1 つの支払方法だけのときは、領収金額を変えたら内訳も合わせる */
  const changeAmount = (v: string) => {
    setAmount(v);
    if (rows.length === 1) setRows((rs) => [{ ...rs[0], amount: v }]);
  };
  return { amount, changeAmount, rows, setRows, total, sum, bad, mismatch, over, otherNoName, parts, invalid: mismatch || bad || over || otherNoName || !(total > 0) };
}

export type PartState = ReturnType<typeof usePartRows>;

export function PartsFieldset({ st }: { st: PartState }) {
  const { rows, setRows, total, sum, mismatch } = st;
  const set = (k: number, patch: Partial<PartRow>) => setRows((rs) => rs.map((r) => (r.key === k ? { ...r, ...patch } : r)));
  const fillRest = (k: number) => {
    const others = rows.filter((r) => r.key !== k).reduce((a, r) => a + (toNum(r.amount) || 0), 0);
    if (Number.isFinite(total)) set(k, { amount: String(Math.max(0, total - others)) });
  };
  return (
    <fieldset className="rounded-lg border border-line p-2">
      <legend className="px-1 text-[11px] font-semibold text-ink-2">お支払の内訳 (支払方法ごとの金額)</legend>
      <ul className="space-y-1.5">
        {rows.map((r) => (
          <li key={r.key} className="flex flex-wrap items-center gap-1.5">
            <select value={r.method} onChange={(e) => set(r.key, { method: e.target.value as ReceiptMethod })} className="field w-auto" aria-label="支払方法">
              {RECEIPT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {RECEIPT_METHOD_LABEL[m]}
                </option>
              ))}
            </select>
            {r.method === "other" && <input value={r.note} onChange={(e) => set(r.key, { note: e.target.value })} maxLength={40} placeholder="支払方法の名前 (例: 地域振興券)" className="field w-44" aria-label="その他の支払方法の名前" />}
            <input inputMode="numeric" value={r.amount} onChange={(e) => set(r.key, { amount: e.target.value })} placeholder="金額" className="field w-32 text-right tnum" aria-label={`${RECEIPT_METHOD_LABEL[r.method]}の金額`} />
            {rows.length > 1 && (
              <button type="button" onClick={() => fillRest(r.key)} className="rounded px-1.5 py-1 text-[11px] text-accent hover:bg-accent-soft" title="領収金額からほかの内訳を引いた残りを入れる">
                残りを入れる
              </button>
            )}
            {rows.length > 1 && (
              <button type="button" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} className="rounded p-1 text-critical hover:bg-critical-soft hover:text-critical-ink" aria-label="この支払方法を外す">
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </li>
        ))}
      </ul>
      {rows.length < RECEIPT_METHODS.length && (
        <button type="button" onClick={() => setRows((rs) => [...rs, { key: Math.max(...rs.map((x) => x.key)) + 1, method: RECEIPT_METHODS.find((m) => !rs.some((x) => x.method === m)) ?? "other", amount: "", note: "" }])} className="mt-1.5 inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-accent hover:bg-accent-soft">
          <Plus className="h-3.5 w-3.5" aria-hidden />
          支払方法を追加 (組み合わせのとき)
        </button>
      )}
      <div className={clsx("mt-1.5 flex flex-wrap justify-between gap-2 border-t border-line pt-1.5 text-xs tnum", mismatch ? "text-critical-ink" : "text-ink-2")}>
        <span>内訳の合計 {receiptYen(sum)}</span>
        <span>領収金額 {Number.isFinite(total) ? receiptYen(total) : "-"}</span>
      </div>
    </fieldset>
  );
}

/** 内訳の合計の不一致・発行できる残りを超える・その他の名前なしの知らせ */
export function PartsAlerts({ st, max }: { st: PartState; max: number }) {
  const { bad, mismatch, over, otherNoName, sum, total } = st;
  return (
    <>
      {(mismatch || bad) && (
        <p className="flex items-center gap-1.5 rounded-lg border border-critical/40 bg-critical-soft px-3 py-2 text-xs font-medium text-critical-ink" role="alert" data-testid="receipt-mismatch">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
          {bad ? "内訳の金額を数字で入れてください。" : `内訳の合計 (${receiptYen(sum)}) と領収金額 (${receiptYen(total)}) が合いません (差 ${receiptYen(Math.abs(total - sum))})。`}
        </p>
      )}
      {over && (
        <p className="flex items-center gap-1.5 rounded-lg border border-critical/40 bg-critical-soft px-3 py-2 text-xs font-medium text-critical-ink" role="alert">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden />
          発行できる残り ({receiptYen(max)}) を超えています。二重発行にならないよう金額を確かめてください。
        </p>
      )}
      {otherNoName && <p className="text-[11px] text-critical-ink">「その他」は支払方法の名前を入れてください。</p>}
    </>
  );
}

/**
 * 宛名・敬称・但し書き。nameHint = 宛名が名字だけのよう (src/lib/receipts.ts の addresseeLooksPartial) → 直すように知らせる
 * (お客様の登録のお名前は顧客の画面で直す。customerHref)
 */
export function HeadingFields({ addressee, honorific, purpose, nameHint, customerHref }: { addressee: string; honorific: "様" | "御中"; purpose: string; nameHint?: boolean; customerHref?: string }) {
  const [name, setName] = useState(addressee);
  const partial = nameHint && name.trim() === addressee.trim();
  return (
    <div className="grid grid-cols-1 gap-2 @xl:grid-cols-[minmax(0,1fr)_6rem]" data-testid="receipt-heading">
      <label className="block">
        <span className="label">宛名</span>
        <input name="addressee" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required className={clsx("field", partial && "border-warn ring-1 ring-warn/40")} aria-label="宛名" />
      </label>
      <label className="block">
        <span className="label">敬称</span>
        <select name="honorific" defaultValue={honorific} className="field" aria-label="敬称">
          <option value="様">様</option>
          <option value="御中">御中</option>
        </select>
      </label>
      {partial && (
        <p className="rounded-lg bg-warn-soft px-3 py-1.5 text-[11px] leading-relaxed text-warn-ink @xl:col-span-2" data-testid="receipt-name-hint">
          宛名が名字だけのようです。お客様にお名前を確かめて、フルネームに直してください (この領収書の宛名だけが変わります
          {customerHref ? (
            <>
              。お客様の登録のお名前は
              <Link href={customerHref} className="mx-0.5 font-medium underline">
                顧客の画面
              </Link>
              で直せます
            </>
          ) : null}
          )。
        </p>
      )}
      <label className="block @xl:col-span-2">
        <span className="label">但し書き</span>
        <input name="purpose" defaultValue={purpose} maxLength={80} required className="field" aria-label="但し書き" />
      </label>
    </div>
  );
}

/** 入金も記録するときの 現場で受け取った現金・商品券の種類 (src/lib/payment-form.ts の paymentExtrasOf が読む) */
export function RecordExtras({ parts, cash = true, voucher = true }: { parts: ReceiptPart[]; cash?: boolean; voucher?: boolean }) {
  const [voucherKind, setVoucherKind] = useState<"own" | "external">("own");
  return (
    <>
    {cash && parts.some((x) => x.method === "cash") && (
      <label className="mt-1.5 flex items-start gap-2 pl-6">
        <input type="checkbox" name="fieldCash" value="1" defaultChecked className="mt-1" />
        <span>
          現金は現場で受け取り、店舗に持ち帰るまで自分が預かる
          <span className="block text-[11px] text-ink-3">店舗に戻ったら、現金出納帳の画面の「店舗での確認待ちの現金」で確認すると記帳します。</span>
        </span>
      </label>
    )}
    {voucher && parts.some((x) => x.method === "voucher") && (
      <div className="mt-1.5 space-y-1 pl-6 text-[13px]">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          <label className="flex items-center gap-1.5">
            <input type="radio" name="voucherKind" value="own" checked={voucherKind === "own"} onChange={() => setVoucherKind("own")} />
            自社で販売した商品券
          </label>
          <label className="flex items-center gap-1.5">
            <input type="radio" name="voucherKind" value="external" checked={voucherKind === "external"} onChange={() => setVoucherKind("external")} />
            自治体などの商品券 (換金する)
          </label>
        </div>
        {voucherKind === "own" ? (
          <input name="voucherBook" inputMode="numeric" placeholder="会計上の金額 (販売した額。例: 100000。空欄 = 額面)" className="field" aria-label="商品券の会計上の金額" />
        ) : (
          <input name="voucherIssuer" maxLength={60} placeholder="商品券の名前・発行元 (例: 〇〇市プレミアム商品券)" className="field" aria-label="商品券の発行元" />
        )}
      </div>
    )}
    </>
  );
}
