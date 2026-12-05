import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { userName } from "@/lib/db/queries";
import { BANK_MATCH_LABEL, MANUAL_CATEGORY_LABEL, type BankLine, type BankRef } from "@/lib/bank/lines";
import { confidenceOf, payeeOf, type BankActionKind, type Candidate } from "@/lib/bank/match";
import { recordBankMatch, undoBankMatchAction } from "@/lib/actions/bank";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { prepaidAll } from "@/lib/payables/prepaid";
import { Badge, Button, Input } from "@/components/ui";

/** 照合の画面の部品 (行の表示・候補のボタン・照合の取り消し) */

export const ACTION_BUTTON: Record<BankActionKind, string> = {
  payment: "入金を登録",
  settle: "まとめて消込",
  link: "結び付ける",
  pay_purchase: "支払完了にする",
  pay_transfer: "支払完了にする",
  pay_recurring: "支払済みにする",
  pay_expense: "精算済みにする",
  prepay: "前払金として記録",
  classify: "分類する",
};

/** 結び付けた記録の画面 */
export function refHref(db: Database, r: BankRef): string | undefined {
  switch (r.type) {
    case "payment": {
      const p = db.payments.find((x) => x.id === r.id);
      return p ? `/invoices/${p.invoiceId}` : undefined;
    }
    case "invoice":
      return `/invoices/${r.id}`;
    case "settlement":
      return "/finance?tab=monthly";
    case "cashless_txn":
      return "/finance/cashless?tab=match&state=all";
    case "cash": {
      const c = db.cashEntries.find((x) => x.id === r.id);
      return c ? `/cashbook?store=${c.storeId}&month=${c.date.slice(0, 7)}` : undefined;
    }
    case "purchase":
    case "purchase_rest":
      return `/purchases/${r.id}`;
    case "supplier":
      return `/suppliers/${r.id}`;
    case "prepaid": {
      const pp = prepaidAll(db.settings).find((x) => x.id === r.id);
      return pp ? `/suppliers/${pp.supplierId}#prepaid` : undefined;
    }
    case "transfer_batch":
      return "/payables?tab=transfer";
    case "recurring":
      return "/payables?tab=recurring";
    case "expense":
      return `/expenses/${r.id}`;
    default:
      return undefined;
  }
}

export function RefList({ db, refs }: { db: Database; refs: BankRef[] }) {
  if (!refs.length) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-xs">
      {refs.map((r) => {
        const href = refHref(db, r);
        return (
          <li key={`${r.type}:${r.id}`} className="flex flex-wrap gap-x-2">
            {href ? <Link href={href} className="text-accent hover:underline">{r.label}</Link> : <span>{r.label}</span>}
            {r.amount !== undefined && <span className="tnum text-ink-2">{yen(r.amount)}</span>}
          </li>
        );
      })}
    </ul>
  );
}

/** 明細の行の見出し (日付・相手・金額) */
export function LineHead({ l, account }: { l: BankLine; account?: string }) {
  const payee = payeeOf(l);
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
      <span className="whitespace-nowrap text-sm font-medium">{fmtDate(l.date)}</span>
      <Badge tone={l.dir === "in" ? "good" : "serious"} dot={false}>{l.dir === "in" ? "入金" : "出金"}</Badge>
      <span className="min-w-0 flex-1 break-words text-sm">{payee || l.description || "(摘要なし)"}{l.payer && l.description && l.description !== l.payer ? <span className="ml-2 text-xs text-ink-3">{l.description}</span> : null}{l.kindLabel ? <span className="ml-2 text-xs text-ink-3">{l.kindLabel}</span> : null}</span>
      <span className={`whitespace-nowrap text-base font-semibold tnum ${l.dir === "in" ? "text-good-ink" : "text-serious-ink"}`}>{l.dir === "in" ? "" : "−"}{yen(l.amount)}</span>
      {l.balance !== undefined && <span className="whitespace-nowrap text-xs text-ink-3 tnum">残高 {yen(l.balance)}</span>}
      {account && <span className="whitespace-nowrap text-xs text-ink-3">{account}</span>}
    </div>
  );
}

