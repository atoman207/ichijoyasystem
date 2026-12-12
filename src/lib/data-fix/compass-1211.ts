import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { toCsv } from "@/lib/csv";
import { COMPASS_STOP_AUDIT_PREFIX, COMPASS_STOP_NOTE, applyCompassStops, applySlipMedia, planCompassStops, planCtiHistory, planSlipMedia, type CompassStopInput, type CtiRow, type SlipMediaInput } from "@/lib/compass-history";

/**
 * 開発担当用の手直し (/api/cron/data-fix。お客様のご要望 2026-12-11「■17 コンパスの最新データ・CTI の履歴」。src/lib/compass-history.ts)
 * どれも既定は確認だけ → apply=1 で書き込み。何度実行しても同じ。お客様の名前・番号はコードに書かず、本文で受け取る
 * - compass-stops: 本文 { stopped: [得意先コード], active?: [取引中の得意先コード], confirmed?: [得意先コード] }。取引停止の顧客にする (理由が空なら「販売管理ソフト (コンパス) で取引停止」)。
 *   統合したお客様に取引中の得意先コードもあれば決めない (mixed)。ただし confirmed (お客様に確かめて取引停止にすると決めたお客様の、どれかの得意先コード) は取引停止にする。
 *   以前の取込で取引停止にしたあと人が外したお客様は戻さない (released)。csv=1 で一覧。お客様ごとに変更履歴
 * - slip-media: 本文 { slips: [{ no (伝票№), date, media (売上媒体名) }] }。受注の案件ごとの媒体 (Order.slipMedia)。変更履歴はまとめて 1 件
 * - cti-history: 本文 { rows: [{ no, at, phone, code, supplierCode, memo, comment, receiver, staff }] } (1 回 6,000 行まで。分けて送る)。
 *   お客様のやりとり履歴 (電話・受信) にする。変更履歴は送った回ごとに 1 件
 */

export async function compassStopsFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as CompassStopInput | null;
  if (!Array.isArray(body?.stopped) || !body.stopped.length) return NextResponse.json({ error: "本文 (JSON) の stopped (取引停止の得意先コード) を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const plan = planCompassStops(db0, body);
  if (url.searchParams.get("csv") === "1") {
    const label = { set: "取引停止にする", same: "取引停止 (登録済み)", mixed: "決めない (取引中の得意先コードもある)", released: "戻さない (取込のあとに取引停止を外した)" } as const;
    const csv = toCsv([["状態", "顧客コード", "お名前", "取引停止の得意先コード", "取引中の得意先コード", "お客様の確認"], ...plan.rows.map((r) => [label[r.status], r.code, r.name, r.stopCodes.join(" "), r.activeCodes.join(" "), r.confirmed ? "取引停止にする" : ""]), ...plan.unresolved.map((c) => ["お客様が見つからない", "", "", c, "", ""])]);
    return new NextResponse(csv, { headers: { "content-type": "text/csv; charset=utf-8" } });
  }
  const view = { summary: plan.summary, confirmed: plan.rows.filter((r) => r.confirmed), mixed: plan.rows.filter((r) => r.status === "mixed"), released: plan.rows.filter((r) => r.status === "released"), unresolved: plan.unresolved.slice(0, 50), sample: plan.rows.filter((r) => r.status === "set").slice(0, 20) };
  if (url.searchParams.get("apply") !== "1" || !plan.summary.set) return NextResponse.json({ ok: true, applied: false, ...view });
  const written = await mutate((db) => {
    const p = planCompassStops(db, body);
    const at = nowIso();
    const changed = applyCompassStops(db, p, at);
    for (const c of changed)
      addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "customer", entityId: c.id, entityLabel: c.name, summary: compassStopSummary(p.rows.find((r) => r.customerId === c.id)), changes: [{ field: "tradeStopped", before: null, after: true }, ...(c.tradeStopNote === COMPASS_STOP_NOTE ? [{ field: "tradeStopNote", before: null, after: COMPASS_STOP_NOTE }] : [])] });
    return changed.length;
  });
  return NextResponse.json({ ok: true, applied: true, written, ...view, at: nowIso() });
}

