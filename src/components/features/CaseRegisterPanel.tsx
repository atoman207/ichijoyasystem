"use client";

import { useState, useTransition } from "react";
import { FolderPlus } from "lucide-react";
import Link from "@/components/ui/Link";
import { buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { SearchBox, useSearch } from "@/components/features/LinkSearch";
import { loadCustomerCases } from "@/lib/actions/inquiries";
import type { CustomerHit } from "@/lib/link-search";
import type { CaseOption } from "@/lib/case-choice";

/** フォームの隠し項目 (Enter キーでは送らない) */
function Hidden({ hidden, caseId }: { hidden: Record<string, string>; caseId?: string }) {
  return (
    <>
      <NoEnterSubmit />
      {Object.entries(hidden).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      {caseId && <input type="hidden" name="caseId" value={caseId} />}
    </>
  );
}

/** 案件の候補 (画面に出す材料。サーバーで作る) */
export interface CaseRegisterCandidate {
  caseId: string;
  number: string;
  href: string;
  customer: string;
  title?: string;
  storeName?: string;
  detail?: string;
  reasons?: string[];
  strong?: boolean;
}

/**
 * 届いたメール・見積書を案件に登録する欄 (お客様のご要望 2026-12-17「■6」)。
 * 初めはボタン「案件へ登録」だけを出し、押したときに初めてお客様・案件の候補を出す。候補にないときはお客様を検索して、そのお客様の案件から選ぶ。
 * action は登録先の caseId (案件のどの記録の ID でも) を受け取る Server Action (bind 済み)
 */
export function CaseRegisterPanel({
  action,
  candidates,
  submitLabel = "この案件に登録する",
  buttonLabel = "案件へ登録",
  hidden = {},
  allowNumber = true,
  note,
  testId = "case-register",
}: {
  action: (formData: FormData) => void | Promise<void>;
  candidates: CaseRegisterCandidate[];
  submitLabel?: string;
  buttonLabel?: string;
  hidden?: Record<string, string>;
  allowNumber?: boolean;
  note?: string;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<CustomerHit | null>(null);
  const [cases, setCases] = useState<{ open: CaseOption[]; past: CaseOption[] } | null>(null);
  const [error, setError] = useState("");
  const [loading, start] = useTransition();
  const search = useSearch<CustomerHit>("/api/customers/search");


  if (!open)
    return (
      <div data-testid={testId}>
        <button type="button" onClick={() => setOpen(true)} className={buttonClass("primary", "sm")} data-testid={`${testId}-open`}>
          <FolderPlus className="h-4 w-4" aria-hidden /> {buttonLabel}
        </button>
      </div>
    );

  const choose = (c: CustomerHit) => {
    setPicked(c);
    setCases(null);
    setError("");
    start(async () => {
      try {
        const got = await loadCustomerCases(c.id);
        if (!got) setError("このお客様の案件を読めませんでした。");
        else setCases({ open: got.open, past: got.past });
      } catch {
        setError("案件を読めませんでした。画面を読み込み直してください。");
      }
    });
  };

  const caseRow = (o: CaseOption) => (
    <li key={o.id} className="flex flex-wrap items-center gap-2 rounded-md border border-line px-2 py-1">
      <Link href={o.href} className="text-accent hover:underline">{o.number}</Link>
      <span className="text-xs text-ink-2">{o.title}</span>
      <span className="text-[11px] text-ink-3">{o.stageLabel} · {o.storeName}</span>
      <form action={action} className="ml-auto">
        <Hidden hidden={hidden} caseId={o.id} />
        <PendingButton type="submit" className={buttonClass("primary", "sm")}>{submitLabel}</PendingButton>
      </form>
    </li>
  );

  return (
    <div className="space-y-3 rounded-lg border border-accent/30 bg-accent-soft/30 p-3" data-testid={testId}>
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-semibold text-ink">{buttonLabel}</p>
        <button type="button" onClick={() => setOpen(false)} className="text-xs text-ink-2 hover:underline">閉じる</button>
      </div>
      {note && <p className="text-xs text-ink-3">{note}</p>}
      <div>
        <p className="mb-1 text-xs font-semibold text-ink-2">お客様・案件の候補</p>
        {candidates.length === 0 ? (
          <p className="text-xs text-ink-3">候補は見つかりませんでした。下の欄でお客様を検索してください。</p>
        ) : (
          <ul className="space-y-1" data-testid={`${testId}-candidates`}>
            {candidates.map((c) => (
              <li key={c.caseId} className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-white px-2 py-1">
                {c.strong !== undefined && <span className={`rounded px-1.5 py-0.5 text-[11px] ${c.strong ? "bg-good-soft text-good-ink" : "bg-subtle text-ink-2"}`}>{c.strong ? "有力" : "候補"}</span>}
                <Link href={c.href} className="text-accent hover:underline">{c.number}</Link>
                <span>{c.customer ? `${c.customer} 様` : ""}</span>
                {c.title && <span className="text-xs text-ink-2">{c.title}</span>}
                {c.storeName && <span className="text-[11px] text-ink-3">{c.storeName}</span>}
                {(c.detail || c.reasons?.length) && <span className="w-full text-xs text-ink-3">{[c.detail, c.reasons?.join("・")].filter(Boolean).join(" · ")}</span>}
                <form action={action} className="ml-auto">
                  <Hidden hidden={hidden} caseId={c.caseId} />
                  <PendingButton type="submit" className={buttonClass("primary", "sm")}>{submitLabel}</PendingButton>
                </form>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="space-y-2 border-t border-line pt-2">
        <p className="text-xs font-semibold text-ink-2">お客様を検索して選ぶ</p>
        <SearchBox value={search.q} onChange={(v) => { search.setQ(v); setPicked(null); setCases(null); }} placeholder="お名前・ふりがな・電話番号・住所・顧客コード" busy={search.busy} label="お客様を検索" />
        {search.error && <p className="text-xs text-critical">{search.error}</p>}
        {!picked && search.q.trim() && !search.busy && search.items.length === 0 && !search.error && <p className="text-xs text-ink-3">見つかりませんでした。</p>}
        {!picked && search.items.length > 0 && (
          <ul className="max-h-64 space-y-1 overflow-y-auto" data-testid={`${testId}-hits`}>
            {search.items.slice(0, 20).map((c) => (
              <li key={c.id}>
                <button type="button" onClick={() => choose(c)} className="w-full rounded-md border border-line bg-white px-2 py-1 text-left text-sm hover:bg-subtle">
                  <span className="font-medium text-ink">{c.name} 様</span>
                  <span className="ml-2 text-[11px] text-ink-3">{[c.code, c.phone, c.address, c.storeName].filter(Boolean).join(" · ")}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        {picked && (
          <div className="space-y-1">
            <p className="text-xs text-ink-2">
              {picked.name} 様の案件 <button type="button" onClick={() => { setPicked(null); setCases(null); }} className="ml-2 text-accent hover:underline">選び直す</button>
            </p>
            {loading && <p className="text-xs text-ink-3">読み込んでいます…</p>}
            {error && <p className="text-xs text-critical">{error}</p>}
            {cases && cases.open.length + cases.past.length === 0 && <p className="text-xs text-ink-3">このお客様の案件はありません。</p>}
            {cases && cases.open.length > 0 && <ul className="space-y-1">{cases.open.map(caseRow)}</ul>}
            {cases && cases.past.length > 0 && (
              <details>
                <summary className="cursor-pointer text-xs text-ink-2">完了した案件 ({cases.past.length})</summary>
                <ul className="mt-1 space-y-1">{cases.past.map(caseRow)}</ul>
              </details>
            )}
          </div>
        )}
      </div>
      {allowNumber && (
        <form action={action} className="flex flex-wrap items-center gap-2 border-t border-line pt-2">
          <Hidden hidden={hidden} />
          <input name="caseId" placeholder="案件の番号 (受注・見積・問い合わせ)" className="field max-w-[16rem]" />
          <PendingButton type="submit" className={buttonClass("secondary", "sm")}>番号で登録する</PendingButton>
        </form>
      )}
    </div>
  );
}
