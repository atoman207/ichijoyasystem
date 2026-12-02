import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { bookStartOf } from "@/lib/cashbook";
import type { CashEntry, Database } from "@/lib/db/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 現金出納帳の帳簿の始まりの整理 (サーバーの中から実行する。ログインなし・CRON_SECRET で確かめる)。
 * お客様のご依頼 2026-12-02: 玉名店で、繰越 (帳簿の開始時の手元現金) を登録したあと残高を合わせるために入れた、実際にはない
 * 手入力の行 (繰越より前の日付の「銀行預入」) を整理する。繰越より前の記帳は残高に数えないが、手入力の行は会計データに仕訳として出るため。
 *   store   = 店舗 ID
 *   remove  = 削除する記帳の番号 (カンマ区切り)。その店舗の、繰越の日より前の日付の手入力の行だけ (入金の記録などから自動で記帳した行・帳簿の中の行は断る)
 *   opening = 繰越の金額 (指定したときだけ直す。繰越の日付は変えない)
 * 既定は確認だけ (今の状態と、直す内容)。apply=1 で書き込み、行ごとに変更履歴 (削除した行の内容を残す)
 * 例: curl -X POST -H "Authorization: Bearer $CRON_SECRET" "http://127.0.0.1:3000/api/cron/cash-fix?store=<店舗>&remove=CASH-2026-0000"
 */
export async function POST(req: Request) {
  const secret = (process.env.CRON_SECRET ?? "").trim();
  if (!secret) return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 503 });
  const given = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "");
  const want = Buffer.from(secret);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const storeId = url.searchParams.get("store") ?? "";
  const numbers = (url.searchParams.get("remove") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const openingText = url.searchParams.get("opening");
  const openingAmount = openingText === null || openingText === "" ? undefined : Number(openingText);
  const apply = url.searchParams.get("apply") === "1";
  if (openingAmount !== undefined && (!Number.isInteger(openingAmount) || openingAmount < 0)) return NextResponse.json({ error: "opening は 0 以上の整数で指定してください" }, { status: 400 });

  const db0 = await syncDb();
  if (!db0.stores.some((s) => s.id === storeId)) return NextResponse.json({ error: "店舗がありません" }, { status: 404 });
  const plan0 = planFix(db0, storeId, numbers, openingAmount);
  if (plan0.error) return NextResponse.json({ error: plan0.error, state: stateOf(db0, storeId) }, { status: 400 });
  if (!apply || (!plan0.remove.length && !plan0.opening)) return NextResponse.json({ ok: true, applied: false, state: stateOf(db0, storeId), remove: plan0.remove.map(view), opening: plan0.opening });

  let failed = "";
  const done = await mutate((db) => {
    const plan = planFix(db, storeId, numbers, openingAmount);
    if (plan.error) {
      failed = plan.error;
      return undefined;
    }
    for (const e of plan.remove) {
      db.cashEntries = db.cashEntries.filter((c) => c.id !== e.id);
      addAudit(db, {
        userId: SYSTEM_USER,
        action: "delete",
        entity: "cash",
        entityId: e.id,
        entityLabel: e.number,
        summary: `現金出納の記帳を削除 (${e.direction === "in" ? "入金" : "出金"} ¥${e.amount.toLocaleString("ja-JP")} / ${e.account}${e.counterparty ? ` / ${e.counterparty}` : ""} / ${e.date})。繰越 (帳簿の開始時の手元現金) より前の日付で、残高を合わせるために入れた実際にはない行のため (ご依頼により整理)`,
        storeId: e.storeId,
        changes: [{ field: "deletedRecord", before: { ...e }, after: null }],
      });
    }
    if (plan.opening) {
      const o = db.cashEntries.find((c) => c.id === plan.opening!.id)!;
      o.amount = plan.opening.after;
      o.updatedAt = nowIso();
      addAudit(db, {
        userId: SYSTEM_USER,
        action: "update",
        entity: "cash",
        entityId: o.id,
        entityLabel: o.number,
        summary: `繰越 (帳簿の開始時の手元現金) の金額を修正 (¥${plan.opening.before.toLocaleString("ja-JP")} → ¥${plan.opening.after.toLocaleString("ja-JP")})`,
        storeId: o.storeId,
        changes: [{ field: "amount", before: plan.opening.before, after: plan.opening.after }],
      });
    }
    return { remove: plan.remove.map(view), opening: plan.opening, state: stateOf(db, storeId) };
  });
  if (failed || !done) return NextResponse.json({ error: failed || "書き込めませんでした" }, { status: 400 });
  return NextResponse.json({ ok: true, applied: true, at: nowIso(), ...done });
}

const view = (e: CashEntry) => ({ number: e.number, date: e.date, direction: e.direction, amount: e.amount, account: e.account, counterparty: e.counterparty ?? "", description: e.description ?? "", source: e.source });

/** 直す内容。断る理由があれば error */
function planFix(db: Database, storeId: string, numbers: string[], openingAmount: number | undefined): { error?: string; remove: CashEntry[]; opening?: { id: string; number: string; date: string; before: number; after: number } } {
  const mine = db.cashEntries.filter((c) => c.storeId === storeId);
  const start = bookStartOf(mine, storeId);
  const openingEntry = mine.find((c) => c.source === "opening" && c.date === start);
  if (!start || !openingEntry) return { error: "この店舗には繰越 (帳簿の開始時の手元現金) が登録されていません", remove: [] };
  const remove: CashEntry[] = [];
  for (const n of numbers) {
    const hits = mine.filter((c) => c.number === n);
    if (hits.length !== 1) return { error: `記帳 ${n} が${hits.length ? "複数あります" : "ありません"}`, remove: [] };
    const e = hits[0];
    if (e.source !== "manual") return { error: `${n} は手入力の行ではありません (自動で記帳した行は元の記録が正です)`, remove: [] };
    if (e.date >= start) return { error: `${n} は繰越の日 (${start}) 以降の記帳です (帳簿の中の行は画面で直してください)`, remove: [] };
    remove.push(e);
  }
  const opening = openingAmount !== undefined && openingAmount !== openingEntry.amount ? { id: openingEntry.id, number: openingEntry.number, date: openingEntry.date, before: openingEntry.amount, after: openingAmount } : undefined;
  return { remove, opening };
}

/** 今の状態: 繰越・繰越より前の行・帳簿の中の行の数と今日までの残高 */
function stateOf(db: Database, storeId: string) {
  const mine = db.cashEntries.filter((c) => c.storeId === storeId).sort((a, b) => a.date.localeCompare(b.date) || a.number.localeCompare(b.number));
  const start = bookStartOf(mine, storeId);
  const inBook = mine.filter((c) => start && c.date >= start);
  return {
    bookStart: start ?? null,
    opening: mine.filter((c) => c.source === "opening").map(view),
    beforeStart: mine.filter((c) => !start || c.date < start).map(view),
    inBookCount: inBook.length,
    balance: inBook.reduce((a, c) => a + (c.direction === "in" ? c.amount : -c.amount), 0),
  };
}
