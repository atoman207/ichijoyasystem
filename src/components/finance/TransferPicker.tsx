"use client";

import { useMemo, useState } from "react";
import { Button, Field, Input, Table, Td, Th, Tr } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { createTransfer } from "@/lib/actions/bulk-transfer";
import { BOOK_AS_LABEL } from "@/lib/constants";
import { fmtDate, yen } from "@/lib/format";
import { transferAmount } from "@/lib/payables/zengin";
import type { TransferCandidate } from "@/lib/payables/transfer";

const STATE: Record<string, string> = { received: "支払依頼の前", pending_approval: "支払の承認待ち", disputed: "照会中" };

/** 総合振込を作る: 請求書を選ぶ (仕入先ごとに 1 件にまとめた振込額と合計を出す) */
export function TransferPicker({ month, candidates, defaultDate, minDate }: { month: string; candidates: (Omit<TransferCandidate, "bank"> & { bankText: string })[]; defaultDate: string; minDate: string }) {
  const usable = (c: (typeof candidates)[number]) => c.bankProblems.length === 0;
  const [picked, setPicked] = useState<Set<string>>(() => new Set(candidates.filter(usable).flatMap((c) => c.invoices.filter((i) => i.selectable && !i.late).map((i) => i.id))));
  const toggle = (ids: string[], on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      for (const id of ids) if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const rows = useMemo(
    () =>
      candidates.map((c) => {
        const list = c.invoices.filter((i) => picked.has(i.id));
        const invoiced = list.reduce((a, i) => a + i.amount, 0);
        return { c, invoiced, amount: list.length ? transferAmount(c, invoiced) : 0, count: list.length };
      }),
    [candidates, picked],
  );
  const total = rows.reduce((a, r) => a + r.amount, 0);
  const count = rows.filter((r) => r.count > 0).length;
  const negative = rows.filter((r) => r.count > 0 && r.amount <= 0);
  return (
    <form action={createTransfer} className="space-y-3" data-testid="transfer-form">
      <NoEnterSubmit />
      <input type="hidden" name="month" value={month} />
      <input type="hidden" name="expected" value={total} />
      {[...picked].map((id) => <input key={id} type="hidden" name="purchaseId" value={id} />)}
      <Table minWidth="min-w-[900px]">
        <thead><tr><Th>仕入先 / 請求書</Th><Th>区分</Th><Th>振込先</Th><Th align="right">請求額</Th><Th align="right">相殺・調整</Th><Th align="right">手数料</Th><Th align="right">振込額</Th></tr></thead>
        <tbody>
          {rows.map(({ c, invoiced, amount, count: n }) => {
            const ids = c.invoices.filter((i) => i.selectable).map((i) => i.id);
            return (
              <Tr key={c.supplierId}>
                <Td>
                  <label className="flex items-center gap-2 font-medium">
                    <input type="checkbox" className="h-4 w-4" disabled={!ids.length || !usable(c)} checked={ids.length > 0 && ids.every((id) => picked.has(id))} onChange={(e) => toggle(ids, e.target.checked)} /> {c.name}
                  </label>
                  <ul className="mt-1 space-y-0.5 pl-6 text-xs">
                    {c.invoices.map((i) => (
                      <li key={i.id}>
                        <label className="flex flex-wrap items-center gap-x-2">
                          <input type="checkbox" className="h-3.5 w-3.5" disabled={!i.selectable || !usable(c)} checked={picked.has(i.id)} onChange={(e) => toggle([i.id], e.target.checked)} />
                          <a href={`/purchases/${i.id}`} className="font-mono text-accent hover:underline">{i.number}</a>
                          <span className="text-ink-3">支払予定 {fmtDate(i.payDate)}</span>
                          <span className="tnum">{yen(i.amount)}</span>
                          {i.batchNo ? <span className="text-ink-3">作成済み ({i.batchNo})</span> : i.status !== "approved" ? <span className="text-warn-ink">{STATE[i.status] ?? "支払の承認前"}</span> : i.late ? <span className="text-warn-ink">前の月までの未払い</span> : null}
                        </label>
                      </li>
                    ))}
                  </ul>
                </Td>
                <Td className="text-xs">{c.books.map((b) => BOOK_AS_LABEL[b]).join("・")}</Td>
                <Td className="text-[11px] text-ink-2">
                  {c.bankProblems.length ? <a href={`/suppliers/${c.supplierId}`} className="text-critical hover:underline">{c.bankProblems.join("・")}</a> : c.bankText}
                  {c.notes.map((x) => <div key={x} className="text-warn-ink">{x}</div>)}
                </Td>
                <Td align="right">{n ? yen(invoiced) : "-"}</Td>
                <Td align="right" className="text-xs">{n && (c.offset || c.add) ? yen(c.add - c.offset) : "-"}</Td>
                <Td align="right" className="text-xs">{n && c.fee ? `${yen(c.fee)} (${c.feeBearer === "theirs" ? "先方" : "当方"})` : "-"}</Td>
                <Td align="right" className={`font-semibold ${n && amount <= 0 ? "text-critical" : ""}`}>{n ? yen(amount) : "-"}</Td>
              </Tr>
            );
          })}
          <Tr className="bg-subtle"><Td className="font-semibold">合計 {count} 件</Td><Td /><Td /><Td /><Td /><Td /><Td align="right" className="font-semibold"><span data-testid="transfer-total">{yen(total)}</span></Td></Tr>
        </tbody>
      </Table>
      {negative.length > 0 && <p className="text-xs text-critical">振込額が 0 円以下の仕入先があります ({negative.map((r) => r.c.name).join("・")})。選択から外すか、支払予定表の相殺・手数料を確かめてください。</p>}
      <div className="flex flex-wrap items-end gap-3">
        <Field label="振込指定日" hint="銀行への送信は振込指定日の前営業日まで"><Input type="date" name="date" defaultValue={defaultDate} min={minDate} required /></Field>
        <Button type="submit" disabled={!count || negative.length > 0}>総合振込を作成する ({count} 件 · {yen(total)})</Button>
      </div>
    </form>
  );
}
