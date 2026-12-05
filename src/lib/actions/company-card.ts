"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nextNumber, nowIso } from "@/lib/db/store";
import type { Database, Expense, StoreId } from "@/lib/db/types";
import { canManageCompanyCard } from "@/lib/auth/permissions";
import { EXPENSE_ACCOUNTS } from "@/lib/constants";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";
import { readStatementFile } from "@/lib/statements/read";
import { addEvidence, monthOf } from "@/lib/evidence/evidence";
import { putEvidenceFiles } from "@/lib/evidence/store";
import { closedReason } from "@/lib/mgmt/close";
import { CARD_SETTINGS_ID, cardConfig, cardLines, cardLinesRow, findCardLine, matchingExpenses, parseCardStatement, partsProblem, suggestCardLine, takenExpenseIds, taxOf, touchCardLine, type CardItem, type CardLine, type CardPart } from "@/lib/company-card/card";
import { amazonProposals, groupItems, parseAmazonOrders, putAmazonOrders, type AmazonOrder, type LineProposal } from "@/lib/company-card/amazon";

/**
 * 会社のカードの利用明細 (src/lib/company-card/card.ts) の操作。どれも本部スタッフ・管理者 (canManageCompanyCard)
 */

const BACK = "/expenses/card";
const FILE_MAX = 10 * 1024 * 1024;
const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

function guard(user: Parameters<typeof canManageCompanyCard>[0], back: string) {
  if (!canManageCompanyCard(user)) fail(back, "会社のカードの利用明細を扱えるのは本部スタッフ・管理者です。");
}

/** 利用明細のファイルを取り込む (いくつでも。同じ行は 2 回取り込まない)。元のファイルは証憑として保存する */
export async function importCardStatement(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  guard(user, back);
  const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) fail(back, "利用明細のファイル (CSV・Excel) を選んでください。");
  const refMonth = /^\d{4}-\d{2}$/.test(str(formData, "month")) ? str(formData, "month") : undefined;
  const parsed: { name: string; bytes: Buffer; lines: ReturnType<typeof parseCardStatement>["lines"]; errors: string[] }[] = [];
  for (const f of files.slice(0, 12)) {
    if (f.size > FILE_MAX) fail(back, `${f.name}: ファイルは 10 MB までです。`);
    const bytes = Buffer.from(await f.arrayBuffer());
    const r = parseCardStatement(readStatementFile(f.name, bytes), { refDate: refMonth ? `${refMonth}-28` : undefined });
    if (!r.lines.length) fail(back, `${f.name}: ${r.errors[0] ?? "利用明細の行が見つかりませんでした。"}`);
    parsed.push({ name: f.name.slice(0, 200), bytes, lines: r.lines, errors: r.errors });
  }
  const now = nowIso();
  const month = monthOf(now);
  // 元のファイルを先にディスクへ (証憑。消さない)
  const stored: { evidenceId: string; files: Awaited<ReturnType<typeof putEvidenceFiles>>["files"] }[] = [];
  for (const p of parsed) {
    const evidenceId = newId("evd");
    stored.push({ evidenceId, files: (await putEvidenceFiles(evidenceId, month, [{ name: p.name, bytes: p.bytes }])).files });
  }
  let added = 0;
  let dup = 0;
  let linked = 0;
  await mutate((db) => {
    const all = cardLines(db);
    const have = new Set(all.map((l) => l.id));
    const taken = takenExpenseIds(all);
    parsed.forEach((p, i) => {
      const { doc } = addEvidence(
        db,
        {
          id: stored[i].evidenceId,
          month,
          kind: "card_statement",
          title: `会社のカードの利用明細 (${p.name})`,
          date: p.lines.map((l) => l.date).sort().at(-1),
          amount: p.lines.reduce((a, l) => a + l.amount, 0),
          counterparty: "カード会社",
          source: "upload",
          receivedAt: now,
          files: stored[i].files,
        },
        user.id,
        now,
      );
      for (const l of p.lines) {
        if (have.has(l.id)) {
          dup++;
          continue;
        }
        have.add(l.id);
        const line: CardLine = { ...l, evidenceId: doc.id, fileName: p.name, importedAt: now, importedBy: user.id, status: "open" };
        // レシートの撮影などで登録済みの法人カードの経費があれば結ぶ (候補が 1 件だけのとき)
        const same = matchingExpenses(db, line, taken);
        if (same.length === 1) {
          line.status = "linked";
          line.expenseIds = [same[0].id];
          line.handledBy = user.id;
          line.handledAt = now;
          taken.add(same[0].id);
          linked++;
        }
        cardLinesRow(db, l.date.slice(0, 7), user.id, now).push(line);
        doc.refs.push({ type: "card_line", id: line.id });
        added++;
      }
    });
    addAudit(db, { userId: user.id, action: "import", entity: "card_statement", entityId: stored[0].evidenceId, entityLabel: parsed.map((p) => p.name).join("・").slice(0, 120), summary: `会社のカードの利用明細を取込 (${parsed.length} ファイル・新しい行 ${added} 行${dup ? `・取込済み ${dup} 行` : ""}${linked ? `・登録済みの経費と同じ ${linked} 行` : ""})`, storeId: "hq" });
  });
  revalidatePath(BACK);
  const notes = parsed.flatMap((p) => p.errors);
  redirect(withMsg(back, `利用明細を取り込みました (新しい行 ${added} 行${dup ? `・取込済みの行 ${dup} 行は取り込んでいません` : ""}${linked ? `・${linked} 行は登録済みの経費と同じとして結びました` : ""})。${notes.length ? notes.join(" ") : ""}`));
}

