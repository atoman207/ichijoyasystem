"use server";

import { isFillingBlank } from "@/lib/customer-basics";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, diffChanges, getDb, mutate, newId, nowIso, nextCustomerCode } from "@/lib/db/store";
import type { Customer, Database, User } from "@/lib/db/types";
import { approverRole, canApplyCustomerChange, canDeleteCustomerDirect, canEditCaseStore, canRequestCustomerDelete, canSeeAllStores } from "@/lib/auth/permissions";
import { customerDeleteBlocker, pendingCustomerDelete } from "@/lib/customer-delete";
import { runCustomerDelete } from "@/lib/customer-delete-run";
import { canLinkToCustomer } from "@/lib/customer-link";
import { candidateLabel, findDuplicateCustomers, linkCandidates, needsConfirmation, type DuplicateInput, type DuplicateResult } from "@/lib/duplicates";
import { userCanCreateCustomer } from "@/lib/ops-settings";
import { CHANNEL_LABEL } from "@/lib/constants";
import { approvalSettings, CUSTOMER_IMPORTANT_FIELDS } from "@/lib/approval-rules";
import { fieldLabel } from "@/lib/field-labels";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { mentionNotices } from "@/lib/notify/events";
import { sendAndRecord } from "@/lib/notify/send";
import { addCustomerChangeNotice, noticeChanges } from "@/lib/customer-change-notice";
import { contactLine, otherPhonesOf, parseContacts, parsePersons, personsOf } from "@/lib/customer-contacts";
import { keepUsedPersons } from "@/lib/case-person";
import { assertCaseStore, assertStore, choice, fail, requireActionUser, resolveStoreId, safeReturn, str, withMsg } from "./guards";
import { propagateCustomerAddress } from "@/lib/maps/store";
import { postalForSave } from "@/lib/postal/lookup";
import { addressForSave } from "@/lib/address-save";
import { kanaForSave } from "@/lib/kana";
import { hasLegalForm } from "@/lib/company-name";
import { syncCustomerRequests } from "@/lib/inquiry-request-sync";
import { customerFaxForSave, isFaxContact } from "@/lib/customer-fax";
import { normFax } from "@/lib/fax/numbers";

function parseTags(s: string): string[] {
  return s.split(/[,、\s]+/).map((t) => t.trim()).filter(Boolean);
}

/** 重複候補の表示用 (他店舗の顧客は、変更できる店舗でなければリンクを付けない。店長は全店舗) */
export interface DuplicateRow {
  id: string;
  code: string;
  name: string;
  storeName: string;
  area?: string;
  reasons: string[];
  level: "high" | "check" | "name";
  href?: string;
}
export interface DuplicateReport {
  rows: DuplicateRow[];
  /** 確認のうえで登録する必要があるか */
  blocking: boolean;
  sameNameTotal: number;
}

function toReport(db: Database, user: User, r: DuplicateResult): DuplicateReport {
  const store = (id: string) => db.stores.find((s) => s.id === id)?.name ?? id;
  const row = (level: DuplicateRow["level"]) => (m: DuplicateResult["high"][number]): DuplicateRow => ({
    id: m.id,
    code: m.code,
    name: m.name,
    storeName: store(m.storeId),
    area: m.area,
    reasons: m.reasons,
    level,
    href: canEditCaseStore(user, m.storeId) ? `/customers/${m.id}` : undefined,
  });
  return { rows: [...r.high.map(row("high")), ...r.check.map(row("check")), ...r.sameName.map(row("name"))], blocking: needsConfirmation(r), sameNameTotal: r.sameNameTotal };
}

function duplicateInput(formData: FormData): DuplicateInput {
  return { name: str(formData, "name"), kana: str(formData, "kana"), phone: str(formData, "phone"), email: str(formData, "email"), postalCode: str(formData, "postalCode"), address: str(formData, "address"), otherPhones: [...parseContacts(str(formData, "contacts"), () => "x"), ...parsePersons(str(formData, "persons"), () => "x").persons].map((c) => c.phone).filter(Boolean) };
}

const contactsOf = (formData: FormData) => parseContacts(str(formData, "contacts"), () => newId("cc"));
/** 法人・施設の先方の担当者 (お客様のご要望 2026-12-03)。欄のないフォームは undefined = 今の値を残す */
function personsFromForm(formData: FormData, back: string) {
  if (!formData.has("persons")) return undefined;
  const r = parsePersons(str(formData, "persons"), () => newId("cc"));
  if (r.error) fail(back, r.error);
  return r.persons;
}
/** 変更履歴用 (連絡先は 1 件 1 行の文字にする) */
const contactLines = (c: Pick<Customer, "contacts">) => otherPhonesOf(c).map(contactLine);
const personLines = (c: Pick<Customer, "contacts">) => personsOf(c).map(contactLine);

