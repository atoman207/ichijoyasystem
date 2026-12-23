import Link from "@/components/ui/Link";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canImportData } from "@/lib/auth/permissions";
import { inquiriesListHref, inquiryListSearchAll, inquiryListStoreView } from "@/lib/inquiry-list-store";
import { userName } from "@/lib/db/queries";
import { fmtDate, fmtDateTime, toDateKey } from "@/lib/format";
import { CATEGORY_LABEL, CHANNEL_LABEL, INQUIRY_STATUS } from "@/lib/constants";
import type { InquiryStatus } from "@/lib/db/types";
import { Button, ChannelTag, EmptyRow, Flash, Input, LinkButton, LinkTabs, Note, PageHeader, Select, StatusBadge, StoreTag, Table, Td, Th, Tr, Pager, paginate } from "@/components/ui";
import { isDateKey } from "@/lib/calendar";
import { MEDIA_KEYS, MEDIA_LABEL, MEDIA_NONE, UNCLASSIFIED, isMediaKey } from "@/lib/media";
import { filterInquiries, inquiryMediaMap } from "@/lib/ops-reports/promo-analysis";
import { MediaTag } from "@/components/ops-reports/MediaFields";
import { nextPendingReception, pendingReceptionCount, receptionHref } from "@/lib/reception";
import { inquiryContact } from "@/lib/link-search";
import { inquiryMapMark } from "@/lib/maps/list-marks";
import { mapIndex } from "@/lib/maps/resolve";
import { MapMarkIcon } from "@/components/maps/MapMarkIcon";
import { isPlaceholderCustomer } from "@/lib/customer-link";
import { FLOW_STATE, FLOW_TABS, canMarkHandled, dueLabel, effectiveInquiryStatus, flowIndex, inquiryFlow, isUndatedState, type FlowState } from "@/lib/inquiry-flow";
import { isUndatedOrder } from "@/lib/order-dates";
import { Badge } from "@/components/ui";
import { canDeleteInquiryDirect, canEditCaseStore, canRequestInquiryDelete } from "@/lib/auth/permissions";
import { deletedLabel, inquiryDeleteBlocker, inquiryOnlyEvents, isDeletedInquiry, isLiveInquiry, pendingInquiryDelete } from "@/lib/inquiry-delete";
import { HandledButton } from "@/components/inquiries/HandledButton";
import { DeleteInquiryButton } from "@/components/inquiries/DeleteInquiry";
import { buildCaseMap } from "@/lib/case-group";
import { matchesSearch } from "@/lib/search-text";
import { sortByPhoneRank } from "@/lib/phone-rank";

