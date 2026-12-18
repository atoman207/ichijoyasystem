"use client";

import { useState } from "react";
import clsx from "clsx";
import { MessageSquareWarning } from "lucide-react";
import Link from "@/components/ui/Link";
import { buttonClass } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { createCaseQualityIssue } from "@/lib/actions/kpi";
import { QUALITY_ORIGINS, isInspectionOrigin } from "@/lib/kpi-core";
import type { QuickQuality } from "./quick-types";

/**
 * 予定表の小さな画面のいちばん下 (予定の削除のさらに下): クレーム / 手直し / クレーム＋手直し (お客様のご要望 2026-12-17 夜「■2」)。
 * 目立たないように、ふだんは小さな灰色の文字 1 行だけ (押すと 3 つのボタン。お客様のご要望 2026-12-19「■2」: 現場でボタンが気になる)。
 * ボタンを押すと 内容・原因・対策・発生由来 の欄を開き、登録すると KPI のクレーム・手直しの一覧・クレーム率・ポイント・インセンティブに反映する。
 * 発生由来が点検電話・点検 DM などは記録のみ (集計しない)
 */
type Kind = "claim" | "rework" | "claim_rework";
const KINDS: { kind: Kind; label: string }[] = [
  { kind: "claim", label: "クレーム" },
  { kind: "rework", label: "手直し" },
  { kind: "claim_rework", label: "クレーム＋手直し" },
];

export function CaseQuality({ quality, returnTo }: { quality: QuickQuality; returnTo: string }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<Kind | null>(null);
  const [origin, setOrigin] = useState("");
  const [more, setMore] = useState(false);
  const label = KINDS.find((k) => k.kind === kind)?.label;
  const own = quality.staff.filter((u) => u.own || quality.defaultStaff.includes(u.id));
  const others = quality.staff.filter((u) => !own.includes(u));
  return (
    <div className="border-t border-line/60 px-3 py-1.5" id="case-quality" data-testid="case-quality">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex items-center gap-1 text-[11px] text-ink-3 hover:text-ink-2 hover:underline"
        data-testid="case-quality-open"
      >
        <MessageSquareWarning className="h-3 w-3" aria-hidden />
        クレーム・手直しの記録{quality.issues.length > 0 ? ` (この案件 ${quality.issues.length} 件)` : ""}
        <span aria-hidden>{open ? "▴" : "▾"}</span>
      </button>
      {open && (
      <div className="mt-1.5">
      {quality.issues.length > 0 && (
        <ul className="mb-2 space-y-1 text-[11px]" data-testid="case-quality-list">
          {quality.issues.map((x) => (
            <li key={x.id} className="rounded-lg bg-subtle/70 px-2 py-1">
              <Link href={x.href} className="font-medium text-accent hover:underline">{x.number}</Link> <span className="text-ink-2">{x.kind}</span> <span className="tnum text-ink-3">{x.occurredOn.replace(/-/g, "/")}</span>
              {x.origin && <span className="text-ink-3"> · {x.origin}</span>}
              {!x.counted && <span className="ml-1 rounded bg-panel px-1 text-ink-3">記録のみ</span>}
              <span className="block truncate text-ink-2">{x.description}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-3 gap-1.5">
        {KINDS.map((k) => (
          <button
            key={k.kind}
            type="button"
            onClick={() => setKind((cur) => (cur === k.kind ? null : k.kind))}
            aria-pressed={kind === k.kind}
            className={clsx("rounded-md border border-line bg-panel px-1.5 py-1 text-[11px] leading-tight text-ink-2 hover:bg-subtle", kind === k.kind && "bg-subtle font-medium text-ink")}
            data-testid={`case-quality-${k.kind}`}
          >
            {k.label}
            <span className="block text-[10px] text-ink-3">{quality.points[k.kind]} 点</span>
          </button>
        ))}
      </div>
      {kind && (
        <form action={createCaseQualityIssue} className="mt-2 space-y-2 rounded-lg border border-line p-2.5 text-xs" data-testid="case-quality-form">
          <NoEnterSubmit />
          <input type="hidden" name="returnTo" value={returnTo} />
          <input type="hidden" name="recordId" value={quality.recordId} />
          <input type="hidden" name="kind" value={kind} />
          <p className="font-semibold text-ink">{label}を登録</p>
          <label className="block">
            <span className="label">内容 (必須)</span>
            <textarea name="description" required rows={2} className="field text-sm" placeholder="例: 納品のときに畳のへりの浮きに気づき、持ち帰って修正" />
          </label>
          <label className="block">
            <span className="label">原因</span>
            <textarea name="cause" rows={2} className="field text-sm" />
          </label>
          <label className="block">
            <span className="label">対策・再発防止</span>
            <textarea name="countermeasure" rows={2} className="field text-sm" />
          </label>
          <label className="block">
            <span className="label">発生由来 (必須)</span>
            <select name="origin" required value={origin} onChange={(e) => setOrigin(e.target.value)} className="field text-sm" data-testid="case-quality-origin">
              <option value="">選んでください</option>
              <optgroup label="通常 (クレーム率・ポイントに入れる)">
                {QUALITY_ORIGINS.filter((o) => !o.inspection).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </optgroup>
              <optgroup label="当社からの点検がきっかけ (記録のみ)">
                {QUALITY_ORIGINS.filter((o) => o.inspection).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </optgroup>
            </select>
          </label>
          {isInspectionOrigin(origin) && <p className="rounded bg-subtle px-2 py-1 text-[11px] text-ink-2">点検がきっかけのクレーム・手直しは、内容・原因・対策を記録しますが、クレーム率・ポイント・インセンティブには入れません。</p>}
          <div className="grid grid-cols-2 gap-2">
            <label className="block">
              <span className="label">発生日</span>
              <input type="date" name="occurredOn" defaultValue={quality.today} required className="field text-sm" />
            </label>
            <label className="block">
              <span className="label">原因の単位</span>
              <select name="attribution" defaultValue="store" className="field text-sm">
                <option value="store">店舗 (施工・見積)</option>
                <option value="office">事務</option>
              </select>
            </label>
          </div>
          <fieldset>
            <legend className="label">対象の担当者</legend>
            <div className="flex flex-wrap gap-1">
              {(more ? [...own, ...others] : own).map((u) => (
                <label key={u.id} className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-line px-2 py-0.5 text-[11px] has-[:checked]:border-accent has-[:checked]:bg-accent-soft">
                  <input type="checkbox" name="responsibleUserIds" value={u.id} defaultChecked={quality.defaultStaff.includes(u.id)} className="h-3.5 w-3.5" />
                  {u.name}
                </label>
              ))}
              {!more && others.length > 0 && (
                <button type="button" onClick={() => setMore(true)} className="text-[11px] text-accent hover:underline">
                  ほかの店舗の社員
                </button>
              )}
            </div>
          </fieldset>
          <label className="flex items-center gap-2 text-[11px] text-ink-2">
            <input type="checkbox" name="resolved" className="h-4 w-4" /> 原因と対策まで入力済み (解決済みにする)
          </label>
          <div className="flex gap-2">
            <button type="submit" className={clsx(buttonClass("primary", "sm"), "flex-1 justify-center")} data-testid="case-quality-submit">
              {label}を登録する
            </button>
            <button type="button" onClick={() => setKind(null)} className={buttonClass("ghost", "sm")}>
              やめる
            </button>
          </div>
        </form>
      )}
      </div>
      )}
    </div>
  );
}
