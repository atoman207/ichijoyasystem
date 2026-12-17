"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import type { CapturedDocument, Database, StoreId, User } from "@/lib/db/types";
import { canSeeAllStores, canUseBillInbox } from "@/lib/auth/permissions";
import { aiEnabled } from "@/lib/ai/provider";
import { billDocs, billMeta, billState, canSeeBillDoc, canSeeNotice, findNotice, rememberSender, setNoticeStatus } from "@/lib/bills/inbox";
import { billService } from "@/lib/bills/mail-kind";
import { parseRanges } from "@/lib/bills/split";
import { suggestFor } from "@/lib/bills/learn";
import { readBillDoc, readBillsLater, resplitBill } from "@/lib/bills/intake";
import { billAutoSettings, checkBillAuto, registerCheckedBill } from "@/lib/bills/auto";
import { toDateKey } from "@/lib/format";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 仕入先の請求書の受信箱の操作 (src/lib/bills/)。どれも 仕入請求書を登録できる人 (本部・管理者は全店舗、店長は自店舗。canUseBillInbox)。
 * 破棄しても証憑 (元のファイル) は消さない
 */

const INBOX = "/payables/inbox";

async function userFor(formData: FormData): Promise<{ user: User; back: string }> {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), INBOX);
  if (!canUseBillInbox(user)) fail("/", "請求書の受信箱は店長・本部スタッフ・管理者が使えます。");
  return { user, back };
}

function docFor(db: Database, user: User, id: string, back: string): CapturedDocument {
  const d = db.documents.find((x) => x.id === id);
  if (!d || !billMeta(d) || !canSeeBillDoc(user, d)) fail(back, "請求書が見つかりません (または見る権限がありません)。");
  return d;
}

const label = (d: CapturedDocument) => d.fileName.slice(0, 80);

/** 1 通を今すぐ読み取る (AI のキーがなければ「読み取れません」にして手入力の案内) */
export async function readBillNow(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  docFor(getDb(), user, id, back);
  const r = await readBillDoc(id, user.id);
  revalidatePath(INBOX);
  if (r.error) fail(back, r.error);
  redirect(withMsg(r.ids.includes(id) ? back : INBOX, r.queued ? `PDF を ${r.ids.length} 通に分けました。3 通ずつ順に読み取ります (1 通 20〜60 秒ほど)。しばらくしてから画面を読み込み直してください。` : r.ids.length > 1 ? `PDF を ${r.ids.length} 通に分けて読み取りました。内容を確かめて登録してください。` : "読み取りました。内容を確かめて登録してください。"));
}

/** 読み取り待ちの請求書をまとめて読み取る (応答のあとに 1 通ずつ) */
export async function readWaitingBills(formData: FormData) {
  const { user, back } = await userFor(formData);
  if (!aiEnabled()) fail(back, "AI に接続できないため読み取れません。請求書を開いて内容を見ながら手入力で登録してください。");
  const ids = billDocs(getDb())
    .filter((d) => (d.status === "uploaded" || (d.status === "failed" && (billMeta(d)!.readAttempts ?? 0) < 3)) && canSeeBillDoc(user, d))
    .map((d) => d.id);
  if (!ids.length) fail(back, "読み取り待ちの請求書はありません。");
  readBillsLater(ids, user.id);
  redirect(withMsg(back, `${ids.length} 通の読み取りを始めました。3 通ずつ順に読み取ります (1 通 20〜60 秒ほど。まとめてスキャンした PDF は先に請求書ごとに分けます)。しばらくしてから画面を読み込み直してください。`));
}

/** 破棄 (理由は必須。証憑と添付は残す。元に戻せる) */
export async function discardBill(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  const reason = str(formData, "reason").slice(0, 300);
  if (!reason) fail(back, "破棄する理由を入れてください (例: 同じ請求書が 2 回届いた・請求書ではない)。");
  await mutate((db) => {
    const d = docFor(db, user, id, back);
    if (billState(d) === "registered") fail(back, "仕入請求書に登録した請求書は破棄できません。");
    if (d.status === "discarded") fail(back, "すでに破棄しています。");
    const m = billMeta(d)!;
    const now = nowIso();
    d.extracted = { ...(d.extracted ?? {}), _inbox: { ...m, discarded: { at: now, by: user.id, reason, prevStatus: d.status } } };
    d.status = "discarded";
    addAudit(db, { userId: user.id, action: "update", entity: "document", entityId: d.id, entityLabel: label(d), summary: `請求書の受信箱の請求書を破棄 (理由: ${reason})。元のファイルは証憑として残しています`, storeId: d.storeId, changes: [{ field: "status", before: m.discarded?.prevStatus ?? "extracted", after: "discarded" }] });
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, "破棄しました (元のファイルは証憑として残しています。「破棄」の一覧から元に戻せます)。"));
}

