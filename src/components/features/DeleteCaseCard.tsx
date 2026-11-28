import { Trash2, TriangleAlert } from "lucide-react";
import { deleteCase } from "@/lib/actions/cases";
import { INQUIRY_DELETE_REASONS } from "@/lib/inquiry-delete";
import { Button, Card } from "@/components/ui";

/**
 * 案件の削除 (お客様のご要望 2026-11-28「■1」。処理は src/lib/actions/cases.ts の deleteCase → src/lib/case-delete.ts)。
 * 「本当に削除しますか？」は開いた欄の確認のチェックと理由。見積・受注のある案件は管理者の承認、問い合わせだけの案件は店長はすぐに・一般社員は店長の承認
 */
export function DeleteCaseCard({ caseId, number, counts, mode, approver, blocker, returnTo }: { caseId: string; number: string; counts: { inquiries: number; quotes: number; orders: number; events: number }; mode: "direct" | "approval"; approver?: "store_manager" | "admin"; blocker?: string; returnTo: string }) {
  const what = [counts.inquiries && `問い合わせ ${counts.inquiries} 件`, counts.quotes && `見積 ${counts.quotes} 件`, counts.orders && `受注 ${counts.orders} 件`, counts.events && `予定 ${counts.events} 件`].filter(Boolean).join("・");
  return (
    <Card id="delete-case">
      <details data-testid="case-delete">
        <summary className="flex cursor-pointer items-center gap-1.5 text-sm font-medium text-critical-ink">
          <Trash2 className="h-4 w-4 text-critical" aria-hidden />
          この案件を削除{mode === "approval" ? ` (${approver === "admin" ? "管理者" : "店長"}の承認)` : ""}
        </summary>
        {blocker ? (
          <p className="mt-2 text-xs text-ink-2">{blocker}</p>
        ) : (
          <form action={deleteCase.bind(null, caseId)} className="mt-2 space-y-2 text-xs">
            <input type="hidden" name="returnTo" value={returnTo} />
            <p className="flex items-center gap-1.5 text-sm font-semibold text-critical-ink">
              <TriangleAlert className="h-4 w-4" aria-hidden />
              本当に削除しますか？
            </p>
            <ul className="list-disc space-y-0.5 pl-5 leading-relaxed text-ink-2">
              <li>
                案件 {number} の {what} を削除します。一覧・案件の画面・売上・集計には出なくなり、予定は予定表から消えます。
              </li>
              <li>記録は残り、削除した人・日時・理由は変更履歴に残ります。</li>
              {counts.quotes + counts.orders > 0 && <li className="font-medium text-ink">見積・受注のある案件のため、管理者の承認で削除します{mode === "direct" ? " (管理者のためすぐに削除します)" : ""}。</li>}
              {mode === "approval" && <li className="font-medium text-ink">承認のあとに削除されます (それまでは残ります)。</li>}
            </ul>
            <label className="block">
              <span className="label">削除の理由</span>
              <select name="reasonChoice" defaultValue={INQUIRY_DELETE_REASONS[0]} className="field">
                {INQUIRY_DELETE_REASONS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="label">補足 (任意)</span>
              <input name="reason" maxLength={150} className="field" placeholder="例: 別のお客様の案件として登録していた" />
            </label>
            <label className="flex items-center gap-2 text-ink">
              <input type="checkbox" required className="h-4 w-4" />
              削除してよいことを確認しました
            </label>
            <Button type="submit" size="sm" variant="danger">
              {mode === "direct" ? "削除する" : "削除を申請する"}
            </Button>
          </form>
        )}
      </details>
    </Card>
  );
}
