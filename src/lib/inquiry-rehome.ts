import type { Customer, Database, ScheduleEvent, ScheduleKind } from "@/lib/db/types";
import { addAudit, newId, nextCustomerCode, nowIso } from "@/lib/db/store";
import { customerHasPhone, phoneDigits } from "@/lib/customer-contacts";
import { moveInquiryToCustomer, relinkBlocker } from "@/lib/customer-link";
import { addressForSave } from "@/lib/address-save";
import { withPostal } from "@/lib/postal/lookup";
import { addressMatch } from "@/lib/customer-match";
import { isDateKey } from "@/lib/calendar";
import { SCHEDULE_KIND } from "@/lib/constants";
import { SYSTEM_USER } from "@/lib/notify/inbound";

/**
 * 誤って別のお客様に紐付けた問い合わせを、正しいお客様 (なければ新しく登録) へ移す (お客様のご連絡 2026-12-04「■7」)
 * ------------------------------------------------------------
 * 開発担当が /api/cron/data-fix?task=inquiry-rehome で使う (本文 = spec。お客様の情報はコードに書かない)。確認 → apply=1、何度でも同じ。
 * - お客様: spec.customer の電話番号を持つお客様 (spec.from 以外) がいればそのお客様、なければ新しく登録する
 * - 問い合わせ: customer-link.ts の moveInquiryToCustomer (予定・資料・やりとりも移す)。受付 (取込書類) の紐付け先も直す。見積・受注に進んだ案件は断る
 * - 誤った紐付けで前のお客様に足した電話番号 (spec.removeContacts) を外す
 * - 移した問い合わせの予定の場所が町名だけなら、正しいお客様の住所にする
 * - spec.events の予定 (受付のメモにあった納品など) を問い合わせの予定として登録する (同じ日・同じ種類があれば登録しない)
 */
export interface InquiryRehomeSpec {
  from: string;
  inquiries: string[];
  customer: { name: string; kana?: string; phone: string; address: string; storeId?: string; note?: string };
  removeContacts?: string[];
  events?: { inquiry: string; kind: ScheduleKind; date: string; slot?: "am" | "pm"; work?: string; memo?: string }[];
}

export interface InquiryRehomePlan {
  ok: boolean;
  problems: string[];
  from?: { id: string; code: string; name: string; address: string };
  to: { id?: string; code?: string; name: string; address: string; phone: string; created: boolean };
  inquiries: { id: string; number: string; moved: boolean }[];
  removeContacts: string[];
  locations: { id: string; before: string; after: string }[];
  events: { inquiry: string; kind: string; date: string; slot?: string; exists: boolean }[];
}

function findTarget(db: Database, spec: InquiryRehomeSpec): Customer | undefined {
  const digits = phoneDigits(spec.customer.phone);
  return db.customers.find((c) => c.id !== spec.from && customerHasPhone(c, digits));
}

export function planInquiryRehome(db: Database, spec: InquiryRehomeSpec): InquiryRehomePlan {
  const problems: string[] = [];
  const from = db.customers.find((c) => c.id === spec.from);
  const target = findTarget(db, spec);
  const address = addressForSave(db, spec.customer.address, { storeId: spec.customer.storeId ?? from?.storeId });
  if (!spec.customer.name?.trim()) problems.push("お客様のお名前がありません");
  if (phoneDigits(spec.customer.phone).length < 9) problems.push("電話番号が正しくありません");
  const inquiries = spec.inquiries.map((id) => {
    const inq = db.inquiries.find((i) => i.id === id);
    if (!inq) {
      problems.push(`問い合わせ ${id} がありません`);
      return { id, number: id, moved: false };
    }
    const moved = Boolean(target && inq.customerId === target.id);
    if (!moved && inq.customerId !== spec.from) problems.push(`問い合わせ ${inq.number} は指定のお客様に紐付いていません`);
    const block = moved ? undefined : relinkBlocker(db, inq);
    if (block) problems.push(`問い合わせ ${inq.number}: ${block}`);
    return { id, number: inq.number, moved };
  });
  if (!from && inquiries.some((i) => !i.moved)) problems.push(`お客様 ${spec.from} がありません`);
  const removeContacts = (spec.removeContacts ?? []).filter((cid) => from?.contacts?.some((x) => x.id === cid));
  const ids = new Set(spec.inquiries);
  const locations = db.schedule
    .filter((e) => e.inquiryId && ids.has(e.inquiryId) && address && needsAddress(e.location, address))
    .map((e) => ({ id: e.id, before: e.location ?? "", after: address }));
  const events = (spec.events ?? []).map((x) => {
    if (!ids.has(x.inquiry)) problems.push(`予定の問い合わせ ${x.inquiry} は移す問い合わせではありません`);
    if (!isDateKey(x.date) || !SCHEDULE_KIND[x.kind]) problems.push(`予定 ${x.kind} ${x.date} の内容が正しくありません`);
    const exists = db.schedule.some((e) => e.inquiryId === x.inquiry && e.date === x.date && e.kind === x.kind);
    return { inquiry: x.inquiry, kind: x.kind, date: x.date, slot: x.slot, exists };
  });
  return {
    ok: problems.length === 0,
    problems,
    from: from ? { id: from.id, code: from.code, name: from.name, address: from.address } : undefined,
    to: { id: target?.id, code: target?.code, name: target?.name ?? spec.customer.name.trim(), address: target?.address ?? address, phone: target?.phone ?? spec.customer.phone, created: !target },
    inquiries,
    removeContacts,
    locations,
    events,
  };
}

