import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import type { Database } from "@/lib/db/types";
import { fiscalYearOf, kpiSettings } from "@/lib/kpi-settings";
import { incentiveYearId } from "@/lib/incentive-year";
import { monthlyAllowances, monthlyEntryChanges, monthlyEntryText, readMonthlyEntries, validPayMonth, type MonthlyEntry } from "@/lib/kpi-monthly";
import { monthIncentives } from "@/lib/hr/incentive-month";
import { attendanceSettings, staffCategory } from "@/lib/hr/timecard";
import { applyPostingTargetChanges, cleanTarget, postingTargetChanges, readPostingTargetSet, resolveTargets, writePostingTargetSet, type PostingTargetChange } from "@/lib/posting-kpi";
import { weekStart } from "@/lib/calendar";
import { toDateKey } from "@/lib/format";

/**
 * 開発担当用の手直し (/api/cron/data-fix。お客様のご回答 2026-12-10「■1」「■4」)
 * - manday-allowance: KPI → インセンティブ の「月次の手当」の入力 (画面と同じ値。incentive_<年度> の monthly)。
 *   本文 = { entries: [{ unit: 店舗の ID か "office", month: "YYYY-MM", cleared?: true|false|null, people?, overtime?, payMonth?: "YYYY-MM"|null, value?, note?, reason }] }
 *   (null = その項目を空に戻す。送らない項目は今の値のまま)。確認では、変えたあとの手当の表と、支給する勤務表の月の社員ごとの月次の手当を返す
 * - posting-targets: ポスティングの目標 (KPI → ポスティング の「目標」と同じ)。本文 = { from: "YYYY-MM-DD" (その週の月曜から), stores: { 店舗の ID: 枚数|null }, users: { 社員の ID: 枚数|null }, reason }
 *   (社員の ID・値はコードに書かず本文で送る)
 * どちらも確認だけ → apply=1 で書く。何度実行しても同じ
 */

type EntryInput = { unit?: unknown; month?: unknown; cleared?: unknown; people?: unknown; overtime?: unknown; payMonth?: unknown; value?: unknown; note?: unknown; reason?: unknown };

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 月次の手当の入力を 1 件ずつ直す (送った項目だけ。null = 空にする) */
function nextEntry(cur: MonthlyEntry | undefined, x: EntryInput, month: string, problems: string[], label: string): MonthlyEntry {
  const e: MonthlyEntry = { ...(cur ?? {}) };
  const num = (v: unknown, max: number, name: string): number | undefined => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) {
      problems.push(`${label}: ${name} の値 ${JSON.stringify(v)} が正しくありません`);
      return undefined;
    }
    return v;
  };
  if ("cleared" in x) e.cleared = x.cleared === null ? undefined : x.cleared === true ? true : x.cleared === false ? false : (problems.push(`${label}: cleared は true / false / null`), undefined);
  if ("people" in x) e.people = x.people === null ? undefined : num(x.people, 100, "people (人数)");
  if ("overtime" in x) e.overtime = x.overtime === null ? undefined : num(x.overtime, 100_000_000, "overtime (総残業代)");
  if ("value" in x) e.value = x.value === null ? undefined : num(x.value, 100000, "value (実績)");
  if ("payMonth" in x) {
    if (x.payMonth === null) e.payMonth = undefined;
    else if (typeof x.payMonth === "string" && validPayMonth(month, x.payMonth)) e.payMonth = x.payMonth;
    else problems.push(`${label}: payMonth (支給する勤務表の月) は ${month} より後・12 か月以内の YYYY-MM`);
  }
  if ("note" in x) e.note = x.note === null ? undefined : String(x.note ?? "").trim().slice(0, 200) || undefined;
  for (const k of Object.keys(e) as (keyof MonthlyEntry)[]) if (e[k] === undefined) delete e[k];
  return e;
}

