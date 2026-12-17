"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nowIso } from "@/lib/db/store";
import { canEditSuppliers, canRegisterPurchase } from "@/lib/auth/permissions";
import { billMeta, canSeeBillDoc, rememberSender } from "@/lib/bills/inbox";
import { billService } from "@/lib/bills/mail-kind";
import { supplierInputFromForm } from "@/lib/bills/new-supplier";
import { applyNewSuppliers, CONTACT_FIELD_LABEL, planSupplierContacts } from "@/lib/payables/supplier-contacts";
import { expandLegalAbbr } from "@/lib/supplier-name";
import { fail, requireActionUser, str, withMsg } from "./guards";

/**
 * 請求書の発行元を仕入先マスタに新しく登録する (お客様のご要望 2026-12-09「■1」。src/lib/bills/new-supplier.ts)。
 * 仕入請求書の登録の画面 (/purchases/new?documentId=) の「この請求書の仕入先を登録」から。
 * 登録できるのは仕入先マスタを変えられる人 (本部・管理者 = canEditSuppliers)。登録したら同じ画面に戻り、仕入先を選んだ状態で続けて仕入請求書を登録する
 */
export async function registerSupplierFromBill(formData: FormData) {
  const user = await requireActionUser();
  const documentId = str(formData, "documentId");
  const back = `/purchases/new?documentId=${encodeURIComponent(documentId)}`;
  if (!canRegisterPurchase(user) || !canEditSuppliers(user)) fail(back, "仕入先の新規登録は本部・管理者が行います。本部に仕入先の登録を依頼してください。");
  const { input, problems } = supplierInputFromForm((k) => str(formData, k));
  if (problems.length) fail(back + "#new-supplier", problems.join(" / "));
  let made: { id: string; name: string } | undefined;
  let exists: { id: string; name: string } | undefined;
  await mutate((db) => {
    const doc = db.documents.find((d) => d.id === documentId);
    if (!doc || doc.kind !== "supplier_invoice") fail("/purchases/new", "請求書が見つかりません。");
    const meta = billMeta(doc);
    if (meta && !canSeeBillDoc(user, doc)) fail("/payables/inbox", "この請求書を見る権限がありません。");
    if (doc.linkedId) fail(back, "この請求書は登録済みです。仕入先の画面から登録してください。");
    const plan = planSupplierContacts(db, { suppliers: [], create: [input] });
    const c = plan.created[0];
    if (c?.action === "exists" && c.supplierId) {
      exists = { id: c.supplierId, name: db.suppliers.find((s) => s.id === c.supplierId)?.name ?? c.name };
      return;
    }
    if (plan.problems.length) fail(back + "#new-supplier", plan.problems.join(" / "));
    const now = nowIso();
    const s = applyNewSuppliers(db, plan, () => newId("sup"), now)[0];
    if (!s) fail(back, "仕入先を登録できませんでした。もう一度お試しください。");
    // 正式名称 = 請求書の発行元 (読み取った名前。呼び名を短くしても、発注書の宛名は正式名称。お客様のご要望 2026-12-17「■2」)
    const issuer = typeof doc.extracted?.supplier === "string" ? expandLegalAbbr(doc.extracted.supplier).slice(0, 120) : "";
    if (issuer && issuer !== s.name) s.formalName = issuer;
    const filled = (Object.keys(CONTACT_FIELD_LABEL) as (keyof typeof CONTACT_FIELD_LABEL)[]).filter((k) => s[k]);
    addAudit(db, {
      userId: user.id,
      action: "create",
      entity: "supplier",
      entityId: s.id,
      entityLabel: s.name,
      summary: `${s.kind === "partner" ? "協力業者" : "仕入先"}を請求書から登録 (${s.name}・${input.source}${filled.length ? `。${filled.map((k) => CONTACT_FIELD_LABEL[k]).join("・")}` : ""}${s.payProfile?.bank ? "・振込先の口座" : s.bankInfo ? "・振込先" : ""})`,
      storeId: "hq",
      changes: [
        { field: "name", before: null, after: s.name },
        ...(s.formalName ? [{ field: "formalName", before: null, after: s.formalName }] : []),
        { field: "category", before: null, after: s.category },
        ...filled.map((k) => ({ field: k, before: null, after: String(s[k]) })),
        ...(s.bankInfo ? [{ field: "bankInfo", before: null, after: s.bankInfo }] : []),
      ],
    });
    // 受信箱の請求書: この請求書の仕入先にし、次からこの差出人は同じ仕入先にする (請求書のサービスの差出人は覚えない)
    if (meta) {
      doc.extracted = { ...(doc.extracted ?? {}), _inbox: { ...meta, supplierId: s.id, supplierBy: "manual" } };
      if (!meta.spoofed && !billService({ fromAddress: meta.fromAddress, fromName: meta.from })) rememberSender(db, meta.senderKey, s.id, user.id, now);
    }
    made = { id: s.id, name: s.name };
  });
  revalidatePath("/payables/inbox");
  revalidatePath("/suppliers");
  if (exists) redirect(withMsg(`${back}&supplierId=${exists.id}`, `同じ名前の仕入先「${exists.name}」がすでに登録されています。この仕入先を選んだ状態にしました。`));
  redirect(withMsg(`${back}&supplierId=${made!.id}`, `仕入先「${made!.name}」を仕入先マスタに登録しました。続けて、この請求書を仕入請求書として登録してください。`));
}
