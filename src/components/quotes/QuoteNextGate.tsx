"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

const noSubscribe = () => () => {};
import { createPortal } from "react-dom";
import { ClipboardCheck, FileText } from "lucide-react";
import type { QuoteOrderPlan } from "@/components/schedule/quick-types";
import { QuoteToOrderForm } from "@/components/schedule/QuoteToOrderForm";
import { finishQuoteOnly } from "@/lib/actions/quotes";
import { PendingButton } from "@/components/ui/PendingButton";

/**
 * 見積を登録したあとの「受注登録する / 見積のみ」(お客様のご要望 2026-12-02「■1 受注登録漏れの防止」「■2 受注登録から日程登録への動線」)。
 * 見積を登録した人がどちらかを選ぶまで、見積の画面の上にこの画面を出す (画面の全体を覆う。閉じるボタン・Esc・外側を押して閉じる はない。
 * ブラウザーの「戻る」はこの画面に戻し、タブを閉じる・読み込み直すときはブラウザーが確かめる。選ばずに離れても、見積の画面を開くとまた出る = src/lib/quote-next.ts)。
 * - 受注登録する → 同じ画面で引取日・納品日 (施工日) を入れて受注登録 (QuoteToOrderForm。「日程未定」も選べる)
 * - 見積のみ → finishQuoteOnly (選んだことを変更履歴に残して、元の画面・案件の画面へ)
 * 本文はコンテナクエリで段組みする (画面の一番上に出すので、幅は自分で決める)
 */
export function QuoteNextGate({ plan, summary, returnTo, errorTo }: { plan: QuoteOrderPlan; summary: { number: string; customer: string; title: string; total: number }; returnTo?: string; errorTo: string }) {
  // ブラウザーで表示してから出す (サーバーの HTML には入れない。document.body に出すため)
  const mounted = useSyncExternalStore(noSubscribe, () => true, () => false);
  const [step, setStep] = useState<"choose" | "order">("choose");
  const [nudge, setNudge] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // 背面の画面は動かさない
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    // タブを閉じる・読み込み直す・ほかのサイトへ移るときはブラウザーが確かめる (保存のボタンでの移動では出ない)
    const beforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    // ブラウザーの「戻る」: この画面にとどまる (見積の作成の画面に戻って二重に登録しないように)
    let trapped = false;
    const push = () => {
      try {
        window.history.pushState(null, "", window.location.href);
        trapped = true;
      } catch {
        trapped = false;
      }
    };
    // 結果の知らせ (トースト) が URL から msg を外したあとに積む
    const t = window.setTimeout(push, 400);
    const onPop = () => {
      if (!trapped) return;
      setNudge(true);
      window.setTimeout(push, 0);
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.clearTimeout(t);
      document.body.style.overflow = prev;
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("popstate", onPop);
    };
  }, []);

  useEffect(() => {
    if (mounted) panel.current?.focus();
  }, [mounted, step]);

  // Tab はこの画面の中だけ。Esc では閉じない
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setNudge(true);
      return;
    }
    if (e.key !== "Tab" || !panel.current) return;
    const items = [...panel.current.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])')].filter((el) => el.offsetParent !== null);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panel.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  if (!mounted) return null;
  return createPortal(
    <div className="fixed inset-0 z-[90] overflow-y-auto bg-ink/60 p-3 @container" onKeyDown={onKeyDown} onMouseDown={(e) => e.target === e.currentTarget && setNudge(true)} data-testid="quote-next-gate">
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="quote-next-title" className={`mx-auto my-4 w-full rounded-2xl bg-panel p-4 shadow-xl outline-none @xl:p-6 ${step === "order" ? "max-w-4xl" : "max-w-xl"}`}>
        <h2 id="quote-next-title" className="text-lg font-semibold text-ink">
          {step === "choose" ? "見積を登録しました。受注登録しますか？" : "受注登録 (日程も一緒に登録)"}
        </h2>
        <p className="mt-1 text-sm text-ink-2">
          <span className="font-mono">{summary.number}</span> {summary.customer} 様 · {summary.title} · ¥{Math.round(summary.total).toLocaleString("ja-JP")}
        </p>
        {step === "choose" ? (
          <>
            <p className={`mt-3 rounded-lg px-3 py-2 text-sm ${nudge ? "bg-critical-soft font-semibold text-critical-ink" : "bg-accent-soft/50 text-ink"}`} role={nudge ? "alert" : undefined} data-testid="quote-next-lead">
              {nudge ? "「受注登録する」か「見積のみ」のどちらかを選んでください (選ぶまで、ほかの画面へは進めません)。" : "受注登録のし忘れを防ぐため、どちらかを必ず選んでください。"}
            </p>
            <div className="mt-4 grid grid-cols-1 gap-3 @xl:grid-cols-2">
              <button type="button" onClick={() => setStep("order")} className="flex min-h-28 flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-accent bg-accent px-4 py-4 text-white shadow-card transition hover:opacity-90" data-testid="gate-order">
                <ClipboardCheck className="h-7 w-7" aria-hidden />
                <span className="text-lg font-bold">受注登録する</span>
                <span className="text-xs opacity-90">受注が決まった (その場でご注文をいただいた)。続けて日程を登録します</span>
              </button>
              <form action={finishQuoteOnly.bind(null, plan.quoteId)} className="contents">
                {returnTo && <input type="hidden" name="returnTo" value={returnTo} />}
                <PendingButton type="submit" className="flex min-h-28 flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-line-strong bg-panel px-4 py-4 text-ink shadow-card transition hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-50" data-testid="gate-quote-only">
                  <FileText className="h-7 w-7" aria-hidden />
                  <span className="text-lg font-bold">見積のみ</span>
                  <span className="text-xs text-ink-2">まだ受注ではない (お返事待ち)。あとで「受注にする」から登録できます</span>
                </PendingButton>
              </form>
            </div>
          </>
        ) : (
          <div className="mt-3">
            <p className="mb-3 rounded-lg bg-accent-soft/50 px-3 py-2 text-xs leading-relaxed text-ink">
              引き取り日・納品日 (施工日) を入れて登録すると、そのまま予定表に載ります。日程がまだ決まっていないときは「日程未定」を選んで登録できます (あとで受注の画面から入れます)。
            </p>
            <QuoteToOrderForm plan={plan} returnTo={returnTo} errorTo={errorTo} submitLabel={plan.own ? "受注登録して予定表に載せる" : "受注登録 (契約承認を申請) して予定表に載せる"} />
            <div className="mt-4 border-t border-line pt-3">
              <button type="button" onClick={() => setStep("choose")} className="text-sm text-accent hover:underline" data-testid="gate-back">
                ← 「受注登録する / 見積のみ」の選択に戻る
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
