import type { CashEntry } from "@/lib/db/types";

/** 銀行の口座の書き方 (「肥後/フ」「肥/中央」「商工中金」など) */
const BANK_NAME = /^(?!\d)[^\s　/／（(]{1,8}[/／][^\s　（(]{1,6}$|^(?:[^\s　（(へにをの]{1,10}(?:銀行|信用金庫|信金|中金)|ゆうちょ|[^\s　（(へにをの]{0,8}農協)[^\s　（(へにを]{0,8}$/;

/** 預け入れ・引き出しの口座の名前 (相手・摘要のどちらかに書かれたもの) と、残りの文字 */
export function bankOfEntry(c: Pick<CashEntry, "counterparty" | "description">): { bank?: string; rest: string } {
  const parts = [c.counterparty ?? "", c.description].map((x) => x.trim());
  const i = parts.findIndex((x) => x && BANK_NAME.test(x));
  if (i < 0) return { rest: parts.filter(Boolean).join(" ") };
  return { bank: parts[i], rest: parts[1 - i] ?? "" };
}