/** 経費を作る (法人カード・精算済み。mutate の中) */
function makeExpense(db: Database, userId: string, line: CardLine, part: CardPart, now: string, index: number, count: number): Expense {
  const e: Expense = {
    id: newId("exp"),
    number: nextNumber(db, "EXP", db.expenses, line.date),
    storeId: part.storeId,
    submittedBy: userId,
    date: line.date,
    vendor: line.merchant,
    amount: part.amount,
    taxAmount: part.taxAmount,
    account: part.account,
    paymentMethod: "card",
    description: `会社のカードの利用明細から${line.card ? ` (${line.card})` : ""}${count > 1 ? ` · ${index + 1}/${count}` : ""}${part.label ? ` · ${part.label.slice(0, 120)}` : ""}${part.reduced ? " · 軽減税率 8%" : ""}${part.nonInvoice ? " · 非インボイス" : ""}`,
    status: "paid",
    source: "manual",
    approvedBy: userId,
    approvedAt: now,
    paidAt: line.date,
    paidBy: userId,
    createdAt: now,
    updatedAt: now,
  };
  db.expenses.push(e);
  return e;
}

function registerLine(db: Database, userId: string, line: CardLine, parts: CardPart[], now: string, back: string, max = 4) {
  const stores = new Set(db.stores.map((s) => s.id));
  const accounts = new Set<string>(EXPENSE_ACCOUNTS);
  const problem = partsProblem(line, parts, stores, accounts, max);
  if (problem) fail(back, `${line.date} ${line.merchant}: ${problem}`);
  const closed = closedReason(db, line.date, "会社のカードの経費の登録");
  if (closed) fail(back, closed);
  const made = parts.map((p, i) => makeExpense(db, userId, line, p, now, i, parts.length));
  line.status = "registered";
  line.parts = parts;
  line.expenseIds = made.map((e) => e.id);
  line.handledBy = userId;
  line.handledAt = now;
  touchCardLine(db, line, userId, now);
  for (const e of made) addAudit(db, { userId, action: "create", entity: "expense", entityId: e.id, entityLabel: e.number, summary: `会社のカードの利用明細から経費を登録 (${line.date} ${line.merchant} ${yen(e.amount)} / ${e.account})`, storeId: e.storeId });
}

