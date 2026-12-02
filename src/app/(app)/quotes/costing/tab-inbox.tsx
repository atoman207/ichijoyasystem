import Link from "@/components/ui/Link";
import type { Database, User } from "@/lib/db/types";
import { buildCaseMap, caseHref } from "@/lib/case-group";
import { canUseCosting } from "@/lib/auth/permissions";
import { canSeeInboxItem, INBOX_VIA_LABEL, inboxItems, quoteFilesOf, type InboxItem } from "@/lib/costing/inbox";
import { sheetsOf } from "@/lib/costing/store";
import { quotesOf } from "@/lib/costing/read";
import { aiReadInbox, assignInbox, setInboxIgnored, uploadInboxFiles } from "@/lib/actions/costing-inbox";
import { Badge, Card, CardHeader, LinkTabs, Note, StoreTag, buttonClass } from "@/components/ui";
import { PendingButton } from "@/components/ui/PendingButton";
import { QuoteFileViewer } from "@/components/costing/QuoteFileViewer";
import { InboxFileRoles } from "@/components/costing/InboxFileRoles";

/**
 * 届いた見積書 (メール・LINE・FAX・画面から追加)。案件の候補を選んで「原価・粗利の計算に読み取る」(src/lib/actions/costing-inbox.ts)
 */

const yen = (v: number) => `¥${Math.round(v).toLocaleString("ja-JP")}`;
const field = "w-full rounded-md border border-line bg-white px-2 py-1 text-sm";

export function visibleInbox(db: Database, user: User): InboxItem[] {
  return inboxItems(db).filter((i) => canSeeInboxItem(user, db, i));
}

