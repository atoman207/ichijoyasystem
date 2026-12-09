import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canLinkSupplierLine, canUseSupplierTalk, canViewSuppliers } from "@/lib/auth/permissions";
import { PURCHASE_ORDER_STATUS } from "@/lib/constants";
import { isLineTarget } from "@/lib/notify/channels";
import { lineGroupName, lineGroups } from "@/lib/line-groups";
import { activeLinkCode, LINK_CODE_DAYS, supplierTalkRows, type TalkRow } from "@/lib/supplier-talk";
import { issueSupplierLinkCode, revokeSupplierLinkCode, sendSupplierTalk, unlinkSupplierLine } from "@/lib/actions/supplier-talk";
import { Badge, Button, Card, CardHeader, EmptyState, Flash, LinkButton, Note, PageHeader, StatusBadge, StoreTag } from "@/components/ui";

export const metadata: Metadata = { title: "発注のトーク" };
export const dynamic = "force-dynamic";

const when = (iso: string) => new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric" });
const CHANNEL: Record<string, string> = { line: "LINE", email: "メール", fax: "FAX", chatwork: "Chatwork", phone: "記録", visit: "訪問", other: "その他" };

/**
 * 仕入先・協力業者とのトーク (お客様のご要望 2026-12-09「■1」): 発注 (どの店舗の誰が・何を・どの方法で) と、仕入先様とのやりとり。
 * 全社員が見て、LINE・メールでメッセージを送れる。LINE の連携番号は店長・本部・管理者が発行する
 */
