import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import type { Database, User } from "@/lib/db/types";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { toDateKey } from "@/lib/format";
import { attendanceMonthLabel } from "@/lib/hr/attendance";
import { applyBuiltMonth } from "@/lib/hr/attendance-build";
import { CASTIME_SOURCE_LABEL, buildCastimeMonth, castimeImportSummary, matchCastimeRecords } from "@/lib/hr/castime-month";
import { readCastimePdf, saveCastimeFile } from "@/lib/hr/castime-store";
import { balancePlanText, castimeBalanceTable, planLeaveImport, type BalanceEdit } from "@/lib/hr/leave-import";
import { LeaveError, applyLeaveImport } from "@/lib/hr/apply";
import { attendanceTablesMissing, hrTablesMissing } from "@/lib/hr/tables";

/**
 * 開発担当用の登録 (/api/cron/data-fix?task=castime-record。お客様のご依頼 2026-12-21「12月分の出勤表と、12月20日時点の有給・振休の残日数は、そちらで登録を」)
 * キャスタイムの勤務記録表 (PDF) から、画面の 勤怠 →「キャスタイムの勤務記録表 (PDF) から作る」と 有給・休暇 →「勤怠システムからの引き継ぎ」と同じ処理で登録する。
 * 本文 (JSON) = { name, file (PDF の base64), reason, parts? (["month", "leave"]。既定は両方), replace? (打刻などから作った今の勤務表を置き換える),
 *   edits? ({ 行の印 (確認で返す key): { current?, carry?, comp?, hired?, base?, skip?, reason } }。残日数の行を直す) }。
 * 既定は確認だけ (勤務表の行・確かめること・残日数の行)、apply=1 で書く。確定した勤務表は変えない。変更履歴の操作者はシステム
 */
export async function castimeRecordFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { name?: string; file?: string; reason?: string; parts?: string[]; replace?: boolean; edits?: Record<string, Partial<BalanceEdit> & { reason?: string }> } | null;
  if (!body?.file) return NextResponse.json({ error: "本文 (JSON) の file (勤務記録表の PDF の base64)・name・reason を送ってください" }, { status: 400 });
  const reason = String(body.reason ?? "").trim();
  if (!reason) return NextResponse.json({ error: "理由 (reason) を入れてください" }, { status: 400 });
  const missing = (await attendanceTablesMissing()) ?? (await hrTablesMissing());
  if (missing) return NextResponse.json({ error: missing }, { status: 503 });
  const parts = new Set(body.parts?.length ? body.parts : ["month", "leave"]);
  const fileName = String(body.name ?? "勤務記録表.pdf").slice(0, 120);
  const parsed = await readCastimePdf(Buffer.from(body.file, "base64"));
  if (!parsed.records.length || parsed.problems.length) return NextResponse.json({ error: parsed.problems.slice(0, 3).join(" / ") || "勤務記録表を読めませんでした" }, { status: 400 });
  const yearMonth = parsed.records[0].yearMonth;
  const today = toDateKey(new Date());
  const at = nowIso();
  const edits: Record<string, BalanceEdit> = {};
  for (const [k, e] of Object.entries(body.edits ?? {})) {
    if (!e?.reason?.trim()) return NextResponse.json({ error: `${k}: 直す理由 (reason) を入れてください` }, { status: 400 });
    edits[k] = { ...e, reason: e.reason.trim().slice(0, 200), before: "", by: SYSTEM_USER, at } as BalanceEdit;
  }
  const actor = { id: SYSTEM_USER, name: "システム", role: "admin", storeId: "hq", active: true } as unknown as User;

  const db0 = await syncDb();
  const current = db0.attendanceMonths.find((m) => m.yearMonth === yearMonth);
  const blockers: string[] = [];
  if (parts.has("month")) {
    if (current?.status === "final") blockers.push(`${attendanceMonthLabel(yearMonth)} の勤務表は確定済みです (変えません)`);
    else if (current && current.sourceLabel !== CASTIME_SOURCE_LABEL && !body.replace) blockers.push(`${attendanceMonthLabel(yearMonth)} の勤務表はもうあります (${current.sourceLabel ?? "手入力"})。置き換えるときは replace: true`);
  }
  const built = parts.has("month") ? buildCastimeMonth(db0, parsed.records, today) : undefined;
  const tables = [castimeBalanceTable(parsed.records, fileName)];
  const plan = parts.has("leave") ? planLeaveImport(db0, tables, today, edits) : undefined;
  const view = {
    yearMonth,
    period: { from: parsed.records[0].from, to: parsed.records[0].to },
    month: built && {
      existing: current ? { status: current.status, source: current.sourceLabel ?? null } : null,
      lines: built.lines.map((l) => ({ name: l.name, kind: l.kind, workDays: l.workDays ?? null, absenceDays: l.absenceDays ?? null, lateEarly: l.lateEarly ?? null, overtime: l.overtime ?? null, workHours: l.workHours ?? null, paidLeaveDays: l.paidLeaveDays ?? null, note: l.note ?? null, source: l.source })),
      warnings: built.warnings,
      summary: castimeImportSummary(built, matchCastimeRecords(db0, parsed.records)),
    },
    leave: plan && {
      rows: plan.balances.map((b) => ({ key: b.key, name: b.user?.name ?? null, plan: balancePlanText(b) || null, skipped: b.skipped ?? null, errors: b.errors, warnings: b.warnings, edit: b.edit?.reason ?? null })),
      scheduleLeaves: plan.scheduleLeaves.map((l) => ({ name: l.user?.name ?? null, date: l.date ?? null, type: l.leaveType ?? null, slot: l.slot, status: l.status, note: l.note ?? null, raw: l.raw })),
      problems: plan.problems,
    },
    blockers,
  };
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, ...view });
  if (blockers.length) return NextResponse.json({ ok: false, applied: false, ...view }, { status: 409 });

  let result: { month?: { id: string; lines: number }; leave?: { profiles: number; balances: number; leaves: number; failed: string[] } } = {};
  try {
    result = await mutate((db: Database) => {
      const out: typeof result = {};
      if (parts.has("month")) {
        const b = buildCastimeMonth(db, parsed.records, today);
        const res = applyBuiltMonth(db, b, { userId: SYSTEM_USER, now: nowIso(), makeId: newId, sourceLabel: CASTIME_SOURCE_LABEL });
        addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "attendance_month", entityId: res.month.id, entityLabel: yearMonth, summary: `${castimeImportSummary(b, matchCastimeRecords(db, parsed.records))} (${fileName}・${reason})`.slice(0, 1000) });
        out.month = { id: res.month.id, lines: res.lines };
      }
      if (parts.has("leave")) out.leave = applyLeaveImport(db, actor, planLeaveImport(db, tables, today, edits), today);
      return out;
    });
  } catch (e) {
    if (e instanceof LeaveError) return NextResponse.json({ ok: false, applied: false, error: e.message, ...view }, { status: 400 });
    throw e;
  }
  if (result.month) await saveCastimeFile({ yearMonth, fileName, by: SYSTEM_USER, at: nowIso(), records: parsed.records });
  return NextResponse.json({ ok: true, applied: true, reason, ...view, result, at: nowIso() });
}
