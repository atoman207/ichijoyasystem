import { redirect } from "next/navigation";
import type { CSSProperties } from "react";
import { requireUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewPromoPlan } from "@/lib/auth/permissions";
import { policyReader } from "@/lib/access-policy";
import { toDateKey } from "@/lib/format";
import type { XCell, XSheet } from "@/lib/xlsx-write";
import { promoPlanExport } from "@/lib/promo-plan/export";
import { PrintToolbar } from "@/components/features/PrintToolbar";

export const dynamic = "force-dynamic";

type CellObj = Exclude<XCell, string | number | null | undefined>;
const objOf = (c: XCell): CellObj => (c !== null && typeof c === "object" ? c : { v: c });

function cellText(c: CellObj): string {
  if (c.v === null || c.v === undefined) return "";
  if (typeof c.v === "number") return c.num ? Math.round(c.v).toLocaleString("ja-JP") : String(c.v);
  return c.v;
}

function cellStyle(c: CellObj): CSSProperties {
  return {
    fontWeight: c.bold ? 600 : undefined,
    fontSize: c.size ? `${Math.max(8, Math.min(16, c.size))}px` : undefined,
    textAlign: c.align ?? (typeof c.v === "number" ? "right" : undefined),
    background: c.fill ? `#${c.fill}` : undefined,
    whiteSpace: c.wrap ? "pre-wrap" : undefined,
  };
}

/** 1 枚の表 (Excel と同じ中身)。罫線のない行は見出し・説明として表の外に出す */
function SheetBlock({ sheet, breakBefore }: { sheet: XSheet; breakBefore: boolean }) {
  const cols = Math.max(1, ...sheet.rows.map((r) => r.length));
  return (
    <section className={breakBefore ? "pp-break" : undefined}>
      <h2 className="mb-1 text-[12px] font-semibold">{sheet.name}</h2>
      <table className="w-full border-collapse text-[10px] leading-tight">
        <tbody>
          {sheet.rows.map((row, i) => {
            if (!row.length) return <tr key={i}><td colSpan={cols} className="h-2" /></tr>;
            const cells = row.map(objOf);
            const framed = cells.some((c) => c.border);
            if (!framed) {
              return (
                <tr key={i}>
                  <td colSpan={cols} className="px-1 py-0.5" style={cellStyle(cells[0])}>{cells.map(cellText).filter(Boolean).join("　")}</td>
                </tr>
              );
            }
            return (
              <tr key={i} className="break-inside-avoid">
                {cells.map((c, j) => (
                  <td key={j} colSpan={j === cells.length - 1 ? cols - cells.length + 1 : undefined} className={`px-1 py-0.5 ${c.border ? "border border-ink-3/40" : ""} ${typeof c.v === "number" ? "tnum" : ""}`} style={cellStyle(c)}>
                    {cellText(c)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

const TAB: Record<string, string> = { individual: "individual", plan: "plan", orders: "orders", reaction: "reaction" };

/**
 * 販促の計画・町別反応率の印刷 (A4 横。/print/promo-plan?kind=individual|plan|orders|reaction&pfy=&store=[&sheet=])。
 * Excel と同じ表 (src/lib/promo-plan/export.ts)。見る範囲は経営の数字の閲覧の範囲
 */
export default async function PromoPlanPrintPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const sessionUser = await requireUser();
  const db = await syncDb();
  const user = policyReader(db, sessionUser);
  if (!canViewPromoPlan(user)) redirect("/promotions");
  const today = toDateKey(new Date());
  const { kind, label, scope, sheets } = promoPlanExport(db, user, sp, today);
  const back = `/promotions?${new URLSearchParams({ tab: TAB[kind], pfy: String(scope.fy), ...(scope.store ? { store: scope.store } : {}) }).toString()}`;
  return (
    <div className="min-h-screen bg-subtle py-6 print:bg-white print:py-0">
      <style>{"@page { size: A4 landscape; margin: 8mm; } @media print { .pp-break { break-before: page; } }"}</style>
      <PrintToolbar backHref={back} />
      <div className="mx-auto w-[287mm] max-w-full space-y-4 bg-white px-[6mm] py-[6mm] text-ink shadow print:w-auto print:px-0 print:py-0 print:shadow-none">
        <div>
          <h1 className="text-lg font-semibold tracking-wide">{label} {scope.fy}年度{scope.store ? ` · ${scope.storeName(scope.store)}` : ""}</h1>
          <p className="text-[9px] text-ink-3">出力 {today.replaceAll("-", "/")}</p>
        </div>
        {sheets.length === 0 ? (
          <p className="text-sm text-ink-3">印刷する表がありません。</p>
        ) : (
          sheets.map((s, i) => <SheetBlock key={`${s.name}-${i}`} sheet={s} breakBefore={i > 0} />)
        )}
      </div>
    </div>
  );
}
