import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import type { Database } from "@/lib/db/types";
import { KPI_SETTINGS_ID, fiscalRange, fiscalYearOf, kpiSettings } from "@/lib/kpi-settings";
import { computeIncentives } from "@/lib/incentive";
import { readIncentiveYear } from "@/lib/incentive-year";
import { toDateKey } from "@/lib/format";

/**
 * 開発担当用の手直し (/api/cron/data-fix?task=incentive-people。お客様のご要望 2026-12-17 夜「■1」)
 * KPI の設定の「集計・順位・支給から外す社員」(excluded) と「点数は表示し、支給額を 0 円にする社員」(zeroPay) を、設定 → KPI・インセンティブ と同じ値で入れる。
 * 本文 = { excluded?: [社員の ID], zeroPay?: [社員の ID], reason }。送った項目だけ置き換える (社員の ID はコードに書かず本文で送る)。
 * 確認では、今年度のインセンティブの対象者と支給の状態を返す。apply=1 で書く。何度実行しても同じ
 */
export async function incentivePeopleFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { excluded?: unknown; zeroPay?: unknown; reason?: unknown } | null;
  if (!body) return NextResponse.json({ error: "本文 (JSON) の excluded / zeroPay と reason を送ってください" }, { status: 400 });
  const reason = String(body.reason ?? "").trim();
  const db0 = await syncDb();
  const problems: string[] = [];
  if (!reason) problems.push("理由 (reason) を入れてください");
  const ids = (v: unknown, label: string): string[] | undefined => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) {
      problems.push(`${label} は社員の ID の配列で送ってください`);
      return undefined;
    }
    const out: string[] = [];
    for (const x of v) {
      const u = db0.users.find((y) => y.id === x);
      if (!u) problems.push(`${label}: 社員 ${String(x)} が見つかりません`);
      else if (!out.includes(u.id)) out.push(u.id);
    }
    return out;
  };
  const excluded = ids(body.excluded, "excluded");
  const zeroPay = ids(body.zeroPay, "zeroPay");
  const cur = kpiSettings(db0);
  const nextExcluded = excluded ?? cur.excludedUserIds;
  const nextZero = (zeroPay ?? cur.zeroPayUserIds).filter((x) => !nextExcluded.includes(x));
  for (const x of zeroPay ?? []) if (nextExcluded.includes(x)) problems.push(`${db0.users.find((u) => u.id === x)?.name ?? x} は excluded と zeroPay の両方にあります (excluded が優先)`);
  const name = (id: string) => db0.users.find((u) => u.id === id)?.name ?? id;
  const patch = (db: Pick<Database, "settings">, at: string) => {
    const row = db.settings.find((s) => s.id === KPI_SETTINGS_ID);
    const value = { ...((row?.value ?? {}) as Record<string, unknown>), excludedUserIds: nextExcluded, zeroPayUserIds: nextZero };
    if (row) Object.assign(row, { value, updatedBy: SYSTEM_USER, updatedAt: at });
    else db.settings.push({ id: KPI_SETTINGS_ID, value, updatedBy: SYSTEM_USER, updatedAt: at });
  };
  // 今年度のインセンティブ (変えたあと) の対象者
  const trial = { ...db0, settings: db0.settings.map((s) => ({ ...s })) } as Database;
  patch(trial, nowIso());
  const s = kpiSettings(trial);
  const today = toDateKey(new Date());
  const fy = fiscalYearOf(today, s.fiscalStartMonth);
  const year = readIncentiveYear(trial, fy);
  const result = computeIncentives(trial, fiscalRange(fy, s.fiscalStartMonth), s, year.adjust, undefined, year);
  const view = {
    before: { excluded: cur.excludedUserIds.map(name), zeroPay: cur.zeroPayUserIds.map(name) },
    after: { excluded: nextExcluded.map(name), zeroPay: nextZero.map(name) },
    fy,
    people: result.people.map((p) => ({ name: p.name ?? name(p.userId), total: p.total, withheld: p.withheld ?? null })),
  };
  const same = JSON.stringify([cur.excludedUserIds, cur.zeroPayUserIds]) === JSON.stringify([nextExcluded, nextZero]);
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, unchanged: same, ...view, problems });
  if (same) return NextResponse.json({ ok: true, applied: false, unchanged: true, ...view });
  await mutate((db) => {
    const at = nowIso();
    patch(db, at);
    addAudit(db, {
      userId: SYSTEM_USER,
      action: "update",
      entity: "settings",
      entityId: KPI_SETTINGS_ID,
      entityLabel: "KPI・インセンティブ",
      summary: `インセンティブの支給の対象外を設定 (${reason})`,
      changes: [
        { field: "集計・順位・支給から外す社員", before: view.before.excluded.join("・") || null, after: view.after.excluded.join("・") || null },
        { field: "点数は表示し、支給額を 0 円にする社員", before: view.before.zeroPay.join("・") || null, after: view.after.zeroPay.join("・") || null },
      ],
    });
  });
  return NextResponse.json({ ok: true, applied: true, ...view, at: nowIso() });
}
