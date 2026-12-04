import type { Customer, Database, User } from "@/lib/db/types";
import { addAudit, diffChanges, newId, nowIso } from "@/lib/db/store";
import { approverRole, canApplyCustomerChange } from "@/lib/auth/permissions";
import { approvalSettings, CUSTOMER_IMPORTANT_FIELDS } from "@/lib/approval-rules";
import { isFillingBlank } from "@/lib/customer-basics";
import { addCustomerChangeNotice, noticeChanges } from "@/lib/customer-change-notice";
import { contactLine, customerHasPhone, phoneDigits } from "@/lib/customer-contacts";
import { fieldLabel } from "@/lib/field-labels";
import { addressForSave } from "@/lib/address-save";
import { postalForSave } from "@/lib/postal/lookup";
import { kanaForSave } from "@/lib/kana";
import { propagateCustomerAddress } from "@/lib/maps/store";
import { domesticPhone } from "@/lib/ai-intake";

/**
 * 見積の登録の画面でのお客様の情報の確認・更新 (お客様のご要望 2026-12-02「■3 顧客情報の更新」)
 * ------------------------------------------------------------
 * 名字だけの登録・見積書と違うお名前・登録にない電話番号を、別の画面に移らずに見積の登録と一緒に直す。
 * - 送られた項目 (お名前・フリガナ・住所) のうち、登録と違うものだけを変える。空で送られた項目は変えない (消さない)
 * - 電話番号は登録済みの番号を残したまま足す (主の電話番号が空ならそこへ、あれば「ほかの電話番号」へ)。ほかのお客様の番号は足さない
 * - 決まりは顧客の変更の画面 (actions/customers.ts の updateCustomer) と同じ: 変更履歴 (変更前後)・重要な情報の変更のお知らせ・
 *   設定 → 承認ルールで「顧客の重要情報の変更に承認」をオンにしているときは承認の申請 (承認まで元の値のまま)・住所の変更は進行中の案件と予定へ
 * mutate の中で呼ぶ。お知らせ (notice) の送信と承認の知らせ (approvalId) は呼び出し側が保存のあとに行う
 */
export interface CustomerBasicsInput {
  name?: string;
  kana?: string;
  address?: string;
  /** 足す電話番号 (登録済みの番号は残す) */
  addPhone?: string;
}

export interface CustomerBasicsResult {
  /** 画面に出す文 (何を直したか。何もなければ空) */
  note: string;
  approvalId?: string;
  notice?: ReturnType<typeof addCustomerChangeNotice>;
  error?: string;
}

const contactLines = (c: Pick<Customer, "contacts">) => (c.contacts ?? []).map(contactLine);

