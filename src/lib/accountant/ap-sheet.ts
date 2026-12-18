import type { Database, StoreId } from "@/lib/db/types";
import type { SheetCtx } from "@/lib/accountant/sheets";
import { apMonthly, inApScope, monthEnd, type ApMonthly } from "@/lib/payables/ap-monthly";
import { codeOrder } from "@/lib/accountant/transfer-detail";
import { payDateOf } from "@/lib/suppliers";
import { splitsOf } from "@/lib/payables/book";
import { isAdAccount } from "@/lib/ad-account";
import { colName, type XCell, type XSheet, type XStyle } from "@/lib/xlsx-write";

/**
 * 買掛一覧 (お客様の「買掛一覧」と同じ形。税理士に渡す範囲 = 総合振込の買掛金と未払金)
 * ------------------------------------------------------------
 * 1 枚目 = 集計 (行ラベル: コード → 仕入先 → 科目 / 前月残・当月仕入・当月支払・当月残・翌月支払 と 総計)
 * 2 枚目 = 明細 (コード・仕入れ先・店舗・科目 × 月ごとの 仕入・支払・残。残は数式)。期首 (6 月) か、記録のある最初の月から
 * 数字は買掛一覧 (apMonthly) と同じ。翌月支払 = 月末に残っている請求のうち、支払予定日が翌月までのもの
 */

/** 買掛一覧の期首の月 (いまの表は 5 月残から) */
const FISCAL_START = 6;

/** 列の名前 (1 = A) */
const col = (n: number) => colName(n - 1);

const HEAD: XStyle = { border: true, align: "center", fill: "DDEBF7" };
const money: XStyle = { border: true, num: true, align: "right" };
const text: XStyle = { border: true };

const addMonths = (month: string, n: number): string => {
  const k = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + n;
  return `${Math.floor(k / 12)}-${String((k % 12) + 1).padStart(2, "0")}`;
};
const monthNo = (month: string) => Number(month.slice(5, 7));
/**
 * 科目の表示 (お客様のご指示 2026-12-18「■3」: 広告関係の仕入先は、本部按分の金額と各店舗の独自経費の金額が分かるように)。
 * 広告宣伝費は 本部 = 「広告宣伝費 (本部按分)」/ 店舗 = 「広告宣伝費 (合志 独自)」に分ける。ほかの科目はそのまま
 */
function accountLabel(db: Database, storeId: StoreId, account: string): string {
  if (!isAdAccount(account)) return account;
  const st = db.stores.find((s) => s.id === storeId);
  return st?.kind === "hq" || !st ? `${account} (本部按分)` : `${account} (${(st.shortName || st.name).replace(/店$/, "")} 独自)`;
}
const nonZero = (v: number): number | "" => v || "";

export function apFormSheets(db: Database, c: SheetCtx): XSheet[] {
  return [apPivotSheet(db, c), apDetailSheet(db, c)];
}

/** 仕入先 × 店舗 × 科目ごとの、翌月までに支払う額 (月末に残っている請求) */
function nextPayments(db: Database, c: SheetCtx): Map<string, number> {
  const end = monthEnd(c.month);
  const nextEnd = monthEnd(addMonths(c.month, 1));
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const out = new Map<string, number>();
  for (const p of db.purchases) {
    const s = suppliers.get(p.supplierId);
    if (p.status === "rejected" || p.invoiceDate > end || !c.canViewPurchase(p) || !inApScope(p, s, "bulk")) continue;
    const paid = p.status === "paid" ? p.paidAt : undefined;
    if (paid && paid <= end) continue;
    if ((paid ?? payDateOf(p)) > nextEnd) continue;
    for (const sp of splitsOf(p)) {
      if (c.storeId && sp.storeId !== c.storeId) continue;
      const key = `${p.supplierId}|${accountLabel(db, sp.storeId, sp.account)}`;
      out.set(key, (out.get(key) ?? 0) + sp.amount);
    }
  }
  return out;
}

/** 仕入先の並び (コードの順 → 名前) */
function ordered(db: Database, a: ApMonthly) {
  const code = new Map(db.suppliers.map((s) => [s.id, s.payProfile?.code ?? ""]));
  return a.suppliers.map((s) => ({ ...s, code: code.get(s.supplierId) ?? "" })).sort((x, y) => codeOrder(x.code) - codeOrder(y.code) || x.name.localeCompare(y.name, "ja"));
}

