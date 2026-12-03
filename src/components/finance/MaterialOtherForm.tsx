"use client";

import { useState } from "react";
import { addMaterialOther } from "@/lib/actions/material-sheet";
import { Button } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";

/**
 * 材料移動の「その他」の入力 (品目を選ぶと、品目と単価の一覧の単価が入る。合計 = 数量 × 単価)
 */

export interface MaterialItemChoice {
  name: string;
  price: string;
}

interface Line {
  key: number;
  name: string;
  qty: string;
  unitPrice: string;
  /** 単価を手で直した (品目を選び直しても変えない) */
  touched: boolean;
}

const value = (v: string) => {
  const t = v.normalize("NFKC").replace(/[,¥円\s]/g, "");
  return /^-?\d+(\.\d{1,4})?$/.test(t) ? Number(t) : undefined;
};

export function MaterialOtherForm({ month, storeId, items, from, to, returnTo }: { month: string; storeId: string; items: MaterialItemChoice[]; from: string; to: string; returnTo: string }) {
  const [lines, setLines] = useState<Line[]>(() => [0, 1, 2].map((key) => ({ key, name: "", qty: "", unitPrice: "", touched: false })));
  const set = (key: number, patch: Partial<Line>) => setLines((l) => l.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  const listId = `material-items-${storeId}`;
  return (
    <form action={addMaterialOther} className="space-y-2" data-testid={`material-other-${storeId}`}>
      <NoEnterSubmit />
      <input type="hidden" name="month" value={month} />
      <input type="hidden" name="storeId" value={storeId} />
      <input type="hidden" name="returnTo" value={returnTo} />
      <datalist id={listId}>{items.map((x) => <option key={x.name} value={x.name} />)}</datalist>
      <div className="space-y-2">
        {lines.map((l) => {
          const [q, u] = [value(l.qty), value(l.unitPrice)];
          const amount = q !== undefined && u !== undefined ? Math.round(q * u * 100) / 100 : undefined;
          return (
            <div key={l.key} className="grid grid-cols-2 gap-2 @3xl:grid-cols-[9rem_minmax(0,1fr)_5rem_6rem_7rem_minmax(0,10rem)]">
              <input type="date" name="date" min={from} max={to} defaultValue="" aria-label="日付" className="field" />
              <input
                name="name"
                list={listId}
                value={l.name}
                placeholder="品目"
                aria-label="品目"
                className="field"
                onChange={(e) => {
                  const name = e.target.value;
                  const hit = items.find((x) => x.name === name);
                  set(l.key, { name, ...(hit && !l.touched && value(hit.price) !== undefined ? { unitPrice: hit.price } : {}) });
                }}
              />
              <input name="qty" inputMode="decimal" value={l.qty} placeholder="数量" aria-label="数量" className="field text-right" onChange={(e) => set(l.key, { qty: e.target.value })} />
              <input name="unitPrice" inputMode="decimal" value={l.unitPrice} placeholder="単価" aria-label="単価 (税別)" className="field text-right" onChange={(e) => set(l.key, { unitPrice: e.target.value, touched: e.target.value !== "" })} />
              {amount !== undefined ? <input name="amount" readOnly value={amount.toLocaleString("ja-JP")} aria-label="合計 (税別)" className="field bg-subtle text-right" /> : <input name="amount" inputMode="decimal" placeholder="合計" aria-label="合計 (税別)" className="field text-right" />}
              <input name="note" placeholder="備考" aria-label="備考" className="field" />
            </div>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" variant="secondary">その他に入力する</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setLines((l) => [...l, { key: Math.max(...l.map((x) => x.key)) + 1, name: "", qty: "", unitPrice: "", touched: false }])}>行を足す</Button>
        <span className="text-xs text-ink-3">税別。日付が空のときは 1 日になります。戻した分は数量をマイナスで入れます</span>
      </div>
    </form>
  );
}
