import { notFound } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewSharedTable } from "@/lib/auth/permissions";
import { parseStateParam } from "@/lib/shared-tables/query";
import { tableOf } from "@/lib/shared-tables/ops";
import { tableRows, totalsRow, viewQuery } from "@/lib/shared-tables/view";
import { TOTAL_LABEL } from "@/lib/shared-tables/columns";
import { jstToday } from "@/lib/shared-tables/reminders";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";

/** 共有の表の印刷 (A4 縦 / 横。画面の並べ替え・絞り込み・隠す列・合計のまま = ?state=、保存した表示 = ?view=) */
export default async function SharedTablePrintPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = await syncDb();
  const t = tableOf(db, id);
  if (!t || t.deletedAt || !canViewSharedTable(user, t)) notFound();
  const landscape = sp.orient !== "portrait";
  const q = parseStateParam(sp.state) ?? viewQuery(t, sp.view, user) ?? { sort: [], filters: [] };
  const { columns, rows } = tableRows(db, user, t, q);
  const cols = columns.filter((c) => c.type !== "file");
  const totals = ("totals" in q ? q.totals : undefined) ?? {};
  const totalTexts = totalsRow(cols, rows, totals);
  const hasTotals = Object.keys(totalTexts).length > 0;
  const qs = (orient: string) => `/print/tables/${t.id}?orient=${orient}${sp.state ? `&state=${encodeURIComponent(sp.state)}` : sp.view ? `&view=${encodeURIComponent(sp.view)}` : ""}`;
  const right = (type: string) => type === "number" || type === "money";
  const filtered = q.filters.length > 0 || !!q.search;

  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{`@page { size: A4 ${landscape ? "landscape" : "portrait"}; margin: 8mm; } @media print { thead { display: table-header-group; } tr { break-inside: avoid; } }`}</style>
      <PrintToolbar backHref={`/tables/${t.id}`} />
      <div className="mx-auto mb-3 flex max-w-full items-center gap-2 px-2 text-sm print:hidden" style={{ width: landscape ? "297mm" : "210mm" }}>
        <span className="text-ink-3">用紙の向き:</span>
        <Link href={qs("portrait")} className={landscape ? "text-accent-ink hover:underline" : "font-semibold"}>
          A4 縦
        </Link>
        <Link href={qs("landscape")} className={landscape ? "font-semibold" : "text-accent-ink hover:underline"}>
          A4 横
        </Link>
      </div>
      <div className="mx-auto max-w-full bg-white px-[6mm] py-[6mm] text-ink shadow print:w-auto print:px-0 print:py-0 print:shadow-none" style={{ width: landscape ? "297mm" : "210mm" }}>
        <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
          <div>
            <h1 className="text-base font-semibold">{t.name}</h1>
            {t.description && <p className="text-[10px] text-ink-2">{t.description}</p>}
          </div>
          <p className="text-[9px] text-ink-3">
            出力 {jstToday().replaceAll("-", "/")} · {rows.length} 行{filtered ? " (絞り込みあり)" : ""}
          </p>
        </div>
        <table className="w-full border-collapse text-[9px] leading-snug">
          <thead>
            <tr>
              <th className="border border-ink-3/40 bg-subtle px-1 py-0.5 text-left font-medium">#</th>
              {cols.map((c) => (
                <th key={c.id} className={`border border-ink-3/40 bg-subtle px-1 py-0.5 font-medium ${right(c.type) ? "text-right" : "text-left"}`}>
                  {c.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="border border-ink-3/40 px-1 py-0.5 text-ink-3">{r.seq}</td>
                {cols.map((c) => (
                  <td key={c.id} className={`border border-ink-3/40 px-1 py-0.5 align-top whitespace-pre-wrap ${right(c.type) ? "text-right" : ""}`}>
                    {r.text[c.id]}
                  </td>
                ))}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={cols.length + 1} className="border border-ink-3/40 px-1 py-2 text-center text-ink-3">
                  行がありません
                </td>
              </tr>
            )}
          </tbody>
          {hasTotals && (
            <tfoot>
              <tr>
                <td className="border border-ink-3/40 bg-subtle px-1 py-0.5 font-medium">計</td>
                {cols.map((c) => (
                  <td key={c.id} className={`border border-ink-3/40 bg-subtle px-1 py-0.5 font-medium ${right(c.type) ? "text-right" : ""}`}>
                    {totalTexts[c.id] ? `${TOTAL_LABEL[totals[c.id]]} ${totalTexts[c.id]}` : ""}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
