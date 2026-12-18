"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, mutate, nowIso } from "@/lib/db/store";
import type { CapturedDocument, Database, User } from "@/lib/db/types";
import { canEditBillRules, canManageBillAuto, canUseBillInbox } from "@/lib/auth/permissions";
import { PURCHASE_ACCOUNTS } from "@/lib/constants";
import { toDateKey } from "@/lib/format";
import { billDocs, billMeta, billState, canSeeBillDoc } from "@/lib/bills/inbox";
import { allocationOfDoc, billAutoSettings, checkBillAuto, registerCheckedBill, registerReadyBills, saveBillAutoSettings } from "@/lib/bills/auto";
import { ACCOUNT_WORDS_ID, accountWordsText, parseAccountWords, readAccountWords, rememberLines } from "@/lib/bills/account-words";
import { applyBillRows, billRowLabel, mergeBillRows, parseBillRowsText, planBillRows } from "@/lib/bills/bill-rows";
import { readTakeoverXlsx } from "@/lib/payables/takeover-batch";
import { notifyNewApprovals } from "@/lib/notify/approvals";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 請求書の受信箱の自動登録・まとめての登録・明細ごとの店舗と科目 (src/lib/bills/auto.ts・allocate.ts。お客様のご要望 2026-12-17「■1」「■2」)
 */

const INBOX = "/payables/inbox";
const RULES = "/payables/bill-rules";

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

/**
 * 明細ごとの店舗・科目を選んで保存する (項目 ls.<明細の番号> = 店舗・la.<明細の番号> = 科目。空 = 自動)。
 * 選んだ店舗・科目は仕入先 × 品名で覚え、次からの請求書にも使う。保存のあと条件を満たせば、そのまま仕入請求書に登録する (自動登録がオンのとき)
 */
export async function saveBillLines(formData: FormData) {
  const { user, back } = await userFor(formData);
  const id = str(formData, "id");
  const register = str(formData, "register") === "1";
  let message = "";
  const approvals: string[] = [];
  await mutate((db) => {
    const d = docFor(db, user, id, back);
    if (billState(d) === "registered") fail(back, "登録済みの請求書です。内訳は仕入請求書の画面で直してください。");
    const m = billMeta(d)!;
    if (!m.supplierId) fail(back, "先に仕入先を決めてください。");
    const stores = new Set(db.stores.map((s) => s.id));
    const before = allocationOfDoc(db, d);
    const lines: Record<string, { storeId?: string; account?: string }> = {};
    const remember: { name: string; storeId: string; account: string }[] = [];
    for (const l of before.lines) {
      const storeId = str(formData, `ls.${l.index}`);
      const account = str(formData, `la.${l.index}`);
      if (storeId && !stores.has(storeId)) fail(back, `${l.index + 1} 行目の店舗が正しくありません。`);
      if (account && !(PURCHASE_ACCOUNTS as readonly string[]).includes(account)) fail(back, `${l.index + 1} 行目の科目「${account}」は使えません。`);
      const changed = (storeId && storeId !== l.storeId) || (account && account !== l.account) || (storeId && l.storeWhy === "選択") || (account && l.accountWhy === "選択");
      if (!changed) continue;
      lines[String(l.index)] = { ...(storeId ? { storeId } : {}), ...(account ? { account } : {}) };
      const s2 = storeId || l.storeId;
      const a2 = account || l.account;
      if (s2 && a2 && l.name !== "(請求書の合計)") remember.push({ name: l.name, storeId: s2, account: a2 });
    }
    const now = nowIso();
    d.extracted = { ...(d.extracted ?? {}), _lineAlloc: { lines, by: user.id, at: now } };
    rememberLines(db, m.supplierId, remember, user.id, now);
    const after = allocationOfDoc(db, d);
    addAudit(db, { userId: user.id, action: "update", entity: "document", entityId: d.id, entityLabel: d.fileName.slice(0, 80), summary: `請求書の受信箱の請求書の明細の店舗・科目を選びました (${after.reason})`, storeId: d.storeId, changes: [{ field: "splits", before: before.reason, after: after.reason }] });
    message = after.complete ? `明細の店舗・科目を保存しました (${after.reason})。` : `保存しました。${after.reason}。`;
    const settings = billAutoSettings(db);
    if (register || settings.enabled) {
      const check = checkBillAuto(db, d, toDateKey(new Date()));
      if (check.ok) {
        const r = registerCheckedBill(db, d, check, user, now, { approve: settings.approve, via: "bulk" });
        if (r) {
          message += ` 条件を満たしたため、仕入請求書 ${r.purchase.number} として登録し${r.approved ? "、支払を承認済みにしました" : "、管理者へ支払依頼を出しました"}。`;
          if (!r.approved) approvals.push(r.approvalId);
        }
      } else if (register) message += ` まだ自動では登録できません: ${check.reasons.slice(0, 2).join(" / ")}`;
    }
  });
  if (approvals.length) await notifyNewApprovals(approvals, user.id);
  revalidatePath(INBOX);
  revalidatePath("/purchases");
  redirect(withMsg(back, message));
}

