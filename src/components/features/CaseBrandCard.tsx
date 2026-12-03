import { Building2 } from "lucide-react";
import type { Database } from "@/lib/db/types";
import { caseBrandOf, NO_BRAND, siteWithBrand } from "@/lib/customer-brands";
import { saveCaseBrand } from "@/lib/actions/customer-brands";
import { Badge, Button, Card, CardHeader, Field, Select } from "@/components/ui";

/**
 * 案件の事業名 (屋号) の確認と選択 (お客様のご要望 2026-12-03「■1」: 顧客は会社に統一し、請求書に事業名を明記する)。
 * 事業名を登録した会社の案件だけに出す (見積・受注・売上確定・案件の画面)。案件の文 (件名・現場・内容) に事業名があれば自動
 */
export function CaseBrandCard({ db, recordId, canEdit, returnTo }: { db: Database; recordId: string | undefined; canEdit: boolean; returnTo: string }) {
  if (!recordId) return null;
  const info = caseBrandOf(db, recordId);
  if (!info.brands.length) return null;
  const value = info.source === "chosen" ? (info.brand ?? NO_BRAND) : "auto";
  return (
    <Card id="case-brand" className={info.brand ? "border-accent/40" : undefined} data-testid="case-brand">
      <CardHeader
        icon={<Building2 className="h-4 w-4" />}
        title="請求書に明記する事業名"
        description={`この会社には事業名 (${info.brands.map((b) => b.name).join("・")}) があります。その事業の案件は、見積書・請求書・納品書の「現場」に事業名を印字します`}
        action={info.brand ? <Badge tone="info">{info.brand}</Badge> : <Badge tone="neutral">事業名なし</Badge>}
      />
      <p className="text-sm text-ink">
        {info.brand ? (
          <>
            「現場」に <span className="font-semibold">{siteWithBrand(info.brand, undefined)}</span> と印字します
            <span className="text-xs text-ink-3"> ({info.source === "chosen" ? "選択した事業" : "案件の内容から自動"})</span>
          </>
        ) : (
          <>
            事業名は印字しません
            <span className="text-xs text-ink-3"> ({info.source === "chosen" ? "「事業名なし」を選択" : "案件の内容に事業名の記載がありません"})</span>
          </>
        )}
      </p>
      {canEdit && (
        <form action={saveCaseBrand.bind(null, recordId)} className="mt-3 flex flex-wrap items-end gap-2">
          <input type="hidden" name="returnTo" value={returnTo} />
          <Field label="この案件の事業名" className="min-w-52 flex-1">
            <Select name="brand" defaultValue={value}>
              <option value="auto">自動 ({info.auto ?? "事業名なし"})</option>
              {info.brands.map((b) => (
                <option key={b.name} value={b.name}>
                  {b.name}
                </option>
              ))}
              <option value={NO_BRAND}>事業名なし (会社の案件)</option>
            </Select>
          </Field>
          <Button type="submit" variant="secondary">
            保存する
          </Button>
        </form>
      )}
    </Card>
  );
}
