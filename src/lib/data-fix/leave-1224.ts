import "server-only";
import { NextResponse } from "next/server";
import { mutate, nowIso, syncDb } from "@/lib/db/store";
import { toDateKey } from "@/lib/format";
import { monthEndPlan } from "@/lib/payables/month-end";
import { pickPayThisMonth } from "@/lib/payables/month-end-prepare";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import type { User } from "@/lib/db/types";
import { hrSettings } from "@/lib/hr/leave";
import { setNoAutoGrant } from "@/lib/hr/apply";

/**
 * 開発担当用の手直し (/api/cron/data-fix?task=leave-auto-off。お客様のご連絡 2026-12-24「出勤率が 8 割未満のため有給はない」)
 * 有給の自動の付与の対象から外す (off: false で戻す)。社員の画面の「有給の自動の付与」と同じ処理・変更履歴。
 * 本文 = { users: [社員の ID か氏名], off?, reason }。既定は確認だけ、apply=1 で書く。何度実行しても同じ
 */
export async function leaveAutoOffFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { users?: string[]; off?: boolean; reason?: string } | null;
  if (!body?.users?.length || !String(body.reason ?? "").trim()) return NextResponse.json({ error: "本文 (JSON) の users (社員の ID か氏名)・reason を送ってください" }, { status: 400 });
  const off = body.off !== false;
  const db0 = await syncDb();
  const key = (s: string) => s.replace(/[\s　]/g, "");
  const found = body.users.map((x) => ({ x, hit: db0.users.filter((u) => u.active && (u.id === x || key(u.name) === key(x))) }));
  const bad = found.filter((f) => f.hit.length !== 1);
  if (bad.length) return NextResponse.json({ error: `社員が 1 人に決まりません: ${bad.map((b) => b.x).join("・")}` }, { status: 400 });
  const profiles = hrSettings(db0).profiles;
  const rows = found.map(({ hit: [u] }) => ({ userId: u.id, name: u.name, before: Boolean(profiles[u.id]?.noAutoGrant), after: off }));
  const todo = rows.filter((r) => r.before !== r.after);
  if (url.searchParams.get("apply") !== "1" || !todo.length) return NextResponse.json({ ok: true, applied: false, toSet: todo.length, rows });
  const actor = { id: SYSTEM_USER, name: "システム", role: "admin", storeId: "hq", active: true } as unknown as User;
  await mutate((db) => {
    for (const r of todo) setNoAutoGrant(db, actor, r.userId, off);
  });
  return NextResponse.json({ ok: true, applied: true, written: todo.length, reason: body.reason, rows, at: nowIso() });
}

/**
 * 開発担当用の手直し (/api/cron/data-fix?task=pay-this-month。お客様のご連絡 2026-12-24「今回は今月末に支払う」)
 * 支払日が来月以降の請求書を今月末の支払に入れる (画面の「今月末に支払う」と同じ処理)。
 * 本文 = { keys: [d:<取込書類> | p:<仕入請求書>], month: "YYYY-MM", on?, reason }。既定は確認だけ (今月末に支払うものの一覧)、apply=1 で書く
 */
export async function payThisMonthFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { keys?: string[]; month?: string; on?: boolean; reason?: string } | null;
  if (!body?.month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(body.month) || !Array.isArray(body.keys) || !String(body.reason ?? "").trim()) return NextResponse.json({ error: "本文 (JSON) の keys・month・reason を送ってください" }, { status: 400 });
  const month = body.month;
  const today = toDateKey(new Date());
  const view = (db: Parameters<typeof monthEndPlan>[0]) => {
    const p = monthEndPlan(db, month, today);
    return { payDate: p.payDate, all: p.all, totals: p.totals, spot: p.spot.map((r) => [r.name, r.payAmount]), unregistered: p.unregistered.map((u) => [u.key, u.name, u.amount, u.dueDate]), later: p.excluded.filter((e) => e.reason === "later").map((e) => [e.pickKey ?? null, e.name, e.amount ?? null, e.date ?? null]), blocks: p.problems.filter((x) => x.level === "block").map((x) => [x.name, x.text]), duplicates: p.excluded.filter((e) => e.reason === "duplicate").map((e) => [e.name, e.text]) };
  };
  const db0 = await syncDb();
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, ...view(db0) });
  const done: string[] = [];
  const errors: string[] = [];
  const after = await mutate((db) => {
    for (const key of body.keys!) {
      const r = pickPayThisMonth(db, SYSTEM_USER, key, month, body.on !== false, today, nowIso());
      if (r.error) errors.push(`${key}: ${r.error}`);
      else done.push(r.text!);
    }
    return view(db);
  });
  return NextResponse.json({ ok: !errors.length, applied: done.length > 0, done, errors, ...after, at: nowIso() }, { status: errors.length ? 409 : 200 });
}