export default async function SupplierTalkPage({ params, searchParams }: { params: Promise<{ supplierId: string }>; searchParams: Promise<{ msg?: string; err?: string; all?: string }> }) {
  const { supplierId } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  if (!canUseSupplierTalk(user)) redirect("/");
  const db = getDb();
  const s = db.suppliers.find((x) => x.id === supplierId);
  if (!s) notFound();
  const groups = lineGroups(db).filter((g) => g.status === "joined" && g.supplierId === s.id && isLineTarget(g.id));
  const lineLinked = isLineTarget(s.lineId);
  const code = activeLinkCode(db, s.id);
  const rows = supplierTalkRows(db, s.id);
  const shown = sp.all === "1" ? [...rows].reverse() : [...rows].reverse().slice(0, 80);
  const pos = db.purchaseOrders.filter((p) => p.supplierId === s.id && p.status !== "draft").sort((a, b) => (b.sentAt ?? b.createdAt).localeCompare(a.sentAt ?? a.createdAt));
  const users = new Map(db.users.map((u) => [u.id, u]));
  const storeOf = (id?: string) => db.stores.find((x) => x.id === id);
  const targets = [
    ...(lineLinked ? [{ value: "line", label: `LINE (1 対 1)${s.contactName ? ` ${s.contactName} 様` : ""}` }] : []),
    ...groups.map((g) => ({ value: `group:${g.id}`, label: `LINE グループ「${lineGroupName(g)}」` })),
    ...(s.email ? [{ value: "email", label: `メール (${s.email})` }] : []),
    { value: "memo", label: "送らずに記録だけ残す (電話で話した内容など)" },
  ];

  return (
    <div className="max-w-6xl">
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader
        title={`${s.name} とのトーク`}
        badge={<Badge tone="warn" dot={false}>仕入先・協力業者</Badge>}
        description="この仕入先への発注と、仕入先様とのやりとりです。全社員が見られます。仕入先様からの返信は、発注した社員にだけ通知します (発注番号が書かれていればその発注書、なければ最近 30 日に送った発注書の発注者)"
        back={{ href: "/purchase-orders/talk", label: "発注のトーク" }}
        actions={
          <>
            <LinkButton href={`/purchase-orders/new?supplierId=${s.id}`}>+ 発注書を作成</LinkButton>
            {canViewSuppliers(user) && <LinkButton href={`/suppliers/${s.id}`} variant="secondary">仕入先の情報</LinkButton>}
          </>
        }
      />
      <div className="grid grid-cols-1 gap-4 @4xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-4">
          <Card id="send">
            <CardHeader title="仕入先様にメッセージを送る" description="送ったメッセージは、このトークに残り全社員が見られます。発注書そのものは発注書の画面から送ります" />
            <form action={sendSupplierTalk.bind(null, s.id)} className="space-y-3">
              <div className="grid grid-cols-1 gap-3 @xl:grid-cols-2">
                <label className="block">
                  <span className="label">送り先</span>
                  <select name="to" className="field" defaultValue={targets[0].value}>
                    {targets.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                  </select>
                </label>
                <label className="block">
                  <span className="label">どの発注について (任意)</span>
                  <select name="po" className="field" defaultValue="">
                    <option value="">指定しない</option>
                    {pos.slice(0, 30).map((p) => <option key={p.id} value={p.id}>{p.number} ({storeOf(p.storeId)?.name ?? ""} · {day(p.sentAt ?? p.createdAt)})</option>)}
                  </select>
                </label>
              </div>
              <textarea name="body" rows={3} className="field" required placeholder="例: 納期を 12/15 に早めていただくことはできますでしょうか" />
              <Button type="submit" variant="secondary">送る</Button>
            </form>
          </Card>

          <Card>
            <CardHeader title="やりとり" description={`新しい順${rows.length > shown.length ? ` · 新しい ${shown.length} 件 / 全 ${rows.length} 件` : ""}`} />
            {shown.length === 0 ? (
              <EmptyState title="まだやりとりはありません" description="発注書を送る、または仕入先様からメッセージが届くと、ここに並びます。" />
            ) : (
              <ul className="space-y-2">
                {shown.map((r) => <TalkItem key={r.id} r={r} userName={(id) => users.get(id ?? "")?.name} storeName={(id) => storeOf(id)?.name} />)}
              </ul>
            )}
            {rows.length > shown.length && <div className="mt-2 text-right"><Link href={`/purchase-orders/talk/${s.id}?all=1`} className="text-xs text-accent hover:underline">すべて表示する</Link></div>}
          </Card>
        </div>

        <div className="min-w-0 space-y-4">
          <Card id="line-link">
            <CardHeader title="LINE の連携" description="仕入先様と会社の LINE 公式アカウントの 1 対 1 のトークを、この仕入先にひも付けます" />
            {lineLinked ? (
              <p className="text-sm text-ink"><Badge tone="good" dot={false}>連携済み</Badge> <span className="ml-1 text-xs text-ink-2">{s.contactName ? `${s.contactName} 様の LINE` : "LINE"} が登録されています。発注書の画面の「LINE で送信する」から送れます</span></p>
            ) : (
              <p className="text-xs text-ink-2">まだ LINE は登録されていません。</p>
            )}
            {groups.length > 0 && <p className="mt-2 text-xs text-ink-2">ひも付けた LINE グループ: {groups.map((g) => lineGroupName(g)).join("・")}</p>}
            {canLinkSupplierLine(user) ? (
              <div className="mt-3 space-y-3 border-t border-line pt-3">
                {code ? (
                  <>
                    <div className="rounded-lg bg-accent-soft p-3 text-center">
                      <div className="text-[11px] text-accent-ink">連携番号 ({day(code.expires)} まで・1 回だけ)</div>
                      <div className="text-2xl font-bold tracking-widest text-accent-ink tnum" data-testid="link-code">{code.code}</div>
                    </div>
                    <Note tone="accent">
                      仕入先様へのお願いの文 (コピーして送れます):
                      <br />
                      「株式会社一畳屋の LINE 公式アカウントを友だち追加していただき、トークに次の番号だけを送ってください。{code.code}　今後の発注のご連絡は、このトークでお送りします。」
                    </Note>
                    <form action={revokeSupplierLinkCode.bind(null, s.id)}><Button type="submit" size="sm" variant="ghost">番号を取り消す</Button></form>
                  </>
                ) : (
                  <form action={issueSupplierLinkCode.bind(null, s.id)} className="space-y-2">
                    <p className="text-xs text-ink-2">連携番号を発行し、仕入先様に公式アカウントへ番号だけを送っていただくと、その LINE がこの仕入先に登録されます (別の方と取り違えないため。番号は {LINK_CODE_DAYS} 日間・1 回だけ使えます)。{lineLinked ? "担当の方が変わったときも、新しい番号で登録し直せます。" : ""}</p>
                    <Button type="submit" size="sm" variant="secondary">連携番号を発行する</Button>
                  </form>
                )}
                {lineLinked && (
                  <form action={unlinkSupplierLine.bind(null, s.id)} className="space-y-1">
                    <label className="flex items-start gap-2 text-xs text-ink-2"><input type="checkbox" name="confirm" className="mt-0.5" /> <span>この仕入先の LINE の登録を外す</span></label>
                    <Button type="submit" size="sm" variant="ghost">外す</Button>
                  </form>
                )}
              </div>
            ) : (
              !lineLinked && <p className="mt-2 text-[11px] text-ink-3">連携番号は店長・本部・管理者が発行します。</p>
            )}
          </Card>

          <Card>
            <CardHeader title="この仕入先への発注" description="どの店舗の誰が発注したか" />
            {pos.length === 0 ? (
              <p className="text-xs text-ink-2">まだ発注はありません。</p>
            ) : (
              <ul className="space-y-2 text-xs">
                {pos.slice(0, 20).map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center gap-1.5">
                    <Link href={`/purchase-orders/${p.id}`} className="font-medium text-accent hover:underline tnum">{p.number}</Link>
                    <StatusBadge value={p.status} map={PURCHASE_ORDER_STATUS} />
                    <StoreTag store={storeOf(p.storeId)} short />
                    <span className="text-ink-2">{users.get(p.createdBy)?.name ?? "-"} · {day(p.sentAt ?? p.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}

function TalkItem({ r, userName, storeName }: { r: TalkRow; userName: (id?: string) => string | undefined; storeName: (id?: string) => string | undefined }) {
  const inbound = r.kind === "in";
  const kindLabel = inbound ? "仕入先様から" : r.kind === "po" ? "発注書を送信" : "こちらから";
  const image = r.file?.key && /^image\//.test(r.file.contentType ?? "");
  return (
    <li className={`rounded-xl border p-3 ${inbound ? "border-warn/30 bg-warn-soft/40" : "border-line bg-panel"}`} data-testid="talk-row" data-kind={r.kind}>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className={`rounded-md px-1.5 py-0.5 font-semibold ${inbound ? "bg-warn-soft text-warn-ink" : r.kind === "po" ? "bg-accent-soft text-accent-ink" : "bg-subtle text-ink-2"}`}>{kindLabel}</span>
        <span className="text-ink-2">{CHANNEL[r.channel] ?? r.channel}</span>
        {inbound ? r.who && <span className="text-ink-2">{r.who}</span> : r.userId && <span className="text-ink-2">{userName(r.userId) ?? "-"}{r.po ? ` (${storeName(r.po.storeId) ?? ""})` : ""}</span>}
        {r.po && <Link href={`/purchase-orders/${r.po.id}`} className="font-medium text-accent hover:underline tnum">{r.po.number}</Link>}
        {r.failed && <Badge tone="critical" dot={false}>送れませんでした: {r.failed}</Badge>}
        <span className="ml-auto text-ink-3 tnum">{when(r.at)}</span>
      </div>
      {r.subject && !/^(LINE|メール): /.test(r.subject) && <div className="mt-1 text-sm font-medium text-ink">{r.subject}</div>}
      {r.body && <p className="mt-1 text-[13px] leading-relaxed whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">{r.body}</p>}
      {r.file && (
        <div className="mt-2">
          {r.file.key ? (
            image ? (
              <a href={`/api/supplier-talk/${r.id}`} target="_blank" rel="noopener noreferrer">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={`/api/supplier-talk/${r.id}`} alt={r.file.fileName} className="max-h-56 rounded-lg border border-line" loading="lazy" /></a>
            ) : (
              <a href={`/api/supplier-talk/${r.id}`} target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-accent hover:underline">{r.file.fileName} を開く</a>
            )
          ) : (
            <span className="text-[11px] text-ink-3">{r.file.fileName}: 保存できませんでした ({r.file.error ?? "-"})。LINE のアプリで確認してください</span>
          )}
        </div>
      )}
    </li>
  );
}
