import type { ReactNode } from "react";
import Link from "@/components/ui/Link";
import { notFound, redirect } from "next/navigation";
import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/store";
import { canAccessStore, canEditCaseStore, canSeeAllStores } from "@/lib/auth/permissions";
import { userName } from "@/lib/db/queries";
import { attachmentsOf, toView } from "@/lib/attachments";
import { registerReception, rereadReception } from "@/lib/actions/reception";
import { fmtDateTime } from "@/lib/format";
import { CHANNEL_LABEL } from "@/lib/constants";
import { isMediaKey, mapMediaText, readMediaRules } from "@/lib/media";
import type { MediaKey } from "@/lib/db/types";
import {
  RECEPTION_ACTION_LABEL,
  RECEPTION_SOURCE_LABEL,
  RECEPTION_TYPE_LABEL,
  RECEPTION_TYPE_TONE,
  caseKey,
  customerCases,
  isPendingReception,
  matchReception,
  receptionFieldsOf,
  receptionMetaOf,
  receptionTitle,
  type CaseCandidate,
} from "@/lib/reception";
import { providerLabel } from "@/lib/reception-docs";
import { userCanCreateCustomer } from "@/lib/ops-settings";
import { ReceptionReview, type ChosenCustomer, type ReviewCase, type ReviewCustomer } from "@/components/reception/ReceptionReview";
import { ReceptionNeedAlert } from "@/components/reception/ReceptionNeedAlert";
import { MemoPhoto } from "@/components/reception/MemoPhoto";
import { areaStoreOf } from "@/lib/store-area";
import { buildCaseMap } from "@/lib/case-group";
import { caseMedia, caseOptionsForCustomer, caseOwnerId, initialCaseChoice } from "@/lib/case-choice";
import { toDateKey } from "@/lib/format";
import { isCommonStaff } from "@/lib/staff-choices";
import { receptionNewCustomerChecks } from "@/lib/reception-dup";
import { addressRefine } from "@/lib/address-refine";
import { basicsDiffRows } from "@/lib/reception-customer-sync";
import { isPlaceholderCustomer } from "@/lib/placeholder-match";
import { Badge, Card, CardHeader, Dl, Flash, Note, PageHeader } from "@/components/ui";
import { activePersons, personOfPhone, personOption, phoneDigits } from "@/lib/customer-contacts";
import { companyHit } from "@/lib/company-name";

const KIND_LABEL: Record<CaseCandidate["type"], string> = { inquiry: "問い合わせ", quote: "見積", order: "受注" };

