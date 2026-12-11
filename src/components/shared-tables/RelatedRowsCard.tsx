import { Table2 } from "lucide-react";
import Link from "@/components/ui/Link";
import type { Database, User } from "@/lib/db/types";
import { relatedRows } from "@/lib/shared-tables/view";
import { Card, CardHeader } from "@/components/ui";

/** 顧客・案件の画面の「共有の表の行」(このお客様・案件に紐付いた行。見られる表だけ。行がなければ出さない) */
export function RelatedRowsCard({ db, user, customerId, caseIds }: { db: Database; user: User; customerId?: string; caseIds?: string[] }) {
  const rows = relatedRows(db, user, { customerId, caseIds });
  if (!rows.length) return null;
  return (
    <Card id="shared-tables">
      <CardHeader title={`共有の表 (${rows.length} 行)`} icon={<Table2 />} description="共有の表の「お客様・案件」の列でこの記録に紐付いた行" />
      <ul className="divide-y divide-line text-sm" data-testid="related-shared-rows">
        {rows.map((r) => (
          <li key={r.rowId} className="py-1.5">
            <Link href={`/tables/${r.tableId}/rows/${r.rowId}`} className="font-medium text-accent-ink hover:underline">
              {r.tableName} · {r.seq} 行目
            </Link>
            <span className="ml-1 text-[11px] text-ink-3">({r.via})</span>
            {r.summary && <span className="block truncate text-xs text-ink-2">{r.summary}</span>}
          </li>
        ))}
      </ul>
    </Card>
  );
}
