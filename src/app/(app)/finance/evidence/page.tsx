import { redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditEvidence, canOpenEvidence, canViewEvidence } from "@/lib/auth/permissions";
import { fmtDate, yen } from "@/lib/format";
import { EVIDENCE_KIND_LABEL, EVIDENCE_SOURCE_LABEL, evidenceDocs, searchEvidence, type EvidenceKind } from "@/lib/evidence/evidence";
import { parseYen } from "@/lib/statements/read";
import { registerEvidence } from "@/lib/actions/evidence";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Flash, Input, Note, PageHeader, Pager, Select, Table, Td, Textarea, Th, Tr, paginate } from "@/components/ui";
import { evidenceRefLink } from "./refs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 証憑 (電子取引のデータ) の検索 (src/lib/evidence/evidence.ts)。取引の年月日 (範囲)・取引の金額 (範囲)・取引先で探す。
 * 本部・管理者は全件、店長は自店舗の証憑。登録・訂正・削除は本部・管理者 (理由と履歴を残し、ファイルは消さない)
 */
export default async function EvidencePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canOpenEvidence(user)) redirect("/finance?err=" + encodeURIComponent("証憑を見られるのは店長・本部・管理者です。"));
  const db = getDb();
  const kinds = Object.keys(EVIDENCE_KIND_LABEL) as EvidenceKind[];
  const kind = kinds.includes(sp.kind as EvidenceKind) ? (sp.kind as EvidenceKind) : undefined;
  const q = {
    from: sp.from && DATE_RE.test(sp.from) ? sp.from : undefined,
    to: sp.to && DATE_RE.test(sp.to) ? sp.to : undefined,
    min: sp.min ? parseYen(sp.min) : undefined,
    max: sp.max ? parseYen(sp.max) : undefined,
    counterparty: sp.cp?.trim() || undefined,
    text: sp.text?.trim() || undefined,
    kind,
    includeDeleted: sp.del === "1",
  };
  const visible = evidenceDocs(db).filter((d) => canViewEvidence(user, d.storeId));
  const rows = searchEvidence(visible, q);
  const paged = paginate(rows, sp.page, 100);
  const edit = canEditEvidence(user);
  const storeName = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.shortName || s.name]));
  const total = rows.reduce((a, d) => a + (d.amount ?? 0), 0);

  return (
    <div className="space-y-4">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title="証憑の保存・検索"
        description="メール・撮影・ファイルで受け取った証憑 (請求書・決済のお知らせ・カードの控え・入出金明細・利用明細など) を、元のまま保存しています。取引の年月日・金額・取引先で探せます。訂正・削除は理由と一緒に履歴に残り、ファイルは消えません"
      />
      <Card>
        <form className="grid grid-cols-1 gap-3 p-4 @xl:grid-cols-2 @4xl:grid-cols-4" data-testid="evidence-search">
          <Field label="取引の年月日 (から)">
            <Input type="date" name="from" defaultValue={q.from ?? ""} />
          </Field>
          <Field label="取引の年月日 (まで)">
            <Input type="date" name="to" defaultValue={q.to ?? ""} />
          </Field>
          <Field label="金額 (以上)">
            <Input name="min" inputMode="numeric" defaultValue={sp.min ?? ""} placeholder="例: 10000" />
          </Field>
          <Field label="金額 (以下)">
            <Input name="max" inputMode="numeric" defaultValue={sp.max ?? ""} />
          </Field>
          <Field label="取引先">
            <Input name="cp" defaultValue={sp.cp ?? ""} placeholder="名前の一部" />
          </Field>
          <Field label="種類">
            <Select name="kind" defaultValue={kind ?? ""}>
              <option value="">すべて</option>
              {kinds.map((k) => <option key={k} value={k}>{EVIDENCE_KIND_LABEL[k]}</option>)}
            </Select>
          </Field>
          <Field label="言葉 (件名・メモ・ファイル名)">
            <Input name="text" defaultValue={sp.text ?? ""} />
          </Field>
          <div className="flex items-end gap-3">
            <label className="flex items-center gap-1 text-sm"><input type="checkbox" name="del" value="1" defaultChecked={q.includeDeleted} /> 削除の扱いにしたものも</label>
            <Button type="submit">探す</Button>
          </div>
        </form>
      </Card>
      <Card>
        <CardHeader title={`${rows.length} 件`} description={rows.length ? `金額の合計 ${yen(total)} (金額の分かる証憑)` : undefined} />
        <Table minWidth="min-w-[900px]">
          <thead>
            <tr>
              <Th>取引の年月日</Th>
              <Th>種類</Th>
              <Th>取引先</Th>
              <Th align="right">金額</Th>
              <Th>件名</Th>
              <Th>受け取り</Th>
              <Th>ひも付け</Th>
            </tr>
          </thead>
          <tbody>
            {paged.items.length === 0 && <EmptyRow colSpan={7} />}
            {paged.items.map((d) => (
              <Tr key={d.id}>
                <Td className="whitespace-nowrap">{d.date ? fmtDate(d.date) : <span className="text-ink-2">(未入力)</span>}</Td>
                <Td className="text-xs">{EVIDENCE_KIND_LABEL[d.kind]}</Td>
                <Td>{d.counterparty ?? <span className="text-ink-2">(未入力)</span>}</Td>
                <Td align="right">{typeof d.amount === "number" ? yen(d.amount) : "—"}</Td>
                <Td>
                  <Link href={`/finance/evidence/${d.id}`} className="underline">{d.title}</Link>
                  {d.deleted && <Badge tone="neutral" className="ml-1">削除の扱い</Badge>}
                  {d.history.some((h) => h.action === "update") && <Badge tone="info" className="ml-1">訂正あり</Badge>}
                  <div className="text-xs text-ink-2">{d.files.map((f) => f.name).join("・")}</div>
                </Td>
                <Td className="whitespace-nowrap text-xs">{fmtDate(d.receivedAt.slice(0, 10))} · {EVIDENCE_SOURCE_LABEL[d.source]}{d.storeId ? ` · ${storeName.get(d.storeId) ?? ""}` : ""}</Td>
                <Td className="text-xs">
                  {d.refs.slice(0, 3).map((r, i) => {
                    const l = evidenceRefLink(db, r);
                    return <div key={i}>{l.href ? <Link href={l.href} className="underline">{l.label}</Link> : l.label}</div>;
                  })}
                  {d.refs.length > 3 && <div className="text-ink-2">ほか {d.refs.length - 3} 件</div>}
                </Td>
              </Tr>
            ))}
          </tbody>
        </Table>
        <Pager paged={paged} path="/finance/evidence" sp={sp} />
      </Card>
      {edit && (
        <Card>
          <CardHeader title="証憑を登録する" description="Web からダウンロードした請求書・領収書など、ほかで受け取った電子のデータを保存します (取引の年月日・金額・取引先は必ず)。メール・FAX・撮影・明細の取込で届いた証憑は自動で保存されます" />
          <form action={registerEvidence} className="grid grid-cols-1 gap-3 p-4 @3xl:grid-cols-2" data-testid="evidence-register">
            <Field label="ファイル" required>
              <input type="file" name="files" multiple className="block text-sm" />
            </Field>
            <Field label="種類">
              <Select name="kind" defaultValue="supplier_invoice">
                {kinds.map((k) => <option key={k} value={k}>{EVIDENCE_KIND_LABEL[k]}</option>)}
              </Select>
            </Field>
            <Field label="取引の年月日" required>
              <Input type="date" name="date" />
            </Field>
            <Field label="取引の金額 (税込)" required>
              <Input name="amount" inputMode="numeric" />
            </Field>
            <Field label="取引先" required>
              <Input name="counterparty" />
            </Field>
            <Field label="店舗 (店長にも見せるとき)">
              <Select name="storeId" defaultValue="">
                <option value="">本部・管理者だけ</option>
                {db.stores.map((s) => <option key={s.id} value={s.id}>{storeName.get(s.id)}</option>)}
              </Select>
            </Field>
            <Field label="件名">
              <Input name="title" />
            </Field>
            <Field label="メモ">
              <Textarea name="note" rows={2} />
            </Field>
            <div><Button type="submit">登録する</Button></div>
          </form>
          <Note>保存したファイルは削除できません (削除は「削除の扱い」の印だけ)。訂正したときは、訂正の前の値・理由・訂正した人・日時が残ります。</Note>
        </Card>
      )}
    </div>
  );
}
