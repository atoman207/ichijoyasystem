import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import type { AuditChange, Database, GoogleReview } from "@/lib/db/types";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { isDateKey } from "@/lib/calendar";
import { GOOGLE_REVIEWS_ID, applyCountFrom, googleReviewSettings, unlinkedHandReviews, writeGoogleReviewSettings } from "@/lib/google-reviews";
import { incentiveAdjustId, incentiveRange, readIncentiveAdjust, reviewPoints, type IncentiveAdjust } from "@/lib/hr/incentive-month";
import { attendanceSettings } from "@/lib/hr/timecard";
import { isZeroPay, kpiSettings } from "@/lib/kpi-settings";

type Body = { countFrom?: string; yearMonth?: string; reviews?: Record<string, { points?: number | null; note?: string }>; reason?: string };

/**
 * 開発担当用の設定 (/api/cron/data-fix?task=review-pay。お客様のご連絡 2026-12-21「11/5〜11/27 の集計の対象外の口コミも 12 末支給の対象」
 * 「10/31 の口コミが先月反映されていなかった分を入れて 3,000 円」)。画面の KPI → Google 口コミ の「集計を始める日」と
 * 勤怠 → インセンティブ の「口コミの点」の手入力と同じ処理。
 * 本文 (JSON) = { countFrom? (YYYY-MM-DD), yearMonth (勤務表の月), reviews? ({ 社員の ID: { points (点。null で手入力を外す), note } }), reason }。
 * 既定は確認だけ (変更のあとの社員ごとの口コミの点と支給額)、apply=1 で書く。変更履歴の操作者はシステム
 */
export async function reviewPayFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as Body | null;
  const reason = String(body?.reason ?? "").trim().slice(0, 300);
  const yearMonth = String(body?.yearMonth ?? "");
  if (!reason) return NextResponse.json({ error: "理由 (reason) を入れてください" }, { status: 400 });
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) return NextResponse.json({ error: "yearMonth (勤務表の月 YYYY-MM) を入れてください" }, { status: 400 });
  const countFrom = body?.countFrom ? String(body.countFrom) : undefined;
  if (countFrom !== undefined && !isDateKey(countFrom)) return NextResponse.json({ error: "countFrom は YYYY-MM-DD で入れてください" }, { status: 400 });

  const db0 = await syncDb();
  const reviewsIn = Object.entries(body?.reviews ?? {});
  for (const [uid, v] of reviewsIn) {
    if (!db0.users.some((u) => u.id === uid)) return NextResponse.json({ error: `社員 ${uid} が見つかりません` }, { status: 400 });
    if (v.points !== null && (typeof v.points !== "number" || !Number.isInteger(v.points) || v.points < 0 || v.points > 10000)) return NextResponse.json({ error: `${uid}: points は 0 以上の整数 (外すときは null)` }, { status: 400 });
  }

  const change = (db: Pick<Database, "reviews" | "settings">, at: string) => {
    const changes: AuditChange[] = [];
    let remarked = 0;
    const cur = googleReviewSettings(db);
    if (countFrom && cur.countFrom !== countFrom) {
      changes.push({ field: "countFrom", before: cur.countFrom ?? null, after: countFrom });
      remarked = applyCountFrom(db, countFrom, at);
      writeGoogleReviewSettings(db, { countFrom }, at);
    }
    const items: Record<string, IncentiveAdjust> = { ...readIncentiveAdjust(db, yearMonth) };
    const adjustChanges: AuditChange[] = [];
    for (const [uid, v] of reviewsIn) {
      const before = items[uid]?.review;
      const next: IncentiveAdjust = { ...items[uid], review: v.points ?? undefined, note: v.note?.trim().slice(0, 200) || items[uid]?.note };
      if (Object.values(next).some((x) => x !== undefined)) items[uid] = next;
      else delete items[uid];
      if (before !== next.review) adjustChanges.push({ field: `口コミの点 (${db0.users.find((u) => u.id === uid)?.name ?? uid})`, before: before ?? null, after: next.review ?? null });
    }
    if (adjustChanges.length) {
      const id = incentiveAdjustId(yearMonth);
      let row = db.settings.find((s) => s.id === id);
      if (!row) {
        row = { id, value: {}, updatedAt: at };
        db.settings.push(row);
      }
      row.value = { items };
      row.updatedBy = SYSTEM_USER;
      row.updatedAt = at;
    }
    return { changes, adjustChanges, remarked };
  };

  const view = (db: Pick<Database, "reviews" | "settings" | "users">) => {
    const s = attendanceSettings(db as Database);
    const rr = incentiveRange(db, yearMonth, s.incentives.review.period);
    const pts = reviewPoints(db, rr.from, rr.to);
    const adjust = readIncentiveAdjust(db, yearMonth);
    const kpi = kpiSettings(db);
    const ids = new Set([...pts.keys(), ...Object.keys(adjust).filter((id) => adjust[id].review !== undefined)]);
    const people = [...ids].map((id) => {
      const skip = isZeroPay(id, kpi) || kpi.excludedUserIds.includes(id);
      const auto = skip ? 0 : (pts.get(id)?.points ?? 0);
      const manual = adjust[id]?.review;
      const points = manual ?? auto;
      return { userId: id, name: db.users.find((u) => u.id === id)?.name ?? id, autoPoints: pts.get(id)?.points ?? 0, counted: pts.get(id)?.count ?? 0, manual: manual ?? null, zeroPay: skip, yen: points * s.incentives.review.yen };
    });
    return { range: rr, countFrom: googleReviewSettings(db).countFrom ?? null, people: people.filter((p) => p.yen || p.manual !== null || p.autoPoints), total: people.reduce((a, p) => a + p.yen, 0), unlinkedHand: unlinkedHandReviews(db).map((r: GoogleReview) => ({ id: r.id, postedOn: r.postedOn, userId: r.userId ?? null, reviewer: r.reviewerName ?? null, points: r.points })) };
  };

  const copy = { reviews: structuredClone(db0.reviews), settings: structuredClone(db0.settings), users: db0.users };
  const planned = change(copy, nowIso());
  const preview = { before: view(db0), after: view(copy), changes: [...planned.changes, ...planned.adjustChanges], remarked: planned.remarked };
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ ok: true, applied: false, reason, ...preview });

  const done = await mutate((db: Database) => {
    const at = nowIso();
    const r = change(db, at);
    if (r.changes.length) addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "setting", entityId: GOOGLE_REVIEWS_ID, entityLabel: "Google 口コミの取り込み", summary: `口コミの集計を始める日を変更 (口コミ ${r.remarked} 件の集計の対象を変更・${reason})`.slice(0, 1000), changes: r.changes });
    if (r.adjustChanges.length) addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "settings", entityId: incentiveAdjustId(yearMonth), entityLabel: `インセンティブの調整 ${yearMonth}`, summary: `口コミの点の手入力を保存 (${r.adjustChanges.length} 人・${reason})`.slice(0, 1000), changes: r.adjustChanges });
    return r;
  });
  return NextResponse.json({ ok: true, applied: true, reason, remarked: done.remarked, changes: [...done.changes, ...done.adjustChanges], after: view(await syncDb()), at: nowIso() });
}
