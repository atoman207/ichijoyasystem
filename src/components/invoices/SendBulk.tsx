"use client";

import { useMemo, useState } from "react";
import Link from "@/components/ui/Link";
import { Badge, Button } from "@/components/ui";
import { PdfLink } from "@/components/features/PdfLink";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { mailInvoices } from "@/lib/actions/billing-today";
import { markInvoicesSent } from "@/lib/actions/invoices";

/**
 * 未送付の請求書 (今日の請求・送付・請求書の一覧): 選んで まとめて印刷 (1 つの PDF) / まとめてメール / 送付済みにする。
 * 送る値: ids (請求書の ID)
 */
export interface SendRow {
  id: string;
  number: string;
  customer: string;
  customerId: string;
  store: string;
  issueDate: string;
  total: number;
  remaining: number;
  by: string;
  byKey: string;
  email?: string;
  sendTo?: string;
  memo?: string;
  batch: boolean;
}

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const VIA = [
  { v: "mail", how: "郵送", label: "郵送" },
  { v: "mail", how: "取引先の専用の請求書", label: "専用の請求書" },
  { v: "web", how: "Web の受付", label: "Web の受付" },
  { v: "visit", how: "手渡し", label: "手渡し" },
  { v: "email", how: "メール (システムの外で送信)", label: "メール (システムの外)" },
  { v: "line", how: "LINE (システムの外で送信)", label: "LINE (システムの外)" },
];

export function SendBulk({ rows, returnTo, mailReady, today }: { rows: SendRow[]; returnTo: string; mailReady: boolean; today: string }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [via, setVia] = useState(0);
  const [filter, setFilter] = useState("all");
  const shown = useMemo(() => rows.filter((r) => filter === "all" || r.byKey === filter), [rows, filter]);
  const chosen = shown.filter((r) => picked.has(r.id));
  const noMail = chosen.filter((r) => !r.email);
  const toggle = (id: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allOn = shown.length > 0 && chosen.length === shown.length;
  const kinds = [...new Map(rows.map((r) => [r.byKey, r.by])).entries()];
  const docs = chosen.map((r) => `i:${r.id}`).join(",");
  if (!rows.length) return <p className="rounded-lg border border-line px-3 py-6 text-center text-sm text-ink-3">未送付の請求書はありません</p>;
  return (
    <div data-testid="send-bulk">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <button type="button" onClick={() => setPicked(allOn ? new Set() : new Set(shown.map((r) => r.id)))} className="rounded-lg border border-line px-2 py-1 hover:bg-subtle">{allOn ? "すべて外す" : "すべて選ぶ"}</button>
        {[["all", "すべて"] as [string, string], ...kinds].map(([k, label]) => (
          <button key={k} type="button" onClick={() => setFilter(k)} className={`rounded-full border px-2.5 py-1 ${filter === k ? "border-accent bg-accent-soft text-accent-ink" : "border-line text-ink-2 hover:bg-subtle"}`}>
            {label} <span className="tnum">{k === "all" ? rows.length : rows.filter((r) => r.byKey === k).length}</span>
          </button>
        ))}
      </div>
      <ul className="divide-y divide-line rounded-lg border border-line text-sm">
        {shown.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-2 px-3 py-2" data-testid="send-row">
            <input type="checkbox" checked={picked.has(r.id)} onChange={() => toggle(r.id)} className="h-4 w-4" aria-label={`${r.number} を選ぶ`} />
            <Link href={`/invoices/${r.id}`} className="font-mono text-xs text-accent hover:underline">{r.number}</Link>
            <Link href={`/customers/${r.customerId}`} className="min-w-0 flex-1 truncate hover:text-accent">{r.customer}</Link>
            <span className="text-xs text-ink-3">{r.store} · 発行 {r.issueDate.replaceAll("-", "/")}{r.batch ? " · まとめ請求" : ""}</span>
            <Badge tone={r.byKey === "form" ? "warn" : "neutral"} dot={false}>{r.by}</Badge>
            <span className="font-medium tnum">{yen(r.total)}</span>
            {(r.sendTo || r.memo || (r.byKey === "email" && !r.email)) && (
              <span className="basis-full pl-6 text-[11px] text-ink-2">
                {r.sendTo ? `送り先: ${r.sendTo} ` : r.byKey === "email" && r.email ? `送り先: ${r.email} ` : ""}
                {r.byKey === "email" && !r.email ? <span className="text-warn-ink">メールアドレスが未登録です </span> : null}
                {r.memo ? <span className="text-warn-ink">手順: {r.memo}</span> : null}
              </span>
            )}
          </li>
        ))}
      </ul>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <span className="text-sm">{chosen.length} 枚を選択中</span>
        {chosen.length > 0 ? (
          <PdfLink href={`/api/pdf/batch?docs=${encodeURIComponent(docs)}&date=${today}`} className="inline-flex items-center rounded-lg border border-line bg-panel px-3 py-1.5 text-sm font-medium text-ink hover:bg-subtle">まとめて印刷 (1 つの PDF・{chosen.length} 枚)</PdfLink>
        ) : null}
        {chosen.length > 60 && <span className="text-xs text-warn-ink">まとめて印刷は 1 回 60 枚までです</span>}
        <form action={mailInvoices} className="flex items-center gap-2">
          <NoEnterSubmit />
          <input type="hidden" name="returnTo" value={returnTo} />
          {chosen.map((r) => <input key={r.id} type="hidden" name="ids" value={r.id} />)}
          <Button type="submit" variant="secondary" size="sm" disabled={!mailReady || !chosen.length || noMail.length > 0 || chosen.length > 20}>まとめてメールで送る (PDF を添付)</Button>
          {!mailReady && <span className="text-[11px] text-ink-3">メールの送信設定がありません</span>}
          {mailReady && noMail.length > 0 && <span className="text-[11px] text-warn-ink">{noMail[0].customer} ほかのメールアドレスが未登録です</span>}
          {chosen.length > 20 && <span className="text-[11px] text-warn-ink">メールは 1 回 20 枚までです</span>}
        </form>
        <form action={markInvoicesSent} className="flex flex-wrap items-center gap-2">
          <NoEnterSubmit />
          <input type="hidden" name="returnTo" value={returnTo} />
          <input type="hidden" name="channel" value={VIA[via].v} />
          <input type="hidden" name="how" value={VIA[via].how} />
          {chosen.map((r) => <input key={r.id} type="hidden" name="ids" value={r.id} />)}
          <select value={via} onChange={(e) => setVia(Number(e.target.value))} className="field h-8 w-auto py-1 text-sm" aria-label="送付の方法">
            {VIA.map((x, i) => <option key={x.label} value={i}>{x.label}</option>)}
          </select>
          <input type="date" name="sentOn" defaultValue={today} max={today} className="field h-8 w-auto py-1 text-sm" aria-label="送付した日" />
          <Button type="submit" size="sm" disabled={!chosen.length}>送付済みにする</Button>
        </form>
      </div>
    </div>
  );
}
