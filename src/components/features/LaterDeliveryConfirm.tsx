"use client";

import { useState } from "react";

/**
 * 後日の納品が残っているときの請求書発行の確認 (お客様のご要望 2026-12-22「■6」)。
 * 警告だけで、はい を選べば発行できる (前金の案件)
 */
export function LaterDeliveryConfirm({ items }: { items: { label: string; date: string }[] }) {
  const [yes, setYes] = useState(false);
  if (!items.length) return null;
  const bits = items.map((r) => (r.date ? `${r.label} ${Number(r.date.slice(5, 7))}/${Number(r.date.slice(8, 10))}` : `${r.label} (納品日未定)`));
  return (
    <div className="rounded-xl border border-warn/40 bg-warn-soft/40 px-3 py-2" data-testid="later-delivery-confirm">
      <p className="text-xs font-medium text-warn-ink">後日納品予定がありますが、本日請求書を発行しますか？</p>
      <p className="mt-0.5 text-[11px] text-ink-2">{bits.join("・")}</p>
      <div className="mt-1.5 flex flex-wrap gap-3 text-xs">
        <label className="flex items-center gap-1.5">
          <input type="radio" name="confirmLaterDelivery" value="1" checked={yes} onChange={() => setYes(true)} />
          はい
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" name="laterDeliveryNo" value="1" checked={!yes} onChange={() => setYes(false)} />
          いいえ
        </label>
      </div>
      {!yes && <p className="mt-1 text-[11px] text-ink-3">発行するときは「はい」を選んでください。「いいえ」のときは発行しません。</p>}
    </div>
  );
}
