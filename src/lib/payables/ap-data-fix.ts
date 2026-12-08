import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { toDateKey } from "@/lib/format";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { readPurchaseFiles, readStatementFileOf } from "./import-store";
import { billMonth } from "./arrival";
import { isImportedPurchase, normalizePiRows, parseExcludes, planPurchaseImport, type PiExclude, type PiRow } from "./purchase-import";
import { applyPurchaseImport, undoPurchaseImport } from "./purchase-import-apply";
import { parseTakeoverOverrides, planTakeover, type TakeoverFile, type TakeoverOverride } from "./takeover";
import { writeTakeover } from "./takeover-apply";
import { readTakeoverXlsx } from "./takeover-batch";
import { planStatement, statementAdjusts, withAdjusts, type StatementAdjustSpec } from "./transfer-statement";
import { applyStatement, undoStatementBatch } from "./transfer-statement-apply";

/**
 * 開発担当の data-fix (CRON_SECRET) の買掛金の締めの 3 つ。どれも既定は確認だけ、apply=1 で書き込み、何度実行しても同じ。書き込みは画面の操作と同じ関数
 * - payables-takeover: 仕入先と以前の買掛残高の引き継ぎ (画面 /payables/takeover の ①〜③)。本文 = { files: [{ name, base64 }] か file (読んだ内容), month, overrides?, openings? }
 *   overrides = [{ supplier: 取引先コードか名前, amount: 正しい月末の残高, reason: 理由 (必須), store?, account? }] か、画面と同じ 1 行「コードか名前, 金額, 理由[, 店舗, 科目]」の文字
 * - purchase-import: 月の仕入の一括登録 (画面の ④)。本文 = { files: [{ name, base64 }] か rows: [{ code?, name?, store?, account?, amount, invoiceDate?, book?, payDate?, memo?, invoiceNo?, tax? }],
 *   month?, exclude?: [{ supplier, amount?, invoiceDate?, reason }] か 1 行「コードか名前, 金額, 理由」の文字 }。取り消しは { undo: { month, reason } }
 * - transfer-statement: 銀行の総合振込の明細 (画面の ⑤)。本文 = { file: { name, base64 }, assign?: { 明細の No.: 仕入先の ID・取引先コード・名前 }, banksOnly?,
 *   adjusts?: [{ supplier, amount, memo, kind?: "offset" | "add" }] (振込指定日の月の支払予定表の相殺・調整。画面の「相殺・調整」と同じ。まだないものだけ足す) }。
 *   取り消しは { undo: { id, reason } }
 */

type Files = { name?: unknown; base64?: unknown }[];

function decodeFiles(list: unknown): { files: { name: string; bytes: Uint8Array }[]; error?: string } {
  if (!Array.isArray(list)) return { files: [] };
  const files: { name: string; bytes: Uint8Array }[] = [];
  for (const f of list as Files) {
    if (typeof f?.name !== "string" || typeof f?.base64 !== "string") return { files, error: "files は [{ name, base64 }] で送ってください" };
    files.push({ name: f.name, bytes: new Uint8Array(Buffer.from(f.base64, "base64")) });
  }
  return { files };
}

const json = (v: unknown, status = 200) => NextResponse.json(v, { status });
const isMonth = (m: unknown): m is string => typeof m === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);

export async function payablesDataFix(task: string, url: URL, req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return json({ error: "本文 (JSON) を送ってください" }, 400);
  const apply = url.searchParams.get("apply") === "1";
  const today = toDateKey(new Date());
  if (task === "payables-takeover") return takeoverFix(body, apply, today);
  if (task === "purchase-import") return purchaseFix(body, apply, today);
  return statementFix(body, apply, today);
}