/** 照合済みの表示と取り消し */
export function MatchedBox({ db, l, back }: { db: Database; l: BankLine; back: string }) {
  const m = l.match!;
  return (
    <div className="mt-2 rounded-lg border border-good/40 bg-good-soft/40 px-3 py-2" data-testid={`matched-${l.id}`}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge tone="good">照合済み</Badge>
        <span className="font-medium">{m.kind === "manual" ? `分類: ${MANUAL_CATEGORY_LABEL[m.category ?? "other"]}` : BANK_MATCH_LABEL[m.kind]}</span>
        <span className="text-xs text-ink-3">{userName(m.by)} {fmtDateTime(m.at)}{m.created ? "" : " · 記録はもとからあるもの"}</span>
      </div>
      <RefList db={db} refs={m.refs} />
      {m.note && <div className="mt-1 text-xs text-ink-2">{m.note}</div>}
      <details className="mt-1 text-xs">
        <summary className="cursor-pointer text-ink-3 hover:text-ink">照合を取り消す</summary>
        <form action={undoBankMatchAction} className="mt-2 flex flex-wrap items-end gap-2">
          <NoEnterSubmit />
          <input type="hidden" name="line" value={l.id} />
          <input type="hidden" name="returnTo" value={back} />
          <Input name="reason" placeholder="取り消す理由 (例: 別のお客様の入金だった)" className="w-72 max-w-full" required />
          <Button type="submit" size="sm" variant="secondary">取り消す</Button>
          <span className="w-full text-ink-3">{m.created ? (m.kind === "payment" ? "登録した入金を取り消し、請求書を入金前に戻します。" : m.kind === "settlement" ? "消込を取り消し、入金待ちに戻します。" : m.kind === "prepaid" ? "前払金の記録を取り消します (請求書に充当していれば、先に充当を取り消してください)。" : m.refs.some((r) => r.type === "purchase_rest" || r.type === "prepaid") ? "支払完了を取り消し、支払待ちに戻します。一部支払で分けた請求書は、残りがまだ支払待ちなら 1 枚に戻し、多い分の前払金は取り消します。" : "支払完了・精算済みを取り消し、支払待ちに戻します。") : "結び付けを外すだけです (記録はそのまま)。"}</span>
        </form>
      </details>
    </div>
  );
}

/** 候補 1 件 (ボタンを押すとその内容で記録) */
export function CandidateRow({ db, l, c, back, top }: { db: Database; l: BankLine; c: Candidate; back: string; top?: boolean }) {
  const conf = confidenceOf(c.score);
  const needNote = Boolean(c.rest);
  return (
    <div className={`rounded-lg border px-3 py-2 ${top ? "border-accent/40 bg-accent-soft/30" : "border-line"}`} data-testid={`cand-${l.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={conf.tone}>{conf.label}</Badge>
        <span className="min-w-0 flex-1 text-sm font-medium">{c.title}</span>
      </div>
      <ul className="mt-1 list-disc pl-5 text-xs text-ink-2">
        {c.reasons.map((r, i) => <li key={i}>{r}</li>)}
      </ul>
      {c.warn && <div className="mt-1 text-xs text-warn-ink">{c.warn}</div>}
      <RefList db={db} refs={c.refs} />
      <form action={recordBankMatch} className="mt-2 flex flex-wrap items-end gap-2">
        <NoEnterSubmit />
        <input type="hidden" name="line" value={l.id} />
        <input type="hidden" name="cand" value={c.key} />
        <input type="hidden" name="returnTo" value={back} />
        <Input name="note" placeholder={needNote ? "請求書のない分の理由 (必ず)" : "メモ (任意)"} className="w-64 max-w-full" required={needNote} />
        <Button type="submit" size="sm">{ACTION_BUTTON[c.action]}</Button>
      </form>
    </div>
  );
}
