import type { Database } from "@/lib/db/types";
import { saveMakerTerms } from "@/lib/actions/maker-docs";
import { makerTerms } from "@/lib/maker-docs/store";
import { Card, CardHeader } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { buttonClass } from "@/components/ui";

/** メーカーの公式サイトと利用条件 (商品資料の検索で公式サイトを優先し、お客様への提示に使ってよいかを表示する) */
export function MakerTermsSettings({ db, canEdit }: { db: Database; canEdit: boolean }) {
  const makers = makerTerms(db);
  return (
    <Card className="mt-4" id="makers">
      <CardHeader title="メーカーの公式サイトと利用条件 (商品資料)" description="商品資料の検索は、ここのドメインのサイトを優先します。「提示」は、そのメーカーの資料 (写真・カタログなど) をお客様への提示に使ってよいか (メーカーごとの利用条件を確かめて決めてください)。1 行 1 社: 名前 | 別名 (、区切り) | 公式サイトのドメイン (、区切り) | 提示 (可・不可・未確認) | 利用条件の URL かメモ" />
      <form action={saveMakerTerms} className="space-y-2">
        <textarea name="makers" rows={12} disabled={!canEdit} className="mt-1 w-full rounded-md border border-line bg-white px-2 py-1 font-mono text-xs" defaultValue={makers.map((m) => `${m.name} | ${m.aliases.join("、")} | ${m.domains.join("、")} | ${m.present === "ok" ? "可" : m.present === "ng" ? "不可" : "未確認"} | ${m.termsUrl ?? m.note ?? ""}`).join("\n")} />
        {canEdit && <PendingButton type="submit" className={buttonClass("primary", "sm")}>メーカーの設定を保存</PendingButton>}
      </form>
    </Card>
  );
}
