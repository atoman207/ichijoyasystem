import { noticeAmountText, readNoticeAmount } from "@/lib/bills/notice-amount";
import Link from "@/components/ui/Link";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import type { CapturedDocument, Database, User } from "@/lib/db/types";
import { canEditSuppliers, canRegisterPurchase, canSeeAllStores, canUseBillInbox } from "@/lib/auth/permissions";
import { aiEnabled } from "@/lib/ai/provider";
import { userName } from "@/lib/db/queries";
import { fmtDate, fmtDateTime, yen } from "@/lib/format";
import { isActiveSupplier } from "@/lib/suppliers";
import { BILL_INBOX_VIA_LABEL, BILL_SPLIT_LABEL, BILL_STATE, NOTICE_STATUS, SUPPLIER_BY_LABEL, billDocs, billDuplicates, billFields, billMeta, billNotices, billState, canSeeBillDoc, canSeeNotice, matchSupplier, type BillNotice } from "@/lib/bills/inbox";
import { storeOfAddressee } from "@/lib/bills/learn";
import { readingHabits } from "@/lib/bills/reading-habits";
import { HabitNote } from "@/components/bills/HabitNote";
import { noticeLinkChecks, noticeSenderTrust } from "@/lib/bills/mail-kind";
import { rangesLabel } from "@/lib/bills/split";
import { discardBill, readBillNow, readWaitingBills, reopenNotice, resplitBillPages, restoreBill, setBillStore, setBillSupplier, setNoticeSupplier, skipNotice } from "@/lib/actions/bill-inbox";
import { Badge, Button, Card, CardHeader, EmptyRow, Field, Input, LinkButton, LinkTabs, Note, PageHeader, Select, Table, Td, Th, Tr } from "@/components/ui";
import { NoEnterSubmit } from "@/components/ui/NoEnterSubmit";
import { BillUploader } from "@/components/bills/BillUploader";
import { billQueueLength } from "@/lib/bills/intake";
import { QuoteFileViewer } from "@/components/costing/QuoteFileViewer";
import { allocationOfDoc, billAutoSettings, checkBillAuto, type AutoCheck } from "@/lib/bills/auto";
import { AutoBadge, BillAutoCard, BillLinesCard } from "@/components/bills/BillAutoParts";
import { canApprove } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";

export const maxDuration = 60;

/**
 * 仕入先の請求書の受信箱 (経理の第 3 段階。src/lib/bills/): メール・FAX・画面から届いた請求書を AI で読み取り、確かめて仕入請求書に登録する。
 * Web で受け取る請求書 (ZAC・Bill One・Web 帳票) のお知らせは「取得が必要」に並べる。店長は自店舗の請求書だけ
 */
