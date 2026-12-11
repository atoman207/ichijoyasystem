"use client";

import { useState } from "react";
import clsx from "clsx";
import type { InspectionResult } from "@/lib/db/types";
import { recordInspectionCall } from "@/lib/actions/inspections";
import { PendingButton } from "@/components/ui/PendingButton";

const BUTTONS: { result: InspectionResult; label: string; cls: string }[] = [
  { result: "inspection", label: "点検につながった", cls: "border-good/40 bg-good-soft text-good-ink" },
  { result: "order", label: "受注につながった", cls: "border-accent/40 bg-accent-soft text-accent-ink" },
  { result: "connected", label: "電話がつながった", cls: "border-info/40 bg-info-soft text-info-ink" },
  { result: "none", label: "特に対応なし", cls: "border-line bg-panel text-ink" },
  { result: "voicemail", label: "留守番電話にメッセージを残した", cls: "border-line bg-panel text-ink" },
  { result: "no_answer", label: "電話がつながらなかった", cls: "border-warn/40 bg-warn-soft text-warn-ink" },
];

/**
 * 電話 1 回の結果をワンタッチで記録する (テレアポ結果入力シートの選択肢)。メモにはお客様の気になる所をボタンで入れられる。
 * 店長・本部・管理者はほかの人がかけた電話も記録できる (電話した人を選ぶ)
 */
export function InspectionResultForm(p: {
  callId: string;
  returnTo: string;
  phones: { label: string; number: string }[];
  concerns: string[];
  callers?: { id: string; name: string }[];
  currentUserId: string;
}) {
  const [note, setNote] = useState("");
  const add = (w: string) => setNote((n) => (n.includes(w) ? n : n ? `${n}、${w}` : w));
  return (
    <form action={recordInspectionCall} className="space-y-3" data-testid="inspection-result">
      <input type="hidden" name="callId" value={p.callId} />
      <input type="hidden" name="returnTo" value={p.returnTo} />
      <div className="grid grid-cols-1 gap-2 @xl:grid-cols-2">
        {BUTTONS.map((b) => (
          <PendingButton key={b.result} type="submit" name="result" value={b.result} className={clsx("h-12 rounded-xl border px-3 text-sm font-semibold shadow-xs transition hover:brightness-95 disabled:opacity-60", b.cls)}>
            {b.label}
          </PendingButton>
        ))}
      </div>
      <label className="block">
        <span className="label">メモ (お客様の気になる所・かけ直しの時間など)</span>
        <textarea name="note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={2} className="field" />
      </label>
      {p.concerns.length > 0 && (
        <div className="flex flex-wrap gap-1.5" aria-label="気になる所の言葉">
          {p.concerns.map((w) => (
            <button key={w} type="button" onClick={() => add(w)} className="rounded-full border border-line bg-subtle px-2.5 py-1 text-xs text-ink-2 hover:bg-panel">
              ＋ {w}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        {p.phones.length > 1 && (
          <label className="block">
            <span className="label">かけた番号</span>
            <select name="phone" className="field w-auto" defaultValue={p.phones[0]?.number}>
              {p.phones.map((x) => (
                <option key={x.number} value={x.number}>
                  {x.label} {x.number}
                </option>
              ))}
            </select>
          </label>
        )}
        {p.phones.length === 1 && <input type="hidden" name="phone" value={p.phones[0].number} />}
        {p.callers && p.callers.length > 1 && (
          <label className="block">
            <span className="label">電話した人</span>
            <select name="by" className="field w-auto" defaultValue={p.currentUserId}>
              {p.callers.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    </form>
  );
}
