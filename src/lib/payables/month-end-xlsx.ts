import type { Database } from "@/lib/db/types";
import type { XCell, XSheet } from "@/lib/xlsx-write";
import { bankLabel } from "@/lib/payables/zengin";
import { PAY_METHOD_TEXT, type MonthEndPlan } from "./month-end";

/** 今月末の支払一覧の Excel (振込一覧・請求書ごとの内訳・外したもの・確かめること) */
export function monthEndSheets(db: Pick<Database, "suppliers">, plan: MonthEndPlan): XSheet[] {
  const H = (v: string): XCell => ({ v, bold: true, border: true, fill: "EEF3FB", wrap: true });
  const C = (v: string | number | undefined): XCell => ({ v: v ?? "", border: true, wrap: typeof v === "string", ...(typeof v === "number" ? { num: true } : {}) });
  const [y, m] = plan.month.split("-").map(Number);
  const title = `${y}年${m}月末の総合振込一覧 (振込指定日 ${plan.payDate})`;
  const rows: XCell[][] = [[{ v: title, bold: true, size: 14 }], [], [H("No."), H("仕入先"), H("支払方法"), H("支払サイト"), H("支払金額 (請求額)"), H("手数料の負担"), H("手数料"), H("総合振込の振込金額"), H("振込先の口座"), H("状態"), H("内訳")]];
  plan.suppliers.forEach((r, i) => {
    const bank = db.suppliers.find((s) => s.id === r.supplierId)?.payProfile?.bank;
    rows.push([C(i + 1), C(r.name), C(PAY_METHOD_TEXT[r.method]), C(r.terms), C(r.payAmount), C(r.feeBearer === "theirs" ? "先方負担" : "当方負担"), C(r.fee), C(r.transfer), C(r.hasBank ? bankLabel(bank) : "未登録"), C(r.ready ? "支払承認済み" : "支払の準備が必要"), C([...r.items.map((x) => `${x.label} ${x.amount.toLocaleString("ja-JP")}円`), ...r.notes].join("\n"))]);
  });
  const n = plan.suppliers.length;
  rows.push([C(""), { v: `合計 (${n} 社)`, bold: true, border: true }, C(""), C(""), { v: plan.totals.payAmount, f: n ? `SUM(E4:E${3 + n})` : undefined, num: true, bold: true, border: true }, C(""), C(""), { v: plan.totals.transfer, f: n ? `SUM(H4:H${3 + n})` : undefined, num: true, bold: true, border: true }, C(""), C(""), C("")]);
  rows.push([], [`当方負担の手数料 (目安) ${plan.totals.fee.toLocaleString("ja-JP")} 円。口座から出る額 (目安) ${plan.totals.outflow.toLocaleString("ja-JP")} 円`], ["「総合振込の振込金額」は、先方負担の手数料を差し引いた、総合振込のファイルに入る金額です。インターネットバンキングで手入力するときは「支払金額」を入れてください (先方負担は、受取人マスタの手数料区分で銀行が手数料を差し引きます)。口座振替など自動で支払うものは入れていません。"]);
  if (plan.bankUntil) rows.push([`銀行の明細は ${plan.bankUntil} まで取り込んでいます。照合した支払は二重払いにならないよう差し引いています。`]);
  if (plan.problems.some((p) => p.level === "block")) rows.push([{ v: `金額が決まっていない請求書が ${plan.problems.filter((p) => p.level === "block").length} 件あります (「確かめること」のシート)。この一覧の合計には入っていません。`, bold: true, color: "C0392B" }]);
  const detail: XCell[][] = [[H("仕入先"), H("種類"), H("内容"), H("請求日"), H("支払日"), H("金額"), H("状態"), H("注意")]];
  for (const r of [...plan.suppliers, ...plan.spot]) for (const x of r.items) detail.push([C(r.name), C(x.kind === "purchase" ? "登録済み" : x.kind === "bill" ? "受信箱 (未登録)" : x.kind === "fixed" ? "毎月定額 (未登録)" : "繰越の未払い分 (未登録)"), C(x.label), C(x.invoiceDate), C(x.dueDate), C(x.amount), C(x.status === "approved" ? "支払承認済み" : x.status === "received" ? "受領" : x.status === "pending_approval" ? "承認待ち" : "未登録"), C([...x.notes, ...r.notes].join("\n"))]);
  const REASON: Record<string, string> = { paid: "支払済み", duplicate: "二重の取り込み", debit: "口座振替など", later: "来月以降" };
  const ex: XCell[][] = [[H("理由"), H("仕入先"), H("内容"), H("日付"), H("金額"), H("説明")]];
  for (const e of plan.excluded) ex.push([C(REASON[e.reason]), C(e.name), C(e.label), C(e.date), C(e.amount), C(e.text)]);
  const pr: XCell[][] = [[H("区分"), H("仕入先"), H("金額"), H("内容")]];
  for (const p of plan.problems) pr.push([C(p.level === "block" ? "要対応 (一覧に入っていません)" : "確認"), C(p.name), C(p.amount), C(p.text)]);
  const page = { paper: 9, orientation: "landscape" as const, fitToWidth: true };
  // 今月末に支払うものすべて (総合振込 + 都度振込 + 仕入先が未登録の請求書)。インターネットバンキングで振り込むときの 1 枚
  const all: XCell[][] = [[{ v: `${y}年${m}月末に支払うものすべて (振込指定日 ${plan.payDate})`, bold: true, size: 14 }], [], [H("No."), H("支払先"), H("支払い方"), H("支払金額 (請求額)"), H("手数料の負担"), H("支払日"), H("振込先"), H("請求書"), H("注意")]];
  const lines = [
    ...[...plan.suppliers, ...plan.spot].map((r) => ({ name: r.name, how: PAY_METHOD_TEXT[r.method], amount: r.payAmount, fee: r.feeBearer === "theirs" ? "先方負担" : "当方負担", due: r.items[0]?.dueDate, bank: r.bankText ?? "未登録", label: r.items.map((x) => `${x.label} ${x.amount.toLocaleString("ja-JP")}円`).join("\n"), notes: [...new Set(r.items.flatMap((x) => x.notes))].filter((n) => !n.startsWith("銀行の明細は")).join("\n") })),
    ...plan.unregistered.map((u) => ({ name: u.name, how: "都度振込 (仕入先は未登録)", amount: u.amount, fee: "", due: u.dueDate, bank: u.bankText ?? "請求書を見てください", label: u.label, notes: u.notes.join("\n") })),
  ];
  lines.forEach((l, i) => all.push([C(i + 1), C(l.name), C(l.how), C(l.amount), C(l.fee), C(l.due), C(l.bank), C(l.label), C(l.notes)]));
  all.push([C(""), { v: `合計 (${lines.length} 社)`, bold: true, border: true }, C(""), { v: plan.all.payAmount, f: lines.length ? `SUM(D4:D${3 + lines.length})` : undefined, num: true, bold: true, border: true }, C(""), C(""), C(""), C(""), C("")]);
  const blocked = plan.problems.filter((p) => p.level === "block").length;
  if (blocked) all.push([], [{ v: `金額などが決まらず、この表に入っていない請求書が ${blocked} 件あります (「確かめること」のシート)。`, bold: true }]);
  const sheets: XSheet[] = [
    { name: "今月末の支払", rows: all, widths: [5, 26, 14, 14, 10, 11, 44, 44, 44], page },
    { name: "振込一覧", rows, widths: [5, 24, 10, 18, 14, 10, 8, 18, 34, 14, 60], page },
    { name: "請求書ごとの内訳", rows: detail, widths: [22, 16, 60, 11, 11, 12, 12, 50], page },
    { name: "外したもの", rows: ex, widths: [14, 22, 50, 11, 12, 70], page },
    { name: "確かめること", rows: pr, widths: [24, 24, 12, 90], page },
  ];
  if (plan.spot.length) {
    const spotRows: XCell[][] = [[{ v: `${y}年${m}月末の都度振込 (総合振込の合計には入れていません)`, bold: true, size: 14 }], [], [H("No."), H("仕入先"), H("支払サイト"), H("支払金額 (請求額)"), H("手数料の負担"), H("手数料"), H("振込金額"), H("振込先の口座"), H("内訳")]];
    plan.spot.forEach((r, i) => {
      spotRows.push([C(i + 1), C(r.name), C(r.terms), C(r.payAmount), C(r.feeBearer === "theirs" ? "先方負担" : "当方負担"), C(r.fee), C(r.transfer), C(r.bankText ?? "未登録"), C(r.items.map((x) => `${x.label} ${x.amount.toLocaleString("ja-JP")}円`).join("\n"))]);
    });
    sheets.splice(2, 0, { name: "都度振込", rows: spotRows, widths: [5, 24, 18, 14, 10, 8, 14, 34, 60], page });
  }
  return sheets;
}