/** 予定の場所が町名だけ (番地がない)・空・前の住所のまま → 正しいお客様の住所にする */
function needsAddress(location: string | undefined, address: string): boolean {
  const t = (location ?? "").trim();
  if (!t) return true;
  const m = addressMatch(t, address);
  return m === "town";
}

export function applyInquiryRehome(db: Database, spec: InquiryRehomeSpec): InquiryRehomePlan {
  const plan = planInquiryRehome(db, spec);
  if (!plan.ok) return plan;
  const now = nowIso();
  const from = db.customers.find((c) => c.id === spec.from);
  let to = findTarget(db, spec);
  const first = db.inquiries.find((i) => i.id === spec.inquiries[0]);
  if (!to) {
    const storeId = spec.customer.storeId ?? first?.storeId ?? from?.storeId ?? "hq";
    to = {
      id: newId("cust"),
      code: nextCustomerCode(db),
      name: spec.customer.name.trim(),
      kana: spec.customer.kana ?? "",
      type: "individual",
      phone: spec.customer.phone,
      postalCode: withPostal(plan.to.address, undefined),
      address: plan.to.address,
      storeId,
      preferredChannel: "phone",
      firstContactChannel: first?.channel ?? "phone",
      tags: [],
      notes: spec.customer.note ?? "",
      createdAt: now,
      updatedAt: now,
    };
    db.customers.push(to);
    addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "customer", entityId: to.id, entityLabel: `${to.code} ${to.name}`, summary: `誤った紐付けの修正: 問い合わせ ${plan.inquiries.map((i) => i.number).join("・")} のお客様として登録 (別のお客様 ${from?.code ?? ""} ${from?.name ?? ""} に紐付いていました)`, storeId });
  }
  const target = to;
  for (const row of plan.inquiries) {
    if (row.moved) continue;
    const inq = db.inquiries.find((i) => i.id === row.id)!;
    moveInquiryToCustomer(db, inq, target, SYSTEM_USER, { keepPlaceholder: true });
    // 受付 (取込書類) の紐付け先
    const docId = inq.sourceRef?.startsWith("reception:") ? inq.sourceRef.slice("reception:".length) : undefined;
    const doc = docId ? db.documents.find((d) => d.id === docId) : undefined;
    const x = doc?.extracted as Record<string, unknown> | undefined;
    if (x && x._customerId === spec.from) x._customerId = target.id;
    addAudit(db, {
      userId: SYSTEM_USER,
      action: "update",
      entity: "inquiry",
      entityId: inq.id,
      entityLabel: inq.number,
      summary: `誤った紐付けの修正: お客様を ${from?.code ?? ""} ${from?.name ?? ""} から ${target.code} ${target.name} に付け替え`,
      changes: [{ field: "customerId", before: spec.from, after: target.id }],
      storeId: inq.storeId,
    });
  }
  if (from && plan.removeContacts.length) {
    const before = from.contacts ?? [];
    const removed = before.filter((x) => plan.removeContacts.includes(x.id));
    from.contacts = before.filter((x) => !plan.removeContacts.includes(x.id));
    if (!from.contacts.length) delete from.contacts;
    from.updatedAt = now;
    addAudit(db, {
      userId: SYSTEM_USER,
      action: "update",
      entity: "customer",
      entityId: from.id,
      entityLabel: `${from.code} ${from.name}`,
      summary: `誤った紐付けの修正: 別のお客様 (${target.code} ${target.name}) の電話番号 ${removed.map((x) => x.phone).join("・")} を外しました`,
      changes: [{ field: "contacts", before: removed.map((x) => `${x.relation} ${x.phone}`).join(" / "), after: "" }],
      storeId: from.storeId,
    });
  }
  for (const l of plan.locations) {
    const e = db.schedule.find((x) => x.id === l.id);
    if (!e) continue;
    e.location = l.after;
    e.updatedAt = now;
    e.updatedBy = SYSTEM_USER;
  }
  for (const x of spec.events ?? []) {
    if (db.schedule.some((e) => e.inquiryId === x.inquiry && e.date === x.date && e.kind === x.kind)) continue;
    const inq = db.inquiries.find((i) => i.id === x.inquiry)!;
    const e: ScheduleEvent = {
      id: newId("ev"),
      title: `${target.name} 様 ${SCHEDULE_KIND[x.kind].label}`,
      kind: x.kind,
      date: x.date,
      ...(x.slot ? { slot: x.slot } : {}),
      storeId: inq.storeId,
      assigneeIds: [],
      customerId: target.id,
      inquiryId: inq.id,
      source: "manual",
      location: target.address,
      ...(x.memo ? { memo: x.memo } : {}),
      ...(x.work ? { work: x.work } : {}),
      createdBy: SYSTEM_USER,
      createdAt: now,
    };
    db.schedule.push(e);
    addAudit(db, {
      userId: SYSTEM_USER,
      action: "create",
      entity: "schedule",
      entityId: e.id,
      entityLabel: e.title,
      summary: `受付のメモの日程から予定を登録 (${x.date}${x.slot === "am" ? " 午前" : x.slot === "pm" ? " 午後" : ""} ${SCHEDULE_KIND[x.kind].label} / 案件 ${inq.number})`,
      storeId: inq.storeId,
    });
  }
  return { ...planInquiryRehome(db, spec), ok: true };
}
