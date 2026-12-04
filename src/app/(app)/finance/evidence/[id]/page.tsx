import { notFound, redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canEditEvidence, canOpenEvidence, canViewEvidence } from "@/lib/auth/permissions";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { EVIDENCE_KIND_LABEL, EVIDENCE_SOURCE_LABEL, findEvidence, type EvidenceKind } from "@/lib/evidence/evidence";
import { correctEvidence, removeEvidence, restoreEvidenceDoc } from "@/lib/actions/evidence";
import { Badge, Button, Card, CardHeader, Dl, Field, Flash, Input, LinkButton, PageHeader, Select, Textarea } from "@/components/ui";
import { evidenceRefLink } from "../refs";

const FIELD_LABEL: Record<string, string> = { title: "件名", date: "取引の年月日", amount: "取引の金額", counterparty: "取引先", note: "メモ", kind: "種類", storeId: "店舗", refs: "ひも付け", deleted: "削除の扱い" };
const ACTION_LABEL = { create: "保存", update: "訂正", link: "ひも付け", delete: "削除の扱い", restore: "元に戻す" } as const;

const show = (field: string, v: unknown) => (v === null || v === undefined || v === "" ? "(なし)" : field === "amount" && typeof v === "number" ? yen(v) : field === "kind" ? (EVIDENCE_KIND_LABEL[v as EvidenceKind] ?? String(v)) : typeof v === "object" ? "あり" : String(v));

