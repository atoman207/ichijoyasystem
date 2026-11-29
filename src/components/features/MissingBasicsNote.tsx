import Link from "@/components/ui/Link";
import { CircleAlert } from "lucide-react";
import type { Customer } from "@/lib/db/types";
import { BASIC_LABEL, missingBasics } from "@/lib/customer-basics";

/**
 * お客様の基本情報 (お名前・住所・電話番号) の未入力の知らせ (お客様のご確認 2026-11-29: 分かっていることだけで問い合わせを登録し、あとから追記)。
 * 全部そろっていれば何も出さない。editHref があれば「追記する」(顧客の編集の画面。空の項目に入れるのは承認なしで反映)
 */
export function MissingBasicsNote({ customer, editHref }: { customer: Pick<Customer, "name" | "address" | "phone" | "contacts">; editHref?: string }) {
  const missing = missingBasics(customer);
  if (!missing.length) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-warn/40 bg-warn-soft/50 px-4 py-2.5 text-sm text-warn-ink" data-testid="missing-basics">
      <CircleAlert className="h-4 w-4 shrink-0" aria-hidden />
      <span className="font-semibold">お客様の基本情報が未入力です: {missing.map((f) => BASIC_LABEL[f]).join("・")}</span>
      <span className="text-xs">分かったら顧客の画面で追記してください (空の項目に入れるのは承認なしで反映されます)。</span>
      {editHref && (
        <Link href={editHref} className="ml-auto rounded-lg border border-warn/50 bg-panel px-3 py-1 text-xs font-medium text-ink hover:bg-subtle">
          追記する
        </Link>
      )}
    </div>
  );
}
