"use client";

import { useState } from "react";
import { Field, Select } from "@/components/ui";
import { EXPENSE_METHOD_LABEL } from "@/lib/constants";
import type { ExpensePaymentMethod } from "@/lib/db/types";

type StoreChoice = { id: string; name: string };

/**
 * 経費の支払方法・店舗・現金で精算する店舗 (お客様のご要望 2026-12-10「経費精算と現金出納帳の連携」)
 * - 支払方法が現金のときだけ「現金で精算する店舗」を出す。初期値は経費の店舗 (所属店舗)。手で選ぶまでは経費の店舗に合わせる
 * - 現金 = 精算したときにその店舗の現金出納帳に出金として記帳 / 法人カード・振込 = 現金出納帳には記帳しない
 * - expenseStore がないとき (修正の画面) は経費の店舗の欄を出さない (店舗は登録のときのまま)
 */
export function ExpenseMethodFields({
  stores,
  method: initialMethod,
  cashStore: initialCash,
  expenseStore,
  baseStoreId,
}: {
  stores: StoreChoice[];
  method: ExpensePaymentMethod;
  /** 保存済みの現金で精算する店舗 (修正の画面) */
  cashStore?: string;
  /** 登録の画面の「店舗」の欄 (disabled = 店舗のロールは所属店舗だけ) */
  expenseStore?: { value: string; disabled: boolean; choices: StoreChoice[] };
  /** 修正の画面の経費の店舗 */
  baseStoreId?: string;
}) {
  const [method, setMethod] = useState<ExpensePaymentMethod>(initialMethod);
  const [store, setStore] = useState(expenseStore?.value ?? baseStoreId ?? "");
  const [cash, setCash] = useState(initialCash ?? "");
  const cashValue = cash || store;
  return (
    <>
      <Field label="支払方法">
        <Select name="paymentMethod" value={method} onChange={(e) => setMethod(e.target.value as ExpensePaymentMethod)} data-testid="expense-method">
          {(Object.keys(EXPENSE_METHOD_LABEL) as ExpensePaymentMethod[]).map((m) => (
            <option key={m} value={m}>
              {EXPENSE_METHOD_LABEL[m]}
            </option>
          ))}
        </Select>
      </Field>
      {expenseStore && (
        <Field label="店舗 (経費を計上する店舗)">
          <Select name="storeId" value={store} onChange={(e) => setStore(e.target.value)} disabled={expenseStore.disabled}>
            {expenseStore.choices.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      {method === "cash" ? (
        <Field label="現金で精算する店舗">
          <Select name="cashStoreId" value={cashValue} onChange={(e) => setCash(e.target.value)} data-testid="expense-cash-store">
            {stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
                {s.id === store ? " (経費の店舗)" : ""}
              </option>
            ))}
          </Select>
        </Field>
      ) : (
        <div className="self-end rounded-lg bg-subtle px-3 py-2 text-[11px] leading-relaxed text-ink-3" data-testid="expense-no-cash">
          {EXPENSE_METHOD_LABEL[method]}の経費は現金出納帳には記帳しません。
        </div>
      )}
    </>
  );
}