export async function restoreBill(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  await mutate((db) => {
    const d = docFor(db, user, id, back);
    if (d.status !== "discarded") fail(back, "破棄した請求書ではありません。");
    const m = billMeta(d)!;
    const prev = m.discarded?.prevStatus && m.discarded.prevStatus !== "discarded" && m.discarded.prevStatus !== "confirmed" ? m.discarded.prevStatus : "uploaded";
    const next = { ...m };
    delete next.discarded;
    d.extracted = { ...(d.extracted ?? {}), _inbox: next };
    d.status = prev;
    addAudit(db, { userId: user.id, action: "update", entity: "document", entityId: d.id, entityLabel: label(d), summary: "破棄した請求書を受信箱に戻しました", storeId: d.storeId, changes: [{ field: "status", before: "discarded", after: prev }] });
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, "受信箱に戻しました。"));
}

/** 仕入先を手で選ぶ (差出人を覚えて、次からは同じ仕入先にする) */
export async function setBillSupplier(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  const supplierId = str(formData, "supplierId");
  let name = "";
  let registered = "";
  await mutate((db) => {
    const d = docFor(db, user, id, back);
    if (billState(d) === "registered") fail(back, "登録済みの請求書の仕入先は、仕入請求書の画面で直してください。");
    const s = supplierId ? db.suppliers.find((x) => x.id === supplierId) : undefined;
    if (supplierId && !s) fail(back, "仕入先が見つかりません。");
    const m = billMeta(d)!;
    const now = nowIso();
    const before = m.supplierId ? db.suppliers.find((x) => x.id === m.supplierId)?.name ?? m.supplierId : "(なし)";
    const next = { ...m };
    if (s) Object.assign(next, { supplierId: s.id, supplierBy: "manual" as const });
    else {
      delete next.supplierId;
      next.supplierBy = "manual";
    }
    // 請求書のサービス (Bill One など) の差出人は会社ごとではないので覚えない
    if (s && !billService({ fromAddress: m.fromAddress, fromName: m.from })) rememberSender(db, m.senderKey, s.id, user.id, now);
    // 店舗を自動で決めた請求書は、その仕入先のいつもの店舗に (店舗の社員が見られるように)
    if (s && m.storeAuto) {
      const sug = suggestFor(db, s.id);
      if (sug?.storeId && sug.storeId !== d.storeId) moveStore(db, d, sug.storeId);
    }
    d.extracted = { ...(d.extracted ?? {}), _inbox: next };
    name = s?.name ?? "";
    addAudit(db, { userId: user.id, action: "update", entity: "document", entityId: d.id, entityLabel: label(d), summary: s ? `請求書の受信箱の請求書の仕入先を「${s.name}」にしました${m.senderKey ? " (次からこの差出人は同じ仕入先にします)" : ""}` : "請求書の受信箱の請求書の仕入先を外しました", storeId: d.storeId, changes: [{ field: "supplierId", before, after: s?.name ?? "(なし)" }] });
    // 仕入先が決まって条件を満たせば、そのまま仕入請求書に登録する (自動登録がオンのとき。src/lib/bills/auto.ts)
    const auto = billAutoSettings(db);
    if (s && auto.enabled) {
      const check = checkBillAuto(db, d, toDateKey(new Date()));
      const r = check.ok ? registerCheckedBill(db, d, check, user, now, { approve: auto.approve, via: "bulk" }) : undefined;
      if (r) registered = ` 条件を満たしたため、仕入請求書 ${r.purchase.number} として登録し${r.approved ? "、支払を承認済みにしました" : "、管理者へ支払依頼を出しました"}。`;
    }
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, (name ? `仕入先を「${name}」にしました。` : "仕入先を外しました。") + registered));
}

function moveStore(db: Database, d: CapturedDocument, storeId: StoreId) {
  d.storeId = storeId;
  for (const a of db.attachments) if (a.parentType === "document" && a.parentId === d.id) a.storeId = storeId;
}