function apPivotSheet(db: Database, c: SheetCtx): XSheet {
  const a = apMonthly(db, c.month, { scope: "bulk", storeId: c.storeId, canView: c.canViewPurchase });
  const next = nextPayments(db, c);
  const mon = monthNo(c.month);
  const prev = monthNo(addMonths(c.month, -1));
  const nextMon = monthNo(addMonths(c.month, 1));
  const line = (label: string | number, v: number[], st: XStyle = {}): XCell[] => [{ v: label, ...text, ...st }, ...v.map((x): XCell => ({ v: x, ...money, ...st }))];
  const rows: XCell[][] = [[], [], ["行ラベル", `合計 / ${prev}月残`, `合計 / ${mon}月仕入`, `合計 / ${mon}月支払`, `合計 / ${mon}月残`, `合計 / ${nextMon}月支払`].map((v): XCell => ({ v, ...HEAD, bold: true }))];
  let nextTotal = 0;
  for (const s of ordered(db, a)) {
    const accounts = new Map<string, number[]>();
    for (const r of s.rows) {
      const label = accountLabel(db, r.storeId, r.account);
      const x = accounts.get(label) ?? [0, 0, 0, 0, 0];
      [r.opening, r.purchases, r.payments, r.closing].forEach((v, i) => (x[i] += v));
      accounts.set(label, x);
    }
    for (const [k, x] of accounts) x[4] = next.get(`${s.supplierId}|${k}`) ?? 0;
    const sum = [...accounts.values()].reduce((t, x) => t.map((v, i) => v + x[i]), [0, 0, 0, 0, 0]);
    nextTotal += sum[4];
    rows.push(line(s.code || "(コードなし)", sum, { bold: true }), line(`　${s.name}`, sum));
    for (const [k, x] of [...accounts].sort(([p], [q]) => p.localeCompare(q, "ja"))) rows.push(line(`　　${k}`, x));
  }
  rows.push(line("総計", [a.totals.opening, a.totals.purchases, a.totals.payments, a.totals.closing, nextTotal], { bold: true, fill: "DDEBF7" }));
  return { name: `${c.month.replace(/-0?/, ".")}買掛一覧`, rows, widths: [30.5, 14.6, 14.6, 14.6, 14.6, 14.6], page: { paper: 9, orientation: "portrait", fitToWidth: true, margins: { left: 0.5, right: 0.4, top: 0.5, bottom: 0.5, header: 0.3, footer: 0.3 } } };
}

interface DetailRow {
  supplierId: string;
  code: string;
  name: string;
  nonInvoice: boolean;
  site: number;
  storeId: StoreId;
  account: string;
  opening: number;
  months: { purchases: number; payments: number; closing: number }[];
}

