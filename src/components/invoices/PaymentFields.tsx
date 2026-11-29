"use client";

import { useState } from "react";
import type { PaymentMethod } from "@/lib/db/types";
import { PAYMENT_METHOD_LABEL } from "@/lib/constants";

/**
 * 入金の登録の「方法」と、方法ごとの追加の欄 (お客様のご要望 2026-11-29「■1」「■3」)
 * - 商品券: 自社で販売した商品券 (会計上の金額 = 販売した額) / 自治体などの商品券 (発行元に換金する)
 * - 現金: 現場で受け取った (店舗に持ち帰って確認するまで現金出納帳に入れない)
 * 請求書の画面の「入金を登録」で使う (フォームの項目名は src/lib/payment-form.ts)
 */
export function PaymentMethodFields({ defaultMethod, showField = true }: { defaultMethod: PaymentMethod; showField?: boolean }) {
  const [method, setMethod] = useState<PaymentMethod>(defaultMethod);
  const [kind, setKind] = useState<"own" | "external">("own");
  return (
    <>
      <label className="block">
        <span className="label">方法</span>
        <select name="method" value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)} className="field">
          {(Object.keys(PAYMENT_METHOD_LABEL) as PaymentMethod[]).map((m) => (
            <option key={m} value={m}>
              {PAYMENT_METHOD_LABEL[m]}
            </option>
          ))}
        </select>
      </label>
      {method === "voucher" && <VoucherFields kind={kind} setKind={setKind} />}
      {method === "cash" && showField && <FieldCashCheck />}
    </>
  );
}

/** 商品券の種類・会計上の金額・発行元 (入金の登録・領収書の発行で共通) */
export function VoucherFields({ kind, setKind }: { kind: "own" | "external"; setKind: (k: "own" | "external") => void }) {
  return (
    <div className="rounded-lg border border-line bg-subtle/50 p-2 text-sm @xl:col-span-2" data-testid="voucher-fields">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <label className="flex items-center gap-1.5">
          <input type="radio" name="voucherKind" value="own" checked={kind === "own"} onChange={() => setKind("own")} />
          自社で販売した商品券 (換金なし)
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" name="voucherKind" value="external" checked={kind === "external"} onChange={() => setKind("external")} />
          自治体などの商品券 (発行元に換金する)
        </label>
      </div>
      {kind === "own" ? (
        <label className="mt-2 block">
          <span className="text-[11px] text-ink-3">会計上の金額 (お客様に販売した額。例: 額面 12 万円を 10 万円で販売 → 100000。空欄 = 額面と同じ)</span>
          <input name="voucherBook" inputMode="numeric" placeholder="例: 100000" className="field" />
        </label>
      ) : (
        <label className="mt-2 block">
          <span className="text-[11px] text-ink-3">商品券の名前・発行元 (換金のとき、まとめて消し込むのに使います)</span>
          <input name="voucherIssuer" maxLength={60} placeholder="例: 〇〇市プレミアム商品券" className="field" />
        </label>
      )}
    </div>
  );
}

/** 現場で受け取った現金 (店舗に持ち帰って確認するまで現金出納帳に入れない) */
export function FieldCashCheck({ defaultChecked = false }: { defaultChecked?: boolean }) {
  return (
    <label className="flex items-start gap-2 rounded-lg border border-line bg-subtle/50 p-2 text-sm @xl:col-span-2" data-testid="field-cash">
      <input type="checkbox" name="fieldCash" value="1" defaultChecked={defaultChecked} className="mt-1" />
      <span>
        現場で受け取った現金 (店舗に持ち帰るまで自分が預かる)
        <span className="block text-[11px] text-ink-3">店舗に戻ったら、現金出納帳の画面の「店舗での確認待ちの現金」で確認すると現金出納帳に記帳します (二重に記帳しません)。</span>
      </span>
    </label>
  );
}