/** 店舗を変える (本部・管理者だけ。店長は自店舗の請求書だけを扱う) */
export async function setBillStore(formData: FormData) {
  const { user, back } = await userFor(formData);
  if (!canSeeAllStores(user)) fail(back, "店舗の変更は本部・管理者が行います。");
  const id = str(formData, "id");
  const storeId = str(formData, "storeId");
  await mutate((db) => {
    const d = docFor(db, user, id, back);
    if (!db.stores.some((s) => s.id === storeId)) fail(back, "店舗を選んでください。");
    if (billState(d) === "registered") fail(back, "登録済みの請求書の店舗は、仕入請求書の画面で直してください。");
    const before = d.storeId;
    if (before === storeId) fail(back, "変更はありませんでした。");
    moveStore(db, d, storeId);
    d.extracted = { ...(d.extracted ?? {}), _inbox: { ...billMeta(d)!, storeAuto: false } };
    addAudit(db, { userId: user.id, action: "update", entity: "document", entityId: d.id, entityLabel: label(d), summary: "請求書の受信箱の請求書の店舗を変更", storeId, changes: [{ field: "storeId", before, after: storeId }] });
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, "店舗を変更しました。"));
}

/** PDF のページの分け方を直す (「1-2, 3, 4-6」)。分けた請求書は読み取り直す */
export async function resplitBillPages(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  const d = docFor(getDb(), user, id, back);
  const m = billMeta(d)!;
  const p = parseRanges(str(formData, "ranges"), m.totalPages ?? 1);
  if (!p.ranges) fail(back, p.error ?? "ページの分け方を読めません。");
  const r = await resplitBill(id, p.ranges, "manual", user.id);
  if (!r.ids) fail(back, r.error ?? "分け直せませんでした。");
  readBillsLater(r.ids, user.id);
  revalidatePath(INBOX);
  redirect(withMsg(INBOX, `${r.ids.length} 通に分けました。${aiEnabled() ? "順に読み取ります。" : "内容を見ながら手入力で登録してください。"}`));
}

/* ---------------- Web で受け取る請求書のお知らせ ---------------- */

export async function skipNotice(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  const note = str(formData, "note");
  await mutate((db) => {
    const n = findNotice(db, id);
    if (!n || !canSeeNotice(user, n)) fail(back, "お知らせが見つかりません。");
    const err = setNoticeStatus(db, id, "skipped", user.id, nowIso(), { note });
    if (err) fail(back, err);
    addAudit(db, { userId: user.id, action: "update", entity: "document", entityId: id, entityLabel: n.subject?.slice(0, 60) ?? "請求書の発行のお知らせ", summary: `Web の請求書のお知らせを対応不要にしました (${note.slice(0, 100)})`, storeId: n.storeId, changes: [{ field: "status", before: "open", after: "skipped" }] });
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, "対応不要にしました。"));
}

export async function reopenNotice(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  await mutate((db) => {
    const n = findNotice(db, id);
    if (!n || !canSeeNotice(user, n)) fail(back, "お知らせが見つかりません。");
    const before = n.status;
    if (before === "open") fail(back, "すでに「取得が必要」です。");
    setNoticeStatus(db, id, "open", user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "document", entityId: id, entityLabel: n.subject?.slice(0, 60) ?? "請求書の発行のお知らせ", summary: "Web の請求書のお知らせを「取得が必要」に戻しました", storeId: n.storeId, changes: [{ field: "status", before, after: "open" }] });
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, "「取得が必要」に戻しました。"));
}

export async function setNoticeSupplier(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  const supplierId = str(formData, "supplierId");
  await mutate((db) => {
    const n = findNotice(db, id);
    if (!n || !canSeeNotice(user, n)) fail(back, "お知らせが見つかりません。");
    const s = supplierId ? db.suppliers.find((x) => x.id === supplierId) : undefined;
    if (supplierId && !s) fail(back, "仕入先が見つかりません。");
    const before = n.supplierId ? db.suppliers.find((x) => x.id === n.supplierId)?.name ?? n.supplierId : "(なし)";
    if (s) Object.assign(n, { supplierId: s.id, supplierBy: "manual" });
    else {
      delete n.supplierId;
      delete n.supplierBy;
    }
    if (s && n.fromAddress && !n.service) rememberSender(db, `m:${n.fromAddress.trim().toLowerCase()}`, s.id, user.id, nowIso());
    addAudit(db, { userId: user.id, action: "update", entity: "document", entityId: id, entityLabel: n.subject?.slice(0, 60) ?? "請求書の発行のお知らせ", summary: `Web の請求書のお知らせの仕入先を${s ? `「${s.name}」に` : "外し"}ました`, storeId: n.storeId, changes: [{ field: "supplierId", before, after: s?.name ?? "(なし)" }] });
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, "仕入先を変更しました。"));
}