/** 選んだ行をまとめて経費として登録する (行ごとの店舗・科目。分けない) */
export async function registerCardLines(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  guard(user, back);
  const ids = formData.getAll("line").map(String).filter(Boolean);
  if (!ids.length) fail(back, "登録する行を選んでください。");
  let count = 0;
  let total = 0;
  await mutate((db) => {
    const now = nowIso();
    for (const id of ids) {
      const line = findCardLine(db, id);
      if (!line || line.status !== "open") continue;
      const storeId = str(formData, `store_${id}`) as StoreId;
      const account = str(formData, `account_${id}`);
      const reduced = str(formData, `reduced_${id}`) === "1";
      registerLine(db, user.id, line, [{ storeId, account, amount: line.amount, taxAmount: taxOf(line.amount, reduced), ...(reduced ? { reduced } : {}) }], now, back);
      count++;
      total += line.amount;
    }
    if (!count) fail(back, "振り分け待ちの行がありません (ほかの人が先に登録した可能性があります。画面を開き直してください)。");
  });
  revalidatePath(BACK);
  revalidatePath("/expenses");
  redirect(withMsg(back, `${count} 行 (${yen(total)}) を経費として登録しました (支払方法: 法人カード)。`));
}

/** 1 行を店舗・科目に分けて登録する (4 つまで。合計 = 利用金額) */
export async function registerCardLineSplit(lineId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  guard(user, back);
  const parts: CardPart[] = [];
  for (let i = 1; i <= 4; i++) {
    const amount = Number(str(formData, `p${i}_amount`).replace(/[,，円¥]/g, ""));
    const storeId = str(formData, `p${i}_store`) as StoreId;
    const account = str(formData, `p${i}_account`);
    if (!amount && !account) continue;
    const reduced = str(formData, `p${i}_reduced`) === "1";
    parts.push({ storeId, account, amount: Math.round(amount), taxAmount: taxOf(Math.round(amount), reduced), ...(reduced ? { reduced } : {}) });
  }
  await mutate((db) => {
    const line = findCardLine(db, lineId);
    if (!line || line.status !== "open") fail(back, "振り分け待ちの行が見つかりません。");
    registerLine(db, user.id, line, parts, nowIso(), back);
  });
  revalidatePath(BACK);
  revalidatePath("/expenses");
  redirect(withMsg(back, `${parts.length} つに分けて経費として登録しました。`));
}

/** 登録済みの法人カードの経費 (レシートから登録したものなど) と同じ買い物として結ぶ (経費は作らない) */
export async function linkCardLine(lineId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  guard(user, back);
  const expenseId = str(formData, "expenseId");
  await mutate((db) => {
    const line = findCardLine(db, lineId);
    if (!line || line.status !== "open") fail(back, "振り分け待ちの行が見つかりません。");
    const e = db.expenses.find((x) => x.id === expenseId);
    if (!e || e.paymentMethod !== "card") fail(back, "法人カードの経費が見つかりません。");
    if (takenExpenseIds(cardLines(db)).has(e.id)) fail(back, `経費 ${e.number} はほかの行と結んでいます。`);
    const now = nowIso();
    line.status = "linked";
    line.expenseIds = [e.id];
    line.handledBy = user.id;
    line.handledAt = now;
    touchCardLine(db, line, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "expense", entityId: e.id, entityLabel: e.number, summary: `会社のカードの利用明細の行 (${line.date} ${line.merchant} ${yen(line.amount)}) と同じ買い物として結びました`, storeId: e.storeId });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "登録済みの経費と結びました。"));
}

/** 対象外にする (個人の立替の精算・年会費を別に仕訳する など。理由を残す) */
export async function ignoreCardLine(lineId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  guard(user, back);
  const note = str(formData, "note").slice(0, 200);
  if (!note) fail(back, "対象外にする理由を入れてください。");
  await mutate((db) => {
    const line = findCardLine(db, lineId);
    if (!line || line.status !== "open") fail(back, "振り分け待ちの行が見つかりません。");
    const now = nowIso();
    line.status = "ignored";
    line.ignoreNote = note;
    line.handledBy = user.id;
    line.handledAt = now;
    touchCardLine(db, line, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "card_statement", entityId: line.id, entityLabel: `${line.date} ${line.merchant}`, summary: `会社のカードの利用明細の行を対象外に (${yen(line.amount)}) · 理由: ${note}`, storeId: "hq" });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "対象外にしました。"));
}

