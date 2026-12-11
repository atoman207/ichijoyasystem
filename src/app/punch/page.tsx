import type { Metadata, Viewport } from "next";
import { getDb, syncDb } from "@/lib/db/store";
import { currentPunchDevice } from "@/lib/hr/punch-cookie";
import { punchBoardRows } from "@/lib/hr/punch-board";
import { trialNotice } from "@/lib/hr/trial-reset";
import { runTrialResetIfDue } from "@/lib/hr/trial-reset-run";
import { toDateKey } from "@/lib/format";
import { registerPunchDevice } from "@/lib/actions/punch";
import { PunchBoard } from "@/components/attendance/PunchBoard";
import { buildId } from "@/lib/build-id";
import { IchijoyaLogo } from "@/components/brand/Logo";
import { PendingButton } from "@/components/ui/PendingButton";
import { buttonClass } from "@/components/ui";

export const metadata: Metadata = { title: "打刻", robots: { index: false, follow: false } };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#ffffff" };
export const dynamic = "force-dynamic";

/**
 * 店舗の打刻端末の画面 (ログインなし。お客様のご要望 2026-12-01「■5」)。
 * 登録した端末だけ: 全社員の名前を押して 出勤・退勤 を打刻し、全社員の今日の出退勤を出す。登録していない端末には登録番号の欄だけ (社員の名前は出さない)
 */
export default async function PunchPage({ searchParams }: { searchParams: Promise<{ msg?: string; err?: string }> }) {
  const { msg, err } = await searchParams;
  const db = await syncDb();
  const device = await currentPunchDevice();
  if (!device) {
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col justify-center gap-5 px-4 py-8">
        <IchijoyaLogo title="一畳屋" className="h-9 w-auto self-center" />
        <div className="rounded-2xl border border-line bg-panel p-5 shadow-card">
          <h1 className="text-lg font-semibold text-ink">この端末を打刻端末に登録</h1>
          <p className="mt-2 text-sm text-ink-2">打刻は、登録した店舗の端末 (事務所のタブレット・店舗用携帯電話・デスクトップパソコン) で行います。店長・本部・管理者が「勤怠 → 設定 → 打刻端末」で出した登録番号を入れてください。</p>
          {err && <p className="mt-3 rounded-lg border border-critical/40 bg-critical-soft/60 px-3 py-2 text-sm text-critical-ink" role="alert">{err}</p>}
          <form action={registerPunchDevice} className="mt-4 space-y-3">
            <label className="block">
              <span className="label">登録番号 (8 桁)</span>
              <input name="code" inputMode="numeric" autoComplete="off" required placeholder="1234-5678" className="field h-14 text-center text-2xl tracking-widest" />
            </label>
            <PendingButton type="submit" className={buttonClass("primary", "md", "w-full")}>登録する</PendingButton>
          </form>
          <p className="mt-4 text-xs text-ink-3">個人のスマートフォンからは打刻できません。有給休暇・振替休日・打刻修正・休日出勤・特別休暇の申請は、打刻端末の画面 (名前を押して「申請する」) か、個人のスマートフォンからログインして行えます。</p>
        </div>
      </main>
    );
  }
  // 勤怠の確認の期間が過ぎていれば、先にその期間の記録を消す (src/lib/hr/trial-reset.ts)
  await runTrialResetIfDue();
  const now = new Date();
  return (
    <PunchBoard
      device={{ name: device.name, storeId: device.storeId }}
      stores={db.stores.map((s) => ({ id: s.id, name: s.shortName || s.name, color: s.color }))}
      initial={punchBoardRows(getDb(), now)}
      trial={trialNotice(getDb(), toDateKey(now))}
      initialNow={now.toISOString()}
      build={buildId()}
      notice={err ? { tone: "error", text: err } : msg ? { tone: "ok", text: msg } : undefined}
    />
  );
}