/** 支給する勤務表の月の、社員ごとの月次の手当 (確認用) */
function payPreview(db: Database, payMonths: string[], today: string) {
  const att = attendanceSettings(db);
  const clerks = kpiSettings(db).clerkUserIds;
  const users = db.users.filter((u) => u.active && staffCategory(att, u, clerks) !== "officer");
  return payMonths.map((ym) => {
    const r = monthIncentives(db, ym, users, today, att);
    const people = [...r.persons.values()]
      .map((p) => ({ name: db.users.find((u) => u.id === p.userId)?.name ?? p.userId, items: p.items.filter((i) => i.key === "manDay" || i.key === "slip").map((i) => `${i.label} ${i.yen.toLocaleString("ja-JP")} 円 (${i.detail}・${i.pay === "cash" ? "現金" : "成果給"})`) }))
      .filter((p) => p.items.length);
    return { sheetMonth: ym, allowance: r.ranges.allowance, people, notes: r.notes };
  });
}

export async function mandayAllowanceFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { entries?: EntryInput[] } | null;
  if (!Array.isArray(body?.entries) || !body.entries.length) return NextResponse.json({ error: "本文 (JSON) の entries を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const s = kpiSettings(db0);
  const today = toDateKey(new Date());
  const units = new Set(["office", ...db0.stores.filter((x) => x.kind === "store").map((x) => x.id as string)]);
  const problems: string[] = [];
  const byFy = new Map<number, { cur: Record<string, MonthlyEntry>; next: Record<string, MonthlyEntry> }>();
  const reasons: string[] = [];
  for (const x of body.entries) {
    const unit = String(x.unit ?? "");
    const month = String(x.month ?? "");
    const label = `${unit} ${month}`;
    if (!units.has(unit) || !MONTH_RE.test(month)) {
      problems.push(`${label}: unit (店舗の ID か office) と month (YYYY-MM) を確かめてください`);
      continue;
    }
    const reason = String(x.reason ?? "").trim();
    if (!reason) problems.push(`${label}: 理由 (reason) を入れてください`);
    else reasons.push(`${label}: ${reason}`);
    const fy = fiscalYearOf(`${month}-01`, s.fiscalStartMonth);
    if (!byFy.has(fy)) {
      const cur = readMonthlyEntries(db0, fy);
      byFy.set(fy, { cur, next: { ...cur } });
    }
    const t = byFy.get(fy)!;
    const key = `${unit}|${month}`;
    const e = nextEntry(t.next[key], x, month, problems, label);
    if (Object.keys(e).length) t.next[key] = e;
    else delete t.next[key];
  }
  const changes = [...byFy].flatMap(([fy, t]) => monthlyEntryChanges(db0.stores, t.cur, t.next).map((c) => ({ fy, ...c })));
  // 確認: 変えたあとの値で手当の表と勤務表の支給を計算する (写しの設定で)
  const preview = (() => {
    const settings = db0.settings.map((r) => ({ ...r }));
    for (const [fy, t] of byFy) {
      const id = incentiveYearId(fy);
      const row = settings.find((r) => r.id === id);
      const value = { ...((row?.value ?? {}) as Record<string, unknown>), monthly: t.next };
      if (row) row.value = value;
      else settings.push({ id, value, updatedBy: SYSTEM_USER, updatedAt: nowIso() });
    }
    const db1 = { ...db0, settings } as Database;
    const months = [...new Set(body.entries!.map((x) => String(x.month ?? "")).filter((m) => MONTH_RE.test(m)))];
    const rows = [...byFy.keys()].flatMap((fy) =>
      monthlyAllowances(db1, fy, s, { today, officePeople: s.clerkUserIds.length, months: months.filter((m) => fiscalYearOf(`${m}-01`, s.fiscalStartMonth) === fy) }).map((r) => ({
        unit: r.unit,
        month: r.month,
        auto: r.auto,
        cleared: r.cleared,
        clearedBy: r.clearedBy,
        people: r.people,
        overtime: r.overtime,
        perPerson: r.perPerson,
        payMonth: r.payMonth,
        entry: monthlyEntryText(r.entry),
        facts: r.autoNote,
      })),
    );
    const payMonths = [...new Set(rows.map((r) => r.payMonth))].sort();
    return { rows, pay: payPreview(db1, payMonths, today) };
  })();
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, changes, preview, problems });
  if (!changes.length) return NextResponse.json({ ok: true, applied: false, unchanged: true, preview });
  await mutate((db) => {
    const at = nowIso();
    for (const [fy, t] of byFy) {
      const cur = readMonthlyEntries(db, fy);
      const ch = monthlyEntryChanges(db.stores, cur, t.next);
      if (!ch.length) continue;
      const id = incentiveYearId(fy);
      const row = db.settings.find((r) => r.id === id);
      const value = { ...((row?.value ?? {}) as Record<string, unknown>), monthly: t.next };
      if (row) Object.assign(row, { value, updatedBy: SYSTEM_USER, updatedAt: at });
      else db.settings.push({ id, value, updatedBy: SYSTEM_USER, updatedAt: at });
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: id, entityLabel: `${fy}年度 インセンティブ`, summary: `月次の手当 (月間人日) を保存 (${ch.length} か月分を変更。${reasons.join(" / ")})`, changes: ch });
    }
  });
  return NextResponse.json({ ok: true, applied: true, changes, preview, at: nowIso() });
}

