import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { importPayeeMaster } from "@/lib/actions/payee-master";
import { FEE_CHECK_LABEL, feeChecks } from "@/lib/payables/payee-master";
import { Badge, Button, Card, CardHeader, EmptyRow, Table, Td, Th, Tr } from "@/components/ui";

const fee = (v: "ours" | "theirs" | undefined) => (v === "theirs" ? "先方負担" : v === "ours" ? "当方負担" : "未設定");

/**
 * 総合振込の振込先の口座と振込手数料の負担の確認 (お客様のご連絡 2026-12-05「振込手数料の負担区分は、把握できていないものがあり、確認でき次第、随時設定」)。
 * 銀行の受取人マスタの取込 (空の項目だけ) と、口座が未登録・負担が未設定・銀行の登録と違う仕入先の一覧
 */
export function PayeeCheckCard({ db, returnTo }: { db: Database; returnTo: string }) {
  const rows = feeChecks(db.suppliers);
  return (
    <div data-testid="payee-check">
      <Card>
        <CardHeader title="振込手数料の負担・振込先の口座の確認" description="総合振込の仕入先のうち、振込先の口座が未登録・振込手数料の負担が未設定・銀行の受取人マスタの登録と違うものです。確認できたら、仕入先の画面で直してください" />
        <form action={importPayeeMaster} className="mb-3 flex flex-wrap items-center gap-2 text-sm">
          <input type="hidden" name="returnTo" value={returnTo} />
          <span className="text-xs text-ink-3">銀行の「受取人マスタデータ一覧」(PDF) から、空の欄 (口座・負担・読み) を入れる:</span>
          <input type="file" name="file" accept=".pdf,.txt,application/pdf" required className="text-xs" />
          <Button type="submit" size="sm" variant="secondary">読み込む</Button>
        </form>
        <Table minWidth="min-w-[640px]">
          <thead><tr><Th>確認すること</Th><Th>取引先コード</Th><Th>仕入先</Th><Th>システムの負担</Th><Th>銀行の登録</Th></tr></thead>
          <tbody>
            {rows.length === 0 && <EmptyRow colSpan={5}>確認が必要な仕入先はありません</EmptyRow>}
            {rows.map((r) => (
              <Tr key={r.supplierId}>
                <Td><Badge tone={r.reason === "differs" ? "warn" : r.reason === "no_bank" ? "neutral" : "warn"}>{FEE_CHECK_LABEL[r.reason]}</Badge></Td>
                <Td className="tnum text-xs">{r.code ?? "-"}</Td>
                <Td><Link href={`/suppliers/${r.supplierId}`} className="font-medium hover:text-accent">{r.name}</Link></Td>
                <Td className="text-xs">{fee(r.feeBearer)}</Td>
                <Td className="text-xs">{r.bankFeeBearer ? fee(r.bankFeeBearer) : "-"}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}
