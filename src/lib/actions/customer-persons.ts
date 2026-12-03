"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { Customer, CustomerContact, User } from "@/lib/db/types";
import { addCustomerPerson, casePersonOf, setCasePerson, usedPersonIds } from "@/lib/case-person";
import { canLinkToCustomer } from "@/lib/customer-link";
import { activePersons, contactLine, personFrom, personName, personOption, personsOf } from "@/lib/customer-contacts";
import { siteChainOf } from "@/lib/maps/case-site";
import { assertCaseStore, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 法人・施設の先方の担当者 (お客様のご要望 2026-12-03)。登録・変更は顧客の情報と同じ権限 (canEditCaseStore = 有効な社員。変更履歴に残す)。
 * 案件の担当者の選択は金額・契約に関わらないので承認なし。入金完了などの案件も、先方の担当者だけは直せる (過去の案件の確認のため)
 */

export interface PersonChoice {
  id: string;
  label: string;
}

/** 登録の画面 (見積・問い合わせ) でお客様を選んだとき: 法人か・担当者の一覧 */
export async function loadCustomerPersons(customerId: string): Promise<{ corporate: boolean; persons: PersonChoice[] } | null> {
  const user = await requireActionUser();
  const db = getDb();
  const c = db.customers.find((x) => x.id === String(customerId ?? ""));
  if (!c || !canLinkToCustomer(db, user, c)) return null;
  return { corporate: c.type === "corporate", persons: activePersons(c).map((p) => ({ id: p.id, label: personOption(p) })) };
}

const label = (c: Customer) => `${c.code} ${c.name}`;
const revalidate = (customerId: string) => {
  revalidatePath(`/customers/${customerId}`);
  revalidatePath("/cases");
  revalidatePath("/orders");
  revalidatePath("/quotes");
};

function auditPersons(db: Parameters<typeof addAudit>[0], user: User, c: Customer, before: string[], summary: string) {
  addAudit(db, { userId: user.id, action: "update", entity: "customer", entityId: c.id, entityLabel: label(c), summary, storeId: c.storeId, changes: [{ field: "persons", before, after: personsOf(c).map(contactLine) }] });
}

/** 担当者の登録・変更 (顧客の画面の「先方の担当者」)。personId があれば変更 */
export async function saveCustomerPerson(customerId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `/customers/${customerId}#persons`);
  const personId = str(formData, "personId");
  const r = personFrom({ id: personId, name: str(formData, "personName"), kana: str(formData, "personKana"), title: str(formData, "personTitle"), phone: str(formData, "personPhone"), email: str(formData, "personEmail"), note: str(formData, "personNote") }, () => newId("cc"));
  if (r.error) fail(ret, r.error);
  if (!r.person) fail(ret, "担当者の氏名・携帯電話番号・メールアドレスのどれかを入力してください。");
  const next: CustomerContact = r.person;
  let message = "";
  await mutate((db) => {
    const c = db.customers.find((x) => x.id === customerId);
    if (!c) fail("/customers", "顧客が見つかりません。");
    assertCaseStore(user, c.storeId, ret);
    const before = personsOf(c).map(contactLine);
    if (personId) {
      const cur = personsOf(c).find((p) => p.id === personId);
      if (!cur) fail(ret, "担当者が見つかりません。画面を開き直してください。");
      if (cur.inactive) next.inactive = true;
      c.contacts = (c.contacts ?? []).map((p) => (p.id === personId ? next : p));
      if (JSON.stringify(before) === JSON.stringify(personsOf(c).map(contactLine)) && cur.kana === next.kana) fail(ret, "変更はありませんでした。");
      auditPersons(db, user, c, before, `先方の担当者を変更: ${personName(next)}`);
      message = `担当者 ${personName(next)}の情報を変更しました。`;
    } else {
      const a = addCustomerPerson(c, next);
      if (a.error) fail(ret, a.error);
      auditPersons(db, user, c, before, a.added ? `先方の担当者を登録: ${personName(a.person)}` : `先方の担当者の情報を追加: ${personName(a.person)}`);
      message = a.added ? `担当者 ${personName(a.person)}を登録しました。` : `同じ担当者 ${personName(a.person)}が登録済みのため、足りない項目だけを追加しました。`;
    }
    c.updatedAt = nowIso();
  });
  revalidate(customerId);
  redirect(withMsg(ret, message));
}

