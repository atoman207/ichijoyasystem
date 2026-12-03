"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { PaymentMethod } from "@/lib/db/types";
import { postCashReceipts } from "@/lib/actions/payments";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { PendingButton } from "@/components/ui/PendingButton";
import { buttonClass } from "@/components/ui";

/**
 * 現金の入金予定の記帳 (現金出納帳の画面。お客様のご要望 2026-12-02「■2」「■4」「■5」)
 * 受け取った請求書を選び、現金 (現金出納帳に記帳する額) と、ほかの支払方法 (カード・電子決済・商品券・振込。2 つまで) の内訳を確かめて記帳する。
 * 例: 売上 30 万円 = 現金 10 万円 + カード 20 万円 → 現金出納帳には 10 万円だけ、カードは決済会社からの入金待ち (未収入金) になる。
 * 内訳の合計が請求の残りを超えると記帳できない (サーバーでも確かめる = src/lib/payments.ts の postExpectedCash)
 *
 * 自社の商品券 (畳プレミアム商品券。お客様のご質問 2026-12-03「具体的な操作手順」): 販売した額・その場で販売したか・プレミアム分の 3 つを必ず選び、
 * 記帳する前に「現金出納帳に入る金額」と「あとで銀行に入る金額」を同じ画面で確かめられるようにする (空欄・印の付け忘れで、現金が合わなくならないように)
 */
export interface ExpectedRow {
  invoiceId: string;
  number: string;
  customer: string;
  basis: "receipt" | "plan";
  basisText: string;
  amount: number;
  remaining: number;
  others: { method: PaymentMethod; amount: number }[];
  /** 商品券で払う予定・領収書に商品券がある (商品券の欄を開いておく) */
  voucher: boolean;
}

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const num = (v: string) => {
  const n = Number(v.normalize("NFKC").replace(/[,，円¥\s]/g, ""));
  return Number.isFinite(n) ? Math.round(n) : NaN;
};
const OTHER_METHODS: { id: PaymentMethod; label: string }[] = [
  { id: "card", label: "カード" },
  { id: "paypay", label: "電子決済 (PayPay など)" },
  { id: "voucher", label: "商品券" },
  { id: "transfer", label: "振込" },
  { id: "other", label: "その他" },
];
const methodLabel = (m: PaymentMethod) => OTHER_METHODS.find((x) => x.id === m)?.label ?? m;

/** 内訳の欄の初期値 (領収書の内訳 → 商品券の予定 → カード。2 つの欄が同じ方法にならないように) */
function initialParts(r: ExpectedRow): { method: PaymentMethod; amount: string }[] {
  const out = r.others.slice(0, 2).map((o) => ({ method: o.method, amount: String(o.amount) }));
  const order: PaymentMethod[] = r.voucher ? ["voucher", "card"] : ["card", "voucher"];
  while (out.length < 2) out.push({ method: order.find((m) => !out.some((x) => x.method === m)) ?? "transfer", amount: "" });
  return out;
}

/** 振替伝票の勘定科目の名前 (会計データの設定。src/lib/accounting.ts) */
export interface SlipAccounts {
  voucher: string;
  voucherWait: string;
  premiumOwn: string;
  receivable: string;
}

