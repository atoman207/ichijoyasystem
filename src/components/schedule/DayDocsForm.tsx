"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { prepareDayDocsToPrint } from "@/lib/actions/day-docs";
import { viewsPdfInApp } from "@/lib/device";
import { toast } from "@/components/ui/toast";

/**
 * 帳票をまとめて印刷のフォーム (お客様のご要望 2026-12-07「■2」: 「選んだ帳票をまとめる」を押したら、すぐ印刷の画面 (まとめた PDF) を開く)。
 * - パソコン: 押したときに新しい画面を先に開き (押した操作の中で開くので、ブラウザーに止められない)、まとめ終わったらそこに PDF を出す
 * - スマートフォン・タブレット: システムの画面の中で PDF を見る (/docs/view。上と下に「元の画面に戻る」= この画面)
 * まとめた結果 (発行した請求書・領収書) はこの画面にも出し、上の「まとめて印刷 (PDF)」でもう一度開ける。
 * 新しい画面を開けなかったとき (ブラウザーの設定) は、今までどおり上の「まとめて印刷 (PDF)」を押してもらう
 */
export function DayDocsForm({ children, className, testId }: { children: ReactNode; className?: string; testId?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    const fd = new FormData(e.currentTarget);
    const touch = Boolean(window.matchMedia?.("(pointer: coarse)").matches);
    const app = window.matchMedia?.("(display-mode: standalone)").matches || Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
    const inApp = viewsPdfInApp(navigator, touch, app);
    let win: Window | null = null;
    if (!inApp) {
      win = window.open("", "_blank");
      if (win) {
        try {
          win.document.title = "帳票をまとめています…";
          win.document.body.style.fontFamily = "sans-serif";
          win.document.body.innerHTML = '<p style="margin:2rem;font-size:15px;color:#334">帳票をまとめています。まもなく印刷の画面が開きます…</p>';
        } catch {
          /* 書けなくても PDF は開く */
        }
      }
    }
    setBusy(true);
    try {
      const r = await prepareDayDocsToPrint(fd);
      if (r.pdf) {
        if (inApp) {
          if (r.error) toast.error(r.error);
          router.push(`/docs/view?src=${encodeURIComponent(r.pdf)}&returnTo=${encodeURIComponent(r.path ?? "/schedule/print")}`);
          return;
        }
        if (win && !win.closed) {
          win.location.href = r.pdf;
          toast.success(`${r.msg ?? ""}印刷の画面を開きました。`);
        } else toast.info(`${r.msg ?? ""}上の「まとめて印刷 (PDF)」を押して印刷してください。`);
        if (r.error) toast.error(r.error);
      } else {
        win?.close();
        toast.error(r.error ?? "印刷する帳票がありません。");
      }
      if (r.path) router.replace(r.path, { scroll: !r.pdf });
    } catch {
      win?.close();
      toast.error("帳票をまとめられませんでした。もう一度押してください。");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={onSubmit} className={className} data-testid={testId} aria-busy={busy}>
      <fieldset disabled={busy} className="contents">
        {children}
      </fieldset>
    </form>
  );
}