/** 使わない (退職・異動など) / 使う / 削除 (案件で使われている担当者は「使わない」にする) */
export async function setCustomerPersonState(customerId: string, personId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `/customers/${customerId}#persons`);
  const op = str(formData, "op");
  let message = "";
  await mutate((db) => {
    const c = db.customers.find((x) => x.id === customerId);
    if (!c) fail("/customers", "顧客が見つかりません。");
    assertCaseStore(user, c.storeId, ret);
    const cur = personsOf(c).find((p) => p.id === personId);
    if (!cur) fail(ret, "担当者が見つかりません。画面を開き直してください。");
    const before = personsOf(c).map(contactLine);
    const name = personName(cur);
    if (op === "remove" && !usedPersonIds(db, c.id).has(personId)) {
      c.contacts = (c.contacts ?? []).filter((p) => p.id !== personId);
      message = `担当者 ${name}を削除しました。`;
    } else if (op === "remove" || op === "inactive") {
      cur.inactive = true;
      message = op === "remove" ? `担当者 ${name}は案件で使われているため、「使わない」にしました (案件の表示には残ります)。` : `担当者 ${name}を「使わない」にしました (案件の選択に出しません。今までの案件の表示には残ります)。`;
    } else {
      delete cur.inactive;
      message = `担当者 ${name}を、案件で選べるようにしました。`;
    }
    c.updatedAt = nowIso();
    auditPersons(db, user, c, before, message.replace(/。$/, ""));
  });
  revalidate(customerId);
  redirect(withMsg(ret, message));
}

/** 案件の先方の担当者を選ぶ (見積・受注・問い合わせ・案件の画面)。customerPersonId = ID / "new" / "" (選ばない)。whole = 1 は案件のすべての記録 */
export async function saveCasePerson(recordId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), "/cases");
  let message = "";
  let customerId = "";
  await mutate((db) => {
    const chain = siteChainOf(db, recordId);
    const rec = chain.order ?? chain.quote ?? chain.inquiry;
    if (!rec) fail(ret, "案件が見つかりません。");
    assertCaseStore(user, rec.storeId, ret);
    const info = casePersonOf(db, recordId);
    const c = info.customer;
    if (!c) fail(ret, "お客様が決まっていない案件です。先にお客様を紐付けてください。");
    customerId = c.id;
    const before = personsOf(c).map(contactLine);
    let personId = str(formData, "customerPersonId");
    if (personId === "new") {
      const r = personFrom({ name: str(formData, "personName"), title: str(formData, "personTitle"), phone: str(formData, "personPhone"), email: str(formData, "personEmail") }, () => newId("cc"));
      if (r.error) fail(ret, r.error);
      if (!r.person) fail(ret, "新しい担当者の氏名・携帯電話番号・メールアドレスのどれかを入力してください。");
      const a = addCustomerPerson(c, r.person);
      if (a.error) fail(ret, a.error);
      c.updatedAt = nowIso();
      auditPersons(db, user, c, before, `先方の担当者を登録: ${personName(a.person)} (案件 ${rec.number} から)`);
      personId = a.person.id;
    } else if (personId && !personsOf(c).some((p) => p.id === personId)) fail(ret, "選んだ担当者が見つかりません。もう一度選んでください。");
    const r = setCasePerson(db, recordId, personId, { whole: str(formData, "whole") === "1", at: nowIso() });
    const name = (p?: CustomerContact) => (p ? personName(p) : "なし");
    if (!r.changed) fail(ret, "変更はありませんでした。");
    const entity = chain.order ? "order" : chain.quote ? "quote" : "inquiry";
    addAudit(db, { userId: user.id, action: "update", entity, entityId: rec.id, entityLabel: rec.number, summary: `先方の担当者: ${name(r.before)} → ${name(r.after)}`, storeId: rec.storeId, changes: [{ field: "customerPersonId", before: name(r.before), after: name(r.after) }] });
    message = r.after ? `この案件の先方の担当者を ${personName(r.after)}にしました。` : "この案件の先方の担当者を外しました。";
  });
  revalidate(customerId);
  revalidatePath("/inquiries");
  revalidatePath("/schedule");
  redirect(withMsg(ret, message));
}
