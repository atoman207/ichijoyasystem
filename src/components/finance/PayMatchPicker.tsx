"use client";

import { useEffect, useRef, useState } from "react";

/**
 * 現金出納帳の「出金を記帳」: 相手先・金額から、未払いの仕入請求書の候補を出す (経理の第 1 段階。入金の ArMatchPicker と同じ仕組み)。
 * 請求書を選んで記帳すると、請求書の支払完了 (現金) + 現金出納帳の行を同時に作る。送る値: payPurchaseId
 */
interface Candidate {
  purchaseId: string;
  number: string;
  supplier: string;
  description: string;
  payDate: string;
  amount: number;
  payable: boolean;
  statusLabel: string;
  amountMatch: boolean;
}

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;

export function PayMatchPicker({ storeId }: { storeId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [list, setList] = useState<Candidate[]>([]);
  const [picked, setPicked] = useState("");
  const [amount, setAmount] = useState(0);

  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    let timer: number | undefined;
    let seq = 0;
    const read = () => {
      const q = (form.elements.namedItem("counterparty") as HTMLInputElement | null)?.value.trim() ?? "";
      const a = Number(((form.elements.namedItem("amount") as HTMLInputElement | null)?.value ?? "").normalize("NFKC").replace(/[,，円¥\s]/g, ""));
      setAmount(Number.isFinite(a) ? a : 0);
      const mine = ++seq;
      if (!q && !(a > 0)) {
        setList([]);
        setPicked("");
        return;
      }
      fetch(`/api/payables/match?store=${encodeURIComponent(storeId)}&q=${encodeURIComponent(q)}&amount=${a > 0 ? a : ""}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : { candidates: [] }))
        .then((j: { candidates?: Candidate[] }) => {
          if (mine !== seq) return;
          const next = j.candidates ?? [];
          setList(next);
          setPicked((p) => (next.some((c) => c.purchaseId === p && c.payable) ? p : ""));
        })
        .catch(() => undefined);
    };
    const onInput = (e: Event) => {
      const n = (e.target as HTMLInputElement | null)?.name;
      if (n !== "counterparty" && n !== "amount") return;
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 350);
    };
    form.addEventListener("input", onInput);
    return () => {
      form.removeEventListener("input", onInput);
      window.clearTimeout(timer);
    };
  }, [storeId]);

  const chosen = list.find((c) => c.purchaseId === picked);
  return (
    <div ref={ref} className="text-xs" data-testid="pay-match">
      {list.length > 0 && (
        <div className="rounded-lg border border-accent/40 bg-accent-soft/30 p-2">
          <div className="mb-1 font-medium text-ink">この出金で、仕入先の請求書を支払済みにしますか？</div>
          <div className="space-y-1">
            {list.map((c) => (
              <label key={c.purchaseId} className={`flex items-start gap-1.5 ${c.payable ? "" : "opacity-60"}`}>
                <input type="radio" name="payPurchaseId" value={c.purchaseId} disabled={!c.payable} checked={picked === c.purchaseId} onChange={() => setPicked(c.purchaseId)} className="mt-0.5" />
                <span>
                  {c.supplier} <span className="font-mono text-[11px] text-ink-3">{c.number}</span> <span className="font-semibold tnum">{yen(c.amount)}</span>
                  {c.amountMatch && <span className="ml-1 rounded bg-good-soft px-1 text-[10px] text-good-ink">金額が一致</span>}
                  <span className="block text-[11px] text-ink-3">支払予定 {c.payDate.replaceAll("-", "/")} {c.description}{c.payable ? "" : ` (${c.statusLabel}: 支払の承認のあとに選べます)`}</span>
                </span>
              </label>
            ))}
            <label className="flex items-center gap-1.5">
              <input type="radio" name="payPurchaseId" value="" checked={picked === ""} onChange={() => setPicked("")} />
              請求書の支払ではない
            </label>
          </div>
          {chosen && <p className={`mt-1 ${amount !== chosen.amount ? "font-medium text-critical-ink" : "text-ink-3"}`}>{amount !== chosen.amount ? `金額を請求書の全額 ${yen(chosen.amount)} にしてください。` : `記帳すると ${chosen.number} が現金で支払済みになります (科目は「仕入 (現金払い)」)。`}</p>}
        </div>
      )}
    </div>
  );
}