/**
 * 振り分け待ちに戻す (理由は必須): 登録した経費は削除し (月次確定の月は断る)、結んだ経費は結びを外すだけ、対象外は戻すだけ
 */
export async function reopenCardLine(lineId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  guard(user, back);
  const reason = str(formData, "reason").slice(0, 200);
  if (!reason) fail(back, "戻す理由を入れてください。");
  await mutate((db) => {
    const line = findCardLine(db, lineId);
    if (!line || line.status === "open") fail(back, "行が見つからないか、すでに振り分け待ちです。");
    const now = nowIso();
    if (line.status === "registered") {
      const closed = closedReason(db, line.date, "経費の削除");
      if (closed) fail(back, closed);
      for (const id of line.expenseIds ?? []) {
        const i = db.expenses.findIndex((e) => e.id === id);
        if (i < 0) continue;
        const e = db.expenses[i];
        db.expenses.splice(i, 1);
        addAudit(db, { userId: user.id, action: "delete", entity: "expense", entityId: e.id, entityLabel: e.number, summary: `会社のカードの利用明細から登録した経費を削除 (${e.vendor} ${yen(e.amount)} / ${e.account}) · 理由: ${reason}`, storeId: e.storeId, changes: [{ field: "deletedRecord", before: { ...e }, after: null }] });
      }
    } else addAudit(db, { userId: user.id, action: "update", entity: "card_statement", entityId: line.id, entityLabel: `${line.date} ${line.merchant}`, summary: `会社のカードの利用明細の行を振り分け待ちに戻しました (${line.status === "linked" ? "経費との結びを外す" : "対象外を戻す"}) · 理由: ${reason}`, storeId: "hq" });
    line.status = "open";
    delete line.parts;
    delete line.expenseIds;
    delete line.ignoreNote;
    delete line.items;
    delete line.amazonOrderIds;
    delete line.amazonCovers;
    line.handledBy = user.id;
    line.handledAt = now;
    touchCardLine(db, line, user.id, now);
  });
  revalidatePath(BACK);
  revalidatePath("/expenses");
  redirect(withMsg(back, "振り分け待ちに戻しました。"));
}

/** 行に領収書・レシートの写真を足す (証憑。結んだ経費にもひも付ける) */
export async function addCardReceipt(lineId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  guard(user, back);
  const file = formData.get("file");
  if (!(file instanceof File) || !file.size) fail(back, "領収書の写真か PDF を選んでください。");
  if (file.size > FILE_MAX) fail(back, "ファイルは 10 MB までです。");
  const line = findCardLine(getDb(), lineId);
  if (!line) fail(back, "行が見つかりません。");
  const now = nowIso();
  const month = monthOf(now);
  const evidenceId = newId("evd");
  const { files } = await putEvidenceFiles(evidenceId, month, [{ name: file.name || "receipt.jpg", bytes: Buffer.from(await file.arrayBuffer()) }]);
  if (!files.length) fail(back, "ファイルを保存できませんでした。");
  if (!/^(image\/|application\/pdf)/.test(files[0].type)) fail(back, "写真 (JPEG・PNG など) か PDF を選んでください。");
  await mutate((db) => {
    const l = findCardLine(db, lineId);
    if (!l) fail(back, "行が見つかりません。");
    const { doc } = addEvidence(db, { id: evidenceId, month, kind: "receipt", title: `領収書 (${l.date} ${l.merchant})`, date: l.date, amount: l.amount, counterparty: l.merchant, source: "upload", receivedAt: now, files, refs: [{ type: "card_line", id: l.id }, ...(l.expenseIds ?? []).map((id) => ({ type: "expense", id }))] }, user.id, now);
    l.receiptEvidenceIds = [...new Set([...(l.receiptEvidenceIds ?? []), doc.id])];
    touchCardLine(db, l, user.id, now);
    addAudit(db, { userId: user.id, action: "update", entity: "card_statement", entityId: l.id, entityLabel: `${l.date} ${l.merchant}`, summary: `会社のカードの利用明細の行に領収書を保存 (${files[0].name})`, storeId: "hq" });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "領収書を保存しました (証憑)。"));
}