export default async function InquiriesPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  // 問い合わせは全社員が全店舗を確認・対応できる (内部受注のため。お客様のご要望 2026-12-22「■1」)。初めの一覧は自店舗だけ
  const { canAllStores, hqAll, viewAll, filterStore, selectValue } = inquiryListStoreView(user, sp.store, db.stores.map((s) => s.id));
  const today = toDateKey(new Date());
  // 削除した問い合わせ (誤って登録したもの) は通常の一覧に出さず、検索したときだけ「削除済み」として出す (お客様のご要望 2026-11-25。src/lib/inquiry-delete.ts)
  const visible = db.inquiries;
  // 検索のときは全店舗から探す (ほかの店舗の問い合わせにも対応できるように)
  const qRaw = (sp.q ?? "").trim();
  const searchAll = inquiryListSearchAll(user, qRaw);
  const withDeleted = searchAll ? visible : filterStore ? visible.filter((i) => i.storeId === filterStore) : visible;
  const scoped = withDeleted.filter(isLiveInquiry);
  const status = sp.status as InquiryStatus | "open" | undefined;
  // 対応状況 (担当者への依頼待ち・日程調整中・期限超過・お客様都合で日程未定・日程確定…。お客様のご要望 2026-11-24「業務フロー ⑥」。src/lib/inquiry-flow.ts)
  const now = new Date();
  const fix = flowIndex(db);
  const flowOf = new Map(scoped.map((i) => [i.id, inquiryFlow(i, fix, now)]));
  const flowParam = FLOW_TABS.includes(sp.flow as FlowState) ? (sp.flow as FlowState) : undefined;
  // 受注前の日程未定 (依頼待ち・日程調整中・期限超過・お客様都合で日程未定 をまとめて。お客様のご要望 2026-12-02 夜「■1」。受注済みの日程未定は受注一覧)
  const undatedOnly = sp.flow === "undated";
  // 状態の絞り込みは、つながっていない見積・受注で進んだ問い合わせを「見積提出済」「受注」として数える (未対応の自動の消し込み。「■3」)
  const statusOf = (i: (typeof scoped)[number]) => effectiveInquiryStatus(i, flowOf.get(i.id));
  let rows = scoped;
  if (flowParam) rows = rows.filter((i) => flowOf.get(i.id)?.state === flowParam);
  if (undatedOnly) rows = rows.filter((i) => isUndatedState(flowOf.get(i.id)?.state));
  if (status === "open") rows = rows.filter((i) => ["new", "in_progress", "quoted"].includes(statusOf(i)));
  else if (status && INQUIRY_STATUS[status as InquiryStatus]) rows = rows.filter((i) => statusOf(i) === status);
  if (sp.channel) rows = rows.filter((i) => i.channel === sp.channel);
  if (filterStore && !searchAll) rows = rows.filter((i) => i.storeId === filterStore);
  // お客様の電話・住所 (顧客にひも付いていれば顧客の情報、なければ受付で聞いた情報。お客様のご要望 2026-11-24「■5」)
  const customerMap = new Map(db.customers.map((c) => [c.id, c]));
  const contactOf = (i: (typeof rows)[number]) => inquiryContact(i, i.customerId ? customerMap.get(i.customerId) : undefined);
  const q = qRaw.toLowerCase();
  // 全角の数字 (「０９０」) も数字として電話番号を探す
  const qDigits = q.normalize("NFKC").replace(/[^0-9]/g, "");
  // 検索のときは削除済みも探す (状態・入口などの絞り込みは同じ)
  if (q) rows = [...rows, ...withDeleted.filter((i) => isDeletedInquiry(i) && !undatedOnly && (!flowParam || flowParam === "closed") && (!status || status === "closed") && (!sp.channel || i.channel === sp.channel) && (!(filterStore && !searchAll) || i.storeId === filterStore))];
  if (q)
    rows = rows.filter((i) => {
      const c = i.customerId ? customerMap.get(i.customerId) : undefined;
      const ct = contactOf(i);
      // お名前のスペース (全角・半角・なし) は区別しない (お客様のご要望 2026-12-11「■16」)
      if (matchesSearch([i.number, i.contactName, c?.name, c?.kana, i.summary, i.detail, ct.address], q)) return true;
      return qDigits.length >= 3 && ct.phone.replace(/[^0-9]/g, "").includes(qDigits);
    });
  // 媒体 (入力 + 過去の記録からの推定)・受付日の絞り込み (販促と媒体の分析と同じ判定。件数が一致する)
  const mediaParam = sp.media === MEDIA_NONE || isMediaKey(sp.media) ? sp.media : "";
  const fromParam = isDateKey(sp.from) ? sp.from : "";
  const toParam = isDateKey(sp.to) ? sp.to : "";
  if (mediaParam || fromParam || toParam) rows = filterInquiries(db, rows, { media: mediaParam, from: fromParam, to: toParam });
  // 販促と媒体の分析から (lead=1): 新しい案件の問い合わせだけ (既存の案件に追加した問い合わせは反響に数えない。件数を分析とそろえる)
  const leadOnly = sp.lead === "1";
  if (leadOnly) rows = rows.filter((i) => !i.caseId);
  rows = [...rows].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  // 電話番号で探したときは 完全一致 → 下 4 桁 → 途中の一致 の順 (お客様のご要望 2026-12-15「■4」)
  if (q) {
    const custOf = (i: (typeof rows)[number]) => (i.customerId ? customerMap.get(i.customerId) : undefined);
    rows = sortByPhoneRank(rows, q, (i) => [contactOf(i).phone, i.contactPhone, i.intake?.phone, i.intake?.callbackPhone, custOf(i)?.phone, ...(custOf(i)?.contacts ?? []).map((x) => x.phone)]);
  }
  const paged = paginate(rows, sp.page);
  const mediaOf = inquiryMediaMap(db, paged.items);
  // 住宅地図の印 (この画面に出す行だけ。お客様のご要望 2026-11-29)
  const mapIdx = mapIndex(db);
  const mapMarks = new Map(paged.items.map((i) => [i.id, inquiryMapMark(db, i, mapIdx)]));
  const listHref = `/inquiries${(() => { const q = new URLSearchParams(Object.entries(sp).filter(([k, v]) => v && k !== "msg" && k !== "err") as [string, string][]).toString(); return q ? `?${q}` : ""; })()}`;
  // 案件 (新規案件 / 進行中の案件に追加 / 完了済みの案件に追加。お客様のご要望 2026-11-26「■5」。src/lib/case-group.ts)
  const caseMap = buildCaseMap(db);
  const caseOfRow = (i: (typeof rows)[number]) => {
    const id = caseMap.caseOf(i.id);
    const m = id ? caseMap.members(id) : undefined;
    if (!id || !m) return undefined;
    const first = m.kind === "order" ? m.orders.find((o) => o.id === id) : m.kind === "quote" ? m.quotes.find((x) => x.id === id) : m.inquiries.find((x) => x.id === id);
    const done = m.orders.length > 0 && m.orders.every((o) => ["completed", "invoiced", "paid", "cancelled"].includes(o.status));
    const kind = id === i.id ? "new" : done ? "done" : "open";
    return { id, number: first?.number ?? "", kind, others: m.inquiries.length - 1, quotes: m.quotes.length, orders: m.orders.length } as const;
  };
  const storeMap = new Map(db.stores.map((s) => [s.id, s]));
  const pendingReceptions = pendingReceptionCount(db, user);
  const firstPending = nextPendingReception(db, user);
  const current = inquiriesListHref(sp, flowParam ? { flow: flowParam, status: "" } : undatedOnly ? { flow: "undated", status: "" } : status ? { status, flow: "" } : { flow: "", status: "" });
  const flowCount = (f: FlowState) => scoped.filter((i) => flowOf.get(i.id)?.state === f).length;
  const overdueCount = flowCount("overdue");
  const waitingCount = flowCount("request_waiting");
  // 日程未定の案件: 受注前 (この一覧) と 受注済み (受注一覧) を分けて数える
  const preOrderUndated = scoped.filter((i) => isUndatedState(flowOf.get(i.id)?.state)).length;
  const orderedUndated = (viewAll ? db.orders : db.orders.filter((o) => o.storeId === (filterStore || user.storeId))).filter(isUndatedOrder).length;

  return (
    <div>
      <Flash msg={sp.msg} err={sp.err} />
      <PageHeader title="問い合わせ" actions={<>{canImportData(user) && <LinkButton href="/data" variant="secondary">CSV 取込・書き出し</LinkButton>}<LinkButton href="/inquiries/new" variant="secondary">+ 手入力で登録</LinkButton><LinkButton href="/inquiries/reception">+ 問合せ登録 (メモを撮影)</LinkButton></>} />
      {leadOnly && (
        <div className="mb-4">
          <Note tone="accent">販促と媒体の分析と同じ数え方で、新しい案件の問い合わせだけを表示しています (既存の案件に追加した問い合わせ = 追加工事・クレームのご連絡などは除く)。<Link href="/inquiries" className="font-medium underline">すべての問い合わせを表示</Link></Note>
        </div>
      )}
      {pendingReceptions > 0 && (
        <div className="mb-4">
          <Note tone="warn">
            確認が必要な受付が {pendingReceptions} 件あります。登録漏れを防ぐため、問合せ登録の確認画面で確かめてください。<Link href={firstPending ? `${receptionHref(firstPending.id)}?need=1` : "/inquiries/reception"} className="font-medium underline">確認して登録する</Link>
          </Note>
        </div>
      )}
      {(overdueCount > 0 || waitingCount > 0) && (
        <div className="mb-3 flex flex-wrap gap-2 text-sm" data-testid="inquiry-flow-alert">
          {overdueCount > 0 && (
            <Link href={inquiriesListHref(sp, { flow: "overdue", status: "" })} className="rounded-lg bg-critical-soft px-3 py-1.5 font-medium text-critical-ink hover:underline">
              期限超過 {overdueCount} 件 (日程の登録・返答がないまま期限を過ぎた問い合わせ)
            </Link>
          )}
          {waitingCount > 0 && (
            <Link href={inquiriesListHref(sp, { flow: "request_waiting", status: "" })} className="rounded-lg bg-warn-soft px-3 py-1.5 font-medium text-warn-ink hover:underline">
              担当者への依頼待ち {waitingCount} 件
            </Link>
          )}
        </div>
      )}
      {(preOrderUndated > 0 || orderedUndated > 0) && (
        <div className="mb-3 flex flex-wrap items-center gap-2 text-sm" data-testid="inquiry-undated-strip">
          <span className="text-xs text-ink-3">日程未定の案件:</span>
          <Link href={inquiriesListHref(sp, { flow: "undated", status: "" })} className={`rounded-lg px-3 py-1.5 hover:underline ${undatedOnly ? "bg-accent-soft font-medium text-accent-ink" : "bg-subtle text-ink-2"}`} data-testid="inquiry-undated-link">
            受注前 (問い合わせ) {preOrderUndated} 件
          </Link>
          <Link href="/orders?status=undated" className={`rounded-lg px-3 py-1.5 hover:underline ${orderedUndated ? "bg-warn-soft font-medium text-warn-ink" : "bg-subtle text-ink-3"}`} data-testid="inquiry-ordered-undated-link">
            受注済み {orderedUndated} 件 → 受注一覧
          </Link>
        </div>
      )}
      <LinkTabs
        current={current}
        items={[
          { href: inquiriesListHref(sp, { flow: "", status: "" }), label: "すべて", count: scoped.length },
          ...FLOW_TABS.map((f) => ({ href: inquiriesListHref(sp, { flow: f, status: "" }), label: f === "visited" ? "訪問済み" : FLOW_STATE[f].label, count: flowCount(f) })),
        ]}
      />
      {undatedOnly && (
        <p className="mb-2 text-xs text-ink-3">
          受注前の日程未定 (担当者への依頼待ち・日程調整中・期限超過・お客様都合で日程未定) を表示しています。受注済みで引取・納品・施工の日程が未定の案件は<Link href="/orders?status=undated" className="text-accent hover:underline">受注一覧の「日程未定 (受注済み)」</Link>です。<Link href={inquiriesListHref(sp, { flow: "", status: "" })} className="text-accent hover:underline">解除</Link>
        </p>
      )}
      {status && <p className="mb-2 text-xs text-ink-3">状態「{status === "open" ? "対応中のすべて" : INQUIRY_STATUS[status as InquiryStatus]?.label}」で絞り込んでいます。<Link href={inquiriesListHref(sp, { flow: "", status: "" })} className="text-accent hover:underline">解除</Link></p>}
      <form method="get" className="mb-4 flex flex-wrap items-end gap-2">
        {status && <input type="hidden" name="status" value={status} />}
        {flowParam && <input type="hidden" name="flow" value={flowParam} />}
        {undatedOnly && <input type="hidden" name="flow" value="undated" />}
        {canAllStores && (
          <label className="block">
            <span className="label">店舗</span>
            <Select name="store" defaultValue={selectValue} className="h-9 w-auto py-1 text-sm" aria-label="店舗" data-testid="inquiry-store-filter">
              {hqAll ? (
                <>
                  <option value="all">全店舗</option>
                  {db.stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </>
              ) : (
                <>
                  <option value={user.storeId}>自店舗</option>
                  <option value="all">全店舗</option>
                  {db.stores.filter((s) => s.id !== user.storeId).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </>
              )}
            </Select>
          </label>
        )}
        <div className="w-full @xl:w-72"><Input name="q" defaultValue={sp.q} placeholder="番号・お客様名・電話・住所・内容で検索" /></div>
        <Select name="channel" defaultValue={sp.channel ?? ""} className="w-auto">
          <option value="">すべての入口</option>
          {(Object.keys(CHANNEL_LABEL) as (keyof typeof CHANNEL_LABEL)[]).map((c) => (
            <option key={c} value={c}>{CHANNEL_LABEL[c]}</option>
          ))}
        </Select>
        <Select name="media" defaultValue={mediaParam} className="w-auto" aria-label="媒体">
          <option value="">すべての媒体</option>
          {MEDIA_KEYS.map((k) => <option key={k} value={k}>{MEDIA_LABEL[k]}</option>)}
          <option value={MEDIA_NONE}>{UNCLASSIFIED}</option>
        </Select>
        <label className="flex items-center gap-1 text-xs text-ink-3">受付日<Input type="date" name="from" defaultValue={fromParam} className="w-auto" aria-label="受付日 (から)" />〜<Input type="date" name="to" defaultValue={toParam} className="w-auto" aria-label="受付日 (まで)" /></label>
        <Button type="submit" variant="secondary">絞り込む</Button>
      </form>
      {q && <p className="mb-2 text-xs text-ink-3">検索の結果には、削除した問い合わせも「削除済み」として出ます (通常の一覧には出ません)。{canAllStores ? " 名前・電話での検索は全店舗から探します。" : ""}</p>}
      {!q && canAllStores && !viewAll && <p className="mb-2 text-xs text-ink-3">初めは自店舗の問い合わせを表示しています。ほかの店舗の問い合わせを見るときは、左の「店舗」で「全店舗」を選んでください。</p>}
      <Table>
        <thead>
          <tr>
            {/* 列の順 (お客様のご要望 2026-11-24「⑨」): 対応状況 → お客様名 → 住所 → 電話 → 内容 → 店舗 → 担当 → 入口 → 媒体 → 受付日時 → 次のアクション。種別は内容の下に */}
            <Th>対応状況</Th>
            <Th>お客様名</Th>
            <Th>住所</Th>
            <Th>電話</Th>
            <Th>内容</Th>
            <Th>店舗</Th>
            <Th>担当</Th>
            <Th>入口</Th>
            <Th>媒体</Th>
            <Th>受付日時</Th>
            <Th>次のアクション</Th>
            <Th><span className="sr-only">削除</span></Th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && <EmptyRow colSpan={12} />}
          {paged.items.map((i) => {
            const customer = i.customerId ? customerMap.get(i.customerId) : undefined;
            const ct = contactOf(i);
            const overdue = i.nextActionDue && i.nextActionDue < today && ["new", "in_progress"].includes(statusOf(i));
            const deleted = isDeletedInquiry(i);
            const delMode = deleted ? undefined : canDeleteInquiryDirect(user, i.storeId) ? "direct" : canRequestInquiryDelete(user, i.storeId) ? "request" : undefined;
            const delBlocked = delMode ? inquiryDeleteBlocker(db, i) : undefined;
            const delPending = delMode === "request" && Boolean(pendingInquiryDelete(db, i.id));
            return (
              <Tr key={i.id} className={deleted ? "bg-subtle/60 text-ink-3" : undefined}>
                <Td className="min-w-[10rem]">
                  {deleted ? (
                    <div className="space-y-0.5" data-testid="inquiry-deleted">
                      <Badge tone="critical">削除済み</Badge>
                      <div className="text-[11px] leading-snug text-ink-3">{deletedLabel(i, userName)}</div>
                    </div>
                  ) : (() => {
                    const f = flowOf.get(i.id);
                    if (!f) return <StatusBadge value={i.status} map={INQUIRY_STATUS} />;
                    return (
                      <div className="space-y-0.5">
                        <Link href={`/inquiries/${i.id}#actions`}><Badge tone={f.tone}>{f.label}</Badge></Link>
                        {f.next && f.state !== "closed" && <div className="text-[11px] leading-snug text-ink-2">{f.next}</div>}
                        {/* 自動の消し込み: つながっていない見積・受注で進んだ問い合わせ。どの記録で判定したかを開ける (「■3」) */}
                        {f.auto && (
                          <Link href={f.auto.href} className="block text-[11px] text-accent hover:underline" data-testid="inquiry-auto-link">
                            {f.auto.kind === "order" ? "受注" : "見積"} {f.auto.number} を開く
                          </Link>
                        )}
                        {(f.who.length > 0 || f.dueAt) && (
                          <div className={`text-[11px] ${f.overdue ? "font-medium text-critical-ink" : "text-ink-3"}`}>
                            {f.who.join("・")}
                            {f.dueAt ? `${f.who.length ? " · " : ""}期限 ${dueLabel(f.dueAt, now)}` : ""}
                          </div>
                        )}
                        {/* 対応したのに対応中として残っている問い合わせを、一覧で確認しながら片付ける (お客様のご要望 2026-12-03「■10」) */}
                        {canEditCaseStore(user, i.storeId) && canMarkHandled(i, f.state) && <HandledButton inquiryId={i.id} number={i.number} handled={false} />}
                        {f.state === "handled" && (
                          <div className="text-[11px] leading-snug text-ink-3">
                            {i.inquiryOnly ? `${userName(i.inquiryOnly.by)} · ${fmtDateTime(i.inquiryOnly.at)}` : ""}
                            {canEditCaseStore(user, i.storeId) && <HandledButton inquiryId={i.id} number={i.number} handled />}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </Td>
                <Td>
                  {customer ? (
                    <span>
                      <Link href={`/customers/${customer.id}`} className="hover:text-accent">{customer.name}</Link>
                      {isPlaceholderCustomer(customer) && (
                        <Link href={`/inquiries/${i.id}#link-customer`} className="ml-1 text-[10px] text-warn-ink hover:underline">(仮・紐づける)</Link>
                      )}
                    </span>
                  ) : (
                    <span>
                      {i.contactName}{" "}
                      <Link href={`/inquiries/${i.id}#link-customer`} className="text-[10px] text-accent hover:underline">(未登録・紐づける)</Link>
                    </span>
                  )}
                </Td>
                <Td className="max-w-[14rem] text-xs text-ink-2">
                  {ct.address ? <span className="line-clamp-2">{ct.address}</span> : <span className="text-ink-3">-</span>}
                  {mapMarks.get(i.id) && <div className="mt-0.5"><MapMarkIcon mark={mapMarks.get(i.id)} returnTo={listHref} /></div>}
                </Td>
                <Td className="text-xs whitespace-nowrap text-ink-2 tnum">{ct.phone ? <a href={`tel:${ct.phone.replace(/[^0-9+]/g, "")}`} className="hover:text-accent">{ct.phone}</a> : <span className="text-ink-3">-</span>}</Td>
                <Td className="min-w-[10rem]">
                  <Link href={`/inquiries/${i.id}`} className="font-medium text-ink hover:text-accent">{i.summary}</Link>
                  <div className="text-[10px] text-ink-3">{CATEGORY_LABEL[i.category]}</div>
                  {(() => {
                    const k = caseOfRow(i);
                    if (!k) return null;
                    return (
                      <Link href={`/cases/${k.id}`} className="mt-0.5 inline-flex flex-wrap items-center gap-1 text-[11px] hover:underline" data-testid="inquiry-case" title="案件の画面を開く (この案件の見積・受注・予定・請求・写真)">
                        <Badge tone={k.kind === "new" ? "accent" : k.kind === "done" ? "warn" : "info"} dot={false}>
                          {k.kind === "new" ? "新規案件" : k.kind === "done" ? "完了済みの案件に追加" : "進行中の案件に追加"}
                        </Badge>
                        <span className="text-ink-3">
                          {k.kind === "new" ? "" : `案件 ${k.number}`}
                          {k.quotes || k.orders ? `${k.kind === "new" ? "" : " · "}見積 ${k.quotes} · 受注 ${k.orders}` : ""}
                          {k.kind === "new" && k.others > 0 ? ` · ほかの問い合わせ ${k.others}` : ""}
                        </span>
                      </Link>
                    );
                  })()}
                </Td>
                <Td><StoreTag store={storeMap.get(i.storeId)} short /></Td>
                <Td className="text-xs text-ink-2">{userName(i.assignedUserId)}</Td>
                <Td><ChannelTag channel={i.channel} /></Td>
                <Td>{mediaOf.get(i.id) && <MediaTag {...mediaOf.get(i.id)!} />}</Td>
                <Td className="text-xs text-ink-2 tnum">{fmtDateTime(i.receivedAt)}<div className="font-mono text-[10px] text-ink-3">{i.number}</div></Td>
                <Td className="text-xs">
                  {i.nextAction ? (
                    <span className={overdue ? "text-critical" : "text-ink-2"}>{i.nextAction}{i.nextActionDue && <span className="ml-1 tnum">({fmtDate(i.nextActionDue)}{overdue ? " 期限超過" : ""})</span>}</span>
                  ) : (
                    <span className="text-ink-3">-</span>
                  )}
                </Td>
                <Td>
                  {delMode && !delBlocked && !delPending && (
                    <DeleteInquiryButton inquiryId={i.id} number={i.number} summary={i.summary} customer={customer?.name ?? i.contactName} mode={delMode} events={inquiryOnlyEvents(db, i).length} returnTo={`/inquiries${sp.q ? `?q=${encodeURIComponent(sp.q)}` : ""}`} compact />
                  )}
                  {delPending && <span className="text-[10px] whitespace-nowrap text-warn-ink">削除の承認待ち</span>}
                </Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
      <Pager paged={paged} path="/inquiries" sp={sp} />
    </div>
  );
}