async function takeoverFix(body: Record<string, unknown>, apply: boolean, today: string): Promise<Response> {
  let file = body.file as TakeoverFile | undefined;
  const dec = decodeFiles(body.files);
  if (dec.error) return json({ error: dec.error }, 400);
  if (dec.files.length) {
    try {
      file = readTakeoverXlsx(dec.files);
    } catch {
      return json({ error: "Excel を読めませんでした" }, 400);
    }
  }
  if (!file || !Array.isArray(file.suppliers) || !Array.isArray(file.lines)) return json({ error: "本文の files か file を送ってください" }, 400);
  if (!isMonth(body.month)) return json({ error: "month (YYYY-MM) を送ってください" }, 400);
  const month = body.month;
  let overrides: TakeoverOverride[] = [];
  if (typeof body.overrides === "string") {
    const r = parseTakeoverOverrides(body.overrides);
    if (r.errors.length) return json({ error: `overrides: ${r.errors.join(" / ")}` }, 400);
    overrides = r.overrides;
  } else if (Array.isArray(body.overrides)) overrides = body.overrides as TakeoverOverride[];
  const openings = body.openings !== false;
  const plan = planTakeover(await syncDb(), file, month, today, overrides);
  const summary = {
    month,
    suppliers: { total: plan.suppliers.length, create: plan.suppliers.filter((s) => s.action === "create").length, fill: plan.suppliers.filter((s) => s.action === "fill").length, same: plan.suppliers.filter((s) => s.action === "same").length },
    totals: plan.totals,
    openings: plan.openings.map((o) => ({ id: o.id, code: o.code, name: o.name, billed: o.billed, dueDate: o.dueDate, book: o.book, amount: o.amount, exists: o.exists, ...(o.fixed ? { fixed: o.fixed } : {}) })),
    checks: plan.checks.filter((c) => c.diff || c.fixed),
    problems: plan.problems,
    blocked: plan.blocked,
  };
  if (!apply || (openings && plan.blocked)) return json({ ok: !(openings && plan.blocked), applied: false, ...summary });
  try {
    const result = await mutate((db) => {
      const p = planTakeover(db, file, month, today, overrides);
      if (openings && p.blocked) throw new Error(p.blocked);
      return writeTakeover(db, p, SYSTEM_USER, nowIso(), { openings });
    });
    return json({ ok: true, applied: true, ...summary, result, at: nowIso() });
  } catch (e) {
    return json({ ok: false, applied: false, error: e instanceof Error ? e.message : String(e), ...summary });
  }
}

async function purchaseFix(body: Record<string, unknown>, apply: boolean, today: string): Promise<Response> {
  const undo = body.undo as { month?: unknown; reason?: unknown } | undefined;
  if (undo) {
    if (!isMonth(undo.month) || typeof undo.reason !== "string" || !undo.reason.trim()) return json({ error: "undo = { month, reason } を送ってください" }, 400);
    const month = undo.month;
    const reason = undo.reason.trim().slice(0, 200);
    if (!apply) {
      const db = await syncDb();
      const list = db.purchases.filter((p) => isImportedPurchase(p) && billMonth(p) === month);
      return json({ ok: true, applied: false, month, imported: list.length, unpaid: list.filter((p) => p.status !== "paid").length, amount: list.reduce((a, p) => a + p.amount, 0) });
    }
    const r = await mutate((db) => undoPurchaseImport(db, SYSTEM_USER, month, reason));
    return json({ ok: true, applied: true, ...r, at: nowIso() });
  }
  let rows: PiRow[] = [];
  let problems: string[] = [];
  const dec = decodeFiles(body.files);
  if (dec.error) return json({ error: dec.error }, 400);
  if (dec.files.length) ({ rows, problems } = readPurchaseFiles(dec.files, today));
  else if (Array.isArray(body.rows)) ({ rows, problems } = normalizePiRows(body.rows));
  else return json({ error: "本文の files か rows を送ってください" }, 400);
  const month = isMonth(body.month) ? body.month : undefined;
  let exclude: PiExclude[] = [];
  if (typeof body.exclude === "string") {
    const r = parseExcludes(body.exclude);
    if (r.errors.length) return json({ error: `exclude: ${r.errors.join(" / ")}` }, 400);
    exclude = r.exclude;
  } else if (Array.isArray(body.exclude)) exclude = body.exclude as PiExclude[];
  const input = { rows, month, exclude };
  const plan = planPurchaseImport(await syncDb(), input, today);
  const summary = { month: plan.month, totals: plan.totals, readProblems: problems, problems: plan.problems, rowProblems: plan.rowProblems, excluded: plan.excluded, invoices: plan.invoices.map((i) => ({ id: i.id, code: i.code, supplier: i.supplierName, invoiceDate: i.invoiceDate, dueDate: i.dueDate, book: i.book, amount: i.amount, splits: i.splits, state: i.state, problems: i.problems, warnings: i.warnings })), blocked: plan.blocked };
  if (!apply || plan.blocked || problems.length) return json({ ok: !plan.blocked && !problems.length, applied: false, ...summary });
  const r = await mutate((db) => {
    const w = applyPurchaseImport(db, input, SYSTEM_USER, today, "システムの一括登録");
    return { error: w.error, created: w.created.length, amount: w.created.reduce((a, p) => a + p.amount, 0) };
  });
  return json({ ok: !r.error, applied: !r.error, ...summary, result: r, at: nowIso() });
}

