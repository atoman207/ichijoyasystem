"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, nowIso } from "@/lib/db/store";
import { BRAND_TAG, brandsOf, brandTag } from "@/lib/company-name";
import { caseBrandOf, NO_BRAND, setCaseBrand } from "@/lib/customer-brands";
import { siteChainOf } from "@/lib/maps/case-site";
import { assertCaseStore, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 会社の事業名 (屋号) と、案件の事業 (お客様のご要望 2026-12-03「■1」。src/lib/customer-brands.ts)。
 * 権限は顧客・案件の記録を変えられる人 (canEditCaseStore = 有効な社員。変更履歴に残す)。金額・契約は変わらないので承認なし
 */
export async function saveCustomerBrand(customerId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), `/customers/${customerId}`);
  const name = str(formData, "brandName");
  const words = str(formData, "brandWords").split(/[,、\s]+/).filter(Boolean);
  const remove = str(formData, "removeBrand");
  const tag = remove ? undefined : brandTag(name, words);
  if (!remove && !tag) fail(ret, "事業名を入力してください。");
  await mutate((db) => {
    const c = db.customers.find((x) => x.id === customerId);
    if (!c) fail(ret, "顧客が見つかりません。");
    assertCaseStore(user, c.storeId, ret);
    const before = c.tags.filter((t) => t.startsWith(BRAND_TAG));
    const nameOf = (t: string) => t.slice(BRAND_TAG.length).split("/")[0];
    const target = remove || nameOf(tag!);
    c.tags = [...c.tags.filter((t) => !(t.startsWith(BRAND_TAG) && nameOf(t) === target)), ...(tag ? [tag] : [])];
    const after = c.tags.filter((t) => t.startsWith(BRAND_TAG));
    if (before.join() === after.join()) fail(ret, "変更はありませんでした。");
    c.updatedAt = nowIso();
    addAudit(db, { userId: user.id, action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: remove ? `請求書に明記する事業名「${remove}」を外しました` : `請求書に明記する事業名「${target}」を登録`, storeId: c.storeId, changes: [{ field: "brands", before: before.map(nameOf).join("、") || null, after: after.map(nameOf).join("、") || null }] });
  });
  revalidatePath(`/customers/${customerId}`);
  redirect(withMsg(ret, remove ? `事業名「${remove}」を外しました。` : `事業名「${tag!.slice(BRAND_TAG.length).split("/")[0]}」を登録しました。この事業の案件は、請求書などの「現場」に事業名を印字します。`));
}

/** 案件の事業を選ぶ (auto = 案件の文から自動 / none = 事業なし / 事業名) */
export async function saveCaseBrand(recordId: string, formData: FormData) {
  const user = await requireActionUser();
  const ret = safeReturn(str(formData, "returnTo"), "/cases");
  const value = str(formData, "brand");
  let label = "";
  await mutate((db) => {
    const chain = siteChainOf(db, recordId);
    const rec = chain.order ?? chain.quote ?? chain.inquiry;
    if (!rec) fail(ret, "案件が見つかりません。");
    assertCaseStore(user, rec.storeId, ret);
    const info = caseBrandOf(db, recordId);
    if (!info.brands.length) fail(ret, "このお客様には事業名が登録されていません。");
    const v = value === "auto" ? "" : value;
    if (v && v !== NO_BRAND && !brandsOf(db.customers.find((c) => c.id === rec.customerId)).some((b) => b.name === v)) fail(ret, "選んだ事業名が見つかりません。もう一度選んでください。");
    const r = setCaseBrand(db, recordId, v, { by: user.id, at: nowIso() });
    label = r.after ?? "事業名なし";
    const entity = chain.order ? "order" : chain.quote ? "quote" : "inquiry";
    if (r.before !== r.after || v) addAudit(db, { userId: user.id, action: "update", entity, entityId: rec.id, entityLabel: rec.number, summary: `請求書などに明記する事業名: ${r.before ?? "なし"} → ${r.after ?? "なし"}${v ? "" : " (案件の内容から自動)"}`, storeId: rec.storeId, changes: [{ field: "brand", before: r.before ?? null, after: r.after ?? null }] });
  });
  revalidatePath("/orders");
  revalidatePath("/quotes");
  revalidatePath("/cases");
  redirect(withMsg(ret, `この案件の事業名: ${label}。見積書・請求書・納品書の「現場」に反映しました。`));
}
