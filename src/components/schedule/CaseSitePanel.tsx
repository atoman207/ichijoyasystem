"use client";

import { useState } from "react";
import clsx from "clsx";
import Link from "@/components/ui/Link";
import { BellRing, ClipboardList, Pencil, Wallet } from "lucide-react";
import { Button } from "@/components/ui";
import { SiteInfoFields } from "@/components/features/SiteInfoFields";
import { SITE_PANEL_KEYS } from "@/lib/site-info";
import { ADD_KIND, ADD_KINDS } from "@/lib/add-kind";
import { saveCaseSiteInfo } from "@/lib/actions/cases";
import { setInquiryAddKind } from "@/lib/actions/inquiries";
import { fmtDate } from "@/lib/format";
import type { CasePanel } from "./quick-types";

/**
 * 予定表の小さな画面の「追加問い合わせ」と「現場情報」(お客様のご要望 2026-11-28「■4」「■5」)。作業内容のすぐ下に出す。
 * - 追加問い合わせ: 施工完了までに案件に追加したご連絡 (日程の変更を除く) を赤字で。種類はその場で直せる
 * - 現場情報: 手書き見積書の備考欄以下 (荷物・1人で作業・かえ畳・何階・畳床・道具・紙カーテン・遠近・雨天・備考・欄外・支払方法)。未記入は出さない。直す・足す
 */
export function CaseSitePanel({ site, returnTo }: { site: CasePanel; returnTo: string }) {
  const [editing, setEditing] = useState(false);
  const empty = !site.lines.length;
  if (empty && !site.additions.length && !site.canEdit) return null;
  return (
    <div className="mb-3 space-y-2" data-testid="case-site-panel">
      {site.additions.length > 0 && (
        <div className="rounded-xl border-2 border-critical/50 bg-critical-soft/40 px-3 py-2" data-testid="case-additions">
          <p className="flex items-center gap-1.5 text-xs font-bold text-critical-ink">
            <BellRing className="h-4 w-4" aria-hidden />
            追加問い合わせ ({site.additions.length} 件) — 作業の前に確認してください
          </p>
          <ul className="mt-1.5 space-y-2">
            {site.additions.map((a) => (
              <li key={a.id} className="rounded-lg bg-panel/80 px-2.5 py-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-3">
                  <span className="rounded bg-critical px-1.5 py-0.5 text-[10px] font-semibold text-white">{a.kindLabel}</span>
                  <span>{fmtDate(a.receivedAt)}</span>
                  <Link href={a.href} className="text-accent hover:underline">
                    {a.number}
                  </Link>
                  {a.guessed && <span>(種類は内容から推定)</span>}
                </div>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-sm font-bold text-critical-ink">{a.summary}</p>
                {a.detail && <p className="mt-0.5 whitespace-pre-wrap break-words text-xs text-critical-ink/90">{a.detail}</p>}
                {site.canEdit && (
                  <form action={setInquiryAddKind.bind(null, a.id)} className="mt-1 flex flex-wrap items-center gap-1 text-[11px]">
                    <input type="hidden" name="returnTo" value={returnTo} />
                    <select name="addKind" defaultValue={a.kind} className="field h-7 w-auto py-0 text-[11px]" aria-label="追加の内容の種類">
                      {ADD_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {ADD_KIND[k].label}
                          {k === "schedule" ? " (ここに出さない)" : ""}
                        </option>
                      ))}
                    </select>
                    <button type="submit" className="rounded px-1.5 py-1 text-accent hover:bg-accent-soft">
                      種類を直す
                    </button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="rounded-xl border border-warn/40 bg-warn-soft/30 px-3 py-2" data-testid="case-site-info">
        <div className="flex items-center gap-1.5">
          <ClipboardList className="h-4 w-4 text-warn-ink" aria-hidden />
          <span className="text-xs font-semibold text-ink">現場情報 (手書き見積書の備考欄以下)</span>
          {site.canEdit && !editing && (
            <button type="button" onClick={() => setEditing(true)} className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-accent hover:bg-accent-soft" data-testid="case-site-edit">
              <Pencil className="h-3 w-3" aria-hidden />
              {empty ? "入力する" : "直す・追記する"}
            </button>
          )}
        </div>
        {site.payments.length > 0 && (
          <p className="mt-1 flex flex-wrap items-center gap-1 text-sm" data-testid="case-site-payment">
            <Wallet className="h-4 w-4 text-ink-2" aria-hidden />
            <span className="text-[11px] text-ink-3">支払方法</span>
            {site.payments.map((p) => (
              <span key={p} className="rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-white">
                {p}
              </span>
            ))}
          </p>
        )}
        {!empty ? (
          <dl className="mt-1 grid grid-cols-[5.5rem_1fr] gap-x-2 gap-y-0.5 text-xs">
            {site.lines
              .filter((l) => l.key !== "payment" || !site.payments.length || l.value.includes("("))
              .map((l) => (
                <div key={l.key} className="contents">
                  <dt className="text-ink-3">{l.label}</dt>
                  <dd className={clsx("whitespace-pre-wrap break-words", l.strong ? "font-bold text-critical-ink" : "text-ink")}>{l.value}</dd>
                </div>
              ))}
          </dl>
        ) : (
          !editing && <p className="mt-1 text-[11px] text-ink-3">登録はありません (手書き見積書を撮影すると AI が読み取って入れます)。</p>
        )}
        {editing && (
          <form action={saveCaseSiteInfo.bind(null, site.recordId ?? "")} className="@container mt-2 space-y-2 border-t border-line pt-2">
            <input type="hidden" name="returnTo" value={returnTo} />
            <SiteInfoFields value={site.values} keys={SITE_PANEL_KEYS} />
            <div className="flex gap-2">
              <Button type="submit" size="sm">
                保存する
              </Button>
              <button type="button" onClick={() => setEditing(false)} className="rounded-lg px-2 py-1 text-xs text-ink-2 hover:bg-subtle">
                やめる
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