/** 条件を満たす請求書をまとめて登録する (選んだ請求書。選んでいなければ未処理のすべて)。条件を満たさない請求書は理由を出して残す */
export async function registerReadyBillsNow(formData: FormData) {
  const { user, back } = await userFor(formData);
  const picked = formData.getAll("docId").map(String).filter(Boolean);
  let result: { registered: number; approved: number; skipped: number } = { registered: 0, approved: 0, skipped: 0 };
  const approvals: string[] = [];
  await mutate((db) => {
    const ids = billDocs(db)
      .filter((d) => canSeeBillDoc(user, d) && billState(d) === "review" && (!picked.length || picked.includes(d.id)))
      .map((d) => d.id);
    if (!ids.length) fail(back, "登録する請求書がありません。");
    const settings = billAutoSettings(db);
    const r = registerReadyBills(db, ids, user, nowIso(), toDateKey(new Date()), { approve: settings.approve, via: "bulk" });
    for (const x of r.registered) if (!x.approved) approvals.push(x.approvalId);
    result = { registered: r.registered.length, approved: r.registered.filter((x) => x.approved).length, skipped: r.skipped.length };
  });
  // まとめて登録した支払依頼は 1 通ずつ知らせない (管理者は承認の画面の「まとめて承認」で確かめる)
  void approvals;
  revalidatePath(INBOX);
  revalidatePath("/purchases");
  const msg = result.registered
    ? `${result.registered} 件を仕入請求書として登録しました${result.approved === result.registered ? " (支払も承認済み)" : result.approved ? ` (うち ${result.approved} 件は支払も承認済み)` : "。管理者の「まとめて承認」で支払を承認してください"}。${result.skipped ? ` 確認が必要な ${result.skipped} 件は残しています (理由は一覧の「要確認」)。` : ""}`
    : `条件を満たす請求書はありませんでした。確認が必要な ${result.skipped} 件は、一覧の「要確認」の理由をご覧ください。`;
  redirect(withMsg(back, msg));
}

/** 自動登録の設定 (管理者): 読み取ったときに自動で登録する・支払の承認も自動にする */
export async function saveBillAutoSetting(formData: FormData) {
  const { user, back } = await userFor(formData);
  if (!canManageBillAuto(user)) fail(back, "自動登録の設定は管理者が変更します。");
  const enabled = str(formData, "enabled") === "1";
  const approve = str(formData, "approve") === "auto" ? "auto" : "bulk";
  await mutate((db) => {
    const prev = billAutoSettings(db);
    saveBillAutoSettings(db, { enabled, approve }, user.id, nowIso());
    const text = (s: { enabled: boolean; approve: string }) => `${s.enabled ? "自動で登録する" : "自動で登録しない"} / ${s.approve === "auto" ? "承認も自動" : "管理者がまとめて承認"}`;
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: "bill_auto", entityLabel: "請求書の受信箱の自動登録", summary: `請求書の受信箱の自動登録の設定を変更 (${text({ enabled, approve })})`, storeId: "hq", changes: [{ field: "billAuto", before: text(prev), after: text({ enabled, approve }) }] });
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, "自動登録の設定を保存しました。"));
}