export function applyCustomerBasics(
  db: Database,
  user: User,
  c: Customer,
  input: CustomerBasicsInput,
  opts: {
    reason?: string;
    /** 変更履歴の「…のときに顧客情報を更新」の「…」(既定: 見積の登録) */
    when?: string;
    /**
     * 住所の補完 (番地のない住所・空欄に、新しく分かった番地まで入れる。src/lib/address-refine.ts の fill)。
     * 空の項目への追記と同じに扱い、承認・重要な情報の変更のお知らせを通さない (お客様のご要望 2026-12-04「■6」)
     */
    addressFill?: boolean;
  } = {},
): CustomerBasicsResult {
  const filling = (field: string, before: unknown) => isFillingBlank(field, before) || (Boolean(opts.addressFill) && (field === "address" || field === "postalCode"));
  const before: Customer = { ...c, contacts: c.contacts ? [...c.contacts] : undefined };
  const next: Customer = { ...c, contacts: c.contacts ? [...c.contacts] : undefined };
  const notes: string[] = [];
  const name = (input.name ?? "").trim().slice(0, 60);
  if (name && name !== c.name) next.name = name;
  const kana = kanaForSave((input.kana ?? "").trim().slice(0, 80));
  if (kana && kana !== (c.kana ?? "")) next.kana = kana;
  const typedAddress = (input.address ?? "").trim().slice(0, 200);
  if (typedAddress && typedAddress !== (c.address ?? "")) {
    const address = addressForSave(db, typedAddress, { storeId: c.storeId, postalCode: c.postalCode });
    if (address && address !== c.address) {
      next.address = address;
      next.postalCode = postalForSave(address, c.postalCode, c);
    }
  }
  const rawPhone = (input.addPhone ?? "").trim();
  if (rawPhone) {
    const phone = (domesticPhone(rawPhone) ?? rawPhone.normalize("NFKC")).slice(0, 30);
    const d = phoneDigits(phone);
    if (d.length < 9 || d.length > 13) return { note: "", error: `追加する電話番号「${rawPhone}」を確かめてください (市外局番からの番号)。` };
    const other = db.customers.find((x) => x.id !== c.id && customerHasPhone(x, d));
    if (customerHasPhone(c, d)) {
      // 登録済みの番号 (何もしない)
    } else if (other) {
      notes.push(`電話番号 ${phone} は ${other.name} 様 (${other.code}) に登録されているため追加していません。`);
    } else if (!(c.phone ?? "").trim()) {
      next.phone = phone;
    } else if ((next.contacts ?? []).length >= 30) {
      notes.push("電話番号は 30 件まで登録できます (追加していません)。");
    } else {
      next.contacts = [...(next.contacts ?? []), { id: newId("cc"), relation: "見積書の電話", phone, note: "見積の登録のときに追加" }];
    }
  }
  // 空だった項目に入れる (追記) のは承認を通さない (updateCustomer と同じ)
  const important = diffChanges(before, next, [...CUSTOMER_IMPORTANT_FIELDS]).filter((x) => !filling(x.field, x.before));
  let needsApproval = important.length > 0 && approvalSettings(db).customerChange && !canApplyCustomerChange(user, c.storeId);
  if (needsApproval && db.approvals.some((a) => a.type === "customer_change" && a.targetId === c.id && a.status === "pending")) {
    // 承認待ちの変更があるお客様: 重要な情報は変えない (見積の登録は止めない)
    for (const x of important) (next as unknown as Record<string, unknown>)[x.field] = before[x.field as keyof Customer];
    notes.push(`${c.name} 様には承認待ちの変更があるため、${important.map((x) => fieldLabel("customer", x.field)).join("・")} は変えていません。`);
    important.length = 0;
    needsApproval = false;
  }
  const applied: Customer = needsApproval ? { ...next, ...Object.fromEntries(important.map((x) => [x.field, before[x.field as keyof Customer]])) } : next;
  Object.assign(c, applied);
  if (!c.contacts?.length) c.contacts = undefined;
  if (before.address !== c.address) propagateCustomerAddress(db, user, c, before.address);
  const changes = diffChanges(before, c, ["name", "kana", "phone", "postalCode", "address"]);
  const cb = contactLines(before);
  const ca = contactLines(c);
  if (JSON.stringify(cb) !== JSON.stringify(ca)) changes.push({ field: "contacts", before: cb, after: ca });
  const out: CustomerBasicsResult = { note: "" };
  if (changes.length) {
    c.updatedAt = nowIso();
    const labels = changes.map((x) => fieldLabel("customer", x.field)).join("・");
    addAudit(db, { userId: user.id, action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: `${opts.when ?? "見積の登録"}のときに顧客情報を${opts.addressFill ? "補完" : "更新"} (${labels})`, storeId: c.storeId, changes });
    out.notice = addCustomerChangeNotice(db, user, c, noticeChanges(changes, filling), { reason: opts.reason, now: c.updatedAt });
    notes.unshift(`お客様の情報 (${labels}) を更新しました。`);
  }
  if (needsApproval) {
    const role = approverRole(db.users, c.storeId, false, user.id);
    out.approvalId = newId("ap");
    db.approvals.push({ id: out.approvalId, type: "customer_change", targetId: c.id, title: `${c.code} ${before.name} 様`, amount: 0, storeId: c.storeId, requestedBy: user.id, requiredRole: role, status: "pending", requestComment: opts.reason, changes: important, createdAt: nowIso() });
    const labels = important.map((x) => fieldLabel("customer", x.field)).join("・");
    addAudit(db, { userId: user.id, action: "submit", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${before.name}`, summary: `顧客の重要情報の変更を申請 (${labels} / ${role === "admin" ? "管理者" : "店長"}承認)`, storeId: c.storeId, changes: important });
    notes.push(`お客様の ${labels} の変更は${role === "admin" ? "管理者" : "店長"}へ申請しました (承認後に反映されます)。`);
  }
  out.note = notes.join(" ");
  return out;
}

/** 見積の登録の画面に出すお客様の情報 (確認・更新の欄) */
export interface CustomerBasicsView {
  id: string;
  code: string;
  name: string;
  kana: string;
  address: string;
  postalCode: string;
  corporate: boolean;
  /** 登録済みの電話番号 (主 + ほかの電話番号) */
  phones: { label: string; phone: string }[];
}

export function customerBasicsView(c: Customer): CustomerBasicsView {
  return {
    id: c.id,
    code: c.code,
    name: c.name,
    kana: c.kana ?? "",
    address: c.address ?? "",
    postalCode: c.postalCode ?? "",
    corporate: c.type === "corporate",
    phones: [...((c.phone ?? "").trim() ? [{ label: "電話番号", phone: c.phone }] : []), ...(c.contacts ?? []).filter((x) => x.phone).map((x) => ({ label: [x.relation, x.name].filter(Boolean).join(" "), phone: x.phone }))],
  };
}