function Row({ r, canPost, accounts }: { r: ExpectedRow; canPost: boolean; accounts: SlipAccounts }) {
  const [on, setOn] = useState(false);
  const [cash, setCash] = useState(String(r.amount));
  const [parts, setParts] = useState(() => initialParts(r));
  const [open, setOpen] = useState(r.others.length > 0 || r.voucher);
  const [kind, setKind] = useState<"own" | "external">("own");
  const [book, setBook] = useState("");
  const [sold, setSold] = useState<"" | "1" | "0">("");
  const [premium, setPremium] = useState<"" | "1" | "0">("");
  const cashN = num(cash) || 0;
  const sum = cashN + parts.reduce((a, p) => a + (num(p.amount) || 0), 0);
  const bad = [cash, ...parts.map((p) => p.amount)].some((v) => v.trim() && (Number.isNaN(num(v)) || num(v) < 0));
  const over = sum > r.remaining;
  const vouchers = parts.filter((p) => p.method === "voucher" && num(p.amount) > 0);
  const hasVoucher = vouchers.length > 0;
  const face = vouchers.reduce((a, p) => a + num(p.amount), 0);
  const own = hasVoucher && kind === "own";
  const bookN = num(book);
  const bookOk = book.trim() !== "" && Number.isFinite(bookN) && bookN > 0 && bookN <= face;
  const bookOver = book.trim() !== "" && Number.isFinite(bookN) && bookN > face;
  const premiumAmount = own && bookOk ? face - bookN : 0;
  const set = (i: number, patch: Partial<{ method: PaymentMethod; amount: string }>) => setParts((ps) => ps.map((p, k) => (k === i ? { ...p, ...patch } : p)));
  // 記帳の前の確かめ: 現金出納帳に入る額・あとで入る額
  const soldCash = own && sold === "1" && bookOk ? bookN : 0;
  const ready = !bad && !over && sum > 0 && vouchers.length < 2 && (!own || (bookOk && sold !== "" && (premiumAmount === 0 || premium !== "")));
  // 誤りのあるあいだは送信しない (サーバーで断られると画面が描き直され、入れた内容が消えるため)。理由は現金の欄に出る
  const problem = !on
    ? ""
    : bad
      ? "金額は 0 以上の数字で入れてください。"
      : vouchers.length > 1
        ? "商品券は 1 つの欄にまとめて入れてください。"
        : over
          ? `内訳の合計 ${yen(sum)} が請求の残り ${yen(r.remaining)} を超えています。「現金」には、工事代金として受け取った現金だけを入れてください (商品券の代金は足しません)。`
          : sum <= 0
            ? "受け取った金額を入れてください。"
            : "";
  const cashRef = useRef<HTMLInputElement>(null);
  const bookRef = useRef<HTMLInputElement>(null);
  useEffect(() => cashRef.current?.setCustomValidity(problem), [problem]);
  const bookProblem = !on || !own || book.trim() === "" || bookOk ? "" : bookOver ? `販売した額が額面 ${yen(face)} を超えています。` : "販売した額を 1 円以上の数字で入れてください。";
  useEffect(() => bookRef.current?.setCustomValidity(bookProblem), [bookProblem, own]);
  const waits = [
    ...parts.filter((p) => (p.method === "card" || p.method === "paypay") && num(p.amount) > 0).map((p) => `${methodLabel(p.method)} ${yen(num(p.amount))}`),
    ...(hasVoucher && kind === "external" ? [`商品券の換金 ${yen(face)}`] : []),
    ...(premiumAmount > 0 && premium === "1" ? [`商品券のプレミアム分 ${yen(premiumAmount)}`] : []),
  ];
  // 商品券の使用の振替伝票 (自動。手で書かない。お客様のご要望 2026-12-03)
  const premiumAccount = premium === "1" ? accounts.voucherWait : accounts.premiumOwn;
  const slip = !hasVoucher
    ? ""
    : kind === "external"
      ? `${accounts.voucherWait} ${yen(face)} / ${accounts.receivable} ${yen(face)}`
      : premiumAmount > 0 && premiumAccount !== accounts.voucher
        ? `${accounts.voucher} ${yen(bookN)}・${premiumAccount} ${yen(premiumAmount)} / ${accounts.receivable} ${yen(face)}`
        : `${accounts.voucher} ${yen(face)} / ${accounts.receivable} ${yen(face)}`;
  return (
    <li className={`px-3 py-2 ${on ? "bg-accent-soft/30" : ""}`} data-testid="cash-expected-row">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {canPost && <input type="checkbox" name="invoiceId" value={r.invoiceId} checked={on} onChange={(e) => setOn(e.target.checked)} aria-label={`${r.number} の現金を記帳する`} />}
        <div className="min-w-0 flex-1">
          <Link href={`/invoices/${r.invoiceId}`} className="font-medium text-ink hover:underline">
            {r.customer} 様 <span className="text-xs font-normal text-ink-3">{r.number}</span>
          </Link>
          <div className="text-[11px] text-ink-3">
            <span className={r.basis === "receipt" ? "text-warn-ink" : undefined}>{r.basisText}</span> · 請求の残り {yen(r.remaining)}
          </div>
        </div>
        {canPost ? (
          <label className="flex items-center gap-1 text-xs text-ink-3">
            現金
            <input ref={cashRef} name={`amount:${r.invoiceId}`} inputMode="numeric" value={cash} onChange={(e) => { setCash(e.target.value); setOn(true); }} className="field w-28 text-right tnum" aria-label={`${r.number} の受け取った現金`} />
          </label>
        ) : (
          <span className="font-semibold tnum">{yen(r.amount)}</span>
        )}
      </div>
      {canPost && (
        <div className="mt-1 pl-6 text-xs">
          {!open ? (
            <button type="button" onClick={() => setOpen(true)} className="text-accent hover:underline">
              ＋ ほかの支払方法と組み合わせる (カード・電子決済・商品券・振込)
            </button>
          ) : (
            <div className="space-y-1.5 rounded-lg border border-line bg-subtle/40 p-2">
              <div className="text-[11px] text-ink-3">ほかの支払方法 (上の「現金」には、工事代金として受け取った現金だけを入れます)</div>
              {parts.map((p, i) => (
                <div key={i} className="flex flex-wrap items-center gap-1.5">
                  <select name={`om${i + 1}:${r.invoiceId}`} value={p.method} onChange={(e) => set(i, { method: e.target.value as PaymentMethod })} className="field h-8 w-auto py-1 text-xs" aria-label={`ほかの支払方法 ${i + 1}`}>
                    {OTHER_METHODS.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <input name={`oa${i + 1}:${r.invoiceId}`} inputMode="numeric" value={p.amount} onChange={(e) => { set(i, { amount: e.target.value }); setOn(true); }} placeholder={p.method === "voucher" ? "額面 (使った額)" : "金額"} className="field h-8 w-32 py-1 text-right text-xs tnum" aria-label={`ほかの支払方法 ${i + 1} の金額`} />
                </div>
              ))}
              {hasVoucher && (
                <div className="space-y-1.5 border-t border-line pt-1.5" data-testid="cash-expected-voucher">
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    <label className="flex items-center gap-1.5">
                      <input type="radio" name={`vk:${r.invoiceId}`} value="own" checked={kind === "own"} onChange={() => setKind("own")} />
                      自社の商品券 (畳プレミアム商品券など)
                    </label>
                    <label className="flex items-center gap-1.5">
                      <input type="radio" name={`vk:${r.invoiceId}`} value="external" checked={kind === "external"} onChange={() => setKind("external")} />
                      自治体などの商品券 (換金する)
                    </label>
                  </div>
                  {kind === "own" ? (
                    <div className="space-y-1.5 rounded-lg border border-line bg-panel p-2">
                      <label className="block">
                        <span className="text-[11px] font-medium text-ink-2">① 商品券を販売した額 (お客様から受け取った額)</span>
                        <input ref={bookRef} name={`vb:${r.invoiceId}`} inputMode="numeric" value={book} onChange={(e) => { setBook(e.target.value); setOn(true); }} required={on} placeholder="例: 額面 60,000 円を 50,000 円で販売 → 50000" className="field mt-0.5 h-8 py-1 text-xs" aria-label="商品券を販売した額" />
                      </label>
                      {bookProblem && <p className="font-medium text-critical-ink">{bookProblem}</p>}
                      <fieldset>
                        <legend className="text-[11px] font-medium text-ink-2">② 商品券の代金</legend>
                        <label className="mt-0.5 flex items-start gap-1.5">
                          <input type="radio" name={`vs:${r.invoiceId}`} value="1" required={on} checked={sold === "1"} onChange={() => setSold("1")} className="mt-0.5" />
                          <span>今回その場で販売し、代金を現金で受け取った (現金出納帳に「商品券」として記帳します)</span>
                        </label>
                        <label className="mt-0.5 flex items-start gap-1.5">
                          <input type="radio" name={`vs:${r.invoiceId}`} value="0" required={on} checked={sold === "0"} onChange={() => setSold("0")} className="mt-0.5" />
                          <span>以前に販売した商品券 (今回は代金を受け取っていない。現金出納帳には記帳しません)</span>
                        </label>
                      </fieldset>
                      {premiumAmount > 0 && (
                        <fieldset>
                          <legend className="text-[11px] font-medium text-ink-2">③ プレミアム分 {yen(premiumAmount)} (額面 − 販売した額)</legend>
                          <label className="mt-0.5 flex items-start gap-1.5">
                            <input type="radio" name={`vp:${r.invoiceId}`} value="1" required={on} checked={premium === "1"} onChange={() => setPremium("1")} className="mt-0.5" />
                            <span>後日、銀行口座に入金される (入金待ちとして残します)</span>
                          </label>
                          <label className="mt-0.5 flex items-start gap-1.5">
                            <input type="radio" name={`vp:${r.invoiceId}`} value="0" required={on} checked={premium === "0"} onChange={() => setPremium("0")} className="mt-0.5" />
                            <span>入金されない (自社の負担)</span>
                          </label>
                        </fieldset>
                      )}
                    </div>
                  ) : (
                    <input name={`vi:${r.invoiceId}`} maxLength={60} placeholder="商品券の名前・発行元" className="field h-8 py-1 text-xs" aria-label="商品券の発行元" />
                  )}
                </div>
              )}
            </div>
          )}
          {on && (
            <div className={`mt-1 ${problem ? "font-medium text-critical-ink" : "text-ink-3"}`} data-testid="cash-expected-sum">
              {problem
                ? problem
                : `内訳の合計 ${yen(sum)}${sum < r.remaining ? ` (残り ${yen(r.remaining - sum)} は未入金のまま)` : " (全額 = 入金済みになります)"}`}
            </div>
          )}
          {on && (hasVoucher || waits.length > 0) && ready && (
            <div className="mt-1 rounded-lg border border-good/40 bg-good-soft/60 px-2 py-1.5 leading-relaxed text-good-ink" data-testid="cash-expected-preview">
              <div className="font-medium">記帳される内容の確認</div>
              <ul className="list-disc pl-4">
                <li>
                  現金出納帳: {cashN > 0 ? `売掛金回収 ${yen(cashN)}` : ""}
                  {cashN > 0 && soldCash > 0 ? " + " : ""}
                  {soldCash > 0 ? `商品券 ${yen(soldCash)}` : ""}
                  {cashN + soldCash > 0 ? ` = 手元の現金 +${yen(cashN + soldCash)}` : "記帳なし"}
                </li>
                <li>売掛金: {yen(sum)} を消し込み{sum < r.remaining ? ` (残り ${yen(r.remaining - sum)})` : " (入金済み)"}</li>
                {waits.length > 0 && <li>あとで銀行に入るのを待つ額 (未収入金): {waits.join("・")}</li>}
                {slip && <li>振替伝票 (自動で作成されます): {slip}</li>}
              </ul>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

export function CashExpectedForm({ rows, today, returnTo, canPost, accounts }: { rows: ExpectedRow[]; today: string; returnTo: string; canPost: boolean; accounts: SlipAccounts }) {
  return (
    <form action={postCashReceipts} className="space-y-2" data-testid="cash-expected-form">
      <NoEnterSubmit />
      <input type="hidden" name="returnTo" value={returnTo} />
      <ul className="divide-y divide-line rounded-lg border border-line text-sm">
        {rows.map((r) => (
          <Row key={`${r.invoiceId}:${r.remaining}:${r.amount}`} r={r} canPost={canPost} accounts={accounts} />
        ))}
      </ul>
      {canPost && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="block">
            <span className="label">記帳の日 (受け取った日)</span>
            <input type="date" name="date" defaultValue={today} max={today} className="field w-auto" />
          </label>
          <PendingButton type="submit" className={buttonClass("primary", "sm")}>
            選んだ現金を確認して記帳 (入金を確定)
          </PendingButton>
        </div>
      )}
      <p className="text-[11px] leading-relaxed text-ink-3">
        受け取った分だけ選びます (後日集金・集金できなかった分はそのまま残ります)。金額・支払方法が予定と違うときは、現金の額を直し、「ほかの支払方法と組み合わせる」で内訳を入れてください。記帳のあとで間違いに気づいたときは、下の出納帳のその行の「訂正
        (取り消してやり直す)」で取り消すと、この一覧に戻ります (現金の行・商品券の行のどちらか一方だけも取り消せます)。
      </p>
    </form>
  );
}
