"use client";

import { useEffect, useRef, useState } from "react";
import Link from "@/components/ui/Link";

/**
 * 二重登録の注意: 仕入先・金額・請求日 (請求書番号がなくても) が同じ仕入があれば、その場で知らせる (/api/payables/similar)。
 * 同じ請求日のものがあるときは「別の請求書です」にチェックするまで登録しない (サーバーでも断る)
 */
interface Similar {
  id: string;
  number: string;
  invoiceDate: string;
  amount: number;
  description: string;
  status: string;
  level: "same" | "near";
}

export function PurchaseDupNote({ exceptId }: { exceptId?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [list, setList] = useState<Similar[]>([]);
  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    let timer: number | undefined;
    let seq = 0;
    const val = (n: string) => ((form.elements.namedItem(n) as HTMLInputElement | null)?.value ?? "").trim();
    const read = () => {
      const supplierId = val("supplierId");
      let amount = Number(val("amount").normalize("NFKC").replace(/[,，円¥\s]/g, ""));
      if (!(amount > 0)) {
        try {
          amount = (JSON.parse(val("items") || "[]") as { qty: number; unitPrice: number }[]).reduce((a, i) => a + Math.round(i.qty * i.unitPrice), 0);
        } catch {
          amount = 0;
        }
      }
      const mine = ++seq;
      if (!supplierId || !(amount > 0)) return setList([]);
      fetch(`/api/payables/similar?${new URLSearchParams({ supplier: supplierId, amount: String(amount), date: val("invoiceDate"), no: val("supplierInvoiceNo"), except: exceptId ?? "" })}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : { list: [] }))
        .then((j: { list?: Similar[] }) => mine === seq && setList(j.list ?? []))
        .catch(() => undefined);
    };
    const on = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 400);
    };
    on();
    form.addEventListener("input", on);
    form.addEventListener("change", on);
    return () => {
      form.removeEventListener("input", on);
      form.removeEventListener("change", on);
      window.clearTimeout(timer);
    };
  }, [exceptId]);
  const same = list.some((x) => x.level === "same");
  return (
    <div ref={ref} data-testid="purchase-dup">
      {list.length > 0 && (
        <div className={`rounded-lg border p-3 text-sm ${same ? "border-critical/50 bg-critical-soft" : "border-warn/50 bg-warn-soft"}`}>
          <div className="font-medium">{same ? "同じ仕入先・同じ金額・同じ請求日の仕入が登録済みです" : "同じ仕入先・同じ金額の仕入が近い日付にあります"}</div>
          <ul className="mt-1 space-y-0.5 text-xs">
            {list.map((x) => (
              <li key={x.id}>
                <Link href={`/purchases/${x.id}`} target="_blank" className="font-mono text-accent hover:underline">{x.number}</Link> 請求日 {x.invoiceDate.replaceAll("-", "/")} ¥{x.amount.toLocaleString("ja-JP")} {x.description} ({x.status})
              </li>
            ))}
          </ul>
          {same && (
            <label className="mt-2 flex items-center gap-2 text-sm">
              <input type="checkbox" name="confirmSame" value="1" required className="h-4 w-4" /> 確かめました。別の請求書です (二重の登録ではありません)
            </label>
          )}
        </div>
      )}
    </div>
  );
}
