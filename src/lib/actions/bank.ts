"use server";

import { createHash } from "node:crypto";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { PurchasePayMethod, StoreId } from "@/lib/db/types";
import { canManageBank } from "@/lib/auth/permissions";
import { toDateKey } from "@/lib/format";
import { addEvidence, evidenceDocs } from "@/lib/evidence/evidence";
import { putEvidenceFiles } from "@/lib/evidence/store";
import { lineFingerprints, parseBankFile, routePart, type ParsedStatement } from "@/lib/bank/parse";
import { bankDocumentKind, readBankDocument } from "@/lib/bank/pdf";
import {
  accountLabel,
  BANK_ACCOUNT_TYPE_LABEL,
  BANK_ACCOUNTS_ID,
  BANK_IMPORTS_ID,
  bankAccounts,
  bankImports,
  bankLines,
  balanceBreaks,
  linesRow,
  linesRowId,
  saveSettingRow,
  type BankAccount,
  type BankAccountType,
  type BankImport,
  type BankLine,
  type ManualCategory,
} from "@/lib/bank/lines";
import { BULK_MAX, bulkCandidates, lineCandidates, matchContext, type BankActionKind } from "@/lib/bank/match";
import { applyBankAction, undoBankMatch, type BankActionInput } from "@/lib/bank/apply";
import { fail, numField, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 銀行の入出金明細: 口座の登録・明細の取込 (元のファイルは証憑として保存)・取込の取り消し・照合・照合の取り消し。本部スタッフ・管理者 (canManageBank)
 */

const BASE = "/finance/bank";
const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;
const MAX_BYTES = 4.2 * 1024 * 1024;
const FILE_RE = /\.(csv|txt|tsv|xlsx|xls|dat|zen|fb|pdf|jpe?g|png|webp|heic|heif)$/i;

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
  const bank = str(formData, "bank").slice(0, 40);
  if (!bank) fail(back, "銀行の名前を入れてください。");
  const last4 = str(formData, "last4").normalize("NFKC").replace(/\D/g, "");
  if (last4 && last4.length !== 4) fail(back, "口座番号は下 4 桁だけを入れてください (全部の番号は入れません)。");
  const bankCode = str(formData, "bankCode").normalize("NFKC").replace(/\D/g, "");
  if (bankCode && bankCode.length !== 4) fail(back, "銀行コードは 4 桁です。");
  const branchCode = str(formData, "branchCode").normalize("NFKC").replace(/\D/g, "");
  if (branchCode && branchCode.length !== 3) fail(back, "支店コードは 3 桁です。");
  const typeRaw = str(formData, "type");
  const type: BankAccountType = typeRaw in BANK_ACCOUNT_TYPE_LABEL ? (typeRaw as BankAccountType) : "ordinary";
  const storeRaw = str(formData, "storeId");
  let label = "";
  await mutate((db) => {
    const list = bankAccounts(db.settings);
    const storeId = db.stores.some((s) => s.id === storeRaw) ? (storeRaw as StoreId) : undefined;
    const fields = {
      bank,
      branch: str(formData, "branch").slice(0, 40) || undefined,
      type,
      last4: last4 || undefined,
      nickname: str(formData, "nickname").slice(0, 40) || undefined,
      bankCode: bankCode || undefined,
      branchCode: branchCode || undefined,
      storeId,
      note: str(formData, "note").slice(0, 200) || undefined,
      active: id ? formData.get("active") === "on" : true,
    };
    const same = list.find((a) => a.id !== id && a.bank === fields.bank && (a.branch ?? "") === (fields.branch ?? "") && a.type === fields.type && a.last4 && a.last4 === fields.last4);
    if (same) fail(back, `同じ口座 (${accountLabel(same)}) がもう登録してあります。`);
    let next: BankAccount[];
    let before: BankAccount | undefined;
    if (id) {
      before = list.find((a) => a.id === id);
      if (!before) fail(back, "口座が見つかりません。");
      next = list.map((a) => (a.id === id ? { ...a, ...fields } : a));
    } else next = [...list, { id: newId("bka"), ...fields, createdBy: user.id, createdAt: nowIso() }];
    const clean = JSON.parse(JSON.stringify(next)) as BankAccount[];
    saveSettingRow(db, BANK_ACCOUNTS_ID, { list: clean }, user.id, nowIso());
    const after = clean.find((a) => (id ? a.id === id : !list.some((x) => x.id === a.id)))!;
    label = accountLabel(after);
    addAudit(db, { userId: user.id, action: id ? "update" : "create", entity: "accounting", entityId: after.id, entityLabel: `口座 ${label}`, summary: id ? `銀行の口座を変更 (${label}${after.active ? "" : " · 使わない"})` : `銀行の口座を登録 (${label})`, storeId: "hq", ...(before ? { changes: [{ field: "口座", before: accountLabel(before), after: label }] } : {}) });
  });
  revalidatePath(BASE);
  redirect(withMsg(back, `口座 ${label} を保存しました。`));
}

