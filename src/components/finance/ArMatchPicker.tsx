"use client";

import { useEffect, useRef, useState } from "react";

/**
 * 現金出納帳の「入金を記帳」: 相手先・金額から、未入金の請求書の候補を出す (お客様のご要望 2026-12-02「■3」:
 * 「この顧客の入金消込を行いますか？」)。請求書を選んで記帳すると、入金の記録 + 現金出納帳の行を同時に作り、売掛金を消し込む。
 * 同じフォームの counterparty・amount の欄を見る (入力が止まってから候補を取りに行く)。送る値: arInvoiceId / arNone
 */
interface Candidate {
  invoiceId: string;
  number: string;
  customer: string;
  title: string;
  issueDate: string;
  remaining: number;
  nameMatch: boolean;
  amountMatch: boolean;
}

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;

export function ArMatchPicker({ storeId }: { storeId: string }) {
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
      if (!q && !(a > 0)) {
        setList([]);
        setPicked("");
        return;
      }
      const mine = ++seq;
      fetch(`/api/cashbook/ar-match?store=${encodeURIComponent(storeId)}&q=${encodeURIComponent(q)}&amount=${a > 0 ? a : ""}`, { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : { candidates: [] }))
        .then((j: { candidates?: Candidate[] }) => {
          if (mine !== seq) return;
          const next = j.candidates ?? [];
          setList(next);
          setPicked((p) => (next.some((c) => c.invoiceId === p) ? p : ""));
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

  const chosen = list.find((c) => c.invoiceId === picked);
  return (
    <div ref={ref} className="space-y-1.5 text-xs" data-testid="ar-match">
      {list.length > 0 && (
        <div className="rounded-lg border border-accent/40 bg-accent-soft/30 p-2">
          <div className="mb-1 font-medium text-ink">この入金で、お客様の売掛金を消し込みますか？</div>
          <div className="space-y-1">
            {list.map((c) => (
              <label key={c.invoiceId} className="flex items-start gap-1.5">
                <input type="radio" name="arInvoiceId" value={c.invoiceId} checked={picked === c.invoiceId} onChange={() => setPicked(c.invoiceId)} className="mt-0.5" />
                <span>
                  {c.customer} 様 <span className="font-mono text-[11px] text-ink-3">{c.number}</span> 残り <span className="font-semibold tnum">{yen(c.remaining)}</span>
                  {c.amountMatch && <span className="ml-1 rounded bg-good-soft px-1 text-[10px] text-good-ink">金額が一致</span>}
                  <span className="block text-[11px] text-ink-3">
                    {c.issueDate.replaceAll("-", "/")} {c.title}
                  </span>
                </span>
              </label>
            ))}
            <label className="flex items-center gap-1.5">
              <input type="radio" name="arInvoiceId" value="" checked={picked === ""} onChange={() => setPicked("")} />
              消し込まない (売掛金の回収ではない入金)
            </label>
          </div>
          {chosen && (
            <p className={`mt-1 ${amount > chosen.remaining ? "font-medium text-critical-ink" : "text-ink-3"}`}>
              {amount > chosen.remaining ? `金額が請求の残り ${yen(chosen.remaining)} を超えています。` : `記帳すると ${chosen.number} の入金になり、売掛金が消し込まれます (科目は「売掛金回収」)${amount > 0 && amount < chosen.remaining ? `。残り ${yen(chosen.remaining - amount)} は未入金のまま` : ""}。`}
            </p>
          )}
        </div>
      )}
      {!picked && (
        <label className="flex items-start gap-1.5 text-[11px] text-ink-3">
          <input type="checkbox" name="arNone" value="1" className="mt-0.5" />
          科目が「売掛金回収」で、請求書のない売掛金 (以前のシステムの分など) の回収として記帳する
        </label>
      )}
    </div>
  );
}
