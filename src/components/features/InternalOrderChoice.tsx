/** 施工店舗を変えるときの「内部受注にしますか？」(お客様のご要望 2026-12-22「■2」) */
export function InternalOrderChoice({ name = "internalOrder" }: { name?: string }) {
  return (
    <fieldset className="space-y-1 rounded-lg border border-line bg-subtle/40 px-2.5 py-2" data-testid="internal-order-choice">
      <legend className="px-1 text-xs font-medium text-ink">内部受注にしますか？</legend>
      <label className="flex items-start gap-2 text-xs text-ink">
        <input type="radio" name={name} value="1" required className="mt-0.5" />
        <span>
          内部受注にする
          <span className="mt-0.5 block text-[11px] text-ink-3">今の店舗が受注元、新しい店舗が施工。売上の配分は内部受注の決まり (通常工事 20%・リフォーム 5%) に従います。</span>
        </span>
      </label>
      <label className="flex items-start gap-2 text-xs text-ink">
        <input type="radio" name={name} value="0" required className="mt-0.5" />
        <span>
          内部受注にしない
          <span className="mt-0.5 block text-[11px] text-ink-3">親戚・友人からの依頼や、スタッフが独自に受けた仕事など。売上は新しい施工店舗にすべて計上します。</span>
        </span>
      </label>
    </fieldset>
  );
}