interface FileResult {
  name: string;
  added: number;
  duplicates: number;
  warnings: string[];
  error?: string;
  /** AI で読み取った (確かめ済み) */
  ai?: boolean;
  /** 取り込んだ口座ごと (ファイルに口座が複数・選んだ口座と違う口座に振り分けたとき) */
  accounts: { id: string; label: string; added: number; duplicates: number }[];
}

/** 同じ明細の印 (ゆるい): 日付・入出金・金額・残高。PDF・写真から読んだ明細は摘要の書き方が CSV と違うことがあるため */
const looseKey = (l: { date: string; dir: string; amount: number; balance?: number }) => (l.balance === undefined ? undefined : [l.date, l.dir, l.amount, l.balance].join("|"));
const DOC_FILE = /\.(pdf|jpe?g|png|webp|heic|heif)$/i;

/** 明細のファイルを取り込む (複数可。同じ明細は 2 回取り込まない。元のファイルは証憑として保存。ファイルの中の口座ごとに、登録した口座へ振り分ける) */
export async function importBankFiles(formData: FormData) {
  const user = await requireActionUser();
  const back = `${BASE}?tab=import`;
  guard(user, back);
  const accountId = str(formData, "accountId");
  const accounts = bankAccounts(getDb().settings);
  const account = accounts.find((a) => a.id === accountId && a.active);
  if (!account) fail(back, "取り込む口座を選んでください (口座のタブで登録します)。");
  const files: { name: string; bytes: Buffer }[] = [];
  for (const f of formData.getAll("files")) {
    if (typeof f !== "object" || !("arrayBuffer" in f) || (f as File).size === 0) continue;
    const file = f as File;
    if (!FILE_RE.test(file.name)) fail(back, `${file.name}: 銀行の画面で保存した CSV・Excel・全銀協の形式のファイルか、明細の PDF・写真 (JPEG・PNG) を選んでください。`);
    files.push({ name: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
  }
  if (!files.length) fail(back, "取り込むファイルを選んでください。");
  if (files.reduce((a, f) => a + f.bytes.length, 0) > MAX_BYTES) fail(back, "一度に送れるのは合わせて 4.2 MB までです。期間を分けて保存したファイルを選んでください。");
  const today = toDateKey(new Date());

  // 読み取り (書く前に。PDF・写真の AI の読み取りもここで済ませる)
  const parsed: { file: (typeof files)[number]; parts: ParsedStatement[]; targets: (string | undefined)[]; errors: string[]; sha: string; doc: boolean; ai: boolean }[] = [];
  for (const f of files) {
    let parts: ParsedStatement[];
    let doc = false;
    let ai = false;
    let checked = false;
    try {
      if (bankDocumentKind(f.name, f.bytes)) {
        const r = await readBankDocument(f.name, f.bytes, { refDate: today, userId: user.id });
        parts = r.parts;
        doc = true;
        ai = r.via === "ai";
        checked = Boolean(r.checked);
      } else parts = parseBankFile(f.name, new Uint8Array(f.bytes), { refDate: today });
    } catch {
      parts = [{ format: "table", lines: [], errors: ["ファイルを読めませんでした。銀行の画面で保存し直したファイルを選んでください"], warnings: [] }];
    }
    const errors = parts.flatMap((p) => p.errors);
    if (checked && errors.length) errors.push("写真・PDF を撮り直す (明るく・まっすぐ・1 ページずつ) か、銀行の画面で CSV を保存して取り込んでください");
    // 口座の振り分け: 口座の情報がない・選んだ口座に合う → 選んだ口座 / ほかの登録した口座に合う → その口座 / ない → 取り込まない
    const targets = parts.map((p) => {
      if (!p.lines.length) return undefined;
      const r = routePart(p.account, account, accounts);
      if ("error" in r) {
        errors.push(`${parts.length > 1 && p.part ? `${p.part}: ` : ""}${r.error}`);
        return undefined;
      }
      return r.accountId;
    });
    const sha = createHash("sha256").update(f.bytes).digest("hex");
    parsed.push({ file: f, parts, targets, errors, sha, doc, ai });
  }

  // 証憑のファイルを先に保存 (同じファイルを保存済みなら保存しない)
  const known = new Map<string, string>();
  for (const d of evidenceDocs(getDb())) if (d.kind === "bank_statement" && !d.deleted) for (const x of d.files) known.set(x.sha256, d.id);
  const stored = new Map<string, { id: string; month: string; files: Awaited<ReturnType<typeof putEvidenceFiles>>["files"] }>();
  for (const p of parsed) {
    if (p.errors.length || known.has(p.sha) || !p.parts.some((x) => x.lines.length)) continue;
    const id = newId("ev");
    const month = today.slice(0, 7);
    const r = await putEvidenceFiles(id, month, [{ name: p.file.name, bytes: p.file.bytes }]);
    if (r.files.length) stored.set(p.sha, { id, month, files: r.files });
  }

  const results: FileResult[] = [];
  await mutate((db) => {
    const now = nowIso();
    const live = new Map(bankAccounts(db.settings).filter((a) => a.active).map((a) => [a.id, a]));
    const imports = bankImports(db.settings);
    const docImports = new Set(imports.filter((x) => DOC_FILE.test(x.fileName)).map((x) => x.id));
    // 口座ごと: 取込済みの印・ゆるい印 (すべて / PDF・写真から読んだ明細)・並び
    const caches = new Map<string, { fps: Set<string>; loose: Map<string, number>; looseDoc: Map<string, number>; seq: number }>();
    const bump = (m: Map<string, number>, k: string | undefined) => k && m.set(k, (m.get(k) ?? 0) + 1);
    const cacheOf = (id: string) => {
      let c = caches.get(id);
      if (!c) {
        const existing = bankLines(db.settings, { accountId: id });
        c = { fps: new Set(existing.map((l) => l.fp)), loose: new Map(), looseDoc: new Map(), seq: existing.reduce((a, l) => Math.max(a, l.seq), 0) };
        for (const l of existing) {
          bump(c.loose, looseKey(l));
          if (docImports.has(l.importId)) bump(c.looseDoc, looseKey(l));
        }
        caches.set(id, c);
      }
      return c;
    };
    for (const p of parsed) {
      const fail1 = (error: string) => results.push({ name: p.file.name, added: 0, duplicates: 0, warnings: [], error, accounts: [] });
      if (p.errors.length) {
        fail1(p.errors.slice(0, 3).join(" / ") + (p.errors.length > 3 && p.ai ? ` / ${p.errors.at(-1)}` : ""));
        continue;
      }
      if (!p.parts.some((x) => x.lines.length)) {
        fail1("明細の行がありません");
        continue;
      }
      const groups = new Map<string, ParsedStatement[]>();
      p.parts.forEach((x, i) => {
        const id = p.targets[i];
        if (id && x.lines.length) groups.set(id, [...(groups.get(id) ?? []), x]);
      });
      const gone = [...groups.keys()].filter((id) => !live.has(id));
      if (gone.length) {
        fail1("取り込む口座が見つかりません (使わない口座になっています)。口座のタブで確かめてください");
        continue;
      }
      const recs: { rec: BankImport; acc: BankAccount; lines: number }[] = [];
      const res: FileResult = { name: p.file.name, added: 0, duplicates: 0, warnings: [], accounts: [], ...(p.ai ? { ai: true } : {}) };
      for (const [accId, parts] of groups) {
        const acc = live.get(accId)!;
        const c = cacheOf(accId);
        const lines = parts.flatMap((x) => x.lines);
        const importId = newId("bki");
        const marks = lineFingerprints(lines);
        const seen = new Map<string, number>();
        const added: BankLine[] = [];
        let duplicates = 0;
        lines.forEach((l, i) => {
          const k = looseKey(l);
          const n = k ? (seen.get(k) ?? 0) + 1 : 0;
          if (k) seen.set(k, n);
          // PDF・写真の明細はゆるい印でも同じ明細とみなす (CSV で取り込んだ明細と摘要の書き方が違う)。CSV の明細は PDF・写真から取り込んだ明細とだけ
          const looseDup = k ? (p.doc ? (c.loose.get(k) ?? 0) : (c.looseDoc.get(k) ?? 0)) >= n : false;
          if (c.fps.has(marks[i]) || looseDup) {
            duplicates += 1;
            return;
          }
          c.fps.add(marks[i]);
          c.seq += 1;
          const line: BankLine = {
            id: newId("bkl"),
            accountId: accId,
            date: l.date,
            ...(l.valueDate ? { valueDate: l.valueDate } : {}),
            dir: l.dir,
            amount: l.amount,
            description: l.description.slice(0, 200),
            ...(l.payer ? { payer: l.payer.slice(0, 120) } : {}),
            ...(l.kindLabel ? { kindLabel: l.kindLabel } : {}),
            ...(l.ref ? { ref: l.ref } : {}),
            ...(l.balance !== undefined ? { balance: l.balance } : {}),
            seq: c.seq,
            fp: marks[i],
            importId,
          };
          linesRow(db, accId, l.date.slice(0, 7), user.id, now).push(line);
          added.push(line);
        });
        for (const l of added) {
          bump(c.loose, looseKey(l));
          if (p.doc) bump(c.looseDoc, looseKey(l));
        }
        if (p.doc) docImports.add(importId);
        const warnings = parts.flatMap((x) => x.warnings);
        const months = [...new Set(added.map((l) => l.date.slice(0, 7)))];
        for (const m of months) {
          const all = bankLines(db.settings, { accountId: accId, month: m });
          const prev = bankLines(db.settings, { accountId: accId, to: `${m}-00` }).filter((l) => l.balance !== undefined).slice(-1);
          for (const b of balanceBreaks([...prev, ...all]).filter((x) => x.date.startsWith(m))) warnings.push(`${b.date} の残高が前の行からの計算 (${yen(b.expected)}) と合いません (${yen(b.actual)})。抜けている明細がないか確かめてください`);
        }
        const dates = lines.map((l) => l.date).sort();
        const from = parts.map((x) => x.from).filter(Boolean).sort()[0] ?? dates[0];
        const to = parts.map((x) => x.to).filter(Boolean).sort().at(-1) ?? dates.at(-1);
        const rec: BankImport = { id: importId, accountId: accId, fileName: p.file.name.slice(0, 120), format: parts[0].format, ...(from ? { from } : {}), ...(to ? { to } : {}), added: added.length, duplicates, warnings: warnings.slice(0, 20), by: user.id, at: now };
        recs.push({ rec, acc, lines: lines.length });
        res.added += added.length;
        res.duplicates += duplicates;
        res.warnings.push(...warnings);
        res.accounts.push({ id: accId, label: accountLabel(acc), added: added.length, duplicates });
      }
      // 証憑: 元のファイル (1 つのファイル = 1 件。同じファイルを保存済みなら、その証憑を取込の記録に残す)
      let evidenceId = known.get(p.sha);
      const st = stored.get(p.sha);
      if (st) {
        const from = recs.map((x) => x.rec.from).filter(Boolean).sort()[0];
        const to = recs.map((x) => x.rec.to).filter(Boolean).sort().at(-1);
        const total = recs.reduce((a, x) => a + x.lines, 0);
        const r = addEvidence(
          db,
          {
            id: st.id,
            month: st.month,
            kind: "bank_statement",
            title: `入出金明細 ${recs.map((x) => accountLabel(x.acc)).join("・")} ${from ?? ""}〜${to ?? ""}`.slice(0, 200),
            date: to,
            counterparty: recs[0].acc.bank,
            source: "upload",
            receivedAt: now,
            files: st.files,
            refs: recs.map((x) => ({ type: "bank_import", id: x.rec.id, label: recs.length > 1 ? `${p.file.name} (${accountLabel(x.acc)})` : p.file.name })),
            note: `${total} 行 (新しく取り込んだ ${res.added} 行${p.ai ? "・AI で読み取り" : ""})`,
          },
          user.id,
          now,
        );
        evidenceId = r.doc.id;
        known.set(p.sha, r.doc.id);
      }
      for (const { rec, acc } of recs) {
        if (evidenceId) rec.evidenceId = evidenceId;
        imports.unshift(rec);
        addAudit(db, { userId: user.id, action: "import", entity: "accounting", entityId: rec.id, entityLabel: `入出金明細 ${accountLabel(acc)}`, summary: `銀行の入出金明細を取込 (${p.file.name}${p.ai ? " · AI で読み取り" : ""} · ${rec.from ?? ""}〜${rec.to ?? ""} · 新しい明細 ${rec.added} 行${rec.duplicates ? ` · 取込済み ${rec.duplicates} 行` : ""})`, storeId: "hq" });
      }
      results.push(res);
    }
    saveSettingRow(db, BANK_IMPORTS_ID, { list: JSON.parse(JSON.stringify(imports.slice(0, 300))) }, user.id, now);
  });
  revalidatePath(BASE);
  const ok = results.filter((r) => !r.error);
  const ng = results.filter((r) => r.error);
  const split = (r: FileResult) => (r.accounts.length > 1 || r.accounts.some((a) => a.id !== accountId) ? ` · 口座ごと: ${r.accounts.map((a) => `${a.label} ${a.added} 行${a.duplicates ? ` (取込済み ${a.duplicates} 行)` : ""}`).join("、")}` : "");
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
      input = { action: c.action, allocs: c.allocs, rest: c.rest, paymentIds: c.paymentIds, legacyTxnIds: c.legacyTxnIds, links: c.links, purchaseIds: c.purchaseIds, method: c.method, mode: c.mode, supplierId: c.supplierId, storeId: c.storeId, batchId: c.batchId, recurringKey: c.recurringKey, expenseIds: c.expenseIds, category: c.category, note: note || undefined };
    } else {
      const actionRaw = str(formData, "action");
      const action = ACTIONS.includes(actionRaw as BankActionKind) ? (actionRaw as BankActionKind) : undefined;
      if (!action) fail(back, "照合の種類を選んでください。");
      const invoices = all(formData, "inv");
      input = {
        action,
        allocs: invoices.map((id) => ({ invoiceId: id, amount: Math.round(numField(formData, `amt:${id}`)) })),
        rest: Math.round(numField(formData, "rest")),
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
      const r = applyBankAction(db, user.id, lineId, { action: c.action, allocs: c.allocs, rest: c.rest, paymentIds: c.paymentIds, legacyTxnIds: c.legacyTxnIds, links: c.links, purchaseIds: c.purchaseIds, method: c.method, batchId: c.batchId, recurringKey: c.recurringKey, expenseIds: c.expenseIds, category: c.category, note: "まとめて照合 (候補どおり)" }, today);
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