/** カードの設定 (1 行 1 枚: 呼び名, 番号の下 4 桁, 使う人, ふだんの店舗の ID) */
export async function saveCardSettings(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), `${BACK}?tab=settings`);
  guard(user, back);
  const db0 = getDb();
  const stores = new Map(db0.stores.flatMap((s) => [[s.id, s.id], [s.name, s.id], [s.shortName ?? s.name, s.id]] as [string, string][]));
  const cards = str(formData, "cards")
    .split(/\r?\n/)
    .map((l) => l.split(/[,，\t]/).map((x) => x.trim()))
    .filter((c) => c[0])
    .slice(0, 20)
    .map(([label, last4, holder, store]) => {
      const digits = (last4 ?? "").replace(/\D/g, "").slice(-4);
      const storeId = store ? stores.get(store) : undefined;
      if (store && !storeId) fail(back, `店舗「${store}」が見つかりません (店舗の名前か ID で入れてください)。`);
      return { label: label.slice(0, 40), ...(digits.length === 4 ? { last4: digits } : {}), ...(holder ? { holder: holder.slice(0, 40) } : {}), ...(storeId ? { storeId } : {}) };
    });
  await mutate((db) => {
    const before = cardConfig(db);
    const now = nowIso();
    const row = db.settings.find((s) => s.id === CARD_SETTINGS_ID);
    if (row) Object.assign(row, { value: { cards }, updatedBy: user.id, updatedAt: now });
    else db.settings.push({ id: CARD_SETTINGS_ID, value: { cards }, updatedBy: user.id, updatedAt: now });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: CARD_SETTINGS_ID, entityLabel: "会社のカード", summary: `会社のカードの設定を変更 (${cards.length} 枚)`, changes: [{ field: "cards", before: before.cards, after: cards }] });
  });
  revalidatePath(BACK);
  redirect(withMsg(back, "カードの設定を保存しました。"));
}

/* ---------------- Amazon の購入データ (src/lib/company-card/amazon.ts。お客様のご要望 2026-12-05) ---------------- */

const AMAZON_BACK = "/expenses/card?tab=amazon";
const MAX_ITEMS = 40;
const MAX_GROUPS = 12;

/** 行の既定の店舗 (カードの設定のふだんの店舗 → 本部) */
function defaultStoreOf(db: Database, l: CardLine): StoreId {
  const s = suggestCardLine(db, l);
  return (s.storeId && db.stores.some((x) => x.id === s.storeId) ? s.storeId : db.stores.find((x) => x.kind === "hq")?.id ?? db.stores[0]?.id ?? "hq") as StoreId;
}