/** 顧客登録・編集の画面から呼ぶ: 入力中の内容と既存顧客 (全店舗) の重複候補 */
export async function checkCustomerDuplicates(input: DuplicateInput, excludeId?: string): Promise<DuplicateReport> {
  const user = await requireActionUser();
  const db = getDb();
  const clean = (v: unknown) => String(v ?? "").slice(0, 200);
  const r = findDuplicateCustomers(db, { name: clean(input.name), kana: clean(input.kana), phone: clean(input.phone), email: clean(input.email), postalCode: clean(input.postalCode), address: clean(input.address), otherPhones: Array.isArray(input.otherPhones) ? input.otherPhones.slice(0, 20).map(clean) : [] }, excludeId);
  return toReport(db, user, r);
}

/**
 * 問い合わせの登録 (手入力) のお客様の候補: 電話番号・番地まで同じ住所・会社名の一致だけ (お客様のご要望 2026-12-04「■1」。
 * 名字・町名だけの一致は出さない。登録のときの確認 (actions/inquiries.ts の createInquiry) も同じ linkCandidates)
 */
export async function checkInquiryCustomerCandidates(input: DuplicateInput, excludeId?: string): Promise<DuplicateReport> {
  const user = await requireActionUser();
  const db = getDb();
  const clean = (v: unknown) => String(v ?? "").slice(0, 200);
  const r = findDuplicateCustomers(db, { name: clean(input.name), kana: clean(input.kana), phone: clean(input.phone), email: clean(input.email), postalCode: clean(input.postalCode), address: clean(input.address), otherPhones: Array.isArray(input.otherPhones) ? input.otherPhones.slice(0, 20).map(clean) : [] }, excludeId);
  return toReport(db, user, linkCandidates(r));
}

export async function createCustomer(formData: FormData) {
  const user = await requireActionUser();
  if (!userCanCreateCustomer(getDb(), user)) fail("/customers/new", "顧客の新規登録は事務担当が行います (設定で店長にも許可できます)。事務担当に登録を依頼してください。");
  const name = str(formData, "name");
  if (!name) fail("/customers/new", "氏名・会社名は必須です。");
  const storeId = resolveStoreId(user, str(formData, "storeId"));
  assertStore(user, storeId, "/customers/new");
  const id = newId("cust");
  const confirmed = str(formData, "confirmDuplicate") === "1";
  const persons = personsFromForm(formData, "/customers/new") ?? [];
  const faxIn = customerFaxForSave(str(formData, "fax"));
  if (faxIn.error) fail("/customers/new", faxIn.error);
  await mutate((db) => {
    // 既存顧客との重複確認 (画面で確認済みでなければ登録しない)
    const dup = findDuplicateCustomers(db, duplicateInput(formData));
    if (needsConfirmation(dup) && !confirmed) {
      fail("/customers/new", `既存の顧客と重複している可能性があります (${candidateLabel(dup)})。同じお客様でないことを確認し、「確認したうえで新規に登録する」にチェックしてください。`);
    }
    const dupNote = needsConfirmation(dup) ? ` · 重複候補 ${candidateLabel(dup)} を確認済み` : "";
    const code = nextCustomerCode(db);
    const now = nowIso();
    // 住所は市・郡から (県外は県名から) の正式な書き方で登録する (お客様のご要望 2026-12-01「■3」。src/lib/address-save.ts)
    const address = addressForSave(db, str(formData, "address"), { storeId, postalCode: str(formData, "postalCode") });
    const c: Customer = {
      id,
      code,
      name,
      kana: kanaForSave(str(formData, "kana")),
      // 法人格の書かれた名前 ((株)・有限会社など) は、種別を選び忘れても法人・施設で登録する (お客様のご要望 2026-12-03「■1」)
      type: hasLegalForm(name) ? "corporate" : choice(formData, "type", ["individual", "corporate"] as const, "individual"),
      phone: str(formData, "phone"),
      email: str(formData, "email") || undefined,
      lineId: str(formData, "lineId") || undefined,
      fax: faxIn.fax,
      // 郵便番号が空なら住所から (お客様のご要望 2026-11-24「①」。src/lib/postal/lookup.ts)
      postalCode: postalForSave(address, str(formData, "postalCode")),
      address,
      storeId,
      assignedUserId: str(formData, "assignedUserId") || user.id,
      preferredChannel: choice(formData, "preferredChannel", CHANNEL_LABEL, "phone"),
      firstContactChannel: choice(formData, "firstContactChannel", CHANNEL_LABEL, "phone"),
      tags: parseTags(str(formData, "tags")),
      notes: str(formData, "notes"),
      createdAt: now,
      updatedAt: now,
      contacts: [...contactsOf(formData), ...persons],
      tradeStopped: str(formData, "tradeStopped") === "1" || undefined,
      tradeStopNote: str(formData, "tradeStopNote") || undefined,
      representative: str(formData, "representative").slice(0, 100) || undefined,
    };
    if (!c.contacts?.length) delete c.contacts;
    if (!c.representative) delete c.representative;
    if (!c.fax) delete c.fax;
    db.customers.push(c);
    // 登録した内容も変更履歴に残す (お客様のご要望 2026-12-01「■4」: いつ・誰が・何を登録したか)。顧客の登録は承認・お知らせなし
    const registered = diffChanges({} as Customer, c, ["name", "kana", "type", "phone", "fax", "email", "postalCode", "address", "representative"])
      .filter((x) => x.after !== undefined && x.after !== null && x.after !== "")
      .map((x) => ({ ...x, before: null }));
    if (otherPhonesOf(c).length) registered.push({ field: "contacts", before: null, after: contactLines(c) });
    if (personsOf(c).length) registered.push({ field: "persons", before: null, after: personLines(c) });
    addAudit(db, { userId: user.id, action: "create", entity: "customer", entityId: id, entityLabel: `${c.code} ${c.name}`, summary: `顧客を登録 (${c.name})${dupNote}`, storeId, changes: registered });
  });
  revalidatePath("/customers");
  const returnTo = safeReturn(str(formData, "returnTo"), "");
  if (returnTo) redirect(withMsg(`${returnTo}${returnTo.includes("?") ? "&" : "?"}customerId=${id}`, "顧客を登録しました。"));
  redirect(withMsg(`/customers/${id}`, "顧客を登録しました。関連する画面にも即時反映されます。"));
}

