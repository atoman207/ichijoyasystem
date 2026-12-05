"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { mutate, nowIso } from "@/lib/db/store";
import { canPay } from "@/lib/auth/permissions";
import { payeeFileText, readPayeeMaster, summarizePayeePlan, writePayeeMaster } from "@/lib/payables/payee-master-run";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 銀行の受取人マスタ (PDF) を読み、仕入先の振込先の口座・手数料の負担・読みの空の項目に入れる (支払の管理 → 総合振込)。
 * 空の項目だけを入れるので、確認の画面は挟まない。決まらなかった仕入先は「振込手数料の負担・口座の確認」に残る
 */
export async function importPayeeMaster(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), "/payables?tab=transfer");
  if (!canPay(user)) fail(back, "受取人マスタの取込は本部スタッフ・管理者が行います。");
  const file = formData.get("file");
  if (!(file instanceof File) || !file.size) fail(back, "銀行の「受取人マスタデータ一覧」の PDF を選んでください。");
  if (file.size > 10 * 1024 * 1024) fail(back, "ファイルが大きすぎます (10 MB まで)。");
  const text = await payeeFileText(new Uint8Array(await file.arrayBuffer()), file.name);
  const { rows, problems } = readPayeeMaster(text);
  if (!rows.length) fail(back, problems[0] ?? "受取人マスタの行が見つかりません。");
  const out = await mutate((db) => writePayeeMaster(db, rows, {}, user.id, nowIso(), `「${file.name.slice(0, 60)}」`));
  const s = summarizePayeePlan(out.plan);
  revalidatePath("/payables");
  revalidatePath("/suppliers");
  const parts = [
    `受取人マスタ ${rows.length} 件を読み、仕入先 ${out.changed} 社に入れました`,
    s.ambiguous.length ? `口座が 2 つ以上: ${s.ambiguous.map((a) => a.name).join("・")}` : "",
    s.none.length ? `見つからない仕入先 ${s.none.length} 社` : "",
    s.differs.length ? `登録済みの口座と違う: ${s.differs.map((d) => d.name).join("・")} (変えていません)` : "",
    s.feeDiffers.length ? `手数料の負担が銀行の登録と違う ${s.feeDiffers.length} 社` : "",
  ].filter(Boolean);
  redirect(withMsg(back, `${parts.join("。")}。下の「振込手数料の負担・振込先の口座の確認」で確かめてください。`));
}