/** 品名 → 科目の対応表 (本部・管理者)。空で保存すると既定の表に戻す */
export async function saveBillAccountWords(formData: FormData) {
  const { user, back } = await userFor(formData);
  if (!canEditBillRules(user)) fail(back, "品名と科目の対応表は本部・管理者が変更します。");
  const text = str(formData, "words");
  const r = parseAccountWords(text, PURCHASE_ACCOUNTS);
  if (r.errors.length) fail(back, r.errors.slice(0, 3).join(" / "));
  await mutate((db) => {
    const before = accountWordsText(readAccountWords(db));
    const now = nowIso();
    const row = db.settings.find((s) => s.id === ACCOUNT_WORDS_ID);
    if (!text.trim()) {
      if (row) db.settings.splice(db.settings.indexOf(row), 1);
    } else {
      const value = { words: r.words };
      if (row) Object.assign(row, { value, updatedBy: user.id, updatedAt: now });
      else db.settings.push({ id: ACCOUNT_WORDS_ID, value, updatedBy: user.id, updatedAt: now });
    }
    addAudit(db, { userId: user.id, action: "update", entity: "setting", entityId: ACCOUNT_WORDS_ID, entityLabel: "請求書の品名と科目の対応表", summary: text.trim() ? `請求書の品名と科目の対応表を変更 (${r.words.length} 行)` : "請求書の品名と科目の対応表を既定に戻しました", storeId: "hq", changes: [{ field: "accountWords", before: before.slice(0, 500), after: (text.trim() ? accountWordsText(r.words) : "(既定)").slice(0, 500) }] });
  });
  revalidatePath(INBOX);
  redirect(withMsg(back, text.trim() ? `品名と科目の対応表を保存しました (${r.words.length} 行)。` : "品名と科目の対応表を既定に戻しました。"));
}

/**
 * 仕入先ごとの振り分けの行 (1 行「仕入先, 店舗, 科目」) を保存する (本部・管理者)。
 * 文に書いた仕入先の行を置き換え、文から消した仕入先の行は外す (振り分けの行がない仕入先は、品名・前回の登録・宛名で決める)
 */
export async function saveBillRowsText(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), RULES);
  if (!canEditBillRules(user)) fail(back, "仕入先の振り分けの行は本部・管理者が変更します。");
  let changed = 0;
  await mutate((db) => {
    const r = parseBillRowsText(db, str(formData, "rows"), PURCHASE_ACCOUNTS);
    if (r.errors.length) fail(back, r.errors.slice(0, 3).join(" / "));
    const now = nowIso();
    const targets = [
      ...[...r.rows.entries()].map(([supplierId, rows]) => ({ supplierId, rows })),
      ...db.suppliers.filter((s) => (s.payProfile?.billRows ?? []).length && !r.rows.has(s.id)).map((s) => ({ supplierId: s.id, rows: [] })),
    ];
    const before = new Map(db.suppliers.map((s) => [s.id, (s.payProfile?.billRows ?? []).map((x) => billRowLabel(db, x) + " " + x.account).join(" / ")]));
    const ids = applyBillRows(db, targets, now);
    for (const id of ids) {
      const s = db.suppliers.find((x) => x.id === id)!;
      const after = (s.payProfile?.billRows ?? []).map((x) => billRowLabel(db, x) + " " + x.account).join(" / ");
      addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `請求書の振り分けの行 (店舗 × 科目) を変更`, storeId: "hq", changes: [{ field: "billRows", before: before.get(id) || "(なし)", after: after || "(なし)" }] });
    }
    changed = ids.length;
  });
  revalidatePath(RULES);
  revalidatePath(INBOX);
  redirect(withMsg(back, changed ? `${changed} 社の振り分けの行を保存しました。` : "変更はありませんでした。"));
}

