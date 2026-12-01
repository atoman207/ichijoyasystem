"use client";

import { useEffect } from "react";

/**
 * 予定表を開いたときに、目印の付いた予定 (data-hl。ほかの画面の「予定を見る」「予定表で確認」から開いたとき = URL の hl) を
 * 見える位置まで動かす (お客様のご要望 2026-12-01「■1」: 該当店舗の週の表示で開き、その予定がすぐ分かるように)。
 * 見えているときは動かさない。予定の小さな画面は開かない
 */
export function ScrollToMark({ id }: { id: string }) {
  useEffect(() => {
    const t = window.setTimeout(() => {
      const el = [...document.querySelectorAll<HTMLElement>('[data-hl="1"]')].find((x) => x.getAttribute("data-ev") === id);
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.top < 96 || r.bottom > window.innerHeight - 24) el.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 120);
    return () => window.clearTimeout(t);
  }, [id]);
  return null;
}
