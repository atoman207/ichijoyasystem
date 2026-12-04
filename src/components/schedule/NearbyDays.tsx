import Link from "@/components/ui/Link";
import { CalendarSearch } from "lucide-react";
import type { Database, StoreId } from "@/lib/db/types";
import { dayLabel, placeCandidates } from "@/lib/schedule-find";

/**
 * 近くに予定のある日 (お客様のご要望 2026-12-04「■2」: 問い合わせから日程を決めるとき・メンション (依頼) の画面で、
 * お客様の住所に近い地域ですでに予定のある日を、同じ画面に候補日として出す。日付を押すとその日の予定表)
 * ------------------------------------------------------------
 * 計算は予定表の「場所から候補日を探す」と同じ (src/lib/schedule-find.ts の placeCandidates: 同じ町名 / 道のりの目安 6 km 以内)。
 * 比べる予定は案件の店舗の予定 (本部の案件は住所の担当エリアの店舗)。今日から 30 日・休業日を除く。サーバーで作る (画面を開いたときの予定)
 */
export function NearbyDays({ db, address, storeId, today, max = 8 }: { db: Database; address: string; storeId?: StoreId; today: string; max?: number }) {
  const text = address.trim();
  if (!text) return null;
  const hq = storeId ? db.stores.find((s) => s.id === storeId)?.kind === "hq" : false;
  const res = placeCandidates(db, { address: text, storeId: storeId && !hq ? storeId : undefined, today, days: 30 });
  const days = res.days.filter((d) => d.tier === "same" || d.tier === "near");
  const shown = days.slice(0, max);
  const findHref = `/schedule?view=week${res.storeId ? `&store=${encodeURIComponent(res.storeId)}` : ""}&find=${encodeURIComponent(text)}`;
  return (
    <div className="rounded-xl border border-line bg-panel p-3" data-testid="nearby-days">
      <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1">
        <CalendarSearch className="h-4 w-4 text-accent" aria-hidden />
        <span className="text-sm font-semibold text-ink">近くに予定のある日 (候補日)</span>
        <span className="text-[11px] text-ink-3">
          {res.town || text} の近く ({res.storeName}の予定・道のりの目安 {res.nearKm} km 以内・今日から 30 日)
        </span>
      </div>
      {shown.length === 0 ? (
        <p className="text-xs text-ink-3">
          30 日以内に、近くの予定はありません。<Link href={findHref} className="text-accent hover:underline">予定の少ない日を予定表で探す</Link>
        </p>
      ) : (
        <ul className="space-y-1.5">
          {shown.map((d) => {
            const evs = [...d.same, ...d.near].slice(0, 3);
            return (
              <li key={d.date} className="flex flex-wrap items-start gap-x-2 gap-y-0.5 text-xs">
                <Link
                  href={d.dayHref}
                  className={`inline-flex shrink-0 items-center rounded-lg border px-2 py-1 font-semibold tnum hover:border-accent ${d.tier === "same" ? "border-good/40 bg-good-soft text-good-ink" : "border-accent/30 bg-accent-soft text-accent-ink"}`}
                  title="押すとその日の予定表を開きます"
                  data-testid="nearby-day"
                >
                  {dayLabel(d.date)}
                </Link>
                <span className="min-w-0 flex-1 pt-1 text-ink-2">
                  <span className="mr-1 text-[10px] text-ink-3">{d.tier === "same" ? "同じ町名" : `${d.nearestKm ?? "-"} km`} · 予定 {d.count} 件</span>
                  {evs.map((e, i) => (
                    <span key={e.id}>
                      {i > 0 && <span className="text-ink-3"> / </span>}
                      {e.period.includes("〜") ? e.period : e.period.replace(/^\S+\s*/, "")} {e.kind} {e.label}
                      {e.km ? <span className="text-ink-3"> ({e.km} km)</span> : null}
                    </span>
                  ))}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {days.length > shown.length && (
        <p className="mt-1.5 text-[11px] text-ink-3">
          ほかに {days.length - shown.length} 日あります。<Link href={findHref} className="text-accent hover:underline">予定表ですべて見る</Link>
        </p>
      )}
    </div>
  );
}