/**
 * 買掛一覧・買掛支払管理 (従来の Excel) の「仕入先 × 店舗 × 科目」の行を、仕入先の振り分けの行に登録する (本部・管理者。見つかった仕入先の行を置き換える)。
 * 2 つのファイルを一緒に選ぶと、両方の行を合わせる (お客様のご指示 2026-12-18「■2」: 買掛一覧と買掛支払管理の振り分けの実績を使う)
 */
export async function importBillRowsFromLedger(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), RULES);
  if (!canEditBillRules(user)) fail(back, "仕入先の振り分けの行は本部・管理者が変更します。");
  const files = formData.getAll("file").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) fail(back, "買掛一覧・買掛支払管理の Excel ファイルを選んでください。");
  if (files.length > 3) fail(back, "一度に選べるファイルは 3 つまでです。");
  if (files.some((f) => !/\.xlsx$/i.test(f.name))) fail(back, "Excel (.xlsx) のファイルを選んでください。");
  const tables = await Promise.all(files.map(async (f) => ({ name: f.name, table: readTakeoverXlsx([{ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }]) })));
  const table = { lines: tables.flatMap((t) => t.table.lines), ledgerSheet: tables.map((t) => t.table.ledgerSheet).filter(Boolean).join("・") };
  const file = { name: files.map((f) => f.name).join("・") };
  if (!table.lines.length) fail(back, "「仕入先 × 店舗 × 科目」の行が見つかりませんでした (買掛一覧は月の写しのシート「8.9」など、買掛支払管理は「月別買掛入力」のあるファイルを選んでください)。");
  let message = "";
  await mutate((db) => {
    const plan = planBillRows(db, table.lines, PURCHASE_ACCOUNTS);
    // 「登録済みの行に足す」: 1 つずつ読み込むとき (買掛一覧と買掛支払管理は合わせると送れる大きさを超えることがある)
    if (str(formData, "merge") === "1") for (const x of plan.suppliers) x.rows = mergeBillRows(x.before, x.rows);
    const now = nowIso();
    const ids = applyBillRows(db, plan.suppliers, now);
    for (const id of ids) {
      const p = plan.suppliers.find((x) => x.supplierId === id)!;
      addAudit(db, { userId: user.id, action: "update", entity: "supplier", entityId: id, entityLabel: p.name, summary: `買掛一覧 (${file.name}${table.ledgerSheet ? ` / ${table.ledgerSheet}` : ""}) から請求書の振り分けの行を登録`, storeId: "hq", changes: [{ field: "billRows", before: p.before.map((x) => billRowLabel(db, x) + " " + x.account).join(" / ") || "(なし)", after: p.rows.map((x) => billRowLabel(db, x) + " " + x.account).join(" / ") }] });
    }
    message = `${files.length > 1 ? `${files.length} つのファイル` : "買掛一覧"}から ${plan.suppliers.length} 社の振り分けの行を読み取り、${ids.length} 社を登録しました。`;
    if (plan.unmatched.length) message += ` 仕入先マスタに見つからない ${plan.unmatched.length} 社は登録していません (${plan.unmatched.slice(0, 5).join("・")}${plan.unmatched.length > 5 ? " ほか" : ""})。`;
    if (plan.badAccounts.length) message += ` 使えない科目: ${plan.badAccounts.slice(0, 5).join("・")}。`;
  });
  revalidatePath(RULES);
  revalidatePath(INBOX);
  redirect(withMsg(back, message));
}