/** Amazon の購入データ (CSV・Excel) を取り込む。元のファイルは証憑。取り込んだあとに利用明細の行と照合する (登録は人が確かめてから) */
export async function importAmazonOrders(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), AMAZON_BACK);
  guard(user, back);
  const files = formData.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) fail(back, "Amazon の購入データのファイル (CSV・Excel) を選んでください。");
  const parsed: { name: string; bytes: Buffer; orders: ReturnType<typeof parseAmazonOrders>["orders"]; errors: string[] }[] = [];
  for (const f of files.slice(0, 12)) {
    if (f.size > FILE_MAX) fail(back, `${f.name}: ファイルは 10 MB までです。`);
    const bytes = Buffer.from(await f.arrayBuffer());
    const r = parseAmazonOrders(readStatementFile(f.name, bytes));
    if (!r.orders.length) fail(back, `${f.name}: ${r.errors[0] ?? "注文が見つかりませんでした。"}`);
    parsed.push({ name: f.name.slice(0, 200), bytes, orders: r.orders, errors: r.errors });
  }
  const now = nowIso();
  const month = monthOf(now);
  const stored: { evidenceId: string; files: Awaited<ReturnType<typeof putEvidenceFiles>>["files"] }[] = [];
  for (const p of parsed) {
    const evidenceId = newId("evd");
    stored.push({ evidenceId, files: (await putEvidenceFiles(evidenceId, month, [{ name: p.name, bytes: p.bytes }])).files });
  }
  let added = 0;
  let replaced = 0;
  let same = 0;
  let matched = 0;
  await mutate((db) => {
    parsed.forEach((p, i) => {
      const { doc } = addEvidence(db, { id: stored[i].evidenceId, month, kind: "purchase_history", title: `Amazon の購入データ (${p.name})`, date: p.orders.map((o) => o.date).sort().at(-1), amount: p.orders.reduce((a, o) => a + o.total, 0), counterparty: "Amazon", source: "upload", receivedAt: now, files: stored[i].files }, user.id, now);
      const orders: AmazonOrder[] = p.orders.map((o) => ({ ...o, fileName: p.name, evidenceId: doc.id, importedAt: now, importedBy: user.id }));
      const r = putAmazonOrders(db, orders, user.id, now);
      added += r.added;
      replaced += r.replaced;
      same += r.same;
    });
    matched = amazonProposals(db, (l) => ({ storeId: defaultStoreOf(db, l) })).proposals.length;
    addAudit(db, { userId: user.id, action: "import", entity: "card_statement", entityId: stored[0].evidenceId, entityLabel: parsed.map((p) => p.name).join("・").slice(0, 120), summary: `Amazon の購入データを取込 (新しい注文 ${added} 件・内容が変わった注文 ${replaced} 件・同じ注文 ${same} 件。照合できた利用明細の行 ${matched} 行)`, storeId: "hq" });
  });
  revalidatePath(BACK);
  const notes = parsed.flatMap((p) => p.errors);
  redirect(withMsg(back, `Amazon の購入データを取り込みました (新しい注文 ${added} 件${replaced ? `・置き換え ${replaced} 件` : ""}${same ? `・取込済み ${same} 件` : ""})。利用明細の ${matched} 行と照合できました。品目ごとの科目・税率・インボイスの有無を確かめて登録してください。${notes.join(" ")}`));
}

/** 品目を経費にする (mutate の中。品目は 店舗 × 科目 × 税率 × インボイス でまとめて経費 1 件ずつ) */
function registerAmazon(db: Database, userId: string, line: CardLine, items: CardItem[], p: LineProposal, now: string, back: string) {
  if (!items.length) fail(back, "品目がありません。");
  if (items.length > MAX_ITEMS) fail(back, `品目は ${MAX_ITEMS} までです。`);
  const accounts = new Set<string>(EXPENSE_ACCOUNTS);
  const stores = new Set(db.stores.map((s) => s.id));
  for (const i of items) {
    if (!accounts.has(i.account)) fail(back, `「${i.name.slice(0, 30)}」の勘定科目を選んでください。`);
    if (!stores.has(i.storeId)) fail(back, `「${i.name.slice(0, 30)}」の店舗を選んでください。`);
    if (!Number.isInteger(i.amount)) fail(back, `「${i.name.slice(0, 30)}」の金額を確かめてください。`);
  }
  const sum = items.reduce((a, i) => a + i.amount, 0);
  if (sum !== line.amount) fail(back, `品目の金額の合計 (${yen(sum)}) が利用金額 (${yen(line.amount)}) と合いません。`);
  const groups = groupItems(items);
  const parts: CardPart[] = groups.map((g) => ({ storeId: g.storeId, account: g.account, amount: g.amount, taxAmount: taxOf(g.amount, g.reduced), ...(g.reduced ? { reduced: true } : {}), ...(g.nonInvoice ? { nonInvoice: true } : {}), label: `Amazon ${g.names.length > 1 ? `${g.names[0].slice(0, 40)} ほか ${g.names.length - 1} 点` : g.names[0].slice(0, 60)}` }));
  registerLine(db, userId, line, parts, now, back, MAX_GROUPS);
  line.items = items.map((i) => JSON.parse(JSON.stringify(i)) as CardItem);
  line.amazonOrderIds = p.orders.map((o) => o.id);
  const covers = new Map<string, number>();
  for (const i of items) if (i.orderId) covers.set(i.orderId, (covers.get(i.orderId) ?? 0) + i.amount);
  line.amazonCovers = [...covers].map(([orderId, amount]) => ({ orderId, amount }));
}

