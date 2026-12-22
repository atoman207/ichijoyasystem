import type { Order, OrderHandover } from "@/lib/db/types";
import { handoverLabel } from "@/lib/handover";

/**
 * 請求書を発行する日より後の納品予定 (お客様のご要望 2026-12-22「■6」)。
 * 警告だけで、発行は止めない (前金をいただく案件があるため)
 */

export interface LaterDelivery {
  label: string;
  date: string;
}

/** asOf より後の納品日、または納品日がまだない品目 */
export function laterDeliveries(o: Pick<Order, "handovers" | "status">, asOf: string): LaterDelivery[] {
  if (o.status === "cancelled") return [];
  const out: LaterDelivery[] = [];
  for (const r of o.handovers ?? []) {
    if (!r.deliveryDate) {
      out.push({ label: handoverLabel(r), date: "" });
      continue;
    }
    if (r.deliveryDate > asOf) out.push({ label: handoverLabel(r), date: r.deliveryDate });
  }
  return out;
}

export function laterDeliveryMessage(rows: LaterDelivery[]): string | undefined {
  if (!rows.length) return undefined;
  const bits = rows.map((r) => (r.date ? `${r.label} ${Number(r.date.slice(5, 7))}/${Number(r.date.slice(8, 10))}` : `${r.label} (納品日未定)`));
  return `後日納品予定がありますが、本日請求書を発行しますか？ (${bits.join("・")}) 「はい」を選ぶと発行します。`;
}

export function laterDeliveryAsk(o: Pick<Order, "handovers" | "status">, asOf: string, confirmed: boolean): string | undefined {
  if (confirmed) return undefined;
  return laterDeliveryMessage(laterDeliveries(o, asOf));
}

/** フォームの confirmLaterDelivery = 1 / yes */
export function laterDeliveryConfirmed(v: string | undefined): boolean {
  return v === "1" || v === "yes";
}

/** 請求書を発行する前の確認。確認済みなら undefined */
export function laterDeliveryBlock(o: Pick<Order, "handovers" | "status">, asOf: string, formValue: string | undefined): string | undefined {
  return laterDeliveryAsk(o, asOf, laterDeliveryConfirmed(formValue));
}