async function statementFix(body: Record<string, unknown>, apply: boolean, today: string): Promise<Response> {
  const undo = body.undo as { id?: unknown; reason?: unknown } | undefined;
  if (undo) {
    if (typeof undo.id !== "string" || typeof undo.reason !== "string" || !undo.reason.trim()) return json({ error: "undo = { id, reason } を送ってください" }, 400);
    if (!apply) return json({ ok: true, applied: false, id: undo.id });
    const id = undo.id;
    const reason = undo.reason.trim().slice(0, 200);
    const r = await mutate((db) => undoStatementBatch(db, SYSTEM_USER, id, reason));
    return json({ ok: !r.error, applied: !r.error, ...r, at: nowIso() });
  }
  const dec = decodeFiles(body.file ? [body.file] : []);
  if (dec.error || !dec.files.length) return json({ error: "本文の file = { name, base64 } を送ってください" }, 400);
  const f = dec.files[0];
  const read = await readStatementFileOf(f.name, f.bytes, today);
  if (!read.statement) return json({ error: read.error }, 400);
  const st = read.statement;
  const assign = body.assign && typeof body.assign === "object" ? (body.assign as Record<string, string>) : undefined;
  const banksOnly = body.banksOnly === true;
  const month = st.date.slice(0, 7);
  const specs = Array.isArray(body.adjusts) ? (body.adjusts as StatementAdjustSpec[]) : [];
  const db0 = await syncDb();
  const adj = statementAdjusts(db0, month, specs, SYSTEM_USER, nowIso());
  if (adj.errors.length) return json({ error: adj.errors.join(" / ") }, 400);
  const plan = planStatement({ ...db0, settings: withAdjusts(db0.settings, month, adj.adds) }, st, { assign });
  const summary = {
    date: st.date,
    batchId: plan.batchId,
    no: plan.no,
    totals: plan.totals,
    statementProblems: st.problems,
    adjusts: adj.adds.map((a) => ({ supplier: db0.suppliers.find((s) => s.id === a.supplierId)?.name, kind: a.kind, amount: a.amount, memo: a.memo, month })),
    problems: plan.problems,
    blocked: plan.blocked,
    rows: plan.rows.map((r) => ({ no: r.row.no, kana: r.row.kana, kanji: r.row.kanji, pay: r.row.pay, amount: r.row.amount, fee: r.row.fee, feeBearer: r.row.feeBearer, supplier: r.supplierName, how: r.how, codeAgrees: r.codeAgrees, candidates: r.candidates.map((c) => c.name), state: r.state, purchases: r.purchaseIds.length, bankFill: r.bankFill, notes: r.notes })),
  };
  if (!apply || (!banksOnly && plan.blocked)) return json({ ok: !plan.blocked, applied: false, ...summary });
  const r = await mutate((db) => {
    if (!banksOnly) {
      const now = nowIso();
      const { adds } = statementAdjusts(db, month, specs, SYSTEM_USER, now);
      if (adds.length) {
        const next = withAdjusts(db.settings, month, adds).find((s) => s.id === `pay_adjust:${month}`)!;
        const row = db.settings.find((s) => s.id === next.id);
        if (row) Object.assign(row, { value: next.value, updatedBy: SYSTEM_USER, updatedAt: now });
        else db.settings.push({ id: next.id, value: next.value, updatedBy: SYSTEM_USER, updatedAt: now });
        for (const a of adds) addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "supplier", entityId: a.supplierId, entityLabel: db.suppliers.find((s) => s.id === a.supplierId)?.name ?? "", summary: `支払予定表 (${month}) に${a.kind === "offset" ? "相殺" : "調整 (加算)"} ¥${a.amount.toLocaleString("ja-JP")} を登録 (${a.memo})`, storeId: "hq" });
      }
    }
    const w = applyStatement(db, st, SYSTEM_USER, { file: f.name, assign, banks: true, batch: !banksOnly });
    return { error: w.error, filled: w.filled, conflicts: w.conflicts, paid: w.paid, no: w.no, created: w.created };
  });
  return json({ ok: !r.error, applied: !r.error, ...summary, result: r, at: nowIso() });
}
