"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import type { Approval } from "@/lib/db/types";
import { canEditSuppliers, canTakeOverPayables } from "@/lib/auth/permissions";
import { settleOwnApproval } from "@/lib/approval-decide";
import { SUPPLIER_KIND_LABEL } from "@/lib/constants";
import { toDateKey } from "@/lib/format";
import { isOpeningPurchase } from "@/lib/payables/opening";
import { applyOpenings, applySuppliers, planTakeover } from "@/lib/payables/takeover";
import { readTakeoverBatch, readTakeoverXlsx, removeTakeoverBatch, saveTakeoverBatch } from "@/lib/payables/takeover-batch";
import { liveTransferOf } from "@/lib/payables/transfer";
import { fail, requireActionUser, str, withMsg } from "./guards";

const BACK = "/payables/takeover";

/** ファイルを読み込む (まだ何も登録しない。確認の画面へ) */
export async function readTakeoverFiles(formData: FormData) {
  const user = await requireActionUser();
  if (!canEditSuppliers(user)) fail(BACK, "仕入先と買掛残高の引き継ぎは本部スタッフ・管理者が行います。");
  const files: { name: string; bytes: Uint8Array }[] = [];
  for (const f of formData.getAll("files")) {
    if (typeof f !== "object" || !("arrayBuffer" in f) || (f as File).size === 0) continue;
    const file = f as File;
    if (file.size > 4.2 * 1024 * 1024) fail(BACK, `${file.name}: ファイルは 4.2 MB までにしてください (古い月のシートを消した写しなど)。`);
    if (!/\.xlsx$/i.test(file.name)) fail(BACK, `${file.name}: Excel (.xlsx) のファイルを選んでください。`);
    files.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  }
  if (!files.length) fail(BACK, "従来の「買掛一覧」と「支払予定表」の Excel (.xlsx) を選んでください。");
  if (files.reduce((a, f) => a + f.bytes.length, 0) > 4.3 * 1024 * 1024) fail(BACK, "一度に送れるのは合わせて 4.3 MB までです。古い月のシートを消した写しを選んでください。");
  let parsed: ReturnType<typeof readTakeoverXlsx>;
  try {
    parsed = readTakeoverXlsx(files);
  } catch {
    fail(BACK, "ファイルを読めませんでした。Excel (.xlsx) で保存し直して、もう一度選んでください。");
  }
  if (!parsed.suppliers.length) fail(BACK, "仕入先の表が見つかりません。従来の「買掛一覧」(月のシート「8.11」など) か、「買掛支払管理」の Excel を選んでください。");
  const id = await saveTakeoverBatch(user.id, files.map((f) => f.name), parsed);
  redirect(withMsg(`${BACK}?batch=${id}`, `${files.map((f) => f.name).join("・")} を読み込みました (仕入先 ${parsed.suppliers.length} 社)。内容を確かめてから取り込んでください。`));
}

export async function discardTakeover(formData: FormData) {
  const user = await requireActionUser();
  if (!canEditSuppliers(user)) fail(BACK, "仕入先と買掛残高の引き継ぎは本部スタッフ・管理者が行います。");
  await removeTakeoverBatch(str(formData, "batch"));
  redirect(withMsg(BACK, "読み込んだ表を消しました。"));
}