function apDetailSheet(db: Database, c: SheetCtx): XSheet {
  const year = Number(c.month.slice(0, 4));
  const start = `${monthNo(c.month) >= FISCAL_START ? year : year - 1}-${String(FISCAL_START).padStart(2, "0")}`;
  const months: string[] = [];
  for (let m = start; m <= c.month; m = addMonths(m, 1)) months.push(m);
  const tables = months.map((m) => apMonthly(db, m, { scope: "bulk", storeId: c.storeId, canView: c.canViewPurchase }));
  // 期首から記録のない月は出さない (選んだ月は必ず出す)
  const firstUsed = tables.findIndex((t) => t.suppliers.length > 0);
  const from = Math.min(firstUsed < 0 ? months.length - 1 : firstUsed, months.length - 1);
  const used = tables.slice(from);
  const usedMonths = months.slice(from);
  const suppliers = new Map(db.suppliers.map((s) => [s.id, s]));
  const rowsBy = new Map<string, DetailRow>();
  used.forEach((t, k) => {
    for (const s of t.suppliers)
      for (const r of s.rows) {
        const key = `${r.supplierId}|${r.storeId}|${r.account}`;
        let d = rowsBy.get(key);
        if (!d) {
          const sup = suppliers.get(r.supplierId);
          rowsBy.set(key, (d = { supplierId: r.supplierId, code: sup?.payProfile?.code ?? "", name: s.name, nonInvoice: s.nonInvoice, site: sup?.payMonthOffset ?? 1, storeId: r.storeId, account: r.account, opening: 0, months: used.map(() => ({ purchases: 0, payments: 0, closing: 0 })) }));
        }
        // 同じ科目に買掛金と未払金があれば足す (区分ごとの表は 3 枚目)
        if (k === 0) d.opening += r.opening;
        d.months[k].purchases += r.purchases;
        d.months[k].payments += r.payments;
        d.months[k].closing += r.closing;
      }
  });
  const storeIx = new Map(db.stores.map((s, i) => [s.id, s.kind === "hq" ? -1 : i]));
  const storeName = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : (s.shortName || s.name).replace(/店$/, "")]));
  const list = [...rowsBy.values()].sort((a, b) => codeOrder(a.code) - codeOrder(b.code) || a.name.localeCompare(b.name, "ja") || (storeIx.get(a.storeId) ?? 99) - (storeIx.get(b.storeId) ?? 99) || a.account.localeCompare(b.account, "ja"));
  const prev = monthNo(addMonths(usedMonths[0], -1));
  const first = 4;
  const closeCol = (k: number) => (k < 0 ? "E" : col(5 + k * 3 + 3));
  const rows: XCell[][] = [
    ["", "1ヶ月サイト：色なし", "※口座振替・都度振込などの仕入先 (計上の区分 = 支払時に計上) は、この一覧にありません (総合振込の買掛金・未払金の一覧)"],
    ["【税込】", { v: "2ヶ月サイト：色あり", fill: "FCE4D6" }, "※非インボイスの仕入先は、名前の前に ☆"],
    ["コード", "仕入れ先", "店舗", "科目", `${prev}月残`, ...usedMonths.flatMap((m) => [`${monthNo(m)}月仕入`, `${monthNo(m)}月支払`, `${monthNo(m)}月残`])].map((v): XCell => ({ v, ...HEAD })),
    ...list.map((r, i): XCell[] => {
      const at = first + i;
      const fill: XStyle = r.site >= 2 ? { fill: "FCE4D6" } : {};
      const code = Number(r.code);
      return [
        { v: r.code && Number.isFinite(code) ? code : r.code, border: true, align: "center" },
        { v: `${r.nonInvoice ? "☆" : ""}${r.name}`, ...text, ...fill, shrink: true },
        { v: isAdAccount(r.account) && db.stores.find((x) => x.id === r.storeId)?.kind === "hq" ? "本部按分" : (storeName.get(r.storeId) ?? r.storeId), ...text, align: "center" },
        { v: r.account, ...text, shrink: true },
        { v: r.opening, ...money },
        ...r.months.flatMap((x, k): XCell[] => [
          { v: nonZero(x.purchases), ...money },
          { v: nonZero(x.payments), ...money },
          { v: x.closing, f: `${closeCol(k - 1)}${at}+${col(5 + k * 3 + 1)}${at}-${col(5 + k * 3 + 2)}${at}`, ...money },
        ]),
      ];
    }),
  ];
  const lastRow = first + list.length - 1;
  const total = (n: number, v: number): XCell => ({ v, f: list.length ? `SUM(${col(n)}${first}:${col(n)}${lastRow})` : undefined, ...money, bold: true });
  rows.push([
    { v: "", ...text },
    { v: "合計", ...text, bold: true },
    { v: "", ...text },
    { v: "", ...text },
    total(5, list.reduce((a, r) => a + r.opening, 0)),
    ...usedMonths.flatMap((_, k) => [total(5 + k * 3 + 1, list.reduce((a, r) => a + r.months[k].purchases, 0)), total(5 + k * 3 + 2, list.reduce((a, r) => a + r.months[k].payments, 0)), total(5 + k * 3 + 3, list.reduce((a, r) => a + r.months[k].closing, 0))]),
  ]);
  return { name: c.month.replace(/-0?/, "."), rows, widths: [8, 25.4, 6.5, 14, 11, ...usedMonths.flatMap(() => [10.4, 10.4, 11])], page: { paper: 8, orientation: "landscape", fitToWidth: true, margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 } } };
}