/**
 * 顧客情報の更新。すぐに反映して、変更前と変更後を変更履歴に残す (誰が変更しても。お客様のご要望 2026-12-01「■4」)。
 * 重要な情報 (氏名・フリガナ・区分・電話・ほかの電話番号・メール・郵便番号・住所) の変更は社内連絡で知らせる
 * (店舗スタッフ → 担当店舗の店長・本部・管理者、店長 → 本部・管理者、本部・管理者 → 知らせない。src/lib/customer-change-notice.ts)。
 * 設定 → 承認ルール で「顧客の重要情報の変更に承認を必要とする」をオンにしたときだけ、店長・管理者以外の重要な情報の変更を
 * 「顧客の重要情報の変更」の承認依頼にする (承認されたら反映。既定はオフ)
 */
export async function updateCustomer(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/customers/${id}/edit`;
  const persons = personsFromForm(formData, back);
  // FAX 番号 (欄のないフォームでは今の値を残す。お客様のご要望 2026-12-13「■5」)
  const faxIn = formData.has("fax") ? customerFaxForSave(str(formData, "fax")) : undefined;
  if (faxIn?.error) fail(back, faxIn.error);
  let message = "顧客情報を更新しました。関連する問い合わせ・見積・案件にも反映されます。";
  let approvalId = "";
  let propagated = { orders: 0, events: 0 };
  // mutate の中で入れる (先に undefined で型を決めると、TypeScript が「ずっと undefined」とみなすため as で決める)
  let notice = undefined as ReturnType<typeof addCustomerChangeNotice>;
  await mutate((db) => {
    const c = db.customers.find((x) => x.id === id);
    if (!c) fail("/customers", "顧客が見つかりません。");
    // 店長はほかの店舗のお客様も変更できる (permissions.ts の canEditCaseStore)
    assertCaseStore(user, c.storeId, back);
    const before = { ...c };
    // 変えた住所だけ正式な書き方にそろえる (住所に触れていない保存で、重要な情報の変更の申請にならないように)
    const typedAddress = str(formData, "address");
    const address = typedAddress === c.address ? c.address : addressForSave(db, typedAddress, { storeId: c.storeId, postalCode: str(formData, "postalCode") });
    const next: Customer = {
      ...c,
      name: str(formData, "name") || c.name,
      kana: kanaForSave(str(formData, "kana")),
      type: choice(formData, "type", ["individual", "corporate"] as const, c.type),
      phone: str(formData, "phone"),
      email: str(formData, "email") || undefined,
      lineId: str(formData, "lineId") || undefined,
      fax: faxIn ? faxIn.fax : c.fax,
      // 郵便番号が空なら住所から。住所を変えたら、前の住所から自動で入れた郵便番号も入れ直す
      postalCode: postalForSave(address, str(formData, "postalCode"), c),
      address,
      // 担当店舗の変更は全店舗ロールだけ (店長がほかの店舗のお客様を変更しても、お客様の店舗は変えない)
      storeId: canSeeAllStores(user) ? resolveStoreId(user, str(formData, "storeId"), c.storeId) : c.storeId,
      assignedUserId: str(formData, "assignedUserId") || c.assignedUserId,
      preferredChannel: choice(formData, "preferredChannel", CHANNEL_LABEL, c.preferredChannel),
      tags: parseTags(str(formData, "tags")),
      notes: str(formData, "notes"),
      // 担当者は、案件で使われている人を消したときは「使わない」にして残す (過去の案件の表示のため)
      contacts: [...(formData.has("contacts") ? contactsOf(formData) : otherPhonesOf(c)), ...(persons ? keepUsedPersons(db, c.id, personsOf(c), persons) : personsOf(c))],
      tradeStopped: str(formData, "tradeStopped") === "1" || undefined,
      tradeStopNote: str(formData, "tradeStopNote") || undefined,
      // 画面に欄がないフォーム (受付・問い合わせからの登録など) では今の値を残す
      representative: formData.has("representative") ? str(formData, "representative").slice(0, 100) || undefined : c.representative,
    };
    // 「ほかの電話番号」に「FAX」として登録していた番号を FAX 番号の欄に入れたら、ほかの電話番号からは外す (二重にしない)
    if (next.fax && next.contacts) next.contacts = next.contacts.filter((x) => !(isFaxContact(x) && normFax(x.phone) === normFax(next.fax)));
    if (!next.contacts?.length) next.contacts = undefined;
    // 空だった基本情報に入れる (お名前未確認 → お名前を含む) のは追記なので承認を通さない (お客様のご確認 2026-11-29。src/lib/customer-basics.ts)
    const important = diffChanges(before, next, [...CUSTOMER_IMPORTANT_FIELDS]).filter((x) => !isFillingBlank(x.field, x.before));
    const needsApproval = important.length > 0 && approvalSettings(db).customerChange && !canApplyCustomerChange(user, c.storeId);
    if (needsApproval && db.approvals.some((a) => a.type === "customer_change" && a.targetId === c.id && a.status === "pending")) {
      fail(back, "このお客様には承認待ちの変更があります。承認・差戻しの後にもう一度変更してください。");
    }
    // 承認が必要な項目は元の値のまま残し、ほかの項目だけをすぐに反映する
    const applied: Customer = needsApproval ? { ...next, ...Object.fromEntries(important.map((x) => [x.field, before[x.field as keyof Customer]])) } : next;
    Object.assign(c, applied);
    // 住所が変わったら、施工場所がお客様の住所と同じ進行中の受注と、お客様の場所に合わせている今後の予定にも反映する
    if (before.address !== c.address) propagated = propagateCustomerAddress(db, user, c, before.address);
    // お名前を直したら、このお客様の問い合わせの依頼 (チャットの「要対応」の太文字の件名) のお名前もそろえる (お客様のご要望 2026-12-07「■1」)
    if (before.name !== c.name) syncCustomerRequests(db, c.id, before.name, user.id, nowIso());
    const changes = diffChanges(before, c, ["name", "kana", "type", "phone", "fax", "email", "lineId", "postalCode", "address", "storeId", "assignedUserId", "preferredChannel", "tags", "notes", "tradeStopped", "tradeStopNote", "representative"]);
    const contactsBefore = contactLines(before);
    const contactsAfter = contactLines(c);
    if (JSON.stringify(contactsBefore) !== JSON.stringify(contactsAfter)) changes.push({ field: "contacts", before: contactsBefore, after: contactsAfter });
    if (JSON.stringify(personLines(before)) !== JSON.stringify(personLines(c))) changes.push({ field: "persons", before: personLines(before), after: personLines(c) });
    if (changes.length) {
      c.updatedAt = nowIso();
      addAudit(db, { userId: user.id, action: "update", entity: "customer", entityId: id, entityLabel: `${c.code} ${c.name}`, summary: `顧客情報を更新 (${changes.map((x) => fieldLabel("customer", x.field)).join("・")})`, storeId: c.storeId, changes });
      // 重要な情報の変更のお知らせ (店舗スタッフ → 担当店舗の店長・本部・管理者 / 店長 → 本部・管理者 / 本部・管理者 → なし)
      notice = addCustomerChangeNotice(db, user, c, noticeChanges(changes, isFillingBlank), { reason: str(formData, "changeReason").slice(0, 200) || undefined, now: c.updatedAt });
      if (notice) message += ` 変更は${user.role === "store_manager" ? "本部・管理者" : "担当店舗の店長・本部・管理者"}にお知らせしました。`;
    }
    if (needsApproval) {
      const role = approverRole(db.users, c.storeId, false, user.id);
      approvalId = newId("ap");
      db.approvals.push({
        id: approvalId,
        type: "customer_change",
        targetId: c.id,
        title: `${c.code} ${before.name} 様`,
        amount: 0,
        storeId: c.storeId,
        requestedBy: user.id,
        requiredRole: role,
        status: "pending",
        requestComment: str(formData, "changeReason") || undefined,
        changes: important,
        createdAt: nowIso(),
      });
      addAudit(db, { userId: user.id, action: "submit", entity: "customer", entityId: id, entityLabel: `${c.code} ${before.name}`, summary: `顧客の重要情報の変更を申請 (${important.map((x) => fieldLabel("customer", x.field)).join("・")} / ${role === "admin" ? "管理者" : "店長"}承認)`, storeId: c.storeId, changes: important });
      message = `${important.map((x) => fieldLabel("customer", x.field)).join("・")} の変更を${role === "admin" ? "管理者" : "店長"}へ申請しました。承認後に反映されます。${changes.length ? "そのほかの項目は反映しました。" : ""}`;
    } else if (!changes.length) {
      fail(back, "変更はありませんでした。");
    }
  });
  await notifyNewApprovals(approvalId ? [approvalId] : [], user.id);
  const sent = notice;
  if (sent) {
    // 社内連絡のメンション (チャットの「要対応」・プッシュ通知・各自の設定のメール)
    const db = getDb();
    const t = db.threads.find((x) => x.id === sent.thread.id);
    if (t) await sendAndRecord(mentionNotices(db, t, sent.message, `${user.name} さんが顧客情報を変更しました (お知らせ)。`), user.id);
  }
  if (propagated.orders || propagated.events) message += ` 新しい住所を進行中の案件 ${propagated.orders} 件・今後の予定 ${propagated.events} 件にも反映しました (個別に場所を指定した予定は変えていません)。`;
  revalidatePath("/customers");
  revalidatePath(`/customers/${id}`);
  if (propagated.orders || propagated.events) revalidatePath("/", "layout");
  // 問い合わせ・依頼の画面の「お名前・電話・住所を直す」から開いたときは、その画面に戻る
  redirect(withMsg(safeReturn(str(formData, "returnTo"), `/customers/${id}`), message));
}

const RELATED_TYPES = ["inquiry", "quote", "order", "invoice"] as const;

export async function addCommLog(customerId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/customers/${customerId}`;
  const body = str(formData, "body");
  if (!body) fail(back, "対応内容を入力してください。");
  await mutate((db) => {
    const c = db.customers.find((x) => x.id === customerId);
    if (!c) fail("/customers", "顧客が見つかりません。");
    assertCaseStore(user, c.storeId, back);
    const relatedType = choice(formData, "relatedType", [...RELATED_TYPES, ""] as const, "") || undefined;
    const relatedId = relatedType ? str(formData, "relatedId") || undefined : undefined;
    const channel = choice(formData, "channel", CHANNEL_LABEL, "phone");
    db.commLogs.push({
      id: newId("cl"),
      customerId,
      storeId: c.storeId,
      channel,
      direction: str(formData, "direction") === "inbound" ? "inbound" : "outbound",
      subject: str(formData, "subject") || body.slice(0, 20),
      body,
      at: nowIso(),
      userId: user.id,
      relatedType,
      relatedId,
      contactName: str(formData, "contactName") || undefined,
    });
    c.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "create", entity: "comm", entityId: customerId, entityLabel: `${c.code} ${c.name}`, summary: `やりとりを記録 (${CHANNEL_LABEL[channel]} / ${str(formData, "subject") || body.slice(0, 20)})`, storeId: c.storeId });
  });
  revalidatePath(back);
  const returnTo = safeReturn(str(formData, "returnTo"), back);
  redirect(withMsg(returnTo, "対応履歴を記録しました。"));
}

