"use server";

import { BASIC_LABEL, basicsMissingError, missingBasics, nameOrUnknown } from "@/lib/customer-basics";
import { NO_ACTION_STATUS, inquiryNeedsNotice } from "@/lib/inquiry-notice";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, diffChanges, getDb, mutate, newId, nextNumber, nowIso, nextCustomerCode } from "@/lib/db/store";
import type { Inquiry, InquiryStatus } from "@/lib/db/types";
import { toDateKey } from "@/lib/format";
import { CATEGORY_LABEL, CHANNEL_LABEL, INQUIRY_STATUS } from "@/lib/constants";
import { approverRole, canAccessStore, canDeleteInquiryDirect, canEditCaseStore, canRequestInquiryDelete, canRestoreInquiry, canSeeAllStores } from "@/lib/auth/permissions";
import { applyInquiryDelete, inquiryDeleteBlocker, pendingInquiryDelete, restoreInquiry } from "@/lib/inquiry-delete";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { candidateLabel, findDuplicateCustomers, linkCandidates, needsConfirmation } from "@/lib/duplicates";
import { linkInquiryLogs } from "@/lib/ai-intake";
import { DUE_CHOICES, REQUEST_PURPOSE, canMarkHandled, dueAtFrom, dueLabel, flowIndex, inquiryFlow, isInquiryHandled, isInquiryOnly, type DueChoice } from "@/lib/inquiry-flow";
import { closeScheduleRequests, createInquiryRequest } from "@/lib/inquiry-requests";
import { syncInquiryRequests } from "@/lib/inquiry-request-sync";
import { addInquiryPhone, canLinkToCustomer, detachFromOtherCustomerCase, isPlaceholderCustomer, moveInquiryToCustomer, moveWholeCaseToCustomer, relinkBlocker, wholeCaseOf } from "@/lib/customer-link";
import { adoptPlaceholderCase } from "@/lib/placeholder-customer";
import { addChangeNotice, caseTarget, noticeLines } from "@/lib/change-notices";
import { completedCaseLock, completedLockMessage } from "@/lib/case-access";
import { mentionNotices, taskNotices } from "@/lib/notify/events";
import { addressRefine } from "@/lib/address-refine";
import { applyCustomerBasics } from "@/lib/customer-basics-update";
import { sendAndRecord } from "@/lib/notify/send";
import { storeInquiryNotices, storeRequestNotices } from "@/lib/notify/store-line";
import { assertCaseStore, choice, fail, isKeyOf, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { MEDIA_LABEL, isMediaKey, mapMediaText, readMediaRules } from "@/lib/media";
import { isCommonStaff } from "@/lib/staff-choices";
import { newCaseStore } from "@/lib/store-area";
import { caseForAdd, caseOptionsForCustomer, noteInquiryOnCase, type CaseAdd, type CaseOption } from "@/lib/case-choice";
import { buildCaseMap } from "@/lib/case-group";
import { withPostal } from "@/lib/postal/lookup";
import { addressForSave, placeForSave } from "@/lib/address-save";
import { caseSiteEvents, refreshSiteEvents } from "@/lib/maps/store";
import type { MediaKey } from "@/lib/db/types";
import { kanaForSave } from "@/lib/kana";
import { ADD_KIND, guessAddKind, parseAddKind } from "@/lib/case-additions";
import { caseChangeRule } from "@/lib/case-delete";
import { hasLegalForm } from "@/lib/company-name";
import { personFromForm } from "@/lib/case-person";
import { contactLine, personName } from "@/lib/customer-contacts";

/** 媒体 (当社を知ったきっかけ) は必須。選択肢に「不明」がある */
const MEDIA_REQUIRED = "媒体 (当社を知ったきっかけ) を選んでください。お客様に聞けなかったときは「不明」を選びます。";

/** 媒体の値 (分類のコード。AI アシスタントなどから「チラシ」「紹介」のような言葉で届いたときは対応表で読み替える)。なければ fallback (既存の案件の媒体)、それもなければ断る */
function readMedia(formData: FormData, back: string, fallback?: MediaKey): MediaKey {
  const v = str(formData, "media");
  if (isMediaKey(v)) return v;
  const mapped = (v ? mapMediaText(readMediaRules(getDb()).rules, v) : null) ?? fallback;
  if (!mapped) fail(back, MEDIA_REQUIRED);
  return mapped;
}

/**
 * 手入力の問い合わせの画面で選んだお客様の案件 (進行中・最近の完了。「新規案件 / この案件に問い合わせを追加」の候補。お客様のご要望 2026-11-26「■5」)。
 * 見られないお客様は null
 */
/** 担当者の選択 (「なし」= none。お客様のご要望 2026-11-27「■2」)。空 (送っていない) は fallback */
function pickedAssignee(fd: FormData, fallback: string | undefined): string | undefined {
  const v = str(fd, "assignedUserId");
  if (v === "none") return undefined;
  return v || fallback;
}

export async function loadCustomerCases(customerId: string): Promise<{ open: CaseOption[]; past: CaseOption[]; pastTotal: number } | null> {
  const user = await requireActionUser();
  const db = getDb();
  const c = db.customers.find((x) => x.id === String(customerId ?? ""));
  if (!c || !canLinkToCustomer(db, user, c)) return null;
  // 予定表 (スプレッドシート) から移行した、同じお客様らしい仮のお客様の案件も出す (選ぶとこのお客様の案件にする。お客様のご連絡 2026-11-27)
  return caseOptionsForCustomer(db, user, c.id, toDateKey(new Date()), { placeholders: true });
}

/** 店舗の LINE グループ (店舗別・問い合わせを知らせる) に新しい問い合わせを送る。送れなくても問い合わせの登録は取り消さない */
async function notifyStoreGroup(id: string, userId: string, opts: { always?: boolean } = {}) {
  const db = getDb();
  const inq = db.inquiries.find((x) => x.id === id);
  // 担当者の対応が必要な問い合わせだけ (日程の決まったもの・次の対応が不要なものは知らせない。src/lib/inquiry-notice.ts)
  // 担当店舗を回したとき (always) は、日程が決まっていても新しい店舗に知らせる
  if (!inq || (!opts.always && !inquiryNeedsNotice(db, inq))) return;
  await sendAndRecord(storeInquiryNotices(db, inq), userId).catch((err) => console.warn("[inquiry] store LINE notice failed:", (err as Error).message));
}

export async function createInquiry(formData: FormData) {
  const user = await requireActionUser();
  const caseChoice = str(formData, "caseId");
  const addTo = caseChoice && caseChoice !== "new" ? caseChoice : "";
  const back = `/inquiries/new${str(formData, "customerId") ? `?customerId=${encodeURIComponent(str(formData, "customerId"))}${addTo ? `&caseId=${encodeURIComponent(addTo)}` : ""}` : ""}`;
  const summary = str(formData, "summary");
  if (!summary) fail(back, "問い合わせ内容 (要約) は必須です。");
  // 受付日時 (郵送で届いた日・後から入力する電話の時刻など)。省略時は現在
  const atRaw = str(formData, "receivedAt");
  const receivedAt = atRaw ? new Date(`${atRaw.length === 16 ? `${atRaw}:00` : atRaw}+09:00`) : new Date();
  if (Number.isNaN(receivedAt.getTime())) fail(back, "受付日時を正しく入力してください。");
  if (receivedAt.getTime() > Date.now() + 5 * 60 * 1000) fail(back, "受付日時に未来の日時は入力できません。");
  // 既存の案件に問い合わせを追加する (お客様のご要望 2026-11-26「■5」。問い合わせは必ず作り、caseId = 案件)
  const add0 = addTo ? caseForAdd(getDb(), user, addTo) : undefined;
  if (add0 && "error" in add0) fail(back, add0.error);
  const media = readMedia(formData, back, add0?.media);
  const promotionId = str(formData, "promotionId") || undefined;
  const noAction = str(formData, "noAction") === "1";
  const id = newId("inq");
  let areaNote = "";
  let createdCode = "";
  let caseDone: { href: string; number: string; customer: string; open: boolean } | undefined;
  let adoptNote = "";
  await mutate((db) => {
    let customer = db.customers.find((c) => c.id === str(formData, "customerId"));
    const found = addTo ? caseForAdd(db, user, addTo) : undefined;
    if (found && "error" in found) fail(back, found.error);
    let add: CaseAdd | undefined = found;
    if (add && !customer) fail(back, "既存の案件に追加するときは、その案件のお客様を「既存顧客を選択」で選んでください。");
    if (add && customer && add.customerId && add.customerId !== customer.id) {
      // 予定表 (スプレッドシート) から移行した仮のお客様の案件: 案件と予定を選んだお客様の案件にする (お客様のご連絡 2026-11-27)
      const owner = add.customerId;
      const r = isPlaceholderCustomer(db.customers.find((c) => c.id === owner)) ? adoptPlaceholderCase(db, user, add.caseId, customer) : undefined;
      if (!r?.adopted) fail(back, r?.error ?? `案件 ${add.number} は、選んだお客様の案件ではありません。案件を選び直してください。`);
      adoptNote = r.note ? ` ${r.note}` : "";
      add = { ...add, customerId: customer.id };
    }
    // 紐付けられるお客様 = 顧客の一覧で見られるお客様 (ほかの店舗・本部で登録したお客様も。src/lib/customer-link.ts)
    if (customer && !canLinkToCustomer(db, user, customer)) fail(back, "このお客様は閲覧の範囲の外のため選べません。店舗または本部に依頼してください。");
    // 既存のお客様を選ばなかったときは、新規顧客として登録する (問い合わせは必ずお客様に紐付けて保存する。お客様のご要望 2026-11-25「問い合わせ登録時の顧客登録・紐付け」③)
    if (!customer) {
      // お名前・住所・電話番号のどれか 1 つで登録できる (お名前が分からなければ「お名前未確認」。あとで顧客の画面で追記。src/lib/customer-basics.ts)
      const typed = str(formData, "contactName").slice(0, 60);
      const phone = str(formData, "contactPhone").slice(0, 40);
      const addr = addressForSave(db, str(formData, "address").slice(0, 200), { storeId: str(formData, "storeId") || user.storeId });
      const missing = basicsMissingError({ name: typed, phone, address: addr });
      if (missing) fail(back, `${missing} 既存のお客様なら「既存顧客を選択」で選んでください。`);
      const name = nameOrUnknown(typed);
      // 確認が要るのは画面の候補と同じ (電話番号・番地まで同じ住所・会社名。お客様のご要望 2026-12-04「■1」)
      const dup = linkCandidates(findDuplicateCustomers(db, { name: typed, phone, address: addr }));
      if (needsConfirmation(dup) && str(formData, "confirmDuplicate") !== "1") fail(back, `同じお客様の可能性がある顧客があります (${candidateLabel(dup)})。同じお客様なら「既存顧客を選択」で選び、別のお客様なら「確認したうえで新規に登録する」にチェックして登録してください。`);
      const now0 = nowIso();
      const cStore = newCaseStore(db, user, { requested: str(formData, "storeId"), auto: str(formData, "storeAuto") === "1", address: addr, customer: undefined }).storeId;
      const c = {
        id: newId("cust"),
        code: nextCustomerCode(db),
        name,
        kana: "",
        type: hasLegalForm(name) ? ("corporate" as const) : ("individual" as const),
        phone,
        postalCode: withPostal(addr, ""),
        address: addr,
        storeId: cStore,
        assignedUserId: pickedAssignee(formData, user.id),
        preferredChannel: "phone" as const,
        firstContactChannel: choice(formData, "channel", CHANNEL_LABEL, "phone"),
        tags: [],
        notes: `問い合わせの登録から登録${missingBasics({ name, phone, address: addr }).length ? ` (未入力: ${missingBasics({ name, phone, address: addr }).map((f) => BASIC_LABEL[f]).join("・")})` : ""}`,
        createdAt: now0,
        updatedAt: now0,
      };
      db.customers.push(c);
      customer = c;
      createdCode = `${c.code} ${c.name}`;
      addAudit(db, { userId: user.id, action: "create", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: `問い合わせの登録から顧客を登録${needsConfirmation(dup) ? ` · 重複候補 ${candidateLabel(dup)} を確認済み` : ""}`, storeId: cStore });
    }
    // 担当店舗: 手で選んだ店舗 > 住所 (入力した住所 → お客様の住所) の担当エリア > お客様の店舗 > 自店舗 (お客様のご要望 2026-11-24「③」。src/lib/store-area.ts)
    const address = addressForSave(db, str(formData, "address").slice(0, 200), { storeId: str(formData, "storeId") || user.storeId });
    // 施工現場の住所 (依頼主の住所と違うとき)。担当店舗の担当エリアは現場の住所で決める
    const siteAddress = placeForSave(db, str(formData, "siteAddress"), { storeId: str(formData, "storeId") || user.storeId });
    // 既存の案件に追加: 案件の店舗 (手で選んだときは、その店舗の記録を変更できれば選んだ店舗)
    const requested = str(formData, "storeId");
    const auto = str(formData, "storeAuto") === "1";
    const pick = add ? undefined : newCaseStore(db, user, { requested, auto, address: siteAddress || address, customer });
    const storeId: Inquiry["storeId"] = add ? (!auto && requested && db.stores.some((s) => s.id === requested) && canEditCaseStore(user, requested) ? requested : add.storeId) : pick!.storeId;
    if (pick?.byArea && pick.area && storeId !== user.storeId) areaNote = ` 住所の担当エリアのため${pick.area.storeName}の担当にしました (${pick.area.storeName}に知らせます)。`;
    const contactName = customer?.name || nameOrUnknown(str(formData, "contactName"));
    const now = nowIso();
    const inq: Inquiry = {
      id,
      number: nextNumber(db, "INQ", db.inquiries, toDateKey(receivedAt)),
      customerId: customer?.id,
      contactName,
      contactPhone: customer?.phone ?? (str(formData, "contactPhone") || undefined),
      channel: choice(formData, "channel", CHANNEL_LABEL, "phone"),
      storeId,
      category: choice(formData, "category", CATEGORY_LABEL, "tatami"),
      summary,
      // 問い合わせのみ (見積・訪問などの対応がいらない問い合わせ。履歴として残し、未対応に含めない・担当者と店舗に知らせない。
      // お客様のご要望 2026-11-29「次の対応は不要」→ 2026-12-02 夜「■4 問い合わせのみ」。状態は完了・印は inquiryOnly。src/lib/inquiry-flow.ts)
      detail: str(formData, "detail"),
      status: noAction ? NO_ACTION_STATUS : "new",
      ...(noAction ? { inquiryOnly: { at: now, by: user.id } } : {}),
      assignedUserId: pickedAssignee(formData, user.id),
      receivedAt: receivedAt.toISOString(),
      nextAction: noAction ? undefined : str(formData, "nextAction") || undefined,
      nextActionDue: noAction ? undefined : str(formData, "nextActionDue") || undefined,
      createdBy: user.id,
      updatedAt: now,
      media,
      // 新規のお客様の住所 (問い合わせ一覧の住所・「顧客として登録する」に使う)
      intake: address && !customer ? { address } : undefined,
      siteAddress: siteAddress && siteAddress !== (customer?.address ?? address) ? siteAddress : undefined,
      // 既存の案件に追加した問い合わせ (src/lib/case-group.ts)。問い合わせ一覧・案件の画面のどちらにも出る。
      // 追加の内容 (連絡・注意事項 / 施工内容の変更 / 日程の変更 / 別の日の追加工事。src/lib/case-additions.ts。お客様のご要望 2026-11-28「■5」)
      ...(add ? { caseId: add.caseId, addKind: parseAddKind(str(formData, "addKind")) ?? guessAddKind(`${summary}\n${str(formData, "detail")}`) } : {}),
    };
    // 先方の担当者 (法人・施設。お客様のご要望 2026-12-03)
    const person = personFromForm(customer, (n) => str(formData, n), () => newId("cc"));
    if (person.error) fail(back, person.error);
    if (person.personId) inq.customerPersonId = person.personId;
    if (person.added && customer) addAudit(db, { userId: user.id, action: "update", entity: "customer", entityId: customer.id, entityLabel: `${customer.code} ${customer.name}`, summary: `先方の担当者を登録: ${personName(person.added)} (問い合わせ ${inq.number} から)`, storeId: customer.storeId, changes: [{ field: "persons", before: null, after: contactLine(person.added) }] });
    if (promotionId) {
      const promo = (db.promotions ?? []).find((p) => p.id === promotionId);
      if (!promo || (promo.storeId !== "hq" && !canAccessStore(user, promo.storeId))) fail(back, "きっかけの販促が見つかりません。");
      inq.promotionId = promo.id;
    }
    db.inquiries.push(inq);
    addAudit(db, { userId: user.id, action: "create", entity: "inquiry", entityId: id, entityLabel: inq.number, summary: `問い合わせを登録 (${contactName} / ${summary} / 媒体: ${MEDIA_LABEL[media]}${add ? ` / 既存の案件 ${add.number} に追加` : ""})`, storeId });
    if (customer) {
      db.commLogs.push({ id: newId("cl"), customerId: customer.id, channel: inq.channel, direction: "inbound", subject: summary, body: inq.detail || summary, at: inq.receivedAt, userId: user.id, relatedType: "inquiry", relatedId: id });
      customer.updatedAt = now;
    }
    if (add) {
      noteInquiryOnCase(db, user.id, add, inq, { body: inq.detail, via: "手入力の問い合わせ" });
      caseDone = { href: add.href, number: add.number, customer: customer?.name ?? contactName, open: add.open };
    }
  });
  await notifyStoreGroup(id, user.id);
  revalidatePath("/inquiries");
  const inqNo = getDb().inquiries.find((x) => x.id === id)?.number ?? "";
  // 既存の案件に追加したときは案件の画面へ (案件の問い合わせ・見積・受注・予定がまとめて見える)
  if (caseDone) {
    revalidatePath(caseDone.href);
    redirect(withMsg(caseDone.href, `問い合わせ ${inqNo} を ${caseDone.customer} 様の案件 ${caseDone.number}${caseDone.open ? "" : " (完了した案件)"} に追加しました。${adoptNote}`));
  }
  redirect(withMsg(`/inquiries/${id}`, `問い合わせを登録しました${createdCode ? ` (新規顧客 ${createdCode} も登録し、このお客様の履歴として保存しました)` : ""}。${noAction ? "「問い合わせのみ」として登録しました (未対応に含めません。担当者・店舗への通知はしていません)。" : ""}${areaNote}届いた書類・写真は下の「資料・写真」から添付できます。`));
}

export async function updateInquiry(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/inquiries/${id}`;
  let moved = false;
  let storeMovedTo = "";
  let storeName = "";
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    // 店長はほかの店舗の問い合わせも変更できる (permissions.ts の canEditCaseStore)
    assertCaseStore(user, inq.storeId, back);
    const before = { ...inq };
    const siteEvents = caseSiteEvents(db, [inq.id]);
    const status = str(formData, "status") as InquiryStatus;
    if (status && isKeyOf(INQUIRY_STATUS, status)) inq.status = status;
    // 状態を「完了」から変えたら「問い合わせのみ」の印を外す (対応を再開した問い合わせ。src/lib/inquiry-flow.ts の isInquiryOnly)
    if (inq.inquiryOnly && inq.status !== "closed") inq.inquiryOnly = undefined;
    const assigneeBefore = inq.assignedUserId;
    inq.assignedUserId = pickedAssignee(formData, inq.assignedUserId);
    inq.category = choice(formData, "category", CATEGORY_LABEL, inq.category);
    inq.nextAction = str(formData, "nextAction") || undefined;
    inq.nextActionDue = str(formData, "nextActionDue") || undefined;
    if (formData.has("detail")) inq.detail = str(formData, "detail");
    if (formData.has("siteAddress")) inq.siteAddress = (str(formData, "siteAddress") === (inq.siteAddress ?? "") ? inq.siteAddress : placeForSave(db, str(formData, "siteAddress"), { storeId: inq.storeId })) || undefined;
    if (before.siteAddress !== inq.siteAddress) refreshSiteEvents(db, user, siteEvents);
    // 媒体は必須 (更新の画面に欄がある。わからなければ「不明」)
    if (formData.has("media")) inq.media = readMedia(formData, back);
    if (formData.has("promotionId")) {
      const pid = str(formData, "promotionId");
      const promo = pid ? (db.promotions ?? []).find((p) => p.id === pid) : undefined;
      // 選べるのは全社 (本部)・自店舗・この問い合わせの店舗の販促
      if (pid && (!promo || (promo.storeId !== "hq" && promo.storeId !== inq.storeId && !canAccessStore(user, promo.storeId)))) fail(back, "きっかけの販促が見つかりません。");
      if (promo) inq.promotionId = promo.id;
      else delete inq.promotionId;
    }
    // 担当店舗の変更 (本部・他店舗で受けた問い合わせを担当の店舗へ回す)
    const storeId = str(formData, "storeId");
    if (storeId && storeId !== inq.storeId) {
      if (!db.stores.some((s) => s.id === storeId)) fail(back, "担当店舗が正しくありません。");
      inq.storeId = storeId as Inquiry["storeId"];
      const assignee = db.users.find((u) => u.id === inq.assignedUserId);
      // 担当者が回した先の店舗の人でなければ外す (回した先の店舗で担当を決める)。同じ画面でほかの店舗の担当者を選び直したときは、その人のまま
      // (お客様のご要望 2026-11-27「■2」: ほかの店舗の社員も担当にできる)
      if (assignee && assignee.id === assigneeBefore && assignee.storeId !== inq.storeId && !canSeeAllStores(assignee) && !isCommonStaff(db, assignee)) inq.assignedUserId = undefined;
      moved = !canEditCaseStore(user, inq.storeId);
    }
    inq.updatedAt = nowIso();
    // 内容を直したら、この問い合わせの依頼 (チャット・依頼の画面) の内容もそろえる (お客様のご要望 2026-12-07「■1」)
    if ((before.detail ?? "") !== (inq.detail ?? "")) syncInquiryRequests(db, inq, { summary: before.summary, detail: before.detail }, user.id, inq.updatedAt);
    const changes = diffChanges(before, inq, ["status", "assignedUserId", "category", "nextAction", "nextActionDue", "detail", "storeId", "media", "promotionId", "siteAddress"]);
    // 内容・施工現場の住所の変更は担当店舗・本部・管理者に知らせる (お客様のご要望 2026-11-25「⑥」)
    const noticeFields = changes.filter((c) => ["detail", "category", "siteAddress", "storeId"].includes(c.field));
    if (noticeFields.length) addChangeNotice(db, user.id, caseTarget(db, inq.id), "問い合わせの内容の変更", noticeLines(db, "inquiry", noticeFields), { alsoStores: changes.some((c) => c.field === "storeId") ? [before.storeId] : [] });
    storeName = db.stores.find((s) => s.id === inq.storeId)?.name ?? "";
    const storeMoved = changes.some((c) => c.field === "storeId");
    if (storeMoved) storeMovedTo = inq.storeId;
    addAudit(db, { userId: user.id, action: changes.some((c) => c.field === "status") ? "status" : "update", entity: "inquiry", entityId: id, entityLabel: inq.number, summary: storeMoved ? `問い合わせを${storeName}へ回しました` : `問い合わせを更新 (${changes.map((c) => c.field).join(", ") || "変更なし"})`, storeId: inq.storeId, changes });
  });
  // 回した先の店舗の LINE グループに知らせる (店舗別グループ・問い合わせを知らせる)
  if (storeMovedTo) await notifyStoreGroup(id, user.id, { always: true });
  revalidatePath(back);
  revalidatePath("/inquiries");
  // 自分の閲覧範囲の外へ回したときは一覧へ戻る
  if (moved) redirect(withMsg("/inquiries", `問い合わせを${storeName}へ回しました。以後は${storeName}で対応します。`));
  redirect(withMsg(back, "問い合わせを更新しました。"));
}

export async function setInquiryStatus(id: string, status: InquiryStatus) {
  const user = await requireActionUser();
  const back = `/inquiries/${id}`;
  if (!isKeyOf(INQUIRY_STATUS, status)) fail(back, "状態が正しくありません。");
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    const before = inq.status;
    inq.status = status;
    // 状態を「完了」から変えたら「問い合わせのみ」の印を外す
    if (inq.inquiryOnly && status !== "closed") inq.inquiryOnly = undefined;
    inq.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "status", entity: "inquiry", entityId: id, entityLabel: inq.number, summary: `問い合わせの状態を「${INQUIRY_STATUS[status].label}」に変更`, storeId: inq.storeId, changes: [{ field: "status", before, after: status }] });
  });
  revalidatePath(back);
  redirect(withMsg(back, `状態を「${INQUIRY_STATUS[status].label}」に変更しました。`));
}

/** 新規の連絡先を顧客として登録し、問い合わせに紐づける */
export async function registerCustomerFromInquiry(id: string, formData?: FormData) {
  const user = await requireActionUser();
  const back = `/inquiries/${id}`;
  // 問い合わせのお客様の登録は誰でも (問い合わせは必ずお客様に紐付けて残す。お客様のご要望 2026-11-25)。二重登録は下の重複の確認で防ぐ
  let customerId = "";
  const confirmed = formData ? str(formData, "confirmDuplicate") === "1" : false;
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    if (inq.customerId) fail(back, "すでに顧客に紐づいています。");
    // 既存顧客との重複確認 (同じお客様なら「この顧客に紐づける」を使う)
    // AI 受付で受け取った項目 (ふりがな・メール・住所) も登録と重複の確認に使う
    const ik = inq.intake;
    const dup = linkCandidates(findDuplicateCustomers(db, { name: inq.contactName, phone: inq.contactPhone, otherPhones: [ik?.phone, ik?.callbackPhone].filter((x): x is string => Boolean(x)), email: ik?.email, postalCode: ik?.postalCode, address: ik?.address }));
    if (needsConfirmation(dup) && !confirmed) fail(back, `既存の顧客と重複している可能性があります (${candidateLabel(dup)})。同じお客様なら「この顧客に紐づける」を、別のお客様なら確認のチェックを入れて登録してください。`);
    const now = nowIso();
    customerId = newId("cust");
    db.customers.push({
      id: customerId,
      code: nextCustomerCode(db),
      name: inq.contactName,
      kana: kanaForSave(ik?.kana ?? ""),
      type: hasLegalForm(inq.contactName) ? "corporate" : "individual",
      phone: inq.contactPhone ?? ik?.callbackPhone ?? ik?.phone ?? "",
      ...(ik?.email ? { email: ik.email } : {}),
      postalCode: withPostal(addressForSave(db, ik?.address, { storeId: inq.storeId }), ik?.postalCode),
      address: addressForSave(db, ik?.address, { storeId: inq.storeId }),
      storeId: inq.storeId,
      assignedUserId: inq.assignedUserId ?? user.id,
      // AI 受付 (電話・テキスト・音声) から登録したお客様への連絡は電話にしておく (担当者が変更できる)
      preferredChannel: inq.channel === "ai_phone" || inq.channel === "ai_chat" || inq.channel === "ai_voice" ? "phone" : inq.channel,
      firstContactChannel: inq.channel,
      tags: [],
      notes: `問い合わせ ${inq.number} から登録`,
      createdAt: now,
      updatedAt: now,
    });
    inq.customerId = customerId;
    inq.updatedAt = now;
    // すでに登録した案件の予定 (現地調査など) もお客様に紐づける
    for (const e of db.schedule) if (e.inquiryId === id && !e.customerId) e.customerId = customerId;
    for (const a of db.attachments) if (a.parentType === "inquiry" && a.parentId === id && !a.customerId) a.customerId = customerId;
    linkInquiryLogs(db, inq, customerId);
    addAudit(db, { userId: user.id, action: "create", entity: "customer", entityId: customerId, entityLabel: inq.contactName, summary: `問い合わせ ${inq.number} から顧客を登録${needsConfirmation(dup) ? ` · 重複候補 ${candidateLabel(dup)} を確認済み` : ""}`, storeId: inq.storeId });
  });
  revalidatePath(back);
  // 住所・電話がそろっていれば問い合わせの画面に戻る (次にやること: 依頼・日程)。足りなければ顧客の編集へ
  const created = getDb().customers.find((c) => c.id === customerId);
  if (created?.address && created.phone) redirect(withMsg(back, `新しいお客様 (${created.code} ${created.name}) として登録し、この問い合わせに紐づけました。`));
  redirect(withMsg(`/customers/${customerId}/edit`, "顧客として登録しました。住所など不足している情報を補完してください。"));
}

/**
 * 問い合わせを既存の顧客に紐づける (付け替える)。問い合わせの画面 (重複の候補・検索) と顧客の画面 (この顧客にひも付ける) で共通。
 * 予定・資料・やりとりの記録も移し、予定表の取込で仮に作った顧客に何も残らなければ消す (src/lib/customer-link.ts)
 */
export async function linkInquiryToCustomer(id: string, customerId: string, returnTo?: string, scope: "case" | "inquiry" = "case") {
  const user = await requireActionUser();
  const back = safeReturn(returnTo ?? "", `/inquiries/${id}`);
  if (!customerId) fail(back, "お客様を選んでください。");
  let message = "";
  let approvalId = "";
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail(back, "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    const c = db.customers.find((x) => x.id === customerId);
    if (!c) fail(back, "顧客が見つかりません。");
    if (inq.customerId === c.id) fail(back, `すでに ${c.name} 様に紐づいています。`);
    if (!canLinkToCustomer(db, user, c)) fail(back, "このお客様は閲覧の範囲の外のため紐づけられません。店舗または本部に依頼してください。");
    if (inq.customerId) {
      const blocker = relinkBlocker(db, inq);
      if (blocker) fail(back, blocker);
    }
    // 付け替えの決まり (お客様のご要望 2026-11-28「■1」。src/lib/case-delete.ts の caseChangeRule): 見積・受注のある案件をまとめて付け替えるときは管理者の承認、
    // 問い合わせだけのときは店長は承認なし・一般社員は店長の承認。はじめての紐付け・予定表から仮に登録したお客様からの紐付けは承認なし
    const fromC0 = inq.customerId ? db.customers.find((x) => x.id === inq.customerId) : undefined;
    if (fromC0 && !isPlaceholderCustomer(fromC0)) {
      const w0 = scope === "case" ? wholeCaseOf(db, inq.id) : undefined;
      const wide = Boolean(w0 && w0.inquiries.length + w0.quotes.length + w0.orders.length > 1);
      const rule = caseChangeRule(user, inq.storeId, wide && w0!.quotes.length + w0!.orders.length > 0);
      if (rule.mode === "denied") fail(back, rule.reason);
      if (rule.mode === "approval") {
        const targetId = wide ? w0!.caseId : inq.id;
        if (db.approvals.some((a) => a.type === "case_relink" && a.targetId === targetId && a.status === "pending")) fail(back, "すでにお客様の付け替えを申請しています (承認待ち)。");
        const role = rule.role === "admin" ? "admin" : approverRole(db.users, inq.storeId, false, user.id);
        approvalId = newId("ap");
        const label = wide ? `案件 ${w0!.number}` : `問い合わせ ${inq.number}`;
        db.approvals.push({ id: approvalId, type: "case_relink", targetId, title: `${label} のお客様: ${fromC0.name} 様 → ${c.name} 様`, amount: 0, storeId: inq.storeId, requestedBy: user.id, requiredRole: role, status: "pending", createdAt: nowIso(), changes: [{ field: "customerId", before: fromC0.id, after: c.id }, { field: "scope", before: null, after: wide ? "case" : "inquiry" }] });
        addAudit(db, { userId: user.id, action: "submit", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `${label} のお客様の付け替えを申請 (${fromC0.code} ${fromC0.name} → ${c.code} ${c.name})`, storeId: inq.storeId });
        message = `${label} のお客様の付け替え (${fromC0.name} 様 → ${c.name} 様) を${role === "admin" ? "管理者" : "店長"}へ申請しました。承認されると付け替わります。`;
        return;
      }
    }
    // ほかのお客様の案件に追加してあった問い合わせは、その案件から外す (付け替え先のお客様の案件ではないため。src/lib/customer-link.ts)
    const caseBefore = inq.caseId ?? null;
    const detached = detachFromOtherCustomerCase(db, inq, c.id);
    const detachNote = detached ? `既存の案件 ${detached} (前のお客様の案件) からは外しました。` : "";
    // 見積・受注のあとの案件: 案件のすべての記録 (追加の問い合わせ・見積・受注も) と予定をまとめて付け替える (お客様のご要望 2026-11-25「⑤」・2026-11-27)
    // scope = inquiry: 問い合わせだけを付け替える (見積・受注は今のお客様のまま。お客様のご要望 2026-11-25「④ 問い合わせ内容だけを正しい顧客へ」)
    const whole = scope === "case" && inq.customerId ? wholeCaseOf(db, inq.id) : undefined;
    if (whole && whole.inquiries.length + whole.quotes.length + whole.orders.length > 1) {
      for (const o of whole.orders) {
        const lock = completedCaseLock(db, user, o);
        if (lock.locked) fail(back, `${o.number}: ${completedLockMessage(lock.reason)}`);
      }
      if ([...whole.inquiries, ...whole.quotes, ...whole.orders].some((r) => !canEditCaseStore(user, r.storeId))) fail(back, "この案件を変更する権限がありません。");
      const fromC = db.customers.find((x) => x.id === inq.customerId);
      const rc = moveWholeCaseToCustomer(db, whole, c, user.id);
      addChangeNotice(db, user.id, caseTarget(db, inq.id), "お客様の付け替え", [{ label: "お客様", before: fromC ? `${fromC.name} 様 (${fromC.code})` : "(未登録)", after: `${c.name} 様 (${c.code})` }]);
      if (detached) addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `お客様の付け替えで既存の案件 ${detached} から外しました`, storeId: inq.storeId, changes: [{ field: "caseId", before: caseBefore, after: null }] });
      message = `案件 ${whole.number} (問い合わせ・見積・受注 ${rc.records} 件) を ${c.name} 様に付け替えました。${rc.events ? `予定 ${rc.events} 件も移しました。` : ""}${rc.removed ? `仮の顧客 (${rc.removed.code}) は記録がなくなったため削除しました。` : ""}${detachNote}`;
      return;
    }
    const before = inq.customerId ?? null;
    const fromBefore = before ? db.customers.find((x) => x.id === before) : undefined;
    const r = moveInquiryToCustomer(db, inq, c, user.id);
    c.updatedAt = nowIso();
    if (before) addChangeNotice(db, user.id, caseTarget(db, inq.id), "お客様の付け替え", [{ label: "お客様", before: fromBefore ? `${fromBefore.name} 様 (${fromBefore.code})` : "(仮の顧客)", after: `${c.name} 様 (${c.code})` }]);
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "inquiry",
      entityId: id,
      entityLabel: inq.number,
      summary: `${r.from ? `顧客を付け替え (${r.from.code} ${r.from.name} → ${c.code} ${c.name})` : `既存の顧客 ${c.code} ${c.name} に紐づけ`}${r.events ? ` · 予定 ${r.events} 件も移す` : ""}${r.removed ? ` · 仮の顧客 ${r.removed.code} を削除` : ""}`,
      storeId: inq.storeId,
      changes: [{ field: "customerId", before, after: c.id }, ...(detached ? [{ field: "caseId", before: caseBefore, after: null }] : [])],
    });
    // 問い合わせで聞いた電話番号が登録にないなら「ほかの電話番号」に足す (次からその番号でも照合できる。お客様のご要望 2026-11-24「②」)
    const added = [inq.contactPhone, inq.intake?.phone, inq.intake?.callbackPhone].map((p) => addInquiryPhone(db, user, c, p, `問い合わせ ${inq.number} で聞いた番号`)).filter(Boolean);
    // 住所の補完 (お客様のご要望 2026-12-04「■6」): 登録の住所が空欄・番地なしで、問い合わせで聞いた住所が詳しいときはその場で補う。
    // 違う住所は変えない (問い合わせの画面の「登録の住所を更新する」で確かめてから)
    let addrNote = "";
    const heard = inq.intake?.address;
    if (!isPlaceholderCustomer(c) && addressRefine(c.address, heard) === "fill") {
      const addrBefore = c.address;
      const b = applyCustomerBasics(db, user, c, { address: heard }, { when: `問い合わせ ${inq.number} を紐付けた`, reason: `問い合わせで聞いた住所 (${heard}) で補完`, addressFill: true });
      if (!b.error && c.address !== addrBefore) addrNote = `お客様の住所を「${c.address}」に補いました (前: ${addrBefore || "空欄"})。`;
      if (b.approvalId) approvalId = b.approvalId;
    } else if (!isPlaceholderCustomer(c) && addressRefine(c.address, heard) === "differs") addrNote = `問い合わせで聞いた住所 (${heard}) が登録の住所と違います (問い合わせの画面で確かめてください)。`;
    message = `問い合わせ ${inq.number} を ${c.name} 様に紐づけました。${addrNote}${added.length ? `電話番号 ${added.join("・")} をお客様の「ほかの電話番号」に追加しました。` : ""}${r.events ? `予定 ${r.events} 件もこのお客様の予定にしました。` : ""}${r.removed ? `予定表の取込で仮に作った顧客 (${r.removed.code}) は記録がなくなったため削除しました。` : ""}これまでの履歴とあわせて表示されます。${detachNote}`;
  });
  if (approvalId) await notifyNewApprovals([approvalId], user.id);
  revalidatePath(`/inquiries/${id}`);
  revalidatePath(`/customers/${customerId}`);
  revalidatePath("/schedule");
  revalidatePath("/inquiries");
  redirect(withMsg(back, message));
}

/**
 * 紐付けたお客様の登録の住所を、問い合わせで聞いた住所に更新する (お客様のご要望 2026-12-04「■6」: 登録と違う住所は確認のうえ更新)。
 * 番地のない登録の住所への補完は承認・お知らせなし、違う住所への変更は顧客の変更と同じ決まり (変更履歴・お知らせ・承認ルール)
 */
export async function updateCustomerAddressFromInquiry(formData: FormData) {
  const user = await requireActionUser();
  const id = str(formData, "inquiryId");
  const back = `/inquiries/${id}`;
  let message = "";
  let basics: ReturnType<typeof applyCustomerBasics> | undefined;
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail(back, "問い合わせが見つかりません。");
    const c = inq.customerId ? db.customers.find((x) => x.id === inq.customerId) : undefined;
    if (!c) fail(back, "お客様が紐付いていません。");
    if (!canEditCaseStore(user, c.storeId)) fail(back, "このお客様の情報を変更する権限がありません。");
    const heard = inq.intake?.address;
    const refine = addressRefine(c.address, heard);
    if (!refine || !heard) fail(back, "登録の住所と問い合わせで聞いた住所は同じです (更新することはありません)。");
    const before = c.address;
    basics = applyCustomerBasics(db, user, c, { address: heard }, { when: `問い合わせ ${inq.number}`, reason: `問い合わせで聞いた住所 (${heard}) に更新`, addressFill: refine === "fill" });
    if (basics.error) fail(back, basics.error);
    message = c.address !== before ? `${c.name} 様の登録の住所を「${c.address}」に更新しました (前: ${before || "空欄"})。` : basics.note || "住所は変わっていません。";
  });
  const sent = basics?.notice;
  if (sent) {
    const db = getDb();
    const t = db.threads.find((x) => x.id === sent.thread.id);
    if (t) await sendAndRecord(mentionNotices(db, t, sent.message, `${user.name} さんが顧客情報を変更しました (お知らせ)。`), user.id);
  }
  if (basics?.approvalId) await notifyNewApprovals([basics.approvalId], user.id);
  revalidatePath(back);
  revalidatePath("/customers");
  redirect(withMsg(back, message));
}

/** 問い合わせ画面・顧客画面の検索から紐づける (inquiryId・customerId・returnTo。ボタンの value で選んだ方を送る) */
export async function linkInquiryFromForm(formData: FormData) {
  await linkInquiryToCustomer(str(formData, "inquiryId"), str(formData, "customerId"), str(formData, "returnTo") || undefined, str(formData, "scope") === "inquiry" ? "inquiry" : "case");
}

/** 問い合わせ画面の検索プルダウンから既存顧客へ紐づける */
export async function linkInquiryToSelectedCustomer(id: string, formData: FormData) {
  await linkInquiryToCustomer(id, str(formData, "customerId"));
}

/**
 * 担当店舗・担当者への依頼 (お客様のご要望 2026-11-24「■ 問い合わせ受付後の業務フロー ①②」)
 * 依頼先 = 店舗 (担当者を選ばなければ店舗の店長・スタッフ全員にメンション) か担当者。依頼の種類 (訪問日程の打ち合わせ・お客様へ連絡・その他) と
 * 期限 (本日 12 時まで・本日中・明日中・日時を指定) を付けて「業務依頼」を作り、メンション・メール等・店舗の LINE グループで知らせる。
 * 期限を過ぎても日程の登録・返答がなければ自動で再通知する (src/lib/inquiry-followup.ts)。ほかの店舗へ依頼すると問い合わせの担当店舗も移す
 */
export async function requestInquiry(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/inquiries/${id}`);
  const purpose = choice(formData, "purpose", REQUEST_PURPOSE, "schedule");
  const assigneeId = str(formData, "assigneeId");
  const urgent = str(formData, "urgent") === "1";
  const dueChoice = choice(formData, "due", Object.fromEntries(DUE_CHOICES.map((d) => [d.id, d.label])) as Record<DueChoice, string>, "today");
  const due = dueAtFrom(dueChoice, str(formData, "dueCustom"), new Date());
  if (due.error) fail(back, due.error);
  const note = (str(formData, "note") || REQUEST_PURPOSE[purpose].text).slice(0, 2000);
  if (!note) fail(back, "依頼の内容を入力してください。");
  let threadId = "";
  let storeLabel = "";
  let targetLabel = "";
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    const storeId = str(formData, "storeId") || inq.storeId;
    const store = db.stores.find((s) => s.id === storeId);
    if (!store) fail(back, "依頼先の店舗が見つかりません。");
    if (storeId !== inq.storeId && !canSeeAllStores(user) && !canEditCaseStore(user, storeId)) fail(back, "ほかの店舗への依頼は、本部・店長が行えます。");
    const assignee = assigneeId ? db.users.find((u) => u.id === assigneeId && u.active) : undefined;
    if (assigneeId && !assignee) fail(back, "依頼先の社員が見つかりません。");
    if (assignee && assignee.storeId !== storeId && assignee.role !== "admin" && assignee.role !== "hq_staff" && !canSeeAllStores(user)) fail(back, "依頼先は、選んだ店舗の社員か本部の社員から選んでください。");
    const now = nowIso();
    const changes: { field: string; before: unknown; after: unknown }[] = [];
    // ほかの店舗へ依頼したら、問い合わせの担当店舗もその店舗にする
    if (storeId !== inq.storeId) {
      changes.push({ field: "storeId", before: inq.storeId, after: storeId });
      inq.storeId = storeId;
    }
    if (assignee && assignee.id !== inq.assignedUserId) {
      changes.push({ field: "assignedUserId", before: inq.assignedUserId ?? null, after: assignee.id });
      inq.assignedUserId = assignee.id;
    }
    if (inq.status === "new") {
      changes.push({ field: "status", before: "new", after: "in_progress" });
      inq.status = "in_progress";
    }
    inq.updatedAt = now;
    targetLabel = assignee ? `${assignee.name} さん` : `${store.name}`;
    storeLabel = store.name;
    if (changes.length) addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `${REQUEST_PURPOSE[purpose].label}を依頼 (依頼先: ${targetLabel})`, storeId: inq.storeId, changes });
    const t = createInquiryRequest(db, { inquiry: inq, requestedBy: user.id, storeId, assignee, purpose, note, dueAt: due.dueAt, urgent });
    threadId = t.id;
  });
  const db = getDb();
  const t = db.threads.find((x) => x.id === threadId);
  const inq = db.inquiries.find((x) => x.id === id);
  if (t && inq) {
    const dueText = t.dueAt ? dueLabel(t.dueAt, new Date()) : undefined;
    await sendAndRecord(
      [
        ...taskNotices(db, t, user.id, "request", note),
        ...storeRequestNotices(db, inq, { storeId: t.storeId ?? inq.storeId, what: "request", purpose: REQUEST_PURPOSE[purpose].label, note, due: dueText, from: `${user.name} → ${targetLabel}` }),
      ],
      user.id,
    ).catch((err) => console.warn("[inquiry] request notice failed:", (err as Error).message));
  }
  revalidatePath(`/inquiries/${id}`);
  revalidatePath("/inquiries");
  revalidatePath("/messages");
  redirect(withMsg(back, `${targetLabel}${t?.assigneeStoreId ? " (店舗のメンバー全員)" : ""}に「${REQUEST_PURPOSE[purpose].label}」を依頼しました${t?.dueAt ? ` (期限: ${dueLabel(t.dueAt, new Date())})` : ""}。${t?.dueAt ? "期限までに日程の登録・返答がなければ自動で再通知します。" : ""}${storeLabel && t?.assigneeStoreId ? "" : ""}`));
}

