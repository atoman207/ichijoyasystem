import type { OrderHandover } from "@/lib/db/types";
import { handoverLabel, splitLabelBase } from "@/lib/handover";

/**
 * 同じ案件・同じ品目の納品予定が、違う日に重なっていないか (お客様のご要望 2026-12-22「■5」)。
 * 「分けて納品」はあり得るので止めず、保存の前に確かめる。
 * import は型と handoverLabel だけ (画面・サーバー・テストで共通)
 */

export interface DeliveryDup {
  item: string;
  label: string;
  dates: string[];
}

/** 同じ品目・同じ回 (「分けて納品」の 2 回目は別) で納品日が 2 日以上あるもの */
export function duplicateDeliveries(rows: Pick<OrderHandover, "item" | "label" | "deliveryDate">[] | undefined): DeliveryDup[] {
  const by = new Map<string, { item: string; label: string; dates: Set<string> }>();
  for (const r of rows ?? []) {
    if (!r.deliveryDate) continue;
    const nth = splitLabelBase(handoverLabel(r)).nth ?? 1;
    const key = `${r.item}:${nth}`;
    const cur = by.get(key) ?? { item: r.item, label: handoverLabel(r), dates: new Set<string>() };
    cur.dates.add(r.deliveryDate);
    if (r.label) cur.label = handoverLabel(r);
    by.set(key, cur);
  }
  return [...by.values()]
    .filter((v) => v.dates.size > 1)
    .map((v) => ({ item: v.item, label: v.label, dates: [...v.dates].sort() }));
}

export function duplicateDeliveryMessage(dups: DeliveryDup[]): string | undefined {
  if (!dups.length) return undefined;
  const bits = dups.map((d) => `${d.label} (${d.dates.map((x) => `${Number(x.slice(5, 7))}/${Number(x.slice(8, 10))}`).join("・")})`);
  return `納品予定が重複していますが、間違いありませんか？ ${bits.join(" / ")}。「重複を承知で保存する」にチェックしてから、もう一度保存してください。`;
}
