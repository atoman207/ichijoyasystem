"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import type { Database, PurchasePayMethod, StoreId } from "@/lib/db/types";
import { assignDeductions, type DeductionAlloc } from "@/lib/payment-deduction";
import { canManageBank } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { BANK_IMPORTS_ID, bankAccounts, bankImports, bankLines, linesRowId, saveSettingRow, type BankLine, type ManualCategory } from "@/lib/bank/lines";
import { BANK_FILE_RE, cleanBankAccountInput, importBankStatements, readBankFiles, saveBankAccountTo, type BankFileInput, type BankImportFileResult } from "@/lib/bank/import";
import { BULK_MAX, bulkCandidates, lineCandidates, matchContext, type BankActionKind } from "@/lib/bank/match";
import { applyBankAction, undoBankMatch, type BankActionInput } from "@/lib/bank/apply";
import { fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 銀行の入出金明細: 口座の登録・明細の取込 (元のファイルは証憑として保存)・取込の取り消し・照合・照合の取り消し。本部スタッフ・管理者 (canManageBank)
 */

const BASE = "/finance/bank";
const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const MAX_BYTES = 4.2 * 1024 * 1024;

function guard(user: Awaited<ReturnType<typeof requireActionUser>>, back: string) {
  if (!canManageBank(user)) fail(back, "銀行の入出金明細は本部スタッフ・管理者が扱います。");
}

const revalidate = () => {
  for (const p of [BASE, "/finance", "/finance/month", "/payables", "/purchases", "/invoices", "/expenses", "/cashbook"]) revalidatePath(p);
};

/** 口座の登録・変更 (口座番号は下 4 桁だけ持つ) */
export async function saveBankAccount(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BASE}?tab=accounts`;
  guard(user, back);
  const id = str(formData, "id");
  const input = cleanBankAccountInput({
    id: id || undefined,
    bank: str(formData, "bank"),
    branch: str(formData, "branch"),
    type: str(formData, "type"),
    last4: str(formData, "last4"),
    nickname: str(formData, "nickname"),
    bankCode: str(formData, "bankCode"),
    branchCode: str(formData, "branchCode"),
    storeId: str(formData, "storeId"),
    note: str(formData, "note"),
    active: formData.get("active") === "on",
  });
  if ("error" in input) fail(back, input.error);
  let label = "";
  await mutate((db) => {
    const r = saveBankAccountTo(db, id || undefined, input.fields, user.id);
    if ("error" in r) fail(back, r.error);
    label = r.label;
  });
  revalidatePath(BASE);
  redirect(withMsg(back, `口座 ${label} を保存しました。`));
}

/** 明細のファイルを取り込む (複数可。同じ明細は 2 回取り込まない。元のファイルは証憑として保存。ファイルの中の口座ごとに、登録した口座へ振り分ける) */
export async function importBankFiles(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BASE}?tab=import`;
  guard(user, back);
  const accountId = str(formData, "accountId");
  const accounts = bankAccounts(getDb().settings);
  const account = accounts.find((a) => a.id === accountId && a.active);
  if (!account) fail(back, "取り込む口座を選んでください (口座のタブで登録します)。");
  const files: BankFileInput[] = [];
  for (const f of formData.getAll("files")) {
    if (typeof f !== "object" || !("arrayBuffer" in f) || (f as File).size === 0) continue;
    const file = f as File;
    if (!BANK_FILE_RE.test(file.name)) fail(back, `${file.name}: 銀行の画面で保存した CSV・Excel・全銀協の形式のファイルか、明細の PDF・写真 (JPEG・PNG) を選んでください。`);
    files.push({ name: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
  }
  if (!files.length) fail(back, "取り込むファイルを選んでください。");
  if (files.reduce((a, f) => a + f.bytes.length, 0) > MAX_BYTES) fail(back, "一度に送れるのは合わせて 4.2 MB までです。期間を分けて保存したファイルを選んでください。");
  const today = toDateKey(new Date());

  // 読み取り (書く前に。PDF・写真の AI の読み取りもここで済ませる) → 取込 (証憑の保存・明細・取込の記録)
  const parsed = await readBankFiles(files, { chosen: account, accounts, today, userId: user.id });
  const results = await importBankStatements(user.id, parsed, { today });
  revalidatePath(BASE);
  const ok = results.filter((r) => !r.error);
  const ng = results.filter((r) => r.error);
  const split = (r: BankImportFileResult) => (r.accounts.length > 1 || r.accounts.some((a) => a.id !== accountId) ? ` · 口座ごと: ${r.accounts.map((a) => `${a.label} ${a.added} 行${a.duplicates ? ` (取込済み ${a.duplicates} 行)` : ""}`).join("、")}` : "");
  const text = [
    ...ok.map((r) => `${r.name}${r.ai ? " (AI で読み取り・残高と件数を確かめました)" : ""}: 新しい明細 ${r.added} 行${r.duplicates ? ` (取込済みの ${r.duplicates} 行は除きました)` : ""}${r.warnings.length ? ` · 注意 ${r.warnings.length} 件` : ""}${split(r)}`),
    ...ng.map((r) => `${r.name}: 取り込めませんでした (${r.error})`),
  ].join(" / ");
  const added = ok.reduce((a, r) => a + r.added, 0);
  if (!ok.length) fail(back, text);
  const firstNew = ok.flatMap((r) => r.accounts).find((a) => a.added && a.id === accountId) ?? ok.flatMap((r) => r.accounts).find((a) => a.added);
  redirect(withMsg(added ? `${BASE}?tab=unmatched&account=${firstNew?.id ?? accountId}` : back, text));
}

/** 取り込みを取り消す (その取込の、まだ照合していない明細を消す) */
export async function undoBankImport(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BASE}?tab=import`;
  guard(user, back);
  const id = str(formData, "id");
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "取り消す理由を入れてください。");
  let msg = "";
  await mutate((db) => {
    const imports = bankImports(db.settings);
    const rec = imports.find((x) => x.id === id);
    if (!rec) fail(back, "取込の記録が見つかりません。");
    if (rec.undone) fail(back, "この取込はもう取り消してあります。");
    const lines = bankLines(db.settings, { accountId: rec.accountId }).filter((l) => l.importId === id);
    const matched = lines.filter((l) => l.match);
    if (matched.length) fail(back, `この取込の明細のうち ${matched.length} 行は照合済みです。先に照合を取り消してください。`);
    const now = nowIso();
    for (const m of new Set(lines.map((l) => l.date.slice(0, 7)))) {
      const row = db.settings.find((s) => s.id === linesRowId(rec.accountId, m));
      if (!row) continue;
      const list = ((row.value as { lines?: BankLine[] }).lines ?? []).filter((l) => l.importId !== id);
      Object.assign(row, { value: { lines: list }, updatedBy: user.id, updatedAt: now });
    }
    rec.undone = { by: user.id, at: now, removed: lines.length };
    saveSettingRow(db, BANK_IMPORTS_ID, { list: JSON.parse(JSON.stringify(imports)) }, user.id, now);
    addAudit(db, { userId: user.id, action: "delete", entity: "accounting", entityId: id, entityLabel: `入出金明細 ${rec.fileName}`, summary: `銀行の入出金明細の取込を取り消し (${rec.fileName} · ${lines.length} 行) · 理由: ${reason}`, storeId: "hq" });
    msg = `${rec.fileName} の取込を取り消しました (${lines.length} 行)。元のファイルは証憑として残っています。`;
  });
  revalidatePath(BASE);
  redirect(withMsg(back, msg));
}

const ACTIONS: BankActionKind[] = ["payment", "settle", "link", "pay_purchase", "pay_transfer", "pay_recurring", "pay_expense", "prepay", "classify"];
const all = (fd: FormData, key: string) => [...new Set(fd.getAll(key).map(String).filter(Boolean))];

/** 照合を記録する: 候補 (cand) を選ぶか、手で選んだ記録 */
/** 手で選んだ請求書への差し引かれた額の割り当て (入りきらなければ断る) */
function manualDeductions(db: Database, allocs: { invoiceId: string; amount: number }[], amounts: { collect_discount: number; dues: number }, back: string): DeductionAlloc[] | undefined {
  if (amounts.collect_discount < 0 || amounts.dues < 0) fail(back, "差し引かれた額 (回収値引・会費) にマイナスは入れられません。");
  if (!amounts.collect_discount && !amounts.dues) return undefined;
  if (!allocs.length) fail(back, "差し引かれた額 (回収値引・会費) を割り当てる請求書を選んでください。");
  const rows = allocs.map((a) => {
    const inv = db.invoices.find((i) => i.id === a.invoiceId);
    return { invoiceId: a.invoiceId, remaining: inv ? inv.total - inv.paidAmount : 0, alloc: Math.max(0, a.amount) };
  });
  const out = assignDeductions(rows, amounts);
  if (!out) fail(back, "差し引かれた額 (回収値引・会費) が、選んだ請求書の残り (振込の割り当てを引いたあと) より多くなっています。");
  return out;
}

export async function recordBankMatch(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `${BASE}?tab=unmatched`);
  guard(user, back);
  const lineId = str(formData, "line");
  const cand = str(formData, "cand");
  const note = str(formData, "note").slice(0, 200);
  const today = toDateKey(new Date());
  let msg = "";
  await mutate((db) => {
    let input: BankActionInput;
    if (cand) {
      const line = bankLines(db.settings).find((l) => l.id === lineId);
      if (!line) fail(back, "明細の行が見つかりません。");
      const c = lineCandidates(matchContext(db), line, 200).find((x) => x.key === cand);
      if (!c) fail(back, "候補の内容が変わりました (ほかの画面で記録した可能性があります)。画面を開き直してください。");
      input = { action: c.action, allocs: c.allocs, rest: c.rest, paymentIds: c.paymentIds, legacyTxnIds: c.legacyTxnIds, links: c.links, purchaseIds: c.purchaseIds, method: c.method, mode: c.mode, supplierId: c.supplierId, storeId: c.storeId, batchId: c.batchId, recurringKey: c.recurringKey, expenseIds: c.expenseIds, category: c.category, deductions: c.deductions, payoutId: c.payoutId, note: note || c.note || undefined };
    } else {
      const actionRaw = str(formData, "action");
      const action = ACTIONS.includes(actionRaw as BankActionKind) ? (actionRaw as BankActionKind) : undefined;
      if (!action) fail(back, "照合の種類を選んでください。");
      const invoices = all(formData, "inv");
      input = {
        action,
        allocs: invoices.map((id) => ({ invoiceId: id, amount: Math.round(numField(formData, `amt:${id}`)) })),
        rest: Math.round(numField(formData, "rest")),
        // 振込のときに差し引かれた額 (回収値引・会費): チェックした請求書の 残り − 振込の割り当て に順に入れる
        deductions: manualDeductions(db, invoices.map((id) => ({ invoiceId: id, amount: Math.round(numField(formData, `amt:${id}`)) })), { collect_discount: Math.round(numField(formData, "dedFee")), dues: Math.round(numField(formData, "dedDues")) }, back),
        paymentIds: all(formData, "pay"),
        legacyTxnIds: all(formData, "lgc"),
        links: all(formData, "ref").map((x) => {
          const i = x.indexOf(":");
          return { type: x.slice(0, i), id: x.slice(i + 1) };
        }),
        purchaseIds: all(formData, "purchase"),
        method: (str(formData, "method") || undefined) as PurchasePayMethod | undefined,
        mode: (["partial", "over"] as const).find((x) => x === str(formData, "mode")),
        supplierId: str(formData, "supplier") || undefined,
        storeId: (str(formData, "store") || undefined) as StoreId | undefined,
        batchId: str(formData, "batch") || undefined,
        recurringKey: str(formData, "recKey") || undefined,
        expenseIds: all(formData, "expense"),
        category: (str(formData, "category") || undefined) as ManualCategory | undefined,
        note: note || undefined,
      };
    }
    const r = applyBankAction(db, user.id, lineId, input, today);
    if (r.error) fail(back, r.error);
    msg = `照合しました: ${r.summary}`;
  });
  revalidate();
  redirect(withMsg(back, msg));
}

/**
 * 候補どおりにまとめて照合する (入金の照合・出金の照合の画面の「まとめて照合」)。印を付けた行の「行 ID:候補の key」を受け取り、
 * 記録の前の状態で bulkCandidates を計算し直して、同じ候補のままの行だけを順に照合する。どれか 1 つでも記録できなければ何も記録しない
 */
export async function recordBankBulk(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `${BASE}?tab=in`);
  guard(user, back);
  const picks = formData
    .getAll("pick")
    .map(String)
    .map((v) => {
      const i = v.indexOf("|");
      return i > 0 ? { line: v.slice(0, i), cand: v.slice(i + 1) } : undefined;
    })
    .filter((x): x is { line: string; cand: string } => Boolean(x));
  if (!picks.length) fail(back, "照合する明細に印を付けてください。");
  if (picks.length > BULK_MAX) fail(back, `一度にまとめて照合できるのは ${BULK_MAX} 行までです。`);
  const today = toDateKey(new Date());
  let msg = "";
  await mutate((db) => {
    const ids = new Set(picks.map((p) => p.line));
    const lines = bankLines(db.settings).filter((l) => ids.has(l.id));
    // 画面と同じ範囲 (同じ月・同じ向きの照合していない行。すべての口座) で計算する (ほかの行と同じ記録を使う候補は、画面と同じくまとめて照合しない)
    const months = new Set(lines.map((l) => l.date.slice(0, 7)));
    const dirs = new Set(lines.map((l) => l.dir));
    const all = bankLines(db.settings).filter((l) => !l.match && dirs.has(l.dir) && months.has(l.date.slice(0, 7)));
    const ok = new Map(bulkCandidates(matchContext(db), all, today).map((b) => [b.line.id, b.cand]));
    const plan = picks.map((p) => {
      const c = ok.get(p.line);
      if (!c || c.key !== p.cand) fail(back, "候補の内容が変わった明細があります (ほかの画面で記録した可能性があります)。画面を開き直してください。何も記録していません。");
      return { lineId: p.line, c };
    });
    let total = 0;
    for (const { lineId, c } of plan) {
      const r = applyBankAction(db, user.id, lineId, { action: c.action, allocs: c.allocs, rest: c.rest, paymentIds: c.paymentIds, legacyTxnIds: c.legacyTxnIds, links: c.links, purchaseIds: c.purchaseIds, method: c.method, mode: c.mode, supplierId: c.supplierId, storeId: c.storeId, batchId: c.batchId, recurringKey: c.recurringKey, expenseIds: c.expenseIds, category: c.category, deductions: c.deductions, payoutId: c.payoutId, note: c.note ? `${c.note} (まとめて照合)` : "まとめて照合 (候補どおり)" }, today);
      if (r.error) fail(back, `${r.line?.date ?? ""} ${c.title}: ${r.error} (何も記録していません)`);
      total += r.line?.amount ?? 0;
    }
    addAudit(db, { userId: user.id, action: "update", entity: "accounting", entityId: "bank_bulk", entityLabel: "銀行の明細のまとめての照合", summary: `候補どおりにまとめて照合 (${plan.length} 行 · ${yen(total)})`, storeId: "hq" });
    msg = `${plan.length} 行 (${yen(total)}) を候補どおりに照合しました。`;
  });
  revalidate();
  redirect(withMsg(back, msg));
}

/** 照合を取り消す (入金・支払完了・消込は元に戻す) */
export async function undoBankMatchAction(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `${BASE}?tab=unmatched`);
  guard(user, back);
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "取り消す理由を入れてください。");
  let msg = "";
  await mutate((db) => {
    const r = undoBankMatch(db, user.id, str(formData, "line"), reason, toDateKey(new Date()));
    if (r.error) fail(back, r.error);
    msg = `照合を取り消しました: ${r.summary}`;
  });
  revalidate();
  redirect(withMsg(back, msg));
}