/** 以前の「担当者への引き継ぎ」の入力 (assigneeId・note・dueDate) を新しい依頼として扱う */
export async function handoffInquiry(id: string, formData: FormData) {
  const fd = new FormData();
  for (const [k, v] of formData.entries()) fd.append(k, v);
  if (!fd.has("purpose")) fd.set("purpose", "other");
  const dueDate = str(formData, "dueDate");
  if (!fd.has("due")) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
      fd.set("due", "custom");
      fd.set("dueCustom", `${dueDate}T23:59`);
    } else fd.set("due", "none");
  }
  await requestInquiry(id, fd);
}

/**
 * お客様都合で日程未定にする (お客様のご要望 2026-11-24「⑤」)。理由と次回の連絡予定日 (任意) を残し、日程の打ち合わせの依頼は完了にする。
 * 次回の連絡予定日の朝に担当者へ知らせる。予定 (日程) を登録すると自動で外れる
 */
export async function setInquiryScheduleHold(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/inquiries/${id}`);
  const reason = (str(formData, "reason") || "お客様都合により日程未定").slice(0, 200);
  const nextContact = str(formData, "nextContact");
  const today = toDateKey(new Date());
  if (nextContact && (!/^\d{4}-\d{2}-\d{2}$/.test(nextContact) || nextContact < today)) fail(back, "次回の連絡予定日は今日以降の日付にしてください。");
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    const before = inq.scheduleHold ?? null;
    inq.scheduleHold = { at: nowIso(), by: user.id, reason, ...(nextContact ? { nextContact } : {}) };
    const prevAction = { nextAction: inq.nextAction ?? null, nextActionDue: inq.nextActionDue ?? null };
    inq.nextAction = nextContact ? "お客様に日程の連絡" : "お客様からの日程の連絡待ち";
    inq.nextActionDue = nextContact || undefined;
    if (inq.status === "new") inq.status = "in_progress";
    inq.updatedAt = nowIso();
    addAudit(db, {
      userId: user.id,
      action: "update",
      entity: "inquiry",
      entityId: inq.id,
      entityLabel: inq.number,
      summary: `日程未定にしました (${reason}${nextContact ? ` / 次回の連絡 ${nextContact}` : ""})`,
      storeId: inq.storeId,
      changes: [
        { field: "scheduleHold", before, after: inq.scheduleHold },
        { field: "nextActionDue", before: prevAction.nextActionDue, after: inq.nextActionDue ?? null },
      ],
    });
    closeScheduleRequests(db, inq.id, user.id, `${reason}${nextContact ? ` (次回の連絡 ${Number(nextContact.slice(5, 7))}/${Number(nextContact.slice(8, 10))})` : ""}`);
  });
  revalidatePath(`/inquiries/${id}`);
  revalidatePath("/inquiries");
  redirect(withMsg(back, `日程未定 (${reason}) にしました。${nextContact ? `次回の連絡予定日 (${nextContact}) の朝に担当者へ知らせます。` : ""}日程が決まったら「日程を登録」で予定に入れてください。`));
}

/**
 * 問い合わせのみにする (お客様のご要望 2026-12-02 夜「■4」: 問い合わせだけで、見積・訪問などの対応に進まない問い合わせが未対応に残り続けないように)。
 * 履歴として残し (状態は完了・印 inquiryOnly に 誰・いつ・メモ・前の状態)、未対応・件数の知らせ・期限超過に含めない。
 * 日程の打ち合わせの依頼は完了にし、日程未定・次のアクションは外す。「対応を再開する」(clearInquiryOnly) で前の状態に戻せる
 */
export async function setInquiryOnly(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/inquiries/${id}`);
  const note = str(formData, "note").slice(0, 200);
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    if (inq.deleted) fail(back, "削除した問い合わせです。");
    if (isInquiryOnly(inq)) fail(back, "すでに「問い合わせのみ」です。");
    if (inq.status !== "new" && inq.status !== "in_progress") fail(back, `状態が「${INQUIRY_STATUS[inq.status].label}」の問い合わせは「問い合わせのみ」にできません (新規・対応中の問い合わせで選べます)。`);
    if (inq.quoteId && db.quotes.some((q) => q.id === inq.quoteId && !q.deleted)) fail(back, "見積のある問い合わせです。見積の画面で受注・失注を登録してください。");
    const now = nowIso();
    const before = { status: inq.status, nextAction: inq.nextAction ?? null, nextActionDue: inq.nextActionDue ?? null, scheduleHold: inq.scheduleHold ?? null };
    inq.inquiryOnly = { at: now, by: user.id, prevStatus: inq.status, ...(note ? { note } : {}) };
    inq.status = NO_ACTION_STATUS;
    inq.nextAction = undefined;
    inq.nextActionDue = undefined;
    inq.scheduleHold = undefined;
    inq.updatedAt = now;
    addAudit(db, {
      userId: user.id,
      action: "status",
      entity: "inquiry",
      entityId: inq.id,
      entityLabel: inq.number,
      summary: `「問い合わせのみ」にしました (履歴として残し、未対応に含めません)${note ? ` / ${note}` : ""}`,
      storeId: inq.storeId,
      changes: [
        { field: "status", before: before.status, after: inq.status },
        { field: "inquiryOnly", before: null, after: inq.inquiryOnly },
        ...(before.nextActionDue ? [{ field: "nextActionDue", before: before.nextActionDue, after: null }] : []),
        ...(before.scheduleHold ? [{ field: "scheduleHold", before: before.scheduleHold, after: null }] : []),
      ],
    });
    closeScheduleRequests(db, inq.id, user.id, `問い合わせのみ${note ? ` (${note})` : ""}`);
  });
  revalidatePath(`/inquiries/${id}`);
  revalidatePath("/inquiries");
  redirect(withMsg(back, "「問い合わせのみ」にしました。履歴として残り、未対応には含めません (「対応を再開する」で戻せます)。"));
}

