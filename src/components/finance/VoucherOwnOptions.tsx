/**
 * 自社の商品券 (畳プレミアム商品券) の追加の項目 (お客様のご説明 2026-12-02「■5」: 5 万円で 6 万円分をその場で販売し、その場で使用。
 * プレミアム分の 1 万円は後日、銀行口座に入金)。項目名は names で変えられる (現金出納帳の入金予定の画面は請求書ごとの名前)
 */
export function VoucherOwnOptions({ names = { sold: "voucherSold", premium: "voucherPremiumWait" }, compact = false }: { names?: { sold: string; premium: string }; compact?: boolean }) {
  return (
    <div className={compact ? "space-y-1 text-[12px]" : "mt-2 space-y-1 text-[13px]"} data-testid="voucher-own-options">
      <label className="flex items-start gap-1.5">
        <input type="checkbox" name={names.sold} value="1" className="mt-0.5" />
        <span>
          その場で販売して、販売した額を現金で受け取った
          <span className="block text-[11px] text-ink-3">販売した額 (上の「会計上の金額」) を、現金出納帳に「商品券」の入金として記帳します。</span>
        </span>
      </label>
      <label className="flex items-start gap-1.5">
        <input type="checkbox" name={names.premium} value="1" className="mt-0.5" />
        <span>
          プレミアム分 (額面 − 販売した額) は後日、銀行口座に入金される
          <span className="block text-[11px] text-ink-3">入金待ち (未収入金) として残り、通帳に入ったら「決済会社・商品券の入金待ち (消込)」で消し込みます。</span>
        </span>
      </label>
    </div>
  );
}
