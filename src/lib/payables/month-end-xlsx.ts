import type { Database } from "@/lib/db/types";
import type { XCell, XSheet } from "@/lib/xlsx-write";
import { bankLabel } from "@/lib/payables/zengin";
import { PAY_METHOD_TEXT, type MonthEndPlan } from "./month-end";

/** 今月末の支払一覧の Excel (振込一覧・請求書ごとの内訳・外したもの・確かめること) */
export function monthEndSheets(db: Pick<Database, "suppliers">, plan: MonthEndPlan): XSheet[] {
  const H = (v: string): XCell => ({ v, bold: true, border: true, fill: "EEF3FB", wrap: true });
  const C = (v: string | number | undefined): XCell => ({ v: v ?? "", border: true, wrap: typeof v === "string", ...(typeof v === "number" ? { num: true } : {}) });
  const [y, m] = plan.month.split("-").map(Number);
  const title = `${y}年${m}月末の振込一覧 (振込指定日 ${plan.payDate})`;
  const rows: XCell[][] = [[{ v: title, bold: true, size: 14 }], [], [H("No."), H("仕入先"), H("支払方法"), H("支払サイト"), H("支払金額 (請求額)"), H("手数料の負担"), H("手数料"), H("振込額"), H("振込先の口座"), H("状態"), H("内訳")]];
  plan.suppliers.forEach((r, i) => {
    const bank = db.suppliers.find((s) => s.id === r.supplierId)?.payProfile?.bank;
    rows.push([C(i + 1), C(r.name), C(PAY_METHOD_TEXT[r.method]), C(r.terms), C(r.payAmount), C(r.feeBearer === "theirs" ? "先方負担" : "当方負担"), C(r.fee), C(r.transfer), C(r.hasBank ? bankLabel(bank) : "未登録"), C(r.ready ? "支払承認済み" : "支払の準備が必要"), C(r.items.map((x) => `${x.label} ${x.amount.toLocaleString("ja-JP")}円`).join("\n"))]);
  });
  const n = plan.suppliers.length;
  rows.push([C(""), { v: `合計 (${n} 社)`, bold: true, border: true }, C(""), C(""), { v: plan.totals.payAmount, f: n ? `SUM(E4:E${3 + n})` : undefined, num: true, bold: true, border: true }, C(""), C(""), { v: plan.totals.transfer, f: n ? `SUM(H4:H${3 + n})` : undefined, num: true, bold: true, border: true }, C(""), C(""), C("")]);
  rows.push([], [`当方負担の手数料 (目安) ${plan.totals.fee.toLocaleString("ja-JP")} 円。口座から出る額 (目安) ${plan.totals.outflow.toLocaleString("ja-JP")} 円`], ["インターネットバンキングで手入力するときは「支払金額」を入れてください (先方負担は、受取人マスタの手数料区分で銀行が手数料を差し引きます)。総合振込のファイルの金額は「振込額」です。"]);
  if (plan.problems.some((p) => p.level === "block")) rows.push([{ v: `金額が決まっていない請求書が ${plan.problems.filter((p) => p.level === "block").length} 件あります (「確かめること」のシート)。この一覧の合計には入っていません。`, bold: true, color: "C0392B" }]);
  const detail: XCell[][] = [[H("仕入先"), H("種類"), H("内容"), H("請求日"), H("支払日"), H("金額"), H("状態"), H("注意")]];
  for (const r of plan.suppliers) for (const x of r.items) detail.push([C(r.name), C(x.kind === "purchase" ? "登録済み" : x.kind === "bill" ? "受信箱 (未登録)" : x.kind === "fixed" ? "毎月定額 (未登録)" : "繰越の未払い分 (未登録)"), C(x.label), C(x.invoiceDate), C(x.dueDate), C(x.amount), C(x.status === "approved" ? "支払承認済み" : x.status === "received" ? "受領" : x.status === "pending_approval" ? "承認待ち" : "未登録"), C(x.notes.join("\n"))]);
  const REASON: Record<string, string> = { paid: "支払済み", duplicate: "二重の取り込み", debit: "口座振替など", later: "来月以降" };
  const ex: XCell[][] = [[H("理由"), H("仕入先"), H("内容"), H("日付"), H("金額"), H("説明")]];
  for (const e of plan.excluded) ex.push([C(REASON[e.reason]), C(e.name), C(e.label), C(e.date), C(e.amount), C(e.text)]);
  const pr: XCell[][] = [[H("区分"), H("仕入先"), H("金額"), H("内容")]];
  for (const p of plan.problems) pr.push([C(p.level === "block" ? "要対応 (一覧に入っていません)" : "確認"), C(p.name), C(p.amount), C(p.text)]);
  const page = { paper: 9, orientation: "landscape" as const, fitToWidth: true };
  return [
    { name: "振込一覧", rows, widths: [5, 24, 10, 18, 14, 10, 8, 14, 34, 14, 60], page },
    { name: "請求書ごとの内訳", rows: detail, widths: [22, 16, 60, 11, 11, 12, 12, 50], page },
    { name: "外したもの", rows: ex, widths: [14, 22, 50, 11, 12, 70], page },
    { name: "確かめること", rows: pr, widths: [24, 24, 12, 90], page },
  ];
}