/** 変更履歴の要約 (書き出しは COMPASS_STOP_AUDIT_PREFIX = 取込で取引停止にした印)。取引中のコードもあるお客様は、確認して決めたことを残す */
function compassStopSummary(r: { stopCodes: string[]; activeCodes: string[]; confirmed?: boolean } | undefined): string {
  const base = `${COMPASS_STOP_AUDIT_PREFIX} ${r?.stopCodes.join("・") ?? ""} が取引停止)`;
  return r?.confirmed ? `${base}。取引中の得意先コード ${r.activeCodes.join("・")} も同じお客様にまとめていますが、確認のうえ取引停止にしました` : base;
}

const SLIP_MEDIA_PER_RUN = 4000;

export async function slipMediaFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as SlipMediaInput | null;
  if (!Array.isArray(body?.slips) || !body.slips.length) return NextResponse.json({ error: "本文 (JSON) の slips を送ってください" }, { status: 400 });
  const db0 = await syncDb();
  const plan = planSlipMedia(db0, body);
  const values = new Map<string, number>();
  for (const c of plan.changes) values.set(c.after, (values.get(c.after) ?? 0) + 1);
  const view = { summary: plan.summary, values: [...values].sort((a, b) => b[1] - a[1]).map(([media, orders]) => ({ media, orders })), notFound: plan.notFound.slice(0, 50), sample: plan.changes.slice(0, 20) };
  if (url.searchParams.get("apply") !== "1" || !plan.changes.length) return NextResponse.json({ ok: true, applied: false, ...view });
  // 1 回に書く受注は SLIP_MEDIA_PER_RUN 件まで (受注の行は大きいため。残りは同じ本文で apply=1 をくり返す = 書いた受注は次の確認で変更なし)
  const written = await mutate((db) => {
    const all = planSlipMedia(db, body);
    const p = { ...all, changes: all.changes.slice(0, SLIP_MEDIA_PER_RUN) };
    const n = applySlipMedia(db, p);
    if (n) addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "order", entityId: "slip-media", entityLabel: "案件ごとの媒体 (販売管理ソフト)", summary: `販売管理ソフトの伝票の売上媒体名を受注の媒体にしました: ${n} 件 (残り ${all.changes.length - n} 件。伝票 ${all.summary.slips} 枚・売上媒体名が空の受注 ${all.summary.noMedia} 件はそのまま・受注の見つからない伝票 ${all.summary.notFound} 枚)` });
    return { n, remaining: all.changes.length - n };
  });
  return NextResponse.json({ ok: true, applied: true, written: written.n, remaining: written.remaining, ...view, at: nowIso() });
}

const CTI_MAX_ROWS = 6000;

export async function ctiHistoryFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { rows?: CtiRow[] } | null;
  if (!Array.isArray(body?.rows) || !body.rows.length) return NextResponse.json({ error: "本文 (JSON) の rows を送ってください" }, { status: 400 });
  if (body.rows.length > CTI_MAX_ROWS) return NextResponse.json({ error: `1 回に送れるのは ${CTI_MAX_ROWS} 行までです (分けて送ってください)` }, { status: 400 });
  const rows = body.rows;
  const db0 = await syncDb();
  const plan = planCtiHistory(db0, rows);
  const view = { summary: plan.summary, skipped: plan.skipped, sample: plan.logs.slice(0, 5).map((l) => ({ id: l.id, customerId: l.customerId, at: l.at, body: l.body.slice(0, 120) })) };
  if (url.searchParams.get("apply") !== "1" || !plan.logs.length) return NextResponse.json({ ok: true, applied: false, ...view });
  const written = await mutate((db) => {
    const p = planCtiHistory(db, rows);
    db.commLogs.push(...p.logs);
    if (p.logs.length) addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "comm", entityId: "cti-history", entityLabel: "CTI の着信履歴 (販売管理ソフト)", summary: `販売管理ソフトの CTI の着信履歴をお客様のやりとり履歴に移しました: ${p.logs.length} 件 (得意先コードで ${p.summary.byCode} 件・電話番号で ${p.summary.byPhone} 件。お客様の決まらない着信 ${p.skipped.no_customer} 件・仕入先の着信 ${p.skipped.supplier} 件は移さない。${p.summary.from?.slice(0, 10) ?? ""}〜${p.summary.to?.slice(0, 10) ?? ""})` });
    return p.logs.length;
  });
  return NextResponse.json({ ok: true, applied: true, written, ...view, at: nowIso() });
}