/**
 * 顧客の削除 (二重に登録した・誤って登録したお客様。お客様のご要望 2026-11-27。src/lib/customer-delete.ts)。確認の画面 (「本当に削除しますか？」) から呼ぶ。
 * 売上の紐付いたお客様は削除しない。記録があれば残すほうのお客様 (targetId) に移してから削除する。
 * 店長以上 (店長・本部・管理者) はすぐに削除、店舗スタッフは所属店舗の店長へ削除の申請 (承認で削除)
 */
export async function deleteCustomer(id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/customers/${id}`;
  const reason = [str(formData, "reasonChoice"), str(formData, "reason")].filter(Boolean).join(" / ").slice(0, 200);
  const targetId = str(formData, "targetId") || undefined;
  const db0 = getDb();
  const c0 = db0.customers.find((x) => x.id === id);
  if (!c0) fail("/customers", "顧客が見つかりません (すでに削除された可能性があります)。");
  const direct = canDeleteCustomerDirect(user, c0.storeId);
  if (!direct && !canRequestCustomerDelete(user, c0.storeId)) fail(back, "このお客様を削除する権限がありません (そのお客様の店舗の社員・店長・本部・管理者が削除できます)。");
  if (!reason) fail(back, "削除の理由を選んでください (例: 二重に登録)。");
  const t0 = targetId ? db0.customers.find((x) => x.id === targetId) : undefined;
  if (t0 && !canLinkToCustomer(db0, user, t0)) fail(back, "統合先に選んだお客様を見る権限がありません。");
  let approvalId = "";
  let role = "";
  let moved = 0;
  let toLabel = "";
  await mutate((db) => {
    const c = db.customers.find((x) => x.id === id);
    if (!c) fail("/customers", "顧客が見つかりません (すでに削除された可能性があります)。");
    const to = targetId ? db.customers.find((x) => x.id === targetId) : undefined;
    const blocker = customerDeleteBlocker(db, c, to, targetId);
    if (blocker) fail(back, blocker);
    const now = nowIso();
    toLabel = to ? `${to.code} ${to.name} 様` : "";
    if (direct) {
      moved = runCustomerDelete(db, c, to, { actorId: user.id, at: now, reason }).movedTotal;
      return;
    }
    if (pendingCustomerDelete(db, c.id)) fail(back, "このお客様はすでに削除を申請しています (店長の承認待ち)。");
    const r = approverRole(db.users, c.storeId, false, user.id);
    role = r;
    approvalId = newId("ap");
    db.approvals.push({
      id: approvalId,
      type: "customer_delete",
      targetId: c.id,
      title: `${c.code} ${c.name} 様${to ? ` (→ ${to.code} ${to.name} 様に統合)` : ""}`,
      amount: 0,
      storeId: c.storeId,
      requestedBy: user.id,
      requiredRole: r,
      status: "pending",
      requestComment: reason,
      changes: to ? [{ field: "mergeInto", before: null, after: to.id }] : undefined,
      createdAt: now,
    });
    addAudit(db, { userId: user.id, action: "submit", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: `顧客の削除を申請 (${to ? `記録を ${to.code} ${to.name} 様に移して削除 · ` : ""}理由: ${reason})`, storeId: c.storeId });
  });
  revalidatePath("/customers");
  if (approvalId) {
    await notifyNewApprovals([approvalId], user.id);
    revalidatePath(back);
    redirect(withMsg(back, `${c0.code} ${c0.name} 様の削除を${role === "admin" ? "管理者" : "店長"}へ申請しました。承認されると${toLabel ? `記録を ${toLabel}に移して` : ""}削除されます。`));
  }
  revalidatePath("/", "layout");
  if (targetId) redirect(withMsg(`/customers/${targetId}`, `${c0.code} ${c0.name} 様を削除しました。${moved ? `記録 ${moved} 件をこのお客様 (${toLabel}) に移しました。` : ""}削除したお客様の画面のリンクは、このお客様の画面に移ります。`));
  redirect(withMsg("/customers", `${c0.code} ${c0.name} 様を削除しました。誰がいつ削除したかは変更履歴に残ります。`));
}
