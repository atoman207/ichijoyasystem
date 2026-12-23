"use client";

import { useState } from "react";
import { TriangleAlert } from "lucide-react";

/**
 * 確認が必要な受付を、問合せ登録の確認画面でその場で知らせる (お客様のご要望 2026-12-23「■3」)。
 * 一覧に残して埋もれないよう、登録するか閉じるまで先へ進めないことを伝える。
 */
export function ReceptionNeedAlert({ title }: { title: string }) {
  const [open, setOpen] = useState(true);
  const dismiss = () => setOpen(false);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4" role="alertdialog" aria-modal="true" aria-labelledby="reception-need-title" data-testid="reception-need-alert">
      <div className="w-full max-w-md rounded-2xl border border-warn/40 bg-panel p-5 shadow-card">
        <div className="flex items-start gap-2.5">
          <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0 text-warn" aria-hidden />
          <div>
            <h2 id="reception-need-title" className="text-base font-semibold text-ink">
              確認が必要な受付があります
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-ink-2">
              {title ? `「${title}」を` : "この受付を"}問い合わせとして登録するか、記録せずに閉じてください。登録漏れを防ぐため、終わるまで次の受付の確認へ進みます。完了した工事の連絡は、二重に登録しないよう既存の案件に追加してください。
            </p>
          </div>
        </div>
        <div className="mt-4 flex justify-end">
          <button type="button" className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover" onClick={dismiss} data-testid="reception-need-ok">
            内容を確認する
          </button>
        </div>
      </div>
    </div>
  );
}