export async function postingTargetsFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { from?: unknown; stores?: Record<string, unknown>; users?: Record<string, unknown>; reason?: unknown } | null;
  const from = typeof body?.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.from) ? weekStart(body.from) : "";
  if (!body || !from) return NextResponse.json({ error: "本文 (JSON) の from (YYYY-MM-DD) と stores / users を送ってください" }, { status: 400 });
  const reason = String(body.reason ?? "").trim();
  const db0 = await syncDb();
  const problems: string[] = [];
  if (!reason) problems.push("理由 (reason) を入れてください");
  const changes: PostingTargetChange[] = [];
  const val = (v: unknown, label: string): number | null | undefined => {
    if (v === null) return null;
    const n = cleanTarget(v);
    if (n === undefined) problems.push(`${label}: 目標 ${JSON.stringify(v)} は 0 より大きく 100 以下の数 (null = 目標なし)`);
    return n;
  };
  for (const [id, v] of Object.entries(body.stores ?? {})) {
    const st = db0.stores.find((x) => x.id === id);
    if (!st) {
      problems.push(`店舗 ${id} が見つかりません`);
      continue;
    }
    const n = val(v, st.name);
    if (n !== undefined) changes.push({ kind: "store", id: st.id, value: n });
  }
  for (const [id, v] of Object.entries(body.users ?? {})) {
    const u = db0.users.find((x) => x.id === id && x.active);
    if (!u) {
      problems.push(`社員 ${id} が見つかりません (有効な社員の ID)`);
      continue;
    }
    const n = val(v, u.name);
    if (n !== undefined) changes.push({ kind: "user", id: u.id, value: n });
  }
  const trial = readPostingTargetSet(db0);
  const willChange = applyPostingTargetChanges(trial, changes, from, SYSTEM_USER, nowIso());
  const view = {
    from,
    changes: postingTargetChanges(db0, willChange, from),
    after: resolveTargets(trial, from),
  };
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, ...view, problems });
  if (!willChange.length) return NextResponse.json({ ok: true, applied: false, unchanged: true, ...view });
  await mutate((db) => {
    const at = nowIso();
    const set = readPostingTargetSet(db);
    const done = applyPostingTargetChanges(set, changes, from, SYSTEM_USER, at);
    if (!done.length) return;
    writePostingTargetSet(db, set, SYSTEM_USER, at);
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: "posting_kpi", entityLabel: "ポスティングの目標", summary: `ポスティングの目標を設定 (${from} の週から・${done.length} 件。${reason})`, changes: postingTargetChanges(db, done, from) });
  });
  return NextResponse.json({ ok: true, applied: true, ...view, at: nowIso() });
}
