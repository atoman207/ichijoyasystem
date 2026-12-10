import type { Database } from "@/lib/db/types";
import { trialNotice } from "@/lib/hr/trial-reset";
import { Note } from "@/components/ui";

const jp = (d: string) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`;

/** 勤怠の運用の確認の期間のお知らせ (勤怠・有給・休日出勤の画面の上。src/lib/hr/trial-reset.ts。期間が決まっていない・終わったら出さない) */
export function TrialNote({ db, today }: { db: Pick<Database, "settings">; today: string }) {
  const t = trialNotice(db, today);
  if (!t) return null;
  return (
    <div className="mb-3" data-testid="attendance-trial">
      <Note tone="accent">
        {jp(t.until)}までの打刻・申請 (有給休暇・振替休日・打刻修正・休日出勤) は、運用を確かめるための記録です。{jp(t.startsOn)} 0:00 にすべて消え、{jp(t.startsOn)}からの打刻・申請が正式な勤怠の記録になります。
        {jp(t.startsOn)}以降の日付の休暇・休日出勤も、{jp(t.until)}までに申請したものは消えるため、{jp(t.startsOn)}になってから申請し直してください。移行した有給・振休の残日数と設定は残ります。
      </Note>
    </div>
  );
}