export function InboxTab({ db, user, status }: { db: Database; user: User; status: string }) {
  const all = visibleInbox(db, user);
  const st = status === "done" || status === "ignored" ? status : "new";
  const list = all.filter((i) => (st === "new" ? i.status === "new" : st === "done" ? i.status === "assigned" : i.status === "ignored"));
  const map = buildCaseMap(db);
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const sheets = sheetsOf(db).filter((s) => canUseCosting(user, s.storeId)).slice(0, 40);
  const caseInfo = (caseId: string) => {
    const m = map.members(caseId);
    if (!m) return undefined;
    const rec = m.orders.at(-1) ?? m.quotes.at(-1) ?? m.inquiries.at(-1);
    const c = rec?.customerId ? customers.get(rec.customerId) : undefined;
    const first = m.inquiries[0] ?? m.quotes[0] ?? m.orders[0];
    return { number: first?.number ?? "", title: m.quotes.at(-1)?.title || m.orders.at(-1)?.title || m.inquiries.at(-1)?.summary || "", customer: c?.name ?? "", address: m.orders.at(-1)?.siteAddress || m.quotes.at(-1)?.siteAddress || c?.address || "", store: db.stores.find((s) => s.id === rec?.storeId) };
  };
  const counts = { new: all.filter((i) => i.status === "new").length, done: all.filter((i) => i.status === "assigned").length, ignored: all.filter((i) => i.status === "ignored").length };
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title="届いた協力業者様の見積書"
          description="会社のメールの添付ファイル (件名・本文・ファイル名に「見積」「内訳」があるもの・協力業者様のアドレスからの PDF)、LINE (協力業者様の 1 対 1・業者のグループのファイル・名前に「見積」のある PDF)、FAX (AI が見積書と判定したもの) がここに集まります。差出人・お客様のお名前・現場の住所・案件番号から案件の候補を出します。案件を選んで「読み取る」と、その案件の原価・粗利の計算に AI で読み取ります。見積書と一緒に届いたカタログ・図面・写真は、ファイルの扱いを「商品資料・図面・写真」にすると案件の資料に登録します"
        />
        <form action={uploadInboxFiles} className="grid grid-cols-1 gap-2 rounded-lg border border-dashed border-line p-3 @3xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]" data-testid="inbox-upload">
          <input type="file" name="files" multiple accept=".pdf,image/*" className="block w-full text-sm" required />
          <input name="from" placeholder="業者名 (分かれば)" className={field} maxLength={80} />
          <input name="memo" placeholder="メモ (現場名など)" className={field} maxLength={200} />
          <PendingButton type="submit" className={buttonClass("secondary", "sm")}>見積書を追加</PendingButton>
        </form>
        <p className="mt-1 text-xs text-ink-3">メール・LINE 以外で届いた見積書 (個人のメール・紙をスキャンしたものなど) もここに追加できます。1 ファイル 15 MB まで。メールの取り込みは 設定 → 外部連携・AI の「メールの受信」がオンのときに動きます。</p>
      </Card>
      <LinkTabs
        items={[
          { href: "/quotes/costing?tab=inbox", label: `未対応 (${counts.new})` },
          { href: "/quotes/costing?tab=inbox&status=done", label: `読み取り済み (${counts.done})` },
          { href: "/quotes/costing?tab=inbox&status=ignored", label: `対象外 (${counts.ignored})` },
        ]}
        current={st === "new" ? "/quotes/costing?tab=inbox" : `/quotes/costing?tab=inbox&status=${st}`}
      />
      {list.length === 0 && <Note>{st === "new" ? "未対応の見積書はありません。" : "ありません。"}</Note>}
      {list.map((it) => {
        const read = it.read && !it.read.error ? it.read.data : undefined;
        const reads = read ? quotesOf(read) : [];
        return (
          <Card key={it.id} id={it.id}>
            <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="inbox-item">
              <Badge tone={it.via === "mail" ? "accent" : it.via === "line" ? "good" : it.via === "fax" ? "warn" : "neutral"}>{INBOX_VIA_LABEL[it.via]}</Badge>
              <span className="font-semibold text-ink">{it.from}</span>
              {it.fromDetail && <span className="text-xs text-ink-3">{it.fromDetail}</span>}
              <span className="text-xs text-ink-3">{it.receivedAt.slice(0, 16).replace("T", " ")}</span>
              <StoreTag store={db.stores.find((s) => s.id === it.storeId)} short />
              {it.status === "assigned" && it.costingId && (
                <Link href={`/quotes/costing/${it.costingId}`} className="text-xs text-accent hover:underline">
                  読み取った計算を開く ({users.get(it.doneBy ?? "") ?? ""})
                </Link>
              )}
              {it.status === "ignored" && <span className="text-xs text-ink-3">対象外 ({users.get(it.doneBy ?? "") ?? ""}{it.note ? `: ${it.note}` : ""})</span>}
            </div>
            {it.subject && <p className="mt-1 text-sm text-ink">{it.subject}</p>}
            {it.body && <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-xs text-ink-2">{it.body}</p>}
            <div className="mt-2 grid grid-cols-1 gap-3 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <details className="rounded-lg border border-line">
                <summary className="cursor-pointer px-2 py-1 text-sm text-accent">届いたファイルを見る ({it.files.length} ファイル: {it.files.map((f) => f.name).join("・")})</summary>
                <div className="p-2">
                  <QuoteFileViewer files={it.files.map((f, i) => {
                    const base = `/api/costing/inbox/${it.id}/file?n=${i}`;
                    const pdf = f.contentType === "application/pdf";
                    return { name: f.name, url: base, pdf, info: pdf ? `${base}&info=1` : undefined };
                  })} maxHeight="60vh" />
                </div>
              </details>
              <div className="space-y-2 text-sm">
                {reads.map((q, qi) => {
                  const total = q.subtotalExTax ?? (q.totalInclTax !== undefined && q.totalInclTax !== null && q.tax !== undefined && q.tax !== null ? q.totalInclTax - q.tax : q.writtenTotal ?? undefined);
                  return (
                    <p key={qi} className="text-xs text-ink-2" data-testid="inbox-read">
                      AI の読み取り{reads.length > 1 ? ` (${qi + 1}/${reads.length} 通目)` : ""}: {q.vendor || "業者不明"}{q.title ? ` · ${q.title}` : ""}{q.clientName ? ` · お客様 ${q.clientName}` : ""}{q.siteAddress ? ` · 工事場所 ${q.siteAddress}` : ""}{total !== undefined && total !== null ? ` · 税抜 ${yen(total)}` : ""} · {q.lines?.length ?? 0} 行
                    </p>
                  );
                })}
                {it.read?.error && <p className="text-xs text-warn">AI で読み取れませんでした: {it.read.error}</p>}
                {it.status !== "assigned" && (
                  <>
                    <InboxFileRoles key={it.files.map((f) => f.role ?? "q").join("")} id={it.id} files={it.files.map((f) => ({ name: f.name, doc: f.role === "doc" }))} />
                    <div className="text-xs font-semibold text-ink-2">案件の候補</div>
                    {it.candidates.length === 0 && <p className="text-xs text-ink-3">候補が見つかりません。{!it.read ? "「AI で読み取って案件を探す」でお客様のお名前・工事場所を読むか、" : ""}下の欄に案件の番号を入れてください。</p>}
                    <ul className="space-y-1">
                      {it.candidates.map((c) => {
                        const ci = caseInfo(c.caseId);
                        if (!ci) return null;
                        return (
                          <li key={c.caseId} className="flex flex-wrap items-center gap-2 rounded-md border border-line px-2 py-1" data-testid="inbox-candidate">
                            <Badge tone={c.score >= 80 ? "good" : "neutral"}>{c.score >= 80 ? "有力" : "候補"}</Badge>
                            <Link href={caseHref(c.caseId)} className="text-accent hover:underline">{ci.number}</Link>
                            <span>{ci.customer} 様</span>
                            <span className="text-xs text-ink-2">{ci.title}</span>
                            <StoreTag store={ci.store} short />
                            <span className="w-full text-xs text-ink-3">{ci.address} · {c.reasons.join("・")}</span>
                            <form action={assignInbox.bind(null, it.id)} className="ml-auto">
                              <input type="hidden" name="caseId" value={c.caseId} />
                              <PendingButton type="submit" className={buttonClass("primary", "sm")}>{quoteFilesOf(it).length ? "この案件の原価計算に読み取る" : "この案件の資料に登録する"}</PendingButton>
                            </form>
                          </li>
                        );
                      })}
                    </ul>
                    <form action={assignInbox.bind(null, it.id)} className="flex flex-wrap items-center gap-2">
                      <input name="caseId" placeholder="案件の番号 (受注・見積・問い合わせ)" className={`${field} max-w-[16rem]`} />
                      <PendingButton type="submit" className={buttonClass("secondary", "sm")}>{quoteFilesOf(it).length ? "この案件に読み取る" : "この案件の資料に登録する"}</PendingButton>
                    </form>
                    {sheets.length > 0 && (
                      <form action={assignInbox.bind(null, it.id)} className="flex flex-wrap items-center gap-2">
                        <select name="costingId" className={`${field} max-w-[20rem]`} defaultValue="">
                          <option value="" disabled>作成済みの原価・粗利の計算に足す</option>
                          {sheets.map((s) => (
                            <option key={s.id} value={s.id}>
                              {customers.get(s.customerId)?.name ?? ""} 様 · {s.title}
                            </option>
                          ))}
                        </select>
                        <PendingButton type="submit" className={buttonClass("ghost", "sm")}>この計算に読み取る</PendingButton>
                      </form>
                    )}
                    <div className="flex flex-wrap gap-2 pt-1">
                      {!it.read && quoteFilesOf(it).length > 0 && (
                        <form action={aiReadInbox.bind(null, it.id)}>
                          <PendingButton type="submit" className={buttonClass("ghost", "sm")}>AI で読み取って案件を探す</PendingButton>
                        </form>
                      )}
                      <form action={setInboxIgnored.bind(null, it.id)} className="flex items-center gap-1">
                        <input type="hidden" name="ignore" value={it.status === "ignored" ? "0" : "1"} />
                        {it.status !== "ignored" && <input name="note" placeholder="理由 (任意)" className={`${field} max-w-[10rem]`} maxLength={200} />}
                        <PendingButton type="submit" className="text-xs text-ink-2 hover:underline">{it.status === "ignored" ? "未対応に戻す" : "対象外にする"}</PendingButton>
                      </form>
                    </div>
                  </>
                )}
                {it.status === "assigned" && it.candidates[0] && <p className="text-xs text-ink-3">案件: <Link href={caseHref(it.candidates[0].caseId)} className="text-accent hover:underline">{caseInfo(it.candidates[0].caseId)?.number}</Link></p>}
              </div>
            </div>
          </Card>
        );
      })}
    </div>
  );
}