/** 問い合わせのみを外す (対応を再開する。前の状態に戻す) */
export async function clearInquiryOnly(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/inquiries/${id}`);
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    if (inq.deleted) fail(back, "削除した問い合わせです。");
    if (!isInquiryOnly(inq)) fail(back, "「問い合わせのみ」ではありません。");
    const before = { status: inq.status, inquiryOnly: inq.inquiryOnly ?? null };
    const prev = inq.inquiryOnly?.prevStatus;
    inq.status = prev === "new" || prev === "in_progress" ? prev : "in_progress";
    inq.inquiryOnly = undefined;
    // 以前の「次の対応は不要」で登録した問い合わせは、詳細に残した文を外す (もう一度「問い合わせのみ」と判定しないように)
    inq.detail = (inq.detail ?? "")
      .split("\n")
      .filter((line) => !isInquiryOnly({ status: "closed", detail: line }))
      .join("\n");
    inq.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "status", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: "「問い合わせのみ」を外しました (対応を再開)", storeId: inq.storeId, changes: [{ field: "status", before: before.status, after: inq.status }, { field: "inquiryOnly", before: before.inquiryOnly, after: null }] });
  });
  revalidatePath(`/inquiries/${id}`);
  revalidatePath("/inquiries");
  redirect(withMsg(back, "「問い合わせのみ」を外しました。下の「次にやること」から対応を続けてください。"));
}

class HandledError extends Error {}

/**
 * 問い合わせ一覧の「対応済み」(お客様のご要望 2026-12-03「■10」: 対応したのに対応中として残っている問い合わせを、一覧で確認しながら片付ける)。
 * 状態は完了・印 inquiryOnly (done = true) に 誰・いつ・前の状態を残し、未対応・件数の知らせ・期限超過に含めない。
 * 開いたままの依頼は完了にする (依頼した人へのメンションはしない)。見積・受注・予定はそのまま。「元に戻す」(unmarkInquiryHandled) で前の状態へ。
 * 一覧の表示 (絞り込み・位置) を変えないよう、移動せずに結果を返す
 */
export async function markInquiryHandled(id: string): Promise<{ ok: boolean; error?: string; message?: string }> {
  const user = await requireActionUser();
  let label = "";
  try {
    await mutate((db) => {
      const inq = db.inquiries.find((x) => x.id === id);
      if (!inq || inq.deleted) throw new HandledError("問い合わせが見つかりません (削除された可能性があります)。画面を読み込み直してください。");
      if (!canEditCaseStore(user, inq.storeId)) throw new HandledError("この問い合わせを変更する権限がありません。");
      if (isInquiryHandled(inq)) throw new HandledError("すでに「対応済み」です。画面を読み込み直してください。");
      if (!canMarkHandled(inq, inquiryFlow(inq, flowIndex(db), new Date()).state)) throw new HandledError(`状態が「${INQUIRY_STATUS[inq.status].label}」の問い合わせです。画面を読み込み直してください。`);
      const now = nowIso();
      const before = { status: inq.status, nextActionDue: inq.nextActionDue ?? null, scheduleHold: inq.scheduleHold ?? null };
      inq.inquiryOnly = { at: now, by: user.id, prevStatus: inq.status, done: true };
      inq.status = NO_ACTION_STATUS;
      inq.nextAction = undefined;
      inq.nextActionDue = undefined;
      inq.scheduleHold = undefined;
      inq.updatedAt = now;
      label = inq.number;
      addAudit(db, {
        userId: user.id,
        action: "status",
        entity: "inquiry",
        entityId: inq.id,
        entityLabel: inq.number,
        summary: "「対応済み」にしました (問い合わせ一覧)",
        storeId: inq.storeId,
        changes: [
          { field: "status", before: before.status, after: inq.status },
          { field: "inquiryOnly", before: null, after: inq.inquiryOnly },
          ...(before.nextActionDue ? [{ field: "nextActionDue", before: before.nextActionDue, after: null }] : []),
          ...(before.scheduleHold ? [{ field: "scheduleHold", before: before.scheduleHold, after: null }] : []),
        ],
      });
      closeScheduleRequests(db, inq.id, user.id, "問い合わせを「対応済み」にしました", { all: true, quiet: true });
    });
  } catch (e) {
    if (e instanceof HandledError) return { ok: false, error: e.message };
    throw e;
  }
  revalidatePath("/inquiries");
  revalidatePath(`/inquiries/${id}`);
  return { ok: true, message: `${label} を「対応済み」にしました。` };
}

/** 「対応済み」を元に戻す (前の状態へ) */
export async function unmarkInquiryHandled(id: string): Promise<{ ok: boolean; error?: string; message?: string }> {
  const user = await requireActionUser();
  let label = "";
  try {
    await mutate((db) => {
      const inq = db.inquiries.find((x) => x.id === id);
      if (!inq || inq.deleted) throw new HandledError("問い合わせが見つかりません (削除された可能性があります)。画面を読み込み直してください。");
      if (!canEditCaseStore(user, inq.storeId)) throw new HandledError("この問い合わせを変更する権限がありません。");
      if (!isInquiryHandled(inq)) throw new HandledError("「対応済み」ではありません。画面を読み込み直してください。");
      const before = { status: inq.status, inquiryOnly: inq.inquiryOnly ?? null };
      const prev = inq.inquiryOnly?.prevStatus;
      inq.status = prev === "new" || prev === "in_progress" || prev === "quoted" ? prev : "in_progress";
      inq.inquiryOnly = undefined;
      inq.updatedAt = nowIso();
      label = inq.number;
      addAudit(db, { userId: user.id, action: "status", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: "「対応済み」を元に戻しました (対応を再開)", storeId: inq.storeId, changes: [{ field: "status", before: before.status, after: inq.status }, { field: "inquiryOnly", before: before.inquiryOnly, after: null }] });
    });
  } catch (e) {
    if (e instanceof HandledError) return { ok: false, error: e.message };
    throw e;
  }
  revalidatePath("/inquiries");
  revalidatePath(`/inquiries/${id}`);
  return { ok: true, message: `${label} を元の状態に戻しました。` };
}

/** 日程未定を外す (日程の打ち合わせを再開する) */
export async function clearInquiryScheduleHold(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/inquiries/${id}`);
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    if (!inq.scheduleHold) fail(back, "日程未定ではありません。");
    const before = inq.scheduleHold;
    inq.scheduleHold = undefined;
    inq.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: "日程未定を外しました (日程の打ち合わせを再開)", storeId: inq.storeId, changes: [{ field: "scheduleHold", before, after: null }] });
  });
  revalidatePath(`/inquiries/${id}`);
  revalidatePath("/inquiries");
  redirect(withMsg(back, "日程未定を外しました。"));
}

