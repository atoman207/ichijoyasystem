"use client";

import { useId, useRef, useState } from "react";

export interface CashAccountChoice {
  name: string;
  /** マスターの摘要 (上から順) */
  descriptions: string[];
  /** この店舗で最近使った摘要 (マスターにないもの) */
  recent?: string[];
}

/**
 * 現金出納帳の記帳の欄 (日付・金額・科目・相手・摘要)。
 * 科目を選ぶと、その科目の摘要 (勘定科目・摘要のマスター + この店舗で最近使った摘要) を候補のボタンで出し、押すと摘要に入る
 * (お客様のご要望 2026-12-01「■2」)。候補にない摘要もそのまま入力できる
 */
export function CashEntryFields({
  direction,
  opening = false,
  editing = false,
  accounts,
  values,
  today,
  placeholder,
}: {
  direction: "in" | "out";
  opening?: boolean;
  editing?: boolean;
  accounts: CashAccountChoice[];
  values?: { date: string; amount: number; account: string; counterparty?: string; description: string };
  today: string;
  placeholder?: string;
}) {
  const [account, setAccount] = useState(values?.account ?? accounts[0]?.name ?? "");
  const [desc, setDesc] = useState(values?.description ?? "");
  const descRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();
  const chosen = accounts.find((a) => a.name === account);
  const master = chosen?.descriptions ?? [];
  const recent = (chosen?.recent ?? []).filter((d) => !master.includes(d));
  const pick = (d: string) => {
    setDesc(d);
    // 続けて書き足せるように摘要の欄へ (末尾にカーソル)
    requestAnimationFrame(() => {
      const el = descRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };
  return (
    <>
      {editing && !opening && <input type="hidden" name="direction" value={direction} />}
      <div className="grid grid-cols-2 gap-2">
        <label className="block">
          <span className="label">日付</span>
          <input type="date" name="date" defaultValue={values?.date ?? today} required className="field" />
        </label>
        <label className="block">
          <span className="label">金額</span>
          <input type="number" name="amount" min={opening ? 0 : 1} defaultValue={values?.amount} required className="field" />
        </label>
      </div>
      {!opening && (
        <label className="block">
          <span className="label">勘定科目</span>
          <select name={direction === "in" ? "accountIn" : "accountOut"} value={account} onChange={(e) => setAccount(e.target.value)} className="field">
            {accounts.map((a) => (
              <option key={a.name} value={a.name}>
                {a.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="block">
        <span className="label">相手 (任意)</span>
        <input name="counterparty" defaultValue={values?.counterparty} className="field" />
      </label>
      <label className="block">
        <span className="label">摘要</span>
        <input ref={descRef} name="description" value={desc} onChange={(e) => setDesc(e.target.value)} list={!opening ? listId : undefined} placeholder={placeholder} maxLength={200} className="field" />
      </label>
      {!opening && (master.length > 0 || recent.length > 0) && (
        <div className="-mt-1" data-testid="cash-desc-candidates">
          <div className="text-[11px] text-ink-3">「{account}」の摘要の候補 (押すと入ります)</div>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {master.map((d) => (
              <button key={`m:${d}`} type="button" onClick={() => pick(d)} className={`rounded-full border px-2.5 py-1 text-xs ${desc === d ? "border-accent bg-accent-soft text-accent-ink" : "border-line bg-panel text-ink hover:border-accent"}`}>
                {d}
              </button>
            ))}
            {recent.map((d) => (
              <button key={`r:${d}`} type="button" onClick={() => pick(d)} title="この店舗で最近使った摘要" className={`rounded-full border border-dashed px-2.5 py-1 text-xs ${desc === d ? "border-accent bg-accent-soft text-accent-ink" : "border-line bg-subtle text-ink-2 hover:border-accent"}`}>
                {d}
              </button>
            ))}
          </div>
          <datalist id={listId}>
            {[...master, ...recent].map((d) => (
              <option key={d} value={d} />
            ))}
          </datalist>
        </div>
      )}
    </>
  );
}
