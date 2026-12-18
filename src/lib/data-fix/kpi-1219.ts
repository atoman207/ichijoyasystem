import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import type { Database, User } from "@/lib/db/types";
import { fiscalRange, fiscalYearOf, kpiSettings } from "@/lib/kpi-settings";
import { computeIncentives } from "@/lib/incentive";
import { readIncentiveYear } from "@/lib/incentive-year";
import { leaveProfile } from "@/lib/hr/leave";
import { planLeaveImport } from "@/lib/hr/leave-import";
import { tablesOfFile } from "@/lib/hr/leave-import-batch";
import { setHireDate } from "@/lib/hr/apply";
import { toDateKey } from "@/lib/format";

/**
 * 開発担当用の手直し (/api/cron/data-fix?task=hire-dates。お客様のご依頼 2026-12-19「入社日は 12/2 のキャスタイムの CSV から登録」)
 * キャスタイムの CSV (月次の集計の「ユーザー名, 入社日, …」など、有給・休暇 → 取込 と同じ読み方) の入社日を、社員の雇い入れ日 (有給の設定 hr_leave の profiles。
 * インセンティブの入社の時期と有給の基準日・付与の目安が使う。付与そのものは作らない) に入れる。
 * 本文 = { name, file (CSV の base64), reason, replace? }。空の雇い入れ日だけ入れる (replace: true のときだけ登録済みの日付も置き換える)。
 * 退職した社員・アカウントのない社員は入れない。確認では、社員ごとの今 → 入れる日付と、支給する年度 (今年度の 1 つ前) のインセンティブの変わり方を返す。apply=1 で書く。何度実行しても同じ
 */
export async function hireDatesFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { name?: string; file?: string; reason?: string; replace?: boolean } | null;
  if (!body?.file) return NextResponse.json({ error: "本文 (JSON) の file (キャスタイムの CSV の base64)・name・reason を送ってください" }, { status: 400 });
  const reason = String(body.reason ?? "").trim();
  if (!reason) return NextResponse.json({ error: "理由 (reason) を入れてください" }, { status: 400 });
  const db0 = await syncDb();
  const today = toDateKey(new Date());
  const tables = tablesOfFile(body.name ?? "キャスタイム.csv", new Uint8Array(Buffer.from(body.file, "base64")));
  const plan = planLeaveImport(db0, tables, today);
  const rows: { userId: string; name: string; before: string | null; after: string; action: "set" | "same" | "kept" }[] = [];
  const skipped: string[] = [];
  for (const b of plan.balances) {
    if (!b.user || b.skipped) {
      skipped.push(`${b.raw.split(" | ")[0] ?? ""}: ${b.skipped ?? "社員が見つかりません"}`);
      continue;
    }
    if (!b.hiredOn) {
      skipped.push(`${b.user.name}: 入社日が読めません`);
      continue;
    }
    const before = leaveProfile(db0, b.user).hiredOn ?? null;
    const action = before === b.hiredOn ? "same" : before && !body.replace ? "kept" : "set";
    if (!rows.some((r) => r.userId === b.user!.id)) rows.push({ userId: b.user.id, name: b.user.name, before, after: b.hiredOn, action });
  }
  const write = (db: Database) => {
    const actor = { id: SYSTEM_USER, name: "システム", role: "admin", storeId: "hq", active: true } as unknown as User;
    for (const r of rows) if (r.action === "set") setHireDate(db, actor, r.userId, r.after);
  };
  // 支給する年度 (締めた年度 = 今年度の 1 つ前) のインセンティブ: 変える前と変えたあと
  const s = kpiSettings(db0);
  const fy = fiscalYearOf(today, s.fiscalStartMonth) - 1;
  const period = fiscalRange(fy, s.fiscalStartMonth);
  const year = readIncentiveYear(db0, fy);
  const people = (db: Database) => computeIncentives(db, period, s, year.adjust, undefined, year).people;
  const trial = { ...db0, settings: db0.settings.map((x) => ({ ...x, value: JSON.parse(JSON.stringify(x.value ?? null)) })), auditLogs: [] } as unknown as Database;
  write(trial);
  const beforeP = people(db0);
  const afterP = people(trial);
  const incentive = afterP.map((p) => {
    const b = beforeP.find((x) => x.userId === p.userId);
    return { name: p.name ?? db0.users.find((u) => u.id === p.userId)?.name ?? p.userId, before: b?.total ?? null, after: p.total, hire: p.hire?.prorated ? `${p.hire.months} か月 (入社 ${p.hire.monthIndex} か月目)` : null, withheld: p.withheld ?? null };
  }).concat(beforeP.filter((b) => !afterP.some((p) => p.userId === b.userId)).map((b) => ({ name: b.name ?? b.userId, before: b.total, after: 0, hire: "この年度は対象外", withheld: null })));
  const view = { fy, period, rows, skipped, problems: plan.problems, incentive };
  const todo = rows.filter((r) => r.action === "set").length;
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, toSet: todo, ...view });
  if (!todo) return NextResponse.json({ ok: true, applied: false, unchanged: true, ...view });
  await mutate((db) => {
    write(db);
    addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: "hr_leave", entityLabel: "社員の雇い入れ日 (入社日)", summary: `キャスタイムの CSV (${body.name ?? ""}) から入社日を ${todo} 名に登録 (${reason})`, storeId: "hq", changes: rows.filter((r) => r.action === "set").map((r) => ({ field: `${r.name} の入社日`, before: r.before, after: r.after })) });
  });
  return NextResponse.json({ ok: true, applied: true, written: todo, reason, ...view, at: nowIso() });
}
