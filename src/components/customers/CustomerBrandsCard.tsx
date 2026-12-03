import { Building2 } from "lucide-react";
import type { Customer } from "@/lib/db/types";
import { brandsOf } from "@/lib/company-name";
import { saveCustomerBrand } from "@/lib/actions/customer-brands";
import { Button, Card, CardHeader, Field, Input } from "@/components/ui";

/**
 * 会社の事業名 (屋号) の登録 (お客様のご要望 2026-12-03「■1」: 1 つの会社の中の事業は別の顧客にせず、請求書に事業名を明記する)。
 * 法人・施設のお客様の画面だけ
 */
export function CustomerBrandsCard({ customer, returnTo }: { customer: Customer; returnTo: string }) {
  if (customer.type !== "corporate") return null;
  const brands = brandsOf(customer);
  return (
    <Card id="brands" data-testid="customer-brands">
      <CardHeader icon={<Building2 className="h-4 w-4" />} title="請求書に明記する事業名" description="同じ会社の中の事業・ブランドは別の顧客にせず、ここに登録します。その事業の案件は、見積書・請求書・納品書の「現場」に事業名を印字します" />
      {brands.length > 0 && (
        <ul className="mb-3 space-y-1.5">
          {brands.map((b) => (
            <li key={b.name} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium text-ink">{b.name}</span>
              {b.words.length > 1 && <span className="text-xs text-ink-3">案件の内容に「{b.words.join("」「")}」とあれば自動</span>}
              <form action={saveCustomerBrand.bind(null, customer.id)} className="ml-auto">
                <input type="hidden" name="returnTo" value={returnTo} />
                <input type="hidden" name="removeBrand" value={b.name} />
                <Button type="submit" variant="ghost" size="sm">
                  外す
                </Button>
              </form>
            </li>
          ))}
        </ul>
      )}
      <details open={false}>
        <summary className="cursor-pointer text-sm font-medium text-accent">事業名を登録する</summary>
        <form action={saveCustomerBrand.bind(null, customer.id)} className="mt-2 grid grid-cols-1 gap-2">
          <input type="hidden" name="returnTo" value={returnTo} />
          <Field label="事業名 (印字する名前)">
            <Input name="brandName" maxLength={40} required placeholder="例: ○○ホーム" />
          </Field>
          <Field label="見分ける言葉 (任意)" hint="件名・現場・内容にこの言葉があれば、自動でこの事業の案件とします (カンマ区切り)">
            <Input name="brandWords" maxLength={120} placeholder="例: ○○" />
          </Field>
          <Button type="submit" variant="secondary" size="sm">
            登録する
          </Button>
        </form>
      </details>
    </Card>
  );
}
