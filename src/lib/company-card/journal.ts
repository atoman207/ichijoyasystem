import type { Database, StoreId } from "@/lib/db/types";
import { CARD_LINE_STATUS, cardLines, type CardLine } from "./card";

/**
 * 税理士事務所への「会社のカードの購入明細」(お客様のご要望 2026-12-05「税理士からはインボイスの有無・勘定科目・消費税率が分かればよい」)
 * ------------------------------------------------------------
 * 利用した月のカードの利用明細の行を、品目 (Amazon の購入データと照合した行) → 分けた内訳 → 結んだ経費 の細かさで 1 行ずつ。
 * 通帳の仕訳 (カード会社の引き落とし) の内訳に使う: 利用日・カード・利用先・品名・勘定科目・店番・税率・非インボイス・金額
 * import は型と card.ts だけ
 */

export interface CardPurchaseRow {
  date: string;
  card?: string;
  merchant: string;
  name: string;
  account: string;
  storeId?: StoreId;
  reduced: boolean;
  nonInvoice: boolean;
  amount: number;
  /** 登録した経費の番号 */
  expense?: string;
  status: string;
  lineId: string;
}

const reducedOf = (amount: number, tax: number) => amount !== 0 && Math.abs(tax - Math.floor((Math.abs(amount) * 8) / 108) * Math.sign(amount)) <= 1 && Math.abs(tax - Math.floor((Math.abs(amount) * 10) / 110) * Math.sign(amount)) > 1;

export function cardPurchaseRows(db: Pick<Database, "settings" | "expenses">, month: string, inScope: (s: StoreId) => boolean = () => true): CardPurchaseRow[] {
  const exp = new Map(db.expenses.map((e) => [e.id, e]));
  const out: CardPurchaseRow[] = [];
  const add = (l: CardLine, r: Omit<CardPurchaseRow, "date" | "card" | "merchant" | "status" | "lineId">) => {
    if (r.storeId && !inScope(r.storeId)) return;
    out.push({ date: l.date, card: l.card, merchant: l.merchant, status: CARD_LINE_STATUS[l.status].label, lineId: l.id, ...r });
  };
  for (const l of cardLines(db, month)) {
    const numbers = (l.expenseIds ?? []).map((id) => exp.get(id)?.number).filter(Boolean).join("・") || undefined;
    if (l.status === "registered" && l.items?.length) {
      for (const i of l.items) add(l, { name: i.name, account: i.account, storeId: i.storeId, reduced: Boolean(i.reduced), nonInvoice: Boolean(i.nonInvoice), amount: i.amount, expense: numbers });
    } else if (l.status === "registered" && l.parts?.length) {
      l.parts.forEach((p, k) => add(l, { name: p.label ?? l.merchant, account: p.account, storeId: p.storeId, reduced: Boolean(p.reduced), nonInvoice: Boolean(p.nonInvoice), amount: p.amount, expense: exp.get(l.expenseIds?.[k] ?? "")?.number ?? numbers }));
    } else if (l.status === "linked") {
      for (const id of l.expenseIds ?? []) {
        const e = exp.get(id);
        if (e) add(l, { name: e.description || l.merchant, account: e.account, storeId: e.storeId, reduced: reducedOf(e.amount, e.taxAmount), nonInvoice: /非インボイス/.test(e.description), amount: e.amount, expense: e.number });
      }
    } else add(l, { name: l.status === "ignored" ? (l.ignoreNote ?? "対象外") : "(振り分け待ち)", account: "", reduced: false, nonInvoice: false, amount: l.amount });
  }
  return out;
}