export default async function ReceptionDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ msg?: string; err?: string; caseId?: string; need?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await requireUser();
  const db = getDb();
  const doc = db.documents.find((d) => d.id === id && d.kind === "reception");
  if (!doc) notFound();
  if (!canAccessStore(user, doc.storeId)) redirect("/inquiries/reception?err=" + encodeURIComponent("この受付を閲覧する権限がありません。"));
  const f = receptionFieldsOf(doc);
  const meta = receptionMetaOf(doc);
  const ex = (doc.extracted ?? {}) as Record<string, unknown>;
  const pending = isPendingReception(doc);
  const photo = attachmentsOf(db, "document", doc.id)[0];
  const aiWarnings = Array.isArray(ex._warnings) ? (ex._warnings as string[]) : [];
  const allStores = canSeeAllStores(user);
  const storeName = (sid: string) => db.stores.find((s) => s.id === sid)?.shortName ?? db.stores.find((s) => s.id === sid)?.name ?? sid;

  let review: ReactNode = null;
  let chosen: ChosenCustomer | undefined;
  let caseOptions: ReturnType<typeof caseOptionsForCustomer> | undefined;
  let matchWarnings: string[] = [];
  if (pending) {
    const m = matchReception(db, user, f);
    matchWarnings = m.warnings;
    const custLabel = (c: { name: string; code: string; storeId: string; address: string; area?: string }) => `${c.name} (${c.code} · ${storeName(c.storeId)})${c.address ? ` ${c.address.slice(0, 28)}` : c.area ? ` 地区 ${c.area}` : ""}`;
    // 顧客の画面から取り込んだ受付: お客様が決まっている → 問い合わせとして登録・そのお客様を選んだ状態で開く (お客様のご要望 2026-11-24「■6」)
    const preset = meta.customerId ? db.customers.find((c) => c.id === meta.customerId) : undefined;
    // AI が案件の連絡と判定して選んだ案件 (番号の一致・進行中の案件。お客様を決めたあとの「② 案件」の提案に使う)
    const aiCaseKey = m.suggestion.action === "case" ? m.suggestion.caseKey : undefined;
    if (preset) {
      m.suggestion = { action: "inquiry", customerId: preset.id, reason: `お客様は ${preset.name} 様に決まっています。読み取った内容を確かめて「問い合わせとして登録」してください` };
      m.customers = m.customers.filter((c) => c.customer.id !== preset.id);
    }
    // 候補のカードにお名前・住所・電話を出す (正しいお客様かその場で確かめる。お客様のご要望 2026-11-24)
    const view = (c: (typeof db.customers)[number]) => ({
      name: c.name,
      address: c.address || (c.area ? `地区 ${c.area}` : ""),
      phone: [c.phone, ...(c.contacts ?? []).map((x) => x.phone)].filter(Boolean).slice(0, 2).join(" / "),
      code: c.code,
      storeName: storeName(c.storeId),
    });
    const customers: ReviewCustomer[] = m.customers.map((c) => ({ id: c.customer.id, label: custLabel(c.customer), level: c.level, reason: c.reason, ...view(c.customer), ...(c.placeholder ? { placeholder: true } : {}) }));
    // 「新規顧客として登録」で確認が要るお客様 (サーバーの確かめと同じ決め方)。上の候補にないものも出し、チェックボックスを必ず出す (お客様のご連絡 2026-11-30「■1」)
    const checks = preset ? { matches: [], sheet: [] } : receptionNewCustomerChecks(db, user, f);
    for (const x of checks.matches) {
      const c = db.customers.find((y) => y.id === x.id);
      if (c && !customers.some((y) => y.id === c.id)) customers.push({ id: c.id, label: custLabel(c), level: "check", reason: x.reasons.join("・"), ...view(c) });
    }
    for (const x of checks.sheet) if (!customers.some((y) => y.id === x.customer.id)) customers.push({ id: x.customer.id, label: custLabel(x.customer), level: "name", reason: x.reason, ...view(x.customer), placeholder: true });
    const confirmRequired = checks.matches.length > 0 || checks.sheet.length > 0;
    // 紐付けたお客様・この画面で登録した新規顧客 (選んだあとは選び直さない。お客様のご要望 2026-11-25「問い合わせ登録時の顧客登録・紐付け」)
    // 紐付けたお客様の登録の住所とメモの住所 (お客様のご要望 2026-12-04「■6」): 違えば「登録の住所を更新する」を出す
    const refine = preset && ex._customerCreated !== preset.id && !isPlaceholderCustomer(preset) && canEditCaseStore(user, preset.storeId) ? addressRefine(preset.address, f.address) : undefined;
    // 紐付けた既存のお客様の登録と違うお名前・フリガナ (お客様のご要望 2026-12-07「■5」): チェックした項目を顧客情報にも反映する
    const aiRead = ex._ai && typeof ex._ai === "object" ? (ex._ai as Partial<Pick<typeof f, "customerName" | "companyName" | "kana">>) : undefined;
    const basicsRows = preset && ex._customerCreated !== preset.id && !isPlaceholderCustomer(preset) && canEditCaseStore(user, preset.storeId) ? basicsDiffRows(preset, f, aiRead) : [];
    chosen = preset ? { id: preset.id, ...view(preset), created: ex._customerCreated === preset.id, fromCustomer: !ex._customerCreated && ex._fromCustomer === true, ...(refine ? { addressUpdate: { kind: refine, memo: f.address } } : {}), ...(basicsRows.length ? { basicsUpdate: basicsRows } : {}) } : undefined;
    // 先方の担当者 (法人・施設): 前に選んだ人 → メモの電話番号の人 → メモのお名前の人
    const key = (t?: string) => (t ?? "").normalize("NFKC").replace(/[\s　]+|様$/g, "");
    const byName = preset ? activePersons(preset).filter((p) => key(p.name) && key(f.customerName) && (key(p.name) === key(f.customerName) || key(p.name).startsWith(key(f.customerName)))) : [];
    const hit = preset ? (activePersons(preset).find((p) => p.id === meta.reg.personId) ?? personOfPhone(preset, [f.phone, f.otherPhone]) ?? (byName.length === 1 ? byName[0] : undefined)) : undefined;
    const person = preset?.type === "corporate" ? { choices: activePersons(preset).map((p) => ({ id: p.id, label: personOption(p) })), defaultId: hit?.id ?? "", newDefaults: { name: f.customerName && !companyHit(f.customerName, preset) ? f.customerName : "", phone: [f.phone, f.otherPhone].find((p) => /^0[789]0/.test(phoneDigits(p))) ?? "", email: f.email ?? "" } } : undefined;
    // 案件: 住所・電話で一致したお客様の案件 + お名前で一致したお客様の案件 (選んだときに出す)
    const list: CaseCandidate[] = [...m.cases];
    // 案件に問い合わせを追加できるのは、その案件を変更できる人 (canEditCaseStore = 全社員がすべての店舗の案件。お客様の決定 2026-12-01)
    if (preset) for (const k of customerCases(db, preset.id)) if (!list.some((x) => caseKey(x) === caseKey(k)) && canEditCaseStore(user, k.storeId)) list.unshift(k);
    for (const c of m.customers.filter((x) => x.level === "name").slice(0, 3)) for (const k of customerCases(db, c.customer.id)) if (!list.some((x) => caseKey(x) === caseKey(k)) && canEditCaseStore(user, k.storeId)) list.push(k);
    const custName = (cid?: string) => (cid ? db.customers.find((c) => c.id === cid)?.name : undefined);
    const storeOf = (sid: string) => db.stores.find((s) => s.id === sid);
    const caseMap = buildCaseMap(db);
    const cases: ReviewCase[] = list.slice(0, 20).map((c) => {
      // 案件の店舗・媒体 (担当店舗・媒体の初期値。案件 = src/lib/case-group.ts)
      const members = caseMap.members(caseMap.caseOf(c.id) ?? c.id);
      const media = members ? caseMedia(members) : undefined;
      return { key: caseKey(c), number: c.number, kindLabel: KIND_LABEL[c.type], title: c.title, statusLabel: c.statusLabel, date: c.date, href: c.href, open: c.open, reason: c.reason, customerId: c.customerId, customerName: custName(c.customerId), ownerId: (members ? caseOwnerId(db, members) : undefined) ?? c.ownerId, storeId: c.storeId, storeName: storeName(c.storeId), ...(media ? { media } : {}) };
    });
    const matchedSuppliers = new Set(m.suppliers.map((s) => s.id));
    const suppliers = [...m.suppliers, ...db.suppliers.filter((s) => !matchedSuppliers.has(s.id))].slice(0, 400).map((s) => ({ id: s.id, name: s.name, matched: matchedSuppliers.has(s.id) }));
    // 紐付けたお客様の案件 (新規案件か、既存の案件に問い合わせを追加か。お客様のご要望 2026-11-26「■5」。src/lib/case-choice.ts)
    const today = toDateKey(new Date());
    // 予定表 (スプレッドシート) から移行した、同じお客様らしい仮のお客様の案件も出す (選ぶとこのお客様の案件にする。お客様のご連絡 2026-11-27)
    caseOptions = preset ? caseOptionsForCustomer(db, user, preset.id, today, { map: caseMap, placeholders: true }) : undefined;
    // 初めに選んでおく案件: 前に選んだ案件 → URL の caseId (案件の画面から) → AI が番号・内容で選んだ案件 → 進行中が 1 件だけならその案件 → 新規案件
    const hinted = aiCaseKey ? caseMap.caseOf(aiCaseKey.split(":")[1]) : undefined;
    const urlCase = sp.caseId ? caseMap.caseOf(sp.caseId) : undefined;
    const choice = caseOptions ? initialCaseChoice(caseOptions, meta.reg.caseId ?? urlCase ?? hinted) : "new";
    const suggestedCaseId = caseOptions ? initialCaseChoice(caseOptions, hinted) : undefined;
    // 担当店舗 (確認の画面で 1 回だけ選ぶ。お客様のご要望 2026-11-26「■2」): 前に手で選んだ店舗 > 案件の店舗 (案件に追加するとき) > 住所 (施工現場 → 読み取った住所 → お客様の住所) の担当エリア > お客様の店舗 > 受付の店舗
    const suggested = preset ?? m.customers.find((c) => c.customer.id === m.suggestion.customerId)?.customer;
    const initialAddress = f.siteAddress || f.address;
    const area = areaStoreOf(db, initialAddress || suggested?.address) ?? null;
    const custStore = suggested && (allStores || canEditCaseStore(user, suggested.storeId)) ? suggested.storeId : undefined;
    // LINE の受付は本部のままにせず、担当店舗を選ばせる (お客様のご要望 2026-12-23「■4」)
    const rawFallback = custStore ?? doc.storeId;
    const fallbackStoreId = meta.source === "line" && rawFallback === "hq" ? (area?.storeId && area.storeId !== "hq" ? area.storeId : "") : rawFallback;
    const target = area?.storeId ?? fallbackStoreId;
    const caseStores = [...(caseOptions?.open ?? []), ...(caseOptions?.past ?? [])].filter((c) => c.canAdd).map((c) => c.storeId);
    const storeChoices = [...new Set([user.storeId, doc.storeId, fallbackStoreId].filter(Boolean))];
    const picked = meta.reg.storeManual && meta.reg.storeId && db.stores.some((s) => s.id === meta.reg.storeId) ? meta.reg.storeId : undefined;
    // 担当者の選択肢: 自店舗・担当店舗・案件の店舗の社員 + 本部の社員 (全店舗共通。お客様のご要望 2026-11-24「④」)
    const near = new Set([user.storeId, target, ...caseStores, ...(picked ? [picked] : [])]);
    // 店舗の店長 (住所の担当エリアがほかの店舗のとき、その店舗の店長を担当者の初期値にする)
    const managers = Object.fromEntries(db.stores.filter((s) => s.managerUserId && db.users.some((u) => u.id === s.managerUserId && u.active)).map((s) => [s.id, s.managerUserId!]));
    const managerIds = new Set(Object.values(managers));
    const users = db.users
      .filter((u) => u.active && (allStores || near.has(u.storeId) || managerIds.has(u.id) || u.role === "admin" || u.role === "hq_staff" || isCommonStaff(db, u)))
      .map((u) => ({ id: u.id, label: `${u.name} (${storeName(u.storeId)}${u.title ? `・${u.title}` : ""})` }));
    // 担当者の初期値: 前に選んだ人 → 自分の店舗の受付は自分。本部などがほかの店舗の受付を登録するときは、その店舗の店長 (案件に追加するときは案件の担当)
    const manager = storeOf(target)?.managerUserId;
    const defaultAssigneeId = target !== user.storeId && manager && db.users.some((u) => u.id === manager && u.active) ? manager : user.id;
    const assigneeChosen = meta.reg.assigneeId && users.some((u) => u.id === meta.reg.assigneeId) ? meta.reg.assigneeId : undefined;
    const mapped = mapMediaText(readMediaRules(db).rules, f.mediaText);
    const byChannel: Partial<Record<string, MediaKey>> = { referral: "referral", event: "event" };
    const mediaDefault = mapped ?? (isMediaKey(byChannel[meta.channel]) ? byChannel[meta.channel] : undefined);
    review = (
      <ReceptionReview
        key={`${doc.id}_${String(ex._readAt ?? "")}_${String((ex._edited as { at?: string } | undefined)?.at ?? "")}`}
        action={registerReception}
        id={doc.id}
        fields={f}
        channel={meta.channel}
        suggestion={m.suggestion}
        customers={customers}
        confirmRequired={confirmRequired}
        cases={cases}
        suppliers={suppliers}
        users={users}
        stores={(meta.source === "line" ? db.stores.filter((s) => s.kind !== "hq") : db.stores).map((s) => ({ id: s.id, name: s.name }))}
        canChooseStore={meta.source === "line" || allStores || db.stores.every((s) => canEditCaseStore(user, s.id))}
        store={{ fallbackStoreId, choices: storeChoices, initialAddress, initialArea: area, fallbackAddress: suggested?.address ?? "", pickedStoreId: picked }}
        currentUserId={user.id}
        userStoreId={user.storeId}
        managers={managers}
        defaultAssigneeId={defaultAssigneeId}
        assigneeChosen={assigneeChosen}
        mediaDefault={mediaDefault}
        mediaChosen={meta.reg.media}
        canCreateCustomer={userCanCreateCustomer(db, user)}
        photo={photo?.kind === "photo" ? { src: `/api/attachments/${photo.id}`, fullSrc: `/api/attachments/${photo.id}`, attachment: { id: photo.id, rev: toView(db, user, photo).rev, canRotate: toView(db, user, photo).canRotate } } : undefined}
        chosen={chosen}
        caseOptions={caseOptions}
        caseChoice={choice}
        person={person}
        suggestedCaseId={suggestedCaseId}
        handoffDefault={meta.reg.handoff ?? true}
      />
    );
  }

  const raw = meta.text || f.memoText;
  const call = meta.call;
  const t = f.callType || undefined;

  return (
    <div className="max-w-6xl">
      <Flash msg={sp.msg} err={sp.err} />
      {pending && <ReceptionNeedAlert title={receptionTitle(f)} />}
      {pending && (
        <div className="mb-4" role="alert">
          <Note tone="warn">確認が必要な受付です。内容を確かめて、問い合わせとして登録するか、記録せずに閉じてください。登録漏れを防ぐため、終わるまで次の確認へ進みます。</Note>
        </div>
      )}
      {pending && meta.source === "line" && (
        <div className="mb-4">
          <Note tone="warn">LINE から届いた内容です。担当店舗を選んでから登録してください。同じお客様からの続きのメッセージは、この受付にまとめています。</Note>
        </div>
      )}
      {pending && matchWarnings.some((w) => /完了|施工/.test(w)) === false && (chosen?.id || meta.customerId) && db.orders.some((o) => o.customerId === (chosen?.id || meta.customerId) && ["completed", "invoiced", "paid"].includes(o.status)) && (
        <div className="mb-4">
          <Note tone="warn">このお客様には完了した工事があります。同じ件の連絡なら既存の案件に追加し、新しいご依頼でなければ二重に登録しないでください。残っている完了済みの問い合わせはそのままにします。</Note>
        </div>
      )}
      <PageHeader
        title={receptionTitle(f) || "受付"}
        back={{ href: "/inquiries/reception", label: "受付の一覧" }}
        badge={t ? <Badge tone={RECEPTION_TYPE_TONE[t]}>{RECEPTION_TYPE_LABEL[t]}</Badge> : undefined}
        description={`${RECEPTION_SOURCE_LABEL[meta.source]} · ${CHANNEL_LABEL[meta.channel] ?? meta.channel} · ${fmtDateTime(call?.startedAt ?? doc.uploadedAt)} · 取り込み: ${userName(doc.uploadedBy)} · 読み取り: ${providerLabel(ex._provider)}${ex._model ? ` (${String(ex._model)})` : ""}`}
      />
      <div className="grid grid-cols-1 gap-5 @4xl:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        {/* スマートフォンでは確認・登録 (お客様の紐付け) を先に、元のメモを後に */}
        {/* 広い画面では元のメモを欄の横に固定して、見比べながら直す (お客様のご要望 2026-11-25「⑧」) */}
        <div className="order-2 space-y-4 @4xl:sticky @4xl:top-4 @4xl:order-1 @4xl:self-start">
          <Card>
            <CardHeader title={meta.source === "photo" ? "元のメモ" : meta.source === "audio" || meta.source === "phone_api" ? "通話の文字起こし" : meta.source === "mail" ? (meta.channel === "email" ? "届いたメール" : "届いたメール (ホームページのお問い合わせ)") : "入力した内容"} />
            {photo &&
              (photo.kind === "photo" ? (
                <div className="mb-3">
                  <MemoPhoto src={`/api/attachments/${photo.id}`} fullSrc={`/api/attachments/${photo.id}`} attachment={{ id: photo.id, rev: toView(db, user, photo).rev, canRotate: toView(db, user, photo).canRotate }} />
                </div>
              ) : (
                <a href={`/api/attachments/${photo.id}`} target="_blank" rel="noopener" className="mb-3 flex h-20 items-center justify-center rounded-lg border border-line bg-subtle text-sm text-accent hover:underline">元のメモ (PDF) を開く</a>
              ))}
            {!photo && meta.source === "photo" && <p className="mb-3 text-xs text-ink-3">{doc.status === "confirmed" ? "元の写真は登録先の「資料・写真」にあります。" : "元の写真は保存されていません。"}</p>}
            {raw ? <pre className="max-h-[28rem] overflow-auto whitespace-pre-wrap rounded-lg bg-subtle px-3 py-2 text-xs leading-relaxed text-ink-2">{raw}</pre> : <p className="text-xs text-ink-3">(文字はありません)</p>}
            {call && (
              <div className="mt-3">
                <Dl
                  columns={1}
                  items={[
                    ["発信元", call.from ?? "番号非通知"],
                    ["着信先", call.to ?? "-"],
                    ["向き", call.direction === "outbound" ? "発信" : "着信"],
                    ["通話時間", call.durationSec ? `${Math.floor(call.durationSec / 60)} 分 ${call.durationSec % 60} 秒` : "-"],
                    ["内線・受けた人", [call.extension, call.staff].filter(Boolean).join(" / ") || "-"],
                    ["録音", call.recordingUrl ? <a key="r" href={call.recordingUrl} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">開く</a> : "-"],
                  ]}
                />
              </div>
            )}
          </Card>
          {pending && (
            <form action={rereadReception}>
              <input type="hidden" name="id" value={doc.id} />
              <button type="submit" className="w-full rounded-lg border border-line bg-panel px-3 py-2 text-xs text-ink-2 hover:bg-subtle">もう一度 AI で読み取る (直した内容は消えます)</button>
            </form>
          )}
        </div>
        <Card className="order-1 min-w-0 @4xl:order-2">
          {pending ? (
            <>
              <CardHeader title="内容を確かめて登録する" description="AI の読み取り・判定は提案です。違っていれば直してから登録してください" />
              {f.callTypeReason && <p className="mb-3 text-xs text-ink-2">判定の理由: {f.callTypeReason}</p>}
              {doc.status === "failed" && <Note tone="warn">AI で読み取れませんでした: {String(ex._error ?? "原因不明")} — 下の欄に入力して登録できます。</Note>}
              {(aiWarnings.length > 0 || matchWarnings.length > 0) && doc.status !== "failed" && (
                <div className="mb-4">
                  <Note tone="warn">
                    {[...matchWarnings, ...aiWarnings].map((w, i) => (
                      <div key={i}>⚠ {w}</div>
                    ))}
                  </Note>
                </div>
              )}
              {review}
            </>
          ) : (
            <>
              <CardHeader title={doc.status === "confirmed" ? "登録済み" : "閉じた受付"} />
              {meta.decision ? (
                <div className="space-y-2 text-sm">
                  <p>
                    {RECEPTION_ACTION_LABEL[meta.decision.action]}
                    {meta.decision.href && meta.decision.label && (
                      <>
                        {" → "}
                        <Link href={meta.decision.href} className="font-medium text-accent hover:underline">{meta.decision.label}</Link>
                      </>
                    )}
                  </p>
                  {meta.decision.note && <p className="text-xs text-ink-2">理由: {meta.decision.note}</p>}
                  <p className="text-xs text-ink-3">{userName(meta.decision.by)} · {fmtDateTime(meta.decision.at)}</p>
                </div>
              ) : (
                <p className="text-sm text-ink-2">この受付は処理済みです。</p>
              )}
              <div className="mt-4">
                <Dl
                  items={[
                    ["お名前", f.customerName || "-"],
                    ["電話番号", f.phone || "-"],
                    ["住所", f.address || "-"],
                    ["用件", f.summary || "-"],
                  ]}
                />
              </div>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
