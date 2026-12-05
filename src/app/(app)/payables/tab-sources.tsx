import Link from "@/components/ui/Link";
import type { Database } from "@/lib/db/types";
import { BILL_VIA_LABEL, PURCHASE_PAY_METHOD_LABEL } from "@/lib/constants";
import { BILL_SOURCE_ISSUE, billSourceRows } from "@/lib/payables/bill-sources";
import { financeMailOn, inboundSettings } from "@/lib/inbound/feed";
import { Badge, Card, CardHeader, EmptyRow, Note, Table, Td, Th, Tr } from "@/components/ui";

/**
 * 請求書・領収書の受け取り方 (お客様のご連絡 2026-12-05「メール・WEB 経由で請求書を受け取っている取引先」・src/lib/payables/bill-sources.ts)。
 * 設定は仕入先の画面 (受け取り方・送ってくるアドレス・取得するページ)。この画面は一覧と足りない設定
 */
export function SourcesTab({ db }: { db: Database }) {
  const { rows, unset } = billSourceRows(db.suppliers);
  const mailOn = financeMailOn(inboundSettings(db));
  const issues = rows.filter((r) => r.issues.length).length;
  return (
    <div className="space-y-4" data-testid="bill-sources">
      <Card>
        <CardHeader title="請求書の受け取り方と、システムでの扱い" />
        <ul className="list-disc space-y-1 pl-5 text-sm text-ink-2">
          <li><b>メール (PDF の添付)</b>: info@ichijoya.co.jp に届いた請求書のメールは、システムが自動で取り込み、元のまま保存して <Link href="/payables/inbox" className="text-accent hover:underline">請求書の受信箱</Link> に入れます (AI で読み取り)。下の「送ってくるアドレス」を登録しておくと、仕入先が自動で決まります。ほかのアドレスに届いている請求書は、info@ へ転送されるように設定してください。</li>
          <li><b>Bill One・ZAC・Web 帳票</b>: 発行のお知らせのメールが届くと「取得が必要な請求書」(受信箱) に、リンクつきで出します。毎月の <Link href="/payables?tab=arrival" className="text-accent hover:underline">請求書の到着チェック</Link> にも「取得するページを開く」を出します。ダウンロードした PDF を受信箱に入れると、ほかの請求書と同じように読み取ります。</li>
          <li>システムが各サイトに自動でログインして請求書をダウンロードすることはしません。ログイン ID・パスワードをシステムに預けることになり、二段階認証や各サービスの利用規約の点からも安全に運用できないためです。</li>
          <li>郵送・FAX・手渡しの請求書は、複合機で読み取った PDF・写真を受信箱に入れてください (FAX は届いたものが自動で入ります)。</li>
        </ul>
        <p className="mt-2 text-xs text-ink-3">経理のメールの取り込み: {mailOn ? <Badge tone="good">オン</Badge> : <Badge tone="warn">オフ</Badge>} (設定 → 外部連携・AI)</p>
      </Card>
      {issues > 0 && <Note tone="warn">設定の足りない仕入先が {issues} 社あります。仕入先の画面の「請求書」の欄で入れてください。</Note>}
      <Table minWidth="min-w-[900px]">
        <thead><tr><Th>仕入先</Th><Th>受け取り方</Th><Th>送ってくるアドレス</Th><Th>取得するページ</Th><Th>いつもの支払方法</Th><Th>確かめること</Th></tr></thead>
        <tbody>
          {rows.length === 0 && <EmptyRow colSpan={6}>受け取り方を登録した仕入先はまだありません。仕入先の画面の「受け取り方」で設定してください</EmptyRow>}
          {rows.map((r) => (
            <Tr key={r.supplier.id}>
              <Td><Link href={`/suppliers/${r.supplier.id}`} className="font-medium hover:text-accent">{r.supplier.name}</Link>{r.supplier.payProfile?.code && <div className="text-[11px] text-ink-3">取引先コード {r.supplier.payProfile.code}</div>}</Td>
              <Td className="text-xs">{r.via ? BILL_VIA_LABEL[r.via] : "-"}{r.supplier.payProfile?.viaNote && <div className="text-[11px] text-ink-3">{r.supplier.payProfile.viaNote}</div>}</Td>
              <Td className="text-xs break-all">{r.senders.length ? r.senders.map((x) => <div key={x}>{x}</div>) : "-"}</Td>
              <Td className="text-xs break-all">{r.url ? <a href={r.url} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">{r.url} ↗</a> : "-"}</Td>
              <Td className="text-xs">{r.supplier.payMethod ? PURCHASE_PAY_METHOD_LABEL[r.supplier.payMethod] : "-"}</Td>
              <Td className="text-xs">{r.issues.length ? r.issues.map((i) => <div key={i}><Badge tone="warn">要設定</Badge> {BILL_SOURCE_ISSUE[i]}</div>) : <Badge tone="good">設定済み</Badge>}</Td>
            </Tr>
          ))}
        </tbody>
      </Table>
      {unset.length > 0 && (
        <Card>
          <CardHeader title={`受け取り方が未設定の仕入先 (${unset.length} 社)`} description="郵送・FAX などの仕入先も、仕入先の画面の「受け取り方」を選ぶと上の一覧に並びます" />
          <p className="text-sm">{unset.slice(0, 80).map((s) => <Link key={s.id} href={`/suppliers/${s.id}`} className="mr-3 text-accent hover:underline">{s.name}</Link>)}{unset.length > 80 ? ` ほか ${unset.length - 80} 社` : ""}</p>
        </Card>
      )}
    </div>
  );
}