/** 照合の結果が画面を開いたときと同じか (注文の組み合わせ) */
function freshProposal(db: Database, lineId: string, orders: string, back: string): LineProposal {
  const p = amazonProposals(db, (l) => ({ storeId: defaultStoreOf(db, l) })).proposals.find((x) => x.lineId === lineId);
  if (!p) fail(back, "この行は Amazon の注文と照合できなくなりました (ほかの行で登録した可能性があります)。画面を開き直してください。");
  if (orders && p.orders.map((o) => o.id).join(",") !== orders) fail(back, "照合した注文が画面を開いたときと変わりました。画面を開き直してください。");
  return p;
}

/** 1 行を品目ごとに確かめて登録する (科目・店舗・税率・インボイスの有無・金額を直せる。合計 = 利用金額) */
export async function registerAmazonLine(lineId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), AMAZON_BACK);
  guard(user, back);
  const n = Math.min(MAX_ITEMS, Math.max(0, Math.round(Number(str(formData, "count")) || 0)));
  let label = "";
  await mutate((db) => {
    const line = findCardLine(db, lineId);
    if (!line || line.status !== "open") fail(back, "振り分け待ちの行が見つかりません。");
    const p = freshProposal(db, lineId, str(formData, "orders"), back);
    const items: CardItem[] = [];
    for (let k = 0; k < n; k++) {
      const name = str(formData, `i${k}_name`).slice(0, 160);
      const amount = Math.round(Number(str(formData, `i${k}_amount`).normalize("NFKC").replace(/[,円¥\s]/g, "")));
      if (!name && !amount) continue;
      const orderId = str(formData, `i${k}_order`);
      const asin = str(formData, `i${k}_asin`);
      items.push({ name: name || "(品名なし)", ...(asin ? { asin } : {}), ...(orderId && p.orders.some((o) => o.id === orderId) ? { orderId } : {}), amount, account: str(formData, `i${k}_account`), storeId: str(formData, `i${k}_store`) as StoreId, ...(str(formData, `i${k}_rate`) === "8" ? { reduced: true } : {}), ...(formData.get(`i${k}_non`) === "on" ? { nonInvoice: true } : {}) });
    }
    registerAmazon(db, user.id, line, items, p, nowIso(), back);
    label = `${line.date} ${line.merchant} ${yen(line.amount)}`;
  });
  revalidatePath(BACK);
  revalidatePath("/expenses");
  redirect(withMsg(back, `${label} を品目ごとに経費として登録しました。`));
}

/** 選んだ行を案のとおりにまとめて登録する (画面で確かめた行だけ) */
export async function registerAmazonLines(formData: FormData) {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), AMAZON_BACK);
  guard(user, back);
  const ids = formData.getAll("line").map(String).filter(Boolean);
  if (!ids.length) fail(back, "登録する行を選んでください。");
  let count = 0;
  let total = 0;
  await mutate((db) => {
    const now = nowIso();
    for (const id of ids) {
      const line = findCardLine(db, id);
      if (!line || line.status !== "open") continue;
      const p = freshProposal(db, id, str(formData, `orders_${id}`), back);
      const items: CardItem[] = p.items.map((i) => ({ name: i.name, ...(i.asin ? { asin: i.asin } : {}), ...(i.orderId ? { orderId: i.orderId } : {}), amount: i.amount, account: i.account, storeId: i.storeId, ...(i.reduced ? { reduced: true } : {}), ...(i.nonInvoice ? { nonInvoice: true } : {}) }));
      registerAmazon(db, user.id, line, items, p, now, back);
      count++;
      total += line.amount;
    }
    if (!count) fail(back, "振り分け待ちの行がありません (ほかの人が先に登録した可能性があります。画面を開き直してください)。");
  });
  revalidatePath(BACK);
  revalidatePath("/expenses");
  redirect(withMsg(back, `${count} 行 (${yen(total)}) を品目ごとに経費として登録しました (支払方法: 法人カード)。`));
}
