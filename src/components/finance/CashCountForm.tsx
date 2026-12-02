"use client";

import { useMemo, useRef, useState } from "react";
import { CircleCheck, CircleAlert } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { saveCashCount } from "@/lib/actions/cashbook";
import { DENOMINATION_INPUT_ORDER, bookOn, countOf, countVerdict, denominationLabel, type Denomination } from "@/lib/cash-count";

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const mmdd = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : d);

/**
 * 金種表の入力 (お客様のご要望 2026-12-01「■2」: できるだけ少ない操作で数え、残高の一致・不一致をひと目で)
 * - 枚数を入れるたびに合計を出し、その日までの帳簿の残高と比べる。一致 = 緑・不一致 = 赤の大きな文字で差額
 * - Enter キーで次の金種の欄へ (Shift + Enter で前へ)。最後の欄の Enter は「数えた枚数を記録」のボタンへ (Enter だけでは保存しない)
 * - 2,000円札はほとんど使わないので一番右下 (DENOMINATION_INPUT_ORDER の最後)
 */
export function CashCountForm({
  storeId,
  today,
  returnTo,
  deltas,
  initial,
  heldTotal,
}: {
  storeId: string;
  today: string;
  returnTo: string;
  /** [日付, その日の入金 − 出金] (この店舗の現金出納帳。日付順) */
  deltas: [string, number][];
  /** 前回数えた枚数 (入力欄の初期値) */
  initial: Partial<Record<Denomination, number>>;
  /** 領収書を発行したがまだ記帳していない現金 (入金予定。まだ帳簿に入っていない) */
  heldTotal: number;
}) {
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(DENOMINATION_INPUT_ORDER.map((d) => [d, initial[d] ? String(initial[d]) : ""])));
  const [date, setDate] = useState(today);
  const inputs = useRef<(HTMLInputElement | null)[]>([]);
  const form = useRef<HTMLFormElement | null>(null);
  const focusSubmit = () => form.current?.querySelector<HTMLButtonElement>("button[data-count-submit]")?.focus();

  const total = useMemo(() => DENOMINATION_INPUT_ORDER.reduce((a, d) => a + d * countOf(vals[d]), 0), [vals]);
  const book = useMemo(() => bookOn(deltas, date), [deltas, date]);
  const touched = DENOMINATION_INPUT_ORDER.some((d) => (vals[d] ?? "").trim() !== "");
  const v = countVerdict(total, book);

  const focusAt = (i: number) => {
    if (i < 0) return;
    if (i >= DENOMINATION_INPUT_ORDER.length) {
      focusSubmit();
      return;
    }
    inputs.current[i]?.focus();
  };
  // 変換中 (IME) の Enter は確定なので動かない
  const isEnter = (e: React.KeyboardEvent) => e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229;
  const onCountKey = (i: number) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isEnter(e)) return;
    e.preventDefault();
    focusAt(e.shiftKey ? i - 1 : i + 1);
  };
  const toButton = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!isEnter(e)) return;
    e.preventDefault();
    focusSubmit();
  };

  return (
    <form ref={form} action={saveCashCount} className="space-y-3" data-testid="cash-count-form">
      <input type="hidden" name="returnTo" value={`${returnTo}#cash-count`} />
      <input type="hidden" name="storeId" value={storeId} />
      <div className="grid grid-cols-2 gap-2 @xl:grid-cols-5">
        {DENOMINATION_INPUT_ORDER.map((d, i) => {
          const n = countOf(vals[d]);
          return (
            <label key={d} className="block">
              <span className={`text-[11px] ${d === 2000 ? "text-ink-3" : "text-ink-2"}`}>{denominationLabel(d)}</span>
              <input
                ref={(el) => {
                  inputs.current[i] = el;
                }}
                name={`d${d}`}
                inputMode="numeric"
                enterKeyHint={i === DENOMINATION_INPUT_ORDER.length - 1 ? "done" : "next"}
                autoComplete="off"
                value={vals[d] ?? ""}
                onChange={(e) => setVals((prev) => ({ ...prev, [d]: e.target.value }))}
                onFocus={(e) => e.currentTarget.select()}
                onKeyDown={onCountKey(i)}
                placeholder="枚"
                aria-label={`${denominationLabel(d)}の枚数`}
                className="field h-10 py-1 text-right text-base tnum"
              />
              <span className="block h-4 text-right text-[11px] text-ink-3 tnum">{n > 0 ? `= ${yen(n * d)}` : ""}</span>
            </label>
          );
        })}
      </div>

      <div
        aria-live="polite"
        data-testid="cash-count-verdict"
        data-state={touched ? v.state : "empty"}
        className={`grid grid-cols-1 gap-3 rounded-xl border-2 p-3 @xl:grid-cols-3 ${!touched ? "border-line bg-subtle" : v.state === "match" ? "border-good bg-good-soft" : "border-critical bg-critical-soft"}`}
      >
        <div>
          <div className="text-xs text-ink-2">数えた現金</div>
          <div className="text-2xl font-bold text-ink tnum">{yen(total)}</div>
        </div>
        <div>
          <div className="text-xs text-ink-2">帳簿の残高 ({mmdd(date)} まで)</div>
          <div className="text-2xl font-bold text-ink tnum">{yen(book)}</div>
        </div>
        <div className="flex items-center gap-2">
          {!touched ? (
            <span className="text-sm text-ink-3">枚数を入れると、帳簿の残高と比べます</span>
          ) : v.state === "match" ? (
            <>
              <CircleCheck className="h-8 w-8 shrink-0 text-good" aria-hidden />
              <span className="text-2xl font-bold text-good-ink">一致しています</span>
            </>
          ) : (
            <>
              <CircleAlert className="h-8 w-8 shrink-0 text-critical" aria-hidden />
              <span>
                <span className="block text-3xl font-bold leading-tight text-critical-ink tnum">
                  差額 {v.diff > 0 ? "+" : "−"}
                  {yen(Math.abs(v.diff))}
                </span>
                <span className="block text-sm font-semibold text-critical-ink">現金が帳簿より {Math.abs(v.diff).toLocaleString("ja-JP")}円 {v.diff > 0 ? "多い" : "少ない"}</span>
              </span>
            </>
          )}
        </div>
        {touched && v.state !== "match" && (
          <p className="text-xs text-critical-ink @xl:col-span-3">
            記帳漏れ・記帳の金額の間違い・数え間違いがないか確かめてください。
            {heldTotal > 0 && ` まだ記帳していない現金 (入金予定 ${yen(heldTotal)}) を一緒に数えた場合は、その分が帳簿にまだ入っていません。`}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="block">
          <span className="label">数えた日</span>
          <input type="date" name="date" value={date} onChange={(e) => setDate(e.target.value || today)} onKeyDown={toButton} className="field w-auto" />
        </label>
        <label className="block min-w-[12rem] flex-1">
          <span className="label">メモ</span>
          <input name="note" maxLength={200} placeholder="例: 閉店後に店長が確認" onKeyDown={toButton} className="field" />
        </label>
        <PendingButton type="submit" data-count-submit="1" className={buttonClass("primary", "sm")}>
          数えた枚数を記録
        </PendingButton>
      </div>
      <p className="text-[11px] text-ink-3">Enter キーで次の金種の欄へ移ります (Shift + Enter で前の欄へ)。最後の欄で Enter を押すと「数えた枚数を記録」のボタンへ移り、もう一度 Enter で記録します。</p>
    </form>
  );
}