export default async function BillInboxPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  if (!canUseBillInbox(user)) redirect("/?err=" + encodeURIComponent("請求書の受信箱は店長・本部スタッフ・管理者が使えます。"));
  const db = getDb();
  const ai = aiEnabled();
  const all = canSeeAllStores(user);
  const docs = billDocs(db).filter((d) => canSeeBillDoc(user, d));
  const notices = billNotices(db).filter((n) => canSeeNotice(user, n));
  const pending = docs.filter((d) => ["waiting", "review"].includes(billState(d)));
  const openNotices = notices.filter((n) => n.status === "open");
  const tab = ["pending", "notices", "registered", "discarded"].includes(sp.tab ?? "") ? sp.tab! : "pending";
  const list = tab === "registered" ? docs.filter((d) => billState(d) === "registered") : tab === "discarded" ? docs.filter((d) => billState(d) === "discarded") : pending;
  const selected = sp.doc ? docs.find((d) => d.id === sp.doc) : tab === "pending" ? pending.find((d) => billState(d) === "review") ?? pending[0] : undefined;
  const waiting = pending.filter((d) => d.status === "uploaded").length;
  const returnTo = `/payables/inbox?tab=${tab}${selected ? `&doc=${selected.id}` : ""}`;
  const stores = db.stores.map((s) => ({ id: s.id, name: s.name }));
  const suppliers = db.suppliers.filter(isActiveSupplier).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const supplierName = (id?: string) => (id ? db.suppliers.find((s) => s.id === id)?.name ?? "(登録のない仕入先)" : undefined);
  // 自動で登録できるか (問題のない請求書は自動・まとめて登録。確認が必要なものだけ「要確認」。src/lib/bills/auto.ts)
  const today = toDateKey(new Date());
  const checks = new Map<string, AutoCheck>(pending.filter((d) => d.status === "extracted").map((d) => [d.id, checkBillAuto(db, d, today)]));
  const ready = pending.filter((d) => checks.get(d.id)?.ok);
  const autoSettings = billAutoSettings(db);
  const pendingApprovals = db.approvals.filter((a) => a.type === "purchase" && a.status === "pending" && a.requestedBy !== user.id && canApprove(user, a)).length;

  return (
    <div>
      <PageHeader
        title="請求書の受信箱"
        description="仕入先・業者からメール・FAX・画面で届いた請求書を AI で読み取り、仕入先・二重の受け取りを確かめてから仕入請求書に登録します。届いた元のファイルは証憑として保存します"
        back={{ href: "/payables", label: "支払の管理" }}
        actions={
          <>
            <LinkButton href="/payables?tab=arrival" variant="secondary">請求書の到着チェック</LinkButton>
            <LinkButton href="/purchases" variant="ghost">仕入・買掛</LinkButton>
          </>
        }
      />
      {!ai && <div className="mb-4"><Note tone="warn">AI に接続できないため、届いた請求書は読み取りません。請求書を開き、内容を見ながら「仕入請求書として登録」で手入力してください。</Note></div>}
      <div className="mb-4">
        <BillUploader stores={all ? stores : undefined} />
      </div>
      <LinkTabs
        current={`/payables/inbox?tab=${tab}`}
        items={[
          { href: "/payables/inbox?tab=pending", label: "未処理", count: pending.length },
          { href: "/payables/inbox?tab=notices", label: "取得が必要な請求書", count: openNotices.length },
          { href: "/payables/inbox?tab=registered", label: "登録済み" },
          { href: "/payables/inbox?tab=discarded", label: "破棄" },
        ]}
      />
      {tab === "notices" ? (
        <NoticeList db={db} user={user} notices={notices} suppliers={suppliers} supplierName={supplierName} />
      ) : (
        <div className="@container space-y-4">
          {tab === "pending" && ai && billQueueLength() > 0 && (
            <Note>AI が読み取っています (残り {billQueueLength()} 通)。まとめてスキャンした PDF は、請求書ごとに分けてから読み取ります。しばらくしてから画面を読み込み直してください。</Note>
          )}
          {tab === "pending" && (
            <BillAutoCard user={user} settings={autoSettings} ready={ready} needsCheck={pending.filter((d) => d.status !== "uploaded" && !checks.get(d.id)?.ok).length} pendingApprovals={pendingApprovals} returnTo={returnTo} />
          )}
          {tab === "pending" && waiting > 0 && ai && (
            <form action={readWaitingBills} className="flex flex-wrap items-center gap-2">
              <input type="hidden" name="returnTo" value={returnTo} />
              <span className="text-sm text-ink-2">読み取り待ち {waiting} 通</span>
              <Button type="submit" variant="secondary" size="sm">まとめて読み取る</Button>
            </form>
          )}
          <div className="grid grid-cols-1 gap-4 @5xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <Card padded={false}>
              <Table minWidth="min-w-[520px]">
                <thead>
                  <tr><Th>状況</Th><Th>届いた日</Th><Th>仕入先</Th><Th align="right">金額</Th></tr>
                </thead>
                <tbody>
                  {list.length === 0 && <EmptyRow colSpan={4}>{tab === "pending" ? "未処理の請求書はありません" : "ありません"}</EmptyRow>}
                  {list.map((d) => {
                    const m = billMeta(d)!;
                    const f = billFields(d);
                    const dups = tab === "pending" ? billDuplicates(db, d) : [];
                    const st = billState(d);
                    return (
                      <Tr key={d.id} className={selected?.id === d.id ? "bg-accent-soft/60" : undefined}>
                        <Td>
                          <Badge tone={st === "review" && d.status === "failed" ? "critical" : BILL_STATE[st].tone}>{st === "review" && d.status === "failed" ? "読み取れません" : BILL_STATE[st].label}</Badge>
                          {dups.length > 0 && <div className="mt-0.5"><Badge tone="critical" dot={false}>二重の可能性</Badge></div>}
                          {st === "review" && <AutoBadge check={checks.get(d.id)} />}
                          {m.split === "unclear" && st !== "registered" && <div className="mt-0.5"><Badge tone="warn" dot={false}>{d.status === "uploaded" && ai ? "AI で分けます" : "分け方の確認"}</Badge></div>}
                          {(m.rotatedPages ?? 0) > 0 && st !== "registered" && <div className="mt-0.5"><Badge tone="neutral" dot={false}>向きを直しました</Badge></div>}
                        </Td>
                        <Td className="text-xs">
                          <Link href={`/payables/inbox?tab=${tab}&doc=${d.id}`} className="font-medium text-accent hover:underline">{d.fileName}</Link>
                          <div className="text-ink-3">{fmtDateTime(m.receivedAt)} · {BILL_INBOX_VIA_LABEL[m.via]}{m.from ? ` · ${m.from}` : ""}</div>
                        </Td>
                        <Td className="text-xs">{supplierName(m.supplierId) ?? <span className="text-ink-3">{f.supplierName ? `${f.supplierName} (未登録・未確定)` : "未確定"}</span>}<div className="text-ink-3">{db.stores.find((s) => s.id === d.storeId)?.shortName ?? d.storeId}</div></Td>
                        <Td align="right" className="text-xs tnum">{f.amount !== undefined ? yen(f.amount) : "-"}{f.invoiceDate && <div className="text-ink-3">{fmtDate(f.invoiceDate)}</div>}{st === "registered" && d.linkedId && <div><Link href={`/purchases/${d.linkedId}`} className="text-accent hover:underline">仕入請求書</Link></div>}</Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
            </Card>
            {selected ? <BillDetail db={db} user={user} d={selected} returnTo={returnTo} suppliers={suppliers} supplierName={supplierName} ai={ai} check={checks.get(selected.id)} /> : <Card><p className="text-sm text-ink-3">左の一覧から請求書を選んでください。</p></Card>}
          </div>
        </div>
      )}
      <div className="mt-6">
        <Note>
          メールは添付の PDF・写真の名前・件名・本文に「請求書」「ご請求」などがあるものを取り込みます (見積書は届いた見積書へ)。1 つの PDF に何通もの請求書があれば、ページの文字で請求書ごとに分けます。スキャンした PDF (文字のない PDF) は、AI がページごとに請求元・ページ番号・向きを見分けて請求書ごとに分け、横向き・逆さまのページを正しい向きにしてから読み取ります (元のファイルは証憑にそのまま残します。分け方が違えば「ページの分け方を直す」で)。画面からは 1 ファイル 150 MB・300 ページまで (50 通ほど) 追加できます。
          同じメール・FAX・同じファイルは 2 回取り込みません。仕入先は登録番号 → メールアドレス → 前回と同じ差出人 → 会社名の順に照合し、同じ仕入先の同じ請求書番号・同じ金額で請求日の近い請求書があれば「二重の可能性」を出します。
        </Note>
      </div>
    </div>
  );
}

function BillDetail({ db, user, d, returnTo, suppliers, supplierName, ai, check }: { db: Database; user: User; d: CapturedDocument; returnTo: string; suppliers: Database["suppliers"]; supplierName: (id?: string) => string | undefined; ai: boolean; check?: AutoCheck }) {
  const m = billMeta(d)!;
  const f = billFields(d);
  const st = billState(d);
  const att = db.attachments.find((a) => a.id === m.attachmentId) ?? db.attachments.find((a) => (a.parentType === "document" && a.parentId === d.id) || (d.linkedId && a.parentType === "purchase" && a.parentId === d.linkedId));
  const pdf = att?.contentType === "application/pdf";
  const dups = billDuplicates(db, d);
  const match = st !== "registered" ? matchSupplier(db, { registration: f.registration, text: m.text, fromAddress: m.spoofed ? undefined : m.fromAddress, senderKey: m.senderKey, supplierName: f.supplierName }) : undefined;
  // 明細ごとの店舗・科目 (src/lib/bills/allocate.ts。決まらない明細だけを選べばよい)
  const alloc = m.supplierId && st === "review" && d.status === "extracted" ? check?.alloc ?? allocationOfDoc(db, d) : undefined;
  const habits = m.supplierId && st !== "registered" ? readingHabits(db, m.supplierId) : [];
  const warnings = Array.isArray(d.extracted?._warnings) ? (d.extracted!._warnings as string[]) : [];
  const editable = st === "waiting" || st === "review";
  return (
    <Card>
      <CardHeader
        title={d.fileName}
        description={`${BILL_INBOX_VIA_LABEL[m.via]} · ${fmtDateTime(m.receivedAt)}${m.from ? ` · ${m.from}` : ""}${m.fromAddress ? ` <${m.fromAddress}>` : ""}${m.subject ? ` · 件名「${m.subject}」` : ""}`}
        action={<Badge tone={BILL_STATE[st].tone}>{BILL_STATE[st].label}</Badge>}
      />
      <div className="space-y-3 text-sm">
        {(m.parts > 1 || (m.totalPages ?? 1) > 1) && (
          <p className="text-xs text-ink-2">
            元のファイル「{m.origName}」{m.totalPages ? ` (${m.totalPages} ページ)` : ""}{m.parts > 1 ? ` の ${m.part} 通目 / 全 ${m.parts} 通` : ""}{m.pages ? ` · ${m.pages[0] === m.pages[1] ? `${m.pages[0]} ページ` : `${m.pages[0]}〜${m.pages[1]} ページ`}` : ""} · {BILL_SPLIT_LABEL[m.split]}
          </p>
        )}
        {att ? <QuoteFileViewer files={[{ name: att.fileName, url: `/api/attachments/${att.id}`, ...(pdf ? { pages: `/api/attachments/${att.id}/page`, info: `/api/attachments/${att.id}/page?info=1` } : {}), pdf }]} maxHeight="60vh" /> : <p className="text-xs text-ink-3">ファイルが見つかりません。</p>}
        {m.spoofed && st !== "registered" && (
          <div data-testid="bill-spoofed">
            <Note tone="warn">
              <span className="font-medium">差出人のメールアドレスから送られたことを確かめられませんでした (なりすましの可能性があります)。</span>
              差出人のアドレスでは仕入先を決めていません。請求書の内容・振込先が、いつもの仕入先のものかを確かめてから登録してください。心当たりのない請求書は、仕入先に電話などで確かめてください。({m.spoofed})
            </Note>
          </div>
        )}
        {m.discarded && <Note tone="warn">破棄: {m.discarded.reason} ({userName(m.discarded.by)} {fmtDateTime(m.discarded.at)})</Note>}
        {m.readError && st !== "registered" && <Note tone="warn">{m.readError}</Note>}
        {dups.length > 0 && (
          <Note tone="warn">
            二重の可能性: {dups.map((x, i) => <span key={x.type + x.id}>{i > 0 && " / "}<Link href={x.href} className="underline">{x.label}</Link> ({x.kind === "number" ? "同じ請求書番号" : "同じ金額・近い請求日"})</span>)}
          </Note>
        )}
        {d.status === "extracted" || st === "registered" ? (
          <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs @xl:grid-cols-2">
            <div><dt className="inline text-ink-3">請求元 (読み取り): </dt><dd className="inline">{f.supplierName ?? "-"}</dd></div>
            <div><dt className="inline text-ink-3">請求書番号: </dt><dd className="inline">{f.invoiceNo ?? "-"}</dd></div>
            <div><dt className="inline text-ink-3">請求日: </dt><dd className="inline">{f.invoiceDate ? fmtDate(f.invoiceDate) : "-"}</dd></div>
            <div><dt className="inline text-ink-3">支払期限: </dt><dd className="inline">{f.dueDate ? fmtDate(f.dueDate) : "-"}</dd></div>
            <div><dt className="inline text-ink-3">請求金額 (税込): </dt><dd className="inline tnum font-medium">{f.amount !== undefined ? yen(f.amount) : "-"}</dd></div>
            <div><dt className="inline text-ink-3">うち消費税: </dt><dd className="inline tnum">{f.taxAmount !== undefined ? yen(f.taxAmount) : "-"}</dd></div>
            {f.carry && (
              <div className="@xl:col-span-2" data-testid="inbox-carry"><dt className="inline text-ink-3">うち前回の繰越: </dt><dd className="inline tnum">{yen(f.carry.carryover)} / 当月分 {yen(f.carry.current)} (仕入請求書は当月分で登録し、繰越は支払の記録と照らし合わせます)</dd></div>
            )}
            {f.addressee && <div><dt className="inline text-ink-3">宛名: </dt><dd className="inline">{f.addressee}{(() => { const st2 = storeOfAddressee(db.stores, f.addressee); return st2 ? ` (${db.stores.find((x) => x.id === st2)?.shortName ?? st2})` : ""; })()}</dd></div>}
            <div><dt className="inline text-ink-3">登録番号: </dt><dd className="inline">{f.registration ?? "-"}</dd></div>
            <div><dt className="inline text-ink-3">明細: </dt><dd className="inline">{f.items.length} 行{f.items.length ? ` (${f.items.slice(0, 3).map((i) => i.name).join("・")}${f.items.length > 3 ? " ほか" : ""})` : ""}</dd></div>
          </dl>
        ) : (
          st === "waiting" && <p className="text-xs text-ink-2">{ai ? "読み取り待ちです (届いた順に読み取ります)。" : "読み取っていません。"}</p>
        )}
        {warnings.length > 0 && st !== "registered" && <ul className="list-disc pl-5 text-xs text-ink-2">{warnings.slice(0, 6).map((w, i) => <li key={i}>{w}</li>)}</ul>}
        <div className="rounded-md bg-subtle p-2 text-xs">
          <p>
            仕入先: <span className="font-medium">{supplierName(m.supplierId) ?? "未確定"}</span>
            {m.supplierBy && m.supplierId && <span className="text-ink-3"> ({SUPPLIER_BY_LABEL[m.supplierBy]}で照合)</span>}
            {" "}· 店舗: {db.stores.find((s) => s.id === d.storeId)?.name ?? d.storeId}
          </p>
          {!m.supplierId && match && match.candidates.length > 0 && <p className="mt-0.5 text-ink-2">候補: {match.candidates.slice(0, 4).map((c) => `${c.supplier.name} (${c.reason})`).join(" / ")}</p>}
          {habits.length > 0 && <HabitNote habits={habits} doc={d.status === "extracted" ? d : undefined} applied={m.habitsApplied} compact />}
          {d.linkedId && <p className="mt-0.5"><Link href={`/purchases/${d.linkedId}`} className="text-accent hover:underline">登録した仕入請求書を開く</Link></p>}
        </div>
        {alloc && <BillLinesCard db={db} d={d} alloc={alloc} check={check} returnTo={returnTo} editable={editable} />}
        {editable && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <LinkButton href={`/purchases/new?documentId=${d.id}`}>仕入請求書として登録</LinkButton>
              {!m.supplierId && d.status === "extracted" && canEditSuppliers(user) && (
                <LinkButton href={`/purchases/new?documentId=${d.id}#new-supplier`} variant="secondary" size="sm">
                  仕入先マスタに新しく登録
                </LinkButton>
              )}
              {ai && (
                <form action={readBillNow}>
                  <input type="hidden" name="id" value={d.id} />
                  <input type="hidden" name="returnTo" value={returnTo} />
                  <Button type="submit" variant="secondary" size="sm">{d.status === "uploaded" ? "読み取る" : "読み取り直す"}</Button>
                </form>
              )}
            </div>
            <form action={setBillSupplier} className="flex flex-wrap items-end gap-2">
              <NoEnterSubmit />
              <input type="hidden" name="id" value={d.id} />
              <input type="hidden" name="returnTo" value={returnTo} />
              <Field label="仕入先を選ぶ" hint={[!m.supplierId ? "一覧にないときは、上の「仕入先マスタに新しく登録」から登録できます。登録しなくても「今月末の支払」の一覧には出ます" : "", m.senderKey ? "選ぶと、次からこの差出人は同じ仕入先にします" : ""].filter(Boolean).join("。") || undefined}>
                <Select name="supplierId" defaultValue={m.supplierId ?? match?.candidates[0]?.supplier.id ?? ""}>
                  <option value="">(未確定)</option>
                  {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </Select>
              </Field>
              <Button type="submit" variant="secondary" size="sm">仕入先を決める</Button>
            </form>
            {canSeeAllStores(user) && (
              <form action={setBillStore} className="flex flex-wrap items-end gap-2">
                <NoEnterSubmit />
                <input type="hidden" name="id" value={d.id} />
                <input type="hidden" name="returnTo" value={returnTo} />
                <Field label="店舗">
                  <Select name="storeId" defaultValue={d.storeId}>
                    {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </Select>
                </Field>
                <Button type="submit" variant="ghost" size="sm">店舗を変える</Button>
              </form>
            )}
            {pdf && (m.totalPages ?? 1) > 1 && (
              <form action={resplitBillPages} className="flex flex-wrap items-end gap-2">
                <NoEnterSubmit />
                <input type="hidden" name="id" value={d.id} />
                <input type="hidden" name="returnTo" value={returnTo} />
                <Field label={`ページの分け方を直す (全 ${m.totalPages} ページ)`} hint="請求書ごとのページを「,」で区切ります (例: 1-2, 3, 4-5)。同じ PDF の請求書を作り直して読み取り直します">
                  <Input name="ranges" defaultValue={m.pages ? rangesLabel([m.pages]).replace(/ \/ /g, ", ") : ""} placeholder="1-2, 3, 4-5" />
                </Field>
                <Button type="submit" variant="ghost" size="sm">分け直す</Button>
              </form>
            )}
            <form action={discardBill} className="flex flex-wrap items-end gap-2">
              <NoEnterSubmit />
              <input type="hidden" name="id" value={d.id} />
              <input type="hidden" name="returnTo" value="/payables/inbox?tab=pending" />
              <Field label="破棄する理由" hint="元のファイルは証憑として残します">
                <Input name="reason" required placeholder="例: 同じ請求書が 2 回届いた / 請求書ではない" />
              </Field>
              <Button type="submit" variant="ghost" size="sm">破棄する</Button>
            </form>
          </div>
        )}
        {st === "discarded" && (
          <form action={restoreBill}>
            <input type="hidden" name="id" value={d.id} />
            <input type="hidden" name="returnTo" value={`/payables/inbox?tab=pending&doc=${d.id}`} />
            <Button type="submit" variant="secondary" size="sm">受信箱に戻す</Button>
          </form>
        )}
      </div>
    </Card>
  );
}

function NoticeList({ db, user, notices, suppliers, supplierName }: { db: Database; user: User; notices: BillNotice[]; suppliers: Database["suppliers"]; supplierName: (id?: string) => string | undefined }) {
  const open = notices.filter((n) => n.status === "open");
  const closed = notices.filter((n) => n.status !== "open").slice(0, 50);
  const returnTo = "/payables/inbox?tab=notices";
  const row = (n: BillNotice) => (
    <Card key={n.id} id={n.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{n.subject ?? "(件名なし)"}</p>
          <p className="text-xs text-ink-3">{fmtDateTime(n.receivedAt)} · {n.service ? `${n.service} · ` : ""}{n.fromName ?? ""}{n.fromAddress ? ` <${n.fromAddress}>` : ""}</p>
          {(n.reminders?.length ?? 0) > 0 && <p className="text-xs text-ink-2" data-testid="notice-reminders">同じ帳票の再送のお知らせ {n.reminders!.length} 通 (最新 {fmtDateTime(n.reminders![0].receivedAt)})。{n.status === "open" ? "まだ取得していない帳票です。" : ""}</p>}
        </div>
        <Badge tone={NOTICE_STATUS[n.status].tone}>{NOTICE_STATUS[n.status].label}</Badge>
      </div>
      <div className="mt-2 space-y-2 text-sm">
        {n.spoofed && (
          <p className="rounded-md border border-critical/30 bg-critical-soft p-2 text-xs text-critical-ink" data-testid="notice-spoofed">
            <span className="font-medium">差出人のメールアドレスから送られたことを確かめられませんでした (なりすましの可能性があります)。</span>
            リンクは開けないようにしています。請求書の取得は、いつもの仕入先・サービスのサイトから行ってください。({n.spoofed})
          </p>
        )}
        {!n.spoofed && noticeSenderTrust(n) === "unknown" && (
          <p className="rounded-md border border-warn/30 bg-warn-soft p-2 text-xs text-warn-ink" data-testid="notice-unknown-sender">
            <span className="font-medium">登録のない差出人からのお知らせです。</span>
            なりすましのメールの可能性があるため、リンクは開けないようにしています。仕入先からのお知らせか確かめてから、下の「仕入先を決める」で仕入先を選んでください (次からこの差出人は自動で判定します)。請求書でなければ「対応不要」にしてください。
          </p>
        )}
        <p className="text-xs">
          仕入先: <span className="font-medium">{noticeSenderTrust(n) === "unknown" ? (supplierName(n.supplierId) ?? n.supplierGuess ?? "未確定") + " (候補・未確定)" : supplierName(n.supplierId) ?? (n.supplierGuess ? `${n.supplierGuess} (未登録・未確定)` : "未確定")}</span>
          {n.supplierBy && n.supplierId && noticeSenderTrust(n) !== "unknown" && <span className="text-ink-3"> ({SUPPLIER_BY_LABEL[n.supplierBy]}で照合)</span>} · 店舗: {db.stores.find((s) => s.id === n.storeId)?.shortName ?? n.storeId}
        </p>
        {n.links.length > 0 ? (
          <ul className="space-y-0.5 text-xs">
            {noticeLinkChecks(n, suppliers.find((s) => s.id === n.supplierId)?.payProfile?.billUrl).map(({ url, open }) => (
              <li key={url} className="truncate">
                {open ? (
                  <a href={url} target="_blank" rel="noopener noreferrer" className="text-accent underline">{url}</a>
                ) : (
                  <span className="text-ink-3" data-testid="notice-link-closed">{url} <span className="text-warn-ink">(差出人と別のサイト、または確かめていない差出人のため、リンクにしていません)</span></span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-ink-3">本文にリンクがありません。仕入先のサイト (いつもの受け取り方) から請求書を取得してください。</p>
        )}
        {n.text && <details className="text-xs text-ink-2"><summary className="cursor-pointer">本文を見る</summary><p className="mt-1 whitespace-pre-wrap">{n.text}</p></details>}
        {(() => {
          // 本文に請求額・振替日が書いてあるお知らせ (口座振替の支払先など) は、PDF を取得しなくてもこの内容で登録できる
          const amt = readNoticeAmount(n.text);
          if (!amt) return null;
          return (
            <div className="rounded-md border border-accent/30 bg-accent-soft/40 p-2 text-xs" data-testid="notice-amount">
              <p><span className="font-medium">本文の請求額:</span> {noticeAmountText(amt)}{amt.billNo ? `・請求番号 ${amt.billNo}` : ""}</p>
              {n.status === "open" && !n.spoofed && canRegisterPurchase(user) && (
                <a href={`/purchases/new?notice=${encodeURIComponent(n.id)}`} className="mt-1 inline-block font-medium text-accent underline">この内容で仕入請求書を登録</a>
              )}
              {n.purchaseId && (() => { const p = db.purchases.find((x) => x.id === n.purchaseId); return p ? <p className="mt-1">登録した仕入請求書: <a href={`/purchases/${p.id}`} className="text-accent underline">{p.number}</a></p> : null; })()}
            </div>
          );
        })()}
        {n.status === "open" ? (
          <div className="space-y-2">
            <BillUploader noticeId={n.id} compact />
            <div className="flex flex-wrap items-end gap-3">
              <form action={setNoticeSupplier} className="flex flex-wrap items-end gap-2">
                <NoEnterSubmit />
                <input type="hidden" name="id" value={n.id} />
                <input type="hidden" name="returnTo" value={returnTo} />
                <Field label="仕入先">
                  <Select name="supplierId" defaultValue={n.supplierId ?? ""}>
                    <option value="">(未確定)</option>
                    {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </Select>
                </Field>
                <Button type="submit" variant="ghost" size="sm">仕入先を決める</Button>
              </form>
              <form action={skipNotice} className="flex flex-wrap items-end gap-2">
                <NoEnterSubmit />
                <input type="hidden" name="id" value={n.id} />
                <input type="hidden" name="returnTo" value={returnTo} />
                <Field label="対応不要にする理由">
                  <Input name="note" required placeholder="例: 請求書ではない案内 / 別の方法で受け取り済み" />
                </Field>
                <Button type="submit" variant="ghost" size="sm">対応不要</Button>
              </form>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-xs text-ink-2">
            <span>{NOTICE_STATUS[n.status].label}{n.doneBy ? ` (${userName(n.doneBy)} ${n.doneAt ? fmtDateTime(n.doneAt) : ""})` : ""}{n.note ? ` · ${n.note}` : ""}</span>
            {(n.docIds ?? []).map((id) => <Link key={id} href={`/payables/inbox?tab=pending&doc=${id}`} className="text-accent hover:underline">取得した請求書</Link>)}
            <form action={reopenNotice}>
              <input type="hidden" name="id" value={n.id} />
              <input type="hidden" name="returnTo" value={returnTo} />
              <Button type="submit" variant="ghost" size="sm">取得が必要に戻す</Button>
            </form>
          </div>
        )}
      </div>
    </Card>
  );
  void user;
  return (
    <div className="space-y-3" data-testid="bill-notices">
      <Note>
        ZAC・Bill One・Web 帳票などで発行された請求書のお知らせ (メール) です。リンクから請求書の PDF を取得し、「取得した請求書の PDF を追加」で受信箱に入れると「取得済み」になります。請求書でない案内は理由を書いて「対応不要」にしてください。
      </Note>
      {open.length === 0 && <Card><p className="text-sm text-ink-3">取得が必要な請求書はありません。</p></Card>}
      {open.map(row)}
      {closed.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm text-ink-2">取得済み・対応不要 ({closed.length})</summary>
          <div className="mt-2 space-y-3">{closed.map(row)}</div>
        </details>
      )}
    </div>
  );
}