/** 取り込む: 仕入先 (本部スタッフ・管理者) / 仕入先と以前の買掛残高 (管理者) */
export async function applyTakeover(formData: FormData) {
  const user = await requireActionUser();
  if (!canEditSuppliers(user)) fail(BACK, "仕入先と買掛残高の引き継ぎは本部スタッフ・管理者が行います。");
  const id = str(formData, "batch");
  const month = str(formData, "month");
  const back = `${BACK}?batch=${id}&month=${month}`;
  const openings = str(formData, "what") === "openings";
  if (openings && !canTakeOverPayables(user)) fail(back, "以前の買掛残高の引き継ぎ (支払待ちの請求書の登録) は管理者が行います。");
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail(back, "月を選んでください。");
  if (formData.get("confirm") !== "on") fail(back, "「内容を確かめました」に印を付けてください。");
  const batch = await readTakeoverBatch(id);
  if (!batch) fail(BACK, "読み込んだ表が見つかりません。もう一度ファイルを選んでください。");
  const today = toDateKey(new Date());
  const res = await mutate((db) => {
    const plan = planTakeover(db, batch.file, month, today);
    if (openings && plan.blocked) fail(back, plan.blocked);
    const now = nowIso();
    const w = applySuppliers(db, plan, () => newId("sup"), now);
    for (const s of w.created) addAudit(db, { userId: user.id, action: "create", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `${SUPPLIER_KIND_LABEL[s.kind ?? "supplier"]}を登録 (${s.name} / 取引先コード ${s.payProfile?.code} / ${plan.source === "ledger" ? "買掛一覧・支払予定表" : "買掛支払管理"}の表から)`, storeId: "hq" });
    for (const f of w.filled) addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: f.supplier.id, entityLabel: f.supplier.name, summary: `${plan.source === "ledger" ? "買掛一覧・支払予定表" : "買掛支払管理"}の表から空の項目を入れました (${f.fills.join("・")})`, storeId: "hq" });
    let amount = 0;
    let count = 0;
    if (openings) {
      const list = applyOpenings(db, plan, user.id, now, (d) => nextNumber(db, "AP", db.purchases, d));
      for (const p of list) {
        const name = db.suppliers.find((s) => s.id === p.supplierId)?.name ?? "";
        addAudit(db, { userId: user.id, action: "create", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `以前の買掛残高を引き継ぎ (${name} ¥${p.amount.toLocaleString("ja-JP")} / 支払予定日 ${p.scheduledPayDate})`, storeId: p.storeId });
        const a: Approval = { id: newId("ap"), type: "purchase", targetId: p.id, title: `${p.number} ${name}`, amount: p.amount, storeId: p.storeId, requestedBy: user.id, requiredRole: "admin", status: "pending", requestComment: `${p.description} · 支払予定日 ${p.scheduledPayDate}`, createdAt: now };
        db.approvals.push(a);
        p.status = "pending_approval";
        settleOwnApproval(db, a, user, `/purchases/${p.id}`);
        amount += p.amount;
        count += 1;
      }
    }
    return { created: w.created.length, filled: w.filled.length, count, amount };
  });
  if (openings) await removeTakeoverBatch(id);
  revalidatePath("/suppliers");
  revalidatePath("/payables");
  revalidatePath("/purchases");
  const text = `仕入先を ${res.created} 社登録・${res.filled} 社に空の項目を入れました${openings ? `。以前の買掛残高 ${res.count} 件 (¥${res.amount.toLocaleString("ja-JP")}) を支払待ちの請求書として引き継ぎました` : ""}。`;
  redirect(withMsg(openings ? BACK : back, res.created + res.filled + res.count ? text : "新しく取り込むものはありませんでした (すべて登録済みです)。"));
}

/** 引き継いだ買掛残高を取り消す (支払済み・総合振込に入れた請求書は残す。管理者) */
export async function undoTakeover(formData: FormData) {
  const user = await requireActionUser();
  if (!canTakeOverPayables(user)) fail(BACK, "以前の買掛残高の取り消しは管理者が行います。");
  if (formData.get("confirm") !== "on") fail(BACK, "「取り消します」に印を付けてください。");
  const res = await mutate((db) => {
    const live = liveTransferOf(db.settings);
    const target = db.purchases.filter((p) => isOpeningPurchase(p) && p.status !== "paid" && !live.has(p.id));
    const ids = new Set(target.map((p) => p.id));
    const kept = db.purchases.filter((p) => isOpeningPurchase(p) && !ids.has(p.id)).length;
    for (const p of target) addAudit(db, { userId: user.id, action: "delete", entity: "purchase", entityId: p.id, entityLabel: p.number, summary: `引き継いだ以前の買掛残高を取り消し (¥${p.amount.toLocaleString("ja-JP")})`, storeId: p.storeId });
    db.purchases = db.purchases.filter((p) => !ids.has(p.id));
    return { n: target.length, kept };
  });
  revalidatePath("/payables");
  revalidatePath("/purchases");
  redirect(withMsg(BACK, `引き継いだ買掛残高 ${res.n} 件を取り消しました${res.kept ? ` (支払済み・総合振込に入れた ${res.kept} 件は残しています)` : ""}。`));
}