/**
 * 既存の案件に追加する (お客様のご要望 2026-11-24「追加 ④」: AI 相談などの問い合わせが、すでにある案件 (問い合わせ・見積・受注) の連絡だったとき)。
 * 2026-11-26「■4」「■5」から: 問い合わせは消さず (完了にもせず) 案件の問い合わせにする (Inquiry.caseId = 案件の ID。src/lib/case-group.ts)。
 * 問い合わせ一覧と案件の画面のどちらにも出る。内容は案件のやりとり (受注は経過メモにも) に残し、問い合わせの予定は案件の受注・見積の予定にもする (問い合わせのつながりは残す)。
 * 同じお客様の案件だけ。見積を作った問い合わせ・ほかの記録が追加されている案件の最初の問い合わせは追加しない。
 * caseKey = <種類>:<ID> (以前の形) か caseId = 案件の ID (どちらもその案件のどれかの記録の ID でよい)
 */
export async function mergeInquiryIntoCase(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/inquiries/${id}`;
  const key = str(formData, "caseKey");
  const targetRef = str(formData, "caseId") || key.split(":")[1] || "";
  if (!targetRef) fail(back, "追加する案件を選んでください。");
  let href = back;
  let label = "";
  let adoptNote = "";
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail("/inquiries", "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    if (!inq.customerId) fail(back, "先にお客様を紐づけてください (同じお客様の案件に追加します)。");
    if (inq.quoteId) fail(back, "見積を作成した問い合わせは、ほかの案件に追加できません。");
    const map = buildCaseMap(db);
    const own = map.caseOf(inq.id);
    // caseKey (<種類>:<ID>) で記録を選んだときは、その記録に内容を書き残す
    const found = caseForAdd(db, user, targetRef, map, { record: !str(formData, "caseId") && key.includes(":") });
    if ("error" in found) fail(back, found.error);
    let add: CaseAdd = found;
    if (add.caseId === own) fail(back, "この問い合わせの案件です。");
    if (add.customerId !== inq.customerId) {
      // 予定表 (スプレッドシート) から移行した仮のお客様の案件: 案件と予定をこの問い合わせのお客様の案件にする (お客様のご連絡 2026-11-27)
      const to = db.customers.find((c) => c.id === inq.customerId);
      const owner = add.customerId;
      const r = to && isPlaceholderCustomer(db.customers.find((c) => c.id === owner)) ? adoptPlaceholderCase(db, user, add.caseId, to) : undefined;
      if (!r?.adopted) fail(back, r?.error ?? "同じお客様の案件にだけ追加できます。");
      adoptNote = r.note ? ` ${r.note}` : "";
      add = { ...add, customerId: inq.customerId };
    }
    // この問い合わせから始まった案件にほかの記録 (追加した問い合わせ・見積・受注) があるときは、案件ごと動いてしまうので断る
    const ownMembers = own === inq.id ? map.members(own) : undefined;
    if (ownMembers && ownMembers.inquiries.length + ownMembers.quotes.length + ownMembers.orders.length > 1) fail(back, "この問い合わせの案件には、ほかの問い合わせ・見積・受注があるため、別の案件に追加できません。");
    const now = nowIso();
    label = `案件 ${add.number}`;
    href = add.href;
    // 問い合わせの内容を案件のやりとりに残す (案件のいちばん進んだ記録)
    const target = add.target;
    if (target) db.commLogs.push({ id: newId("cl"), customerId: inq.customerId, storeId: target.storeId, channel: inq.channel, direction: "inbound", subject: `問い合わせ ${inq.number}: ${inq.summary}`.slice(0, 120), body: inq.detail || inq.summary, at: inq.receivedAt, userId: user.id, relatedType: target.type, relatedId: target.id, contactName: inq.contactName });
    if (target?.type === "order") {
      const o = db.orders.find((x) => x.id === target.id)!;
      o.progressNotes.push({ id: newId("pn"), at: now, userId: user.id, kind: "note", body: `問い合わせ ${inq.number} (${CHANNEL_LABEL[inq.channel] ?? inq.channel}) をこの案件に追加しました: ${inq.summary}${inq.detail && inq.detail !== inq.summary ? `\n${inq.detail.slice(0, 1500)}` : ""}` });
      o.updatedAt = now;
    }
    // 問い合わせの予定は、案件の受注・見積の予定にもする (受注・見積の画面に出す。問い合わせのつながり inquiryId は残す)
    const order = target?.type === "order" ? db.orders.find((x) => x.id === target.id) : undefined;
    const quote = target?.type === "quote" ? db.quotes.find((x) => x.id === target.id) : order?.quoteId ? db.quotes.find((x) => x.id === order.quoteId) : undefined;
    for (const e of db.schedule) {
      if (e.inquiryId !== inq.id || e.orderId || e.quoteId) continue;
      if (order) e.orderId = order.id;
      if (quote) e.quoteId = quote.id;
      if (order || quote) e.updatedAt = now;
    }
    const before = { caseId: inq.caseId ?? null, status: inq.status };
    inq.caseId = add.caseId;
    // 案件に入れたので「対応中」(新規のままにしない)。完了・失注は変えない
    if (inq.status === "new") inq.status = "in_progress";
    inq.updatedAt = now;
    addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `既存の${label} (${add.title}) に追加しました`, storeId: inq.storeId, changes: [{ field: "caseId", before: before.caseId, after: add.caseId }, ...(before.status !== inq.status ? [{ field: "status", before: before.status, after: inq.status }] : [])] });
    if (target) addChangeNotice(db, user.id, caseTarget(db, target.id), "問い合わせの追加", [{ label: "問い合わせ", before: "(なし)", after: `${inq.number} ${inq.summary}`.slice(0, 200) }]);
  });
  revalidatePath(back);
  revalidatePath(href);
  revalidatePath("/inquiries");
  revalidatePath("/schedule");
  redirect(withMsg(href, `問い合わせを${label}に追加しました (問い合わせは一覧にも案件の画面にも残ります。内容はこの案件のやりとりにも残しました)。${adoptNote}`));
}

/**
 * 問い合わせの削除 (誤って登録したもの。お客様のご要望 2026-11-25。src/lib/inquiry-delete.ts)。確認の画面 (「本当に削除しますか？」) から呼ぶ。
 * 店長以上 (店長・本部・管理者) はすぐに削除、店舗スタッフは所属店舗の店長へ削除の申請 (承認で削除)。記録は残し、通常の一覧・集計には出さない
 */
export async function deleteInquiry(id: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), "/inquiries");
  const reason = [str(formData, "reasonChoice"), str(formData, "reason")].filter(Boolean).join(" / ").slice(0, 200);
  const db0 = getDb();
  const inq0 = db0.inquiries.find((x) => x.id === id);
  if (!inq0) fail(ret, "問い合わせが見つかりません。");
  const direct = canDeleteInquiryDirect(user, inq0.storeId);
  if (!direct && !canRequestInquiryDelete(user, inq0.storeId)) fail(ret, "この問い合わせを削除する権限がありません (その店舗の社員・店長・本部・管理者が削除できます)。");
  if (!reason) fail(ret, "削除の理由を選んでください (例: 誤って登録)。");
  let approvalId = "";
  let role = "";
  let events = 0;
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq) fail(ret, "問い合わせが見つかりません。");
    const blocker = inquiryDeleteBlocker(db, inq);
    if (blocker) fail(ret, blocker);
    const now = nowIso();
    if (direct) {
      events = applyInquiryDelete(db, inq, { by: user.id, at: now, reason });
      addAudit(db, { userId: user.id, action: "delete", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `問い合わせを削除 (${inq.summary.slice(0, 40)} · 理由: ${reason}${events ? ` · 予定 ${events} 件もあわせて削除` : ""})`, storeId: inq.storeId, changes: [{ field: "status", before: INQUIRY_STATUS[inq.deleted!.prevStatus].label, after: "削除済み" }] });
      return;
    }
    if (pendingInquiryDelete(db, inq.id)) fail(ret, "この問い合わせはすでに削除を申請しています (店長の承認待ち)。");
    const r = approverRole(db.users, inq.storeId, false, user.id);
    role = r;
    approvalId = newId("ap");
    db.approvals.push({ id: approvalId, type: "inquiry_delete", targetId: inq.id, title: `${inq.number} ${inq.summary.slice(0, 40)}`, amount: 0, storeId: inq.storeId, requestedBy: user.id, requiredRole: r, status: "pending", requestComment: reason, createdAt: now });
    addAudit(db, { userId: user.id, action: "submit", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `問い合わせの削除を申請 (理由: ${reason})`, storeId: inq.storeId });
  });
  revalidatePath("/inquiries");
  revalidatePath("/schedule");
  if (approvalId) {
    await notifyNewApprovals([approvalId], user.id);
    redirect(withMsg(`/inquiries/${id}`, `${inq0.number} の削除を${role === "admin" ? "管理者" : "店長"}へ申請しました。承認されると削除されます。`));
  }
  redirect(withMsg(ret.startsWith(`/inquiries/${id}`) ? "/inquiries" : ret, `${inq0.number} を削除しました${events ? ` (予定 ${events} 件もあわせて削除)` : ""}。一覧には出ませんが、検索すると「削除済み」として確認できます。`));
}

/** 削除した問い合わせを元に戻す (管理者。消した予定は戻さない) */
export async function restoreDeletedInquiry(id: string) {
  const user = await requireActionUser();
  const back = `/inquiries/${id}`;
  if (!canRestoreInquiry(user)) fail(back, "削除した問い合わせを元に戻せるのは管理者です。");
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === id);
    if (!inq?.deleted) fail(back, "削除されていない問い合わせです。");
    const prev = inq.deleted.prevStatus;
    restoreInquiry(inq, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: "削除した問い合わせを元に戻しました", storeId: inq.storeId, changes: [{ field: "status", before: "削除済み", after: INQUIRY_STATUS[prev].label }] });
  });
  revalidatePath("/inquiries");
  redirect(withMsg(back, "問い合わせを元に戻しました (あわせて削除した予定は戻りません)。"));
}

/** 進行中の案件に追加した問い合わせの種類を直す (予定表の小さな画面の「追加問い合わせ」。お客様のご要望 2026-11-28「■5」) */
export async function setInquiryAddKind(inquiryId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `/inquiries/${inquiryId}`);
  const kind = parseAddKind(str(formData, "addKind"));
  if (!kind) fail(back, "種類を選んでください。");
  let number = "";
  await mutate((db) => {
    const inq = db.inquiries.find((x) => x.id === inquiryId);
    if (!inq) fail(back, "問い合わせが見つかりません。");
    assertCaseStore(user, inq.storeId, back);
    const before = inq.addKind ?? null;
    if (before === kind) fail(back, "変更はありませんでした。");
    inq.addKind = kind;
    inq.updatedAt = nowIso();
    number = inq.number;
    addAudit(db, { userId: user.id, action: "update", entity: "inquiry", entityId: inq.id, entityLabel: inq.number, summary: `追加の問い合わせの種類を「${ADD_KIND[kind].label}」に変更`, storeId: inq.storeId, changes: [{ field: "addKind", before, after: kind }] });
  });
  revalidatePath("/schedule");
  redirect(withMsg(back, `問い合わせ ${number} を「${ADD_KIND[kind].label}」にしました。${kind === "schedule" ? "予定表の画面の「追加問い合わせ」には出しません。" : ""}`));
}

