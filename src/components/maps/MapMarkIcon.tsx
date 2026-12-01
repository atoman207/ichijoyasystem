import Link from "@/components/ui/Link";
import { Map as MapIcon } from "lucide-react";
import type { MapMark } from "@/lib/maps/list-marks";
import { mapViewHref } from "@/lib/maps/links";

/**
 * 一覧の行の「住宅地図あり」の印 (問い合わせ一覧・顧客一覧)。押すとその地図を画面の中で開き、「元の画面に戻る」で一覧へ戻る。
 * 地図がない行は何も出さない (空欄 = 住宅地図の登録なし)
 */
export function MapMarkIcon({ mark, returnTo }: { mark?: MapMark; returnTo: string }) {
  if (!mark) return null;
  const what = mark.where === "site" ? "施工場所の住宅地図" : mark.where === "customer_only" ? "お客様の住所の住宅地図 (施工場所は別の場所で、その地図は未登録)" : "住宅地図";
  const title = `${what}あり${mark.count > 1 ? ` (${mark.count} 件)` : ""}。押すと地図を開きます`;
  return (
    <Link
      href={mapViewHref(mark.doc.id, returnTo)}
      title={title}
      aria-label={title}
      className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded-md border border-good/40 bg-good-soft px-1 text-[10px] font-semibold leading-none text-good-ink hover:border-good"
    >
      <MapIcon className="h-3 w-3" aria-hidden />
      地図{mark.where === "site" ? "(現場)" : mark.where === "customer_only" ? "(顧客)" : ""}
      {mark.count > 1 && <span className="tnum">{mark.count}</span>}
    </Link>
  );
}
