"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { BellRing, X } from "lucide-react";
import { toast } from "@/components/ui/toast";
import { enablePush, pushDeviceOff, pushState } from "./client";

/**
 * この端末で通知を受け取る案内 (お客様のご要望 2026-12-10「チャットのメッセージに気付きにくい。要対応・業務依頼・チャンネル・DM の通知は
 * 初期設定でオンにし、必要に応じて各自がオフにする」)
 * ------------------------------------------------------------
 * プッシュ通知は本人の設定 (prefs.push) が初期設定でオンでも、端末ごとにブラウザーの許可と登録が要る (許可はブラウザーが本人に聞くので、
 * システムだけでは決められない)。2026-12-10 の時点で、登録した端末のある社員は 12 名中 1 名だけだった。そこで:
 * - 通知を許可済みでまだ登録していない端末 (以前に許可した・登録が消えた) は、何も聞かずに登録する
 * - まだ許可を聞いていない端末は、画面の下に「この端末で通知を受け取る」の案内を出す (押す = 許可の確認。あとで = 3 日出さない)
 * - iPhone・iPad の Safari (ホーム画面のアプリでない) は、ホーム画面に追加する案内 (わかった = 14 日出さない)
 * - 本人がプッシュ通知を使わない設定・この端末では受け取らないを選んだとき・ブロックした端末には出さない
 */
const LATER_KEY = "ichijoya:push-prompt-later";
const DAY = 86_400_000;

function laterUntil(): number {
  try {
    return Number(localStorage.getItem(LATER_KEY) ?? 0) || 0;
  } catch {
    return 0;
  }
}
function setLater(days: number) {
  try {
    localStorage.setItem(LATER_KEY, String(Date.now() + days * DAY));
  } catch {
    // 保存できないブラウザー
  }
}

async function serverInfo(endpoint?: string): Promise<{ vapidKey: string; registered: boolean } | null> {
  try {
    const res = await fetch(`/api/chat/push${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ""}`, { cache: "no-store" });
    if (!res.ok) return null;
    const j = (await res.json()) as { vapidKey?: string; registered?: boolean };
    return { vapidKey: j.vapidKey ?? "", registered: Boolean(j.registered) };
  } catch {
    return null;
  }
}

export function PushPrompt({ pushOn }: { pushOn: boolean }) {
  const pathname = usePathname();
  const [mode, setMode] = useState<"none" | "ask" | "ios">("none");
  const [vapidKey, setVapidKey] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!pushOn || pushDeviceOff()) return;
    let stopped = false;
    void (async () => {
      const st = await pushState();
      if (stopped || st.state === "denied" || st.state === "unsupported") return;
      if (st.state === "ios-home") {
        if (laterUntil() < Date.now()) setMode("ios");
        return;
      }
      const info = await serverInfo(st.endpoint);
      if (stopped || !info?.vapidKey) return;
      setVapidKey(info.vapidKey);
      // 許可済みの端末: 登録がない (サーバーで消えた・鍵が変わった) ときは聞かずに登録し直す
      if (st.state === "on" ? !info.registered : Notification.permission === "granted") {
        await enablePush(info.vapidKey).catch(() => undefined);
        return;
      }
      if (st.state === "off" && laterUntil() < Date.now()) setMode("ask");
    })();
    return () => {
      stopped = true;
    };
  }, [pushOn]);

  // 読み込みの作業だけに集中する画面では出さない (お客様のご要望 2026-12-25「そのときに必要な操作だけが分かる画面」)
  if (mode === "none" || pathname === "/kpi/surveys/bulk") return null;

  const close = (days: number) => {
    setLater(days);
    setMode("none");
  };
  const enable = async () => {
    setBusy(true);
    const r = await enablePush(vapidKey);
    setBusy(false);
    if (r.ok) {
      setMode("none");
      toast.success("この端末で通知を受け取れるようになりました。チャットの通知の設定 (ベルのボタン) で「通知が届くか確かめる」を押すと確かめられます。");
    } else {
      toast.error(r.error ?? "通知を受け取る登録ができませんでした。");
      close(3);
    }
  };

  return (
    <div
      role="dialog"
      aria-label="この端末で通知を受け取る"
      data-testid="push-prompt"
      className="fixed inset-x-4 bottom-[calc(max(1rem,env(safe-area-inset-bottom))+4rem)] z-40 mx-auto max-w-md rounded-2xl border border-accent/40 bg-panel p-4 shadow-pop sm:bottom-24"
    >
      <button type="button" onClick={() => close(mode === "ios" ? 14 : 3)} className="absolute right-2 top-2 rounded-lg p-1.5 text-ink-3 hover:bg-subtle" aria-label="閉じる">
        <X className="h-4 w-4" />
      </button>
      <div className="flex gap-3 pr-6">
        <BellRing className="mt-0.5 h-6 w-6 shrink-0 text-accent" aria-hidden />
        <div className="min-w-0 space-y-2">
          <p className="text-sm font-semibold text-ink">チャット・業務依頼の通知をこの端末で受け取りましょう</p>
          {mode === "ask" ? (
            <>
              <p className="text-xs leading-relaxed text-ink-2">要対応・業務依頼・チャンネル・DM の新しいメッセージを、システムを閉じていても通知でお知らせします。押したあとのブラウザーの確認で「許可」を選んでください。</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => void enable()} disabled={busy} className="rounded-xl bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent/90 disabled:opacity-60" data-testid="push-prompt-enable">
                  この端末で通知を受け取る
                </button>
                <button type="button" onClick={() => close(3)} className="rounded-xl border border-line px-3 py-2 text-sm text-ink-2 hover:bg-subtle">
                  あとで
                </button>
              </div>
              <p className="text-[11px] text-ink-3">通知はチャットの「通知の設定」(ベルのボタン) で、チャンネルごと・端末ごとにオフにできます。</p>
            </>
          ) : (
            <>
              <p className="text-xs leading-relaxed text-ink-2">iPhone・iPad は、Safari の「共有」→「ホーム画面に追加」で追加した一畳屋のアプリから開くと通知を受け取れます (iOS 16.4 以降)。アプリから開くと、この案内に「この端末で通知を受け取る」が出ます。</p>
              <button type="button" onClick={() => close(14)} className="rounded-xl border border-line px-3 py-2 text-sm text-ink-2 hover:bg-subtle">
                わかった
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
