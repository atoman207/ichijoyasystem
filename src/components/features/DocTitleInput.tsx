"use client";

import { useEffect, useRef, useState } from "react";
import { titleFromItems, type TitleLine } from "@/lib/doc-title";

/** QuoteEditor が明細を変えるたびにフォームへ送る知らせ (detail = 明細の品名・仕様) */
export const QUOTE_ITEMS_EVENT = "ichijoya:quote-items";
/** 最後に送った明細 (件名の欄があとから読み込まれたときに使う) */
type FormWithItems = HTMLFormElement & { __quoteItems?: TitleLine[] };

export function announceQuoteItems(el: HTMLElement | null, items: TitleLine[]) {
  const form = el?.closest("form") as FormWithItems | null;
  if (!form) return;
  form.__quoteItems = items;
  form.dispatchEvent(new CustomEvent<TitleLine[]>(QUOTE_ITEMS_EVENT, { detail: items }));
}

/**
 * 見積書・請求書の件名の欄 (お客様のご要望 2026-11-30。件名の作り方は src/lib/doc-title.ts)
 * - follow: 手で書き換えるまで、同じフォームの明細 (QuoteEditor) に合わせて件名を作り直す (新しい見積・問い合わせの言葉のままの見積)
 * - items: 明細が決まっている書類 (請求書) の明細。「明細から作る」のボタンに使う
 * 明細から作った件名と違うときは「明細から: …」のボタンで入れ直せる。空欄で保存すると明細から作る
 */
export function DocTitleInput({ name = "title", defaultValue = "", follow = false, items, placeholder, note, maxLength = 120 }: { name?: string; defaultValue?: string; follow?: boolean; items?: TitleLine[]; placeholder?: string; note?: string; maxLength?: number }) {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(defaultValue);
  const [touched, setTouched] = useState(!follow);
  const [lines, setLines] = useState<TitleLine[] | undefined>(items);
  const suggestion = titleFromItems(lines);

  useEffect(() => {
    const form = ref.current?.form as FormWithItems | null | undefined;
    if (!form) return;
    if (form.__quoteItems) setLines(form.__quoteItems);
    const on = (e: Event) => setLines((e as CustomEvent<TitleLine[]>).detail);
    form.addEventListener(QUOTE_ITEMS_EVENT, on);
    return () => form.removeEventListener(QUOTE_ITEMS_EVENT, on);
  }, []);

  // 手で書き換えるまでは明細に合わせる
  const shown = !touched && suggestion ? suggestion : value;

  return (
    <div>
      <input
        ref={ref}
        name={name}
        value={shown}
        maxLength={maxLength}
        onChange={(e) => {
          setValue(e.target.value);
          setTouched(true);
        }}
        placeholder={placeholder ?? (suggestion ? `空欄 = ${suggestion}` : "例: 畳表替え・襖張替え")}
        className="field"
        data-doc-title
      />
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-ink-3">
        {suggestion && suggestion !== shown.trim() ? (
          <button
            type="button"
            className="rounded-md border border-line bg-white px-2 py-0.5 text-ink-2 hover:border-accent hover:text-accent"
            onClick={() => {
              setValue(suggestion);
              // 明細に合わせる欄は、また明細に合わせる (書き換えるまで)
              setTouched(!follow);
              ref.current?.focus();
            }}
          >
            明細から: {suggestion}
          </button>
        ) : null}
        <span>{note ?? (follow && !touched ? "明細に合わせて自動で入ります。書き換えると、その件名のまま保存します" : "見積書・請求書の「件名」に印字します。空欄なら明細から作ります")}</span>
      </div>
    </div>
  );
}
