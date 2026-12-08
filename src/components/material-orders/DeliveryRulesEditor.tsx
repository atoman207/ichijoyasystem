"use client";

import { useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { DELIVERY_MODE_LABEL, type DeliveryMode, type DeliveryRule } from "@/lib/purchase-delivery";

/**
 * 発注書の納品先のきまりの入力 (お客様のご回答 2026-12-08「■3 ③」)。上から順に、最初に当たったきまりの納品先を使う
 * (仕入先を選んだきまりが先)。どれにも当たらなければ発注した店舗
 */

let seq = 0;
const tmp = () => `r${Date.now().toString(36)}${(seq += 1)}`;
const MODES: DeliveryMode[] = ["store", "site", "place", "none"];

export function DeliveryRulesEditor({ action, rules, suppliers, canEdit, returnTo }: { action: (formData: FormData) => void | Promise<void>; rules: DeliveryRule[]; suppliers: { id: string; name: string }[]; canEdit: boolean; returnTo: string }) {
  const [rows, setRows] = useState<DeliveryRule[]>(rules);
  const update = (i: number, patch: Partial<DeliveryRule>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i: number, d: -1 | 1) =>
    setRows((rs) => {
      const j = i + d;
      if (j < 0 || j >= rs.length) return rs;
      const next = [...rs];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  return (
    <form action={action} className="space-y-3">
      <NoEnterSubmit />
      <input type="hidden" name="rules" value={JSON.stringify(rows)} />
      <input type="hidden" name="returnTo" value={returnTo} />
      {rows.map((r, i) => (
        <div key={r.id} className="rounded-xl border border-line p-3" data-testid="delivery-rule">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-ink-2">{i + 1}. {r.label || "きまり"}</span>
            {canEdit && (
              <div className="flex gap-1">
                <button type="button" onClick={() => move(i, -1)} className={buttonClass("ghost", "sm")} aria-label="上へ" disabled={i === 0}><ArrowUp className="h-3.5 w-3.5" aria-hidden /></button>
                <button type="button" onClick={() => move(i, 1)} className={buttonClass("ghost", "sm")} aria-label="下へ" disabled={i === rows.length - 1}><ArrowDown className="h-3.5 w-3.5" aria-hidden /></button>
                <button type="button" onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} className={buttonClass("ghost", "sm", "text-critical hover:bg-critical-soft hover:text-critical-ink")} aria-label={`${r.label} を削除`}><Trash2 className="h-3.5 w-3.5" aria-hidden /></button>
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2 @3xl:grid-cols-3">
            <label className="block">
              <span className="text-[11px] text-ink-3">名前</span>
              <input className="field h-9 py-1 text-sm" value={r.label} onChange={(e) => update(i, { label: e.target.value })} disabled={!canEdit} maxLength={60} />
            </label>
            <label className="block">
              <span className="text-[11px] text-ink-3">品名・品番の言葉 (空白で区切った言葉がすべてある明細)</span>
              <input className="field h-9 py-1 text-sm" value={r.words} onChange={(e) => update(i, { words: e.target.value })} disabled={!canEdit} maxLength={80} placeholder="例: カーテン" />
            </label>
            <label className="block">
              <span className="text-[11px] text-ink-3">この言葉があれば当てない (空白区切り)</span>
              <input className="field h-9 py-1 text-sm" value={r.exclude ?? ""} onChange={(e) => update(i, { exclude: e.target.value })} disabled={!canEdit} maxLength={120} placeholder="例: レール 金具" />
            </label>
            <label className="block">
              <span className="text-[11px] text-ink-3">仕入先 (空 = どの仕入先でも)</span>
              <select className="field h-9 py-1 text-sm" value={r.supplierId ?? ""} onChange={(e) => update(i, { supplierId: e.target.value || undefined })} disabled={!canEdit}>
                <option value="">(どの仕入先でも)</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[11px] text-ink-3">納品先</span>
              <select className="field h-9 py-1 text-sm" value={r.mode} onChange={(e) => update(i, { mode: e.target.value as DeliveryMode })} disabled={!canEdit}>
                {MODES.map((m) => (
                  <option key={m} value={m}>
                    {DELIVERY_MODE_LABEL[m]}
                  </option>
                ))}
              </select>
            </label>
            {r.mode === "place" && (
              <>
                <label className="block">
                  <span className="text-[11px] text-ink-3">場所の名前 *</span>
                  <input className="field h-9 py-1 text-sm" value={r.place ?? ""} onChange={(e) => update(i, { place: e.target.value })} disabled={!canEdit} maxLength={100} placeholder="例: つぼみ内装" />
                </label>
                <label className="block @3xl:col-span-3">
                  <span className="text-[11px] text-ink-3">場所の住所 (空 = 同じ名前の仕入先の住所)</span>
                  <input className="field h-9 py-1 text-sm" value={r.address ?? ""} onChange={(e) => update(i, { address: e.target.value })} disabled={!canEdit} maxLength={200} />
                </label>
              </>
            )}
          </div>
        </div>
      ))}
      {!rows.length && <p className="text-xs text-ink-3">きまりがありません (すべて発注した店舗に納品)。</p>}
      {canEdit && (
        <div className="flex flex-wrap gap-2 border-t border-line pt-3">
          <button type="button" className={buttonClass("secondary", "sm")} onClick={() => setRows((rs) => [...rs, { id: tmp(), label: "", words: "", mode: "site" }])}>
            <Plus className="h-3.5 w-3.5" aria-hidden /> きまりを足す
          </button>
          <PendingButton type="submit" className={buttonClass("primary", "sm")} data-testid="delivery-save">
            納品先のきまりを保存する
          </PendingButton>
        </div>
      )}
    </form>
  );
}