/** 証憑 1 件: ファイル・項目・ひも付け・訂正と削除の履歴 */
export default async function EvidenceDocPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  if (!canOpenEvidence(user)) redirect("/finance?err=" + encodeURIComponent("証憑を見られるのは店長・本部・管理者です。"));
  const db = getDb();
  const d = findEvidence(db, id);
  if (!d || !canViewEvidence(user, d.storeId)) notFound();
  const edit = canEditEvidence(user);
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const storeName = new Map(db.stores.map((s) => [s.id, s.kind === "hq" ? "本部" : s.shortName || s.name]));
  const back = `/finance/evidence/${d.id}`;

  return (
    <div className="space-y-4">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title={d.title} description={EVIDENCE_KIND_LABEL[d.kind]} actions={<LinkButton href="/finance/evidence" variant="ghost">証憑の一覧</LinkButton>} />
      {d.deleted && (
        <Card>
          <p className="p-4 text-sm">
            <Badge tone="neutral">削除の扱い</Badge> {fmtDateTime(d.deleted.at)} {users.get(d.deleted.by) ?? ""} · 理由: {d.deleted.reason}
          </p>
        </Card>
      )}
      <Card>
        <CardHeader title="項目" />
        <div className="p-4">
          <Dl
            items={[
              ["取引の年月日", d.date ? fmtDate(d.date) : "(未入力)"],
              ["取引の金額", typeof d.amount === "number" ? yen(d.amount) : "(未入力)"],
              ["取引先", d.counterparty ?? "(未入力)"],
              ["受け取り", `${fmtDateTime(d.receivedAt)} · ${EVIDENCE_SOURCE_LABEL[d.source]}`],
              ["保存した人", users.get(d.registeredBy) ?? (d.registeredBy === "system" ? "システム (自動)" : d.registeredBy)],
              ["店舗", d.storeId ? (storeName.get(d.storeId) ?? d.storeId) : "本部・管理者だけ"],
              ["メモ", d.note ?? "—"],
            ]}
          />
        </div>
      </Card>
      <Card>
        <CardHeader title="ファイル (元のまま)" description="写真・PDF はこの画面で開けます。ファイルは消せません" />
        <ul className="divide-y divide-line">
          {d.files.map((f, i) => (
            <li key={f.key} className="p-3 text-sm">
              <a href={`/api/evidence/${d.id}/${i}`} target="_blank" rel="noopener noreferrer" className="underline">{f.name}</a>
              <span className="ml-2 text-xs text-ink-2">{(f.size / 1024).toFixed(0)} KB · SHA-256 {f.sha256.slice(0, 16)}…</span>
              {/^image\/(jpeg|png|webp|gif)$/.test(f.type) && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={`/api/evidence/${d.id}/${i}`} alt={f.name} className="mt-2 max-h-96 rounded border border-line" />
              )}
            </li>
          ))}
        </ul>
      </Card>
      <Card>
        <CardHeader title="ひも付け" />
        <ul className="divide-y divide-line">
          {d.refs.length === 0 && <li className="p-3 text-sm text-ink-2">ありません</li>}
          {d.refs.map((r, i) => {
            const l = evidenceRefLink(db, r);
            return <li key={i} className="p-3 text-sm">{l.href ? <Link href={l.href} className="underline">{l.label}</Link> : l.label}</li>;
          })}
        </ul>
      </Card>
      <Card>
        <CardHeader title="訂正・削除の履歴" />
        <ul className="divide-y divide-line">
          {d.history.map((h, i) => (
            <li key={i} className="p-3 text-sm">
              <span className="font-medium">{ACTION_LABEL[h.action]}</span> · {fmtDateTime(h.at)} · {users.get(h.by) ?? (h.by === "system" ? "システム (自動)" : h.by)}
              {h.reason && <span> · 理由: {h.reason}</span>}
              {h.changes?.map((c, j) => (
                <div key={j} className="text-xs text-ink-2">{FIELD_LABEL[c.field] ?? c.field}: {show(c.field, c.before)} → {show(c.field, c.after)}</div>
              ))}
            </li>
          ))}
        </ul>
      </Card>
      {edit && !d.deleted && (
        <Card>
          <CardHeader title="訂正する" description="訂正の前の値と理由は履歴に残ります" />
          <form action={correctEvidence.bind(null, d.id)} className="grid grid-cols-1 gap-3 p-4 @3xl:grid-cols-2" data-testid="evidence-correct">
            <input type="hidden" name="returnTo" value={back} />
            <Field label="件名"><Input name="title" defaultValue={d.title} /></Field>
            <Field label="種類">
              <Select name="kind" defaultValue={d.kind}>
                {(Object.keys(EVIDENCE_KIND_LABEL) as EvidenceKind[]).map((k) => <option key={k} value={k}>{EVIDENCE_KIND_LABEL[k]}</option>)}
              </Select>
            </Field>
            <Field label="取引の年月日"><Input type="date" name="date" defaultValue={d.date ?? ""} /></Field>
            <Field label="取引の金額"><Input name="amount" inputMode="numeric" defaultValue={d.amount !== undefined ? String(d.amount) : ""} /></Field>
            <Field label="取引先"><Input name="counterparty" defaultValue={d.counterparty ?? ""} /></Field>
            <Field label="店舗">
              <Select name="storeId" defaultValue={d.storeId ?? ""}>
                <option value="">本部・管理者だけ</option>
                {db.stores.map((s) => <option key={s.id} value={s.id}>{storeName.get(s.id)}</option>)}
              </Select>
            </Field>
            <Field label="メモ"><Textarea name="note" rows={2} defaultValue={d.note ?? ""} /></Field>
            <Field label="訂正の理由" required><Input name="reason" /></Field>
            <div><Button type="submit">訂正する</Button></div>
          </form>
        </Card>
      )}
      {edit && (
        <Card>
          <CardHeader title={d.deleted ? "元に戻す" : "削除の扱いにする"} description={d.deleted ? undefined : "ファイルと記録は残り、一覧には「削除の扱いにしたものも」を選んだときだけ出ます"} />
          <form action={(d.deleted ? restoreEvidenceDoc : removeEvidence).bind(null, d.id)} className="flex flex-wrap items-end gap-3 p-4">
            <input type="hidden" name="returnTo" value={back} />
            <Field label="理由" required={!d.deleted}><Input name="reason" /></Field>
            <Button type="submit" variant={d.deleted ? "secondary" : "danger"}>{d.deleted ? "元に戻す" : "削除の扱いにする"}</Button>
          </form>
        </Card>
      )}
    </div>
  );
}
