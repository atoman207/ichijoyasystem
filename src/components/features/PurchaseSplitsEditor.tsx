"use client";

import { useEffect, useRef, useState } from "react";

/**
 * 仕入請求書の店舗 × 科目の内訳 (1 枚の請求書を複数の店舗・科目に分けるとき)。行を JSON にして hidden の splits で送る。
 * 金額の欄 (同じフォームの amount。空なら明細の合計) と内訳の合計を比べて、差を出す
 */
interface Row {
  storeId: string;
  account: string;
  amount: string;
}

const num = (v: string) => Number(v.normalize("NFKC").replace(/[,，円¥\s]/g, ""));
const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;

export function PurchaseSplitsEditor({ stores, accounts, initial, defaultStoreId, defaultAccount, total }: { stores: { id: string; name: string }[]; accounts: string[]; initial?: { storeId: string; account: string; amount: number }[]; defaultStoreId: string; defaultAccount: string; total?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState<Row[]>((initial ?? []).map((r) => ({ storeId: r.storeId, account: r.account, amount: String(r.amount) })));
  const [formTotal, setFormTotal] = useState(total ?? 0);
  useEffect(() => {
    if (total !== undefined) return;
    const form = ref.current?.closest("form");
    if (!form) return;
    const read = () => {
      const a = num((form.elements.namedItem("amount") as HTMLInputElement | null)?.value ?? "");
      if (a > 0) return setFormTotal(a);
      try {
        const items = JSON.parse((form.elements.namedItem("items") as HTMLInputElement | null)?.value || "[]") as { qty: number; unitPrice: number }[];
        setFormTotal(items.reduce((x, i) => x + Math.round(i.qty * i.unitPrice), 0));
      } catch {
        setFormTotal(0);
      }
    };
    read();
    form.addEventListener("input", read);
    return () => form.removeEventListener("input", read);
  }, [total]);
  const set = (i: number, k: keyof Row, v: string) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  const sum = rows.reduce((a, r) => a + (num(r.amount) || 0), 0);
  const rest = formTotal - sum;
  const add = () => setRows((rs) => [...rs, { storeId: defaultStoreId, account: defaultAccount, amount: rest > 0 ? String(rest) : "" }]);
  const json = JSON.stringify(rows.map((r) => ({ storeId: r.storeId, account: r.account, amount: num(r.amount) })));
  return (
    <div ref={ref} data-testid="purchase-splits">
      <input type="hidden" name="splits" value={rows.length ? json : ""} />
      {rows.length === 0 ? (
        <p className="text-xs text-ink-3">内訳を入れないときは、全額を上の店舗・勘定科目にします。1 枚の請求書を複数の店舗・科目に分けるときに入れてください。</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((r, i) => (
            <li key={i} className="flex flex-wrap items-center gap-2">
              <select value={r.storeId} onChange={(e) => set(i, "storeId", e.target.value)} className="field h-9 w-auto" aria-label={`内訳 ${i + 1} の店舗`}>{stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
              <select value={r.account} onChange={(e) => set(i, "account", e.target.value)} className="field h-9 w-auto" aria-label={`内訳 ${i + 1} の科目`}>{accounts.map((a) => <option key={a} value={a}>{a}</option>)}</select>
              <input value={r.amount} onChange={(e) => set(i, "amount", e.target.value)} inputMode="numeric" className="field h-9 w-32 text-right" placeholder="金額 (税込)" aria-label={`内訳 ${i + 1} の金額`} />
              <button type="button" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} className="text-xs text-critical hover:underline">削除</button>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
        <button type="button" onClick={add} className="rounded-lg border border-line px-2 py-1 text-accent hover:bg-subtle">＋ 店舗・科目の内訳を足す</button>
        {rows.length > 0 && (
          <span className={rest === 0 ? "text-good-ink" : "font-medium text-critical-ink"} data-testid="splits-verdict">
            内訳の合計 {yen(sum)} {formTotal > 0 ? (rest === 0 ? "= 請求書の金額と一致" : `(請求書の金額 ${yen(formTotal)} まで ${rest > 0 ? `あと ${yen(rest)}` : `${yen(-rest)} 多い`})`) : ""}
          </span>
        )}
      </div>
    </div>
  );
}
