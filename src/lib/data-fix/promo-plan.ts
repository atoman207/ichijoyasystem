import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import type { Database } from "@/lib/db/types";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import type { XlsxSheet } from "@/lib/xlsx";
import { promoKpiSettings } from "@/lib/ops-reports/promo-products";
import { sheetsFromFile } from "@/lib/promo-plan/import-files";
import { PROMO_AREAS_ID, PROMO_INDIVIDUAL_ID, PROMO_PLAN_IMPORT_ID, PROMO_REACTION_HISTORY_ID, planId, readImportState, writeSetting } from "@/lib/promo-plan/model";
import { applyPromoWorkbook, planPromoWorkbook, planSummary, type WorkbookPlan } from "@/lib/promo-plan/workbook";

/**
 * 開発担当用の手直し task = promo-plan-workbook (/api/cron/data-fix)
 * スプレッドシート「年間チラシ計画」(.xlsx のまま・タブごとの CSV) を取り込む = 販促と媒体の分析 → エリア設定 の「スプレッドシートの取込」と同じ処理
 * (町別反応率 → 反応率エリアと過去の年の部数・件数・反応率 / 個人件数売上 → 年度 × 店舗の目標・前年実績 / 一番新しい「YYYY年度チラシ計画」とその前の年度 → 予算・単価・計画の行)。
 * 本文 (JSON) = { files: [{ name: "年間チラシ計画.xlsx", base64 }] } か { file: base64, name }。画面の送信の上限 (10 MB) を超えるファイルもここから入れられる。
 * 確認だけ → apply=1 で書く。何度実行しても同じ (画面で直したエリア・計画の行・目標は変えない。前回と同じ内容なら書かない)
 */

type FileInput = { name?: unknown; base64?: unknown };

const TOUCHED = [PROMO_AREAS_ID, PROMO_REACTION_HISTORY_ID, PROMO_INDIVIDUAL_ID];

/** 取込で変わる設定の中身 (取込の日時を除く) */
function snapshot(db: Pick<Database, "settings">, ids: string[]): string {
  return JSON.stringify(
    ids.map((id) => {
      const v = db.settings.find((s) => s.id === id)?.value;
      if (!v) return null;
      const rest = { ...v } as Record<string, unknown>;
      delete rest.importedAt;
      delete rest.importedBy;
      return rest;
    }),
  );
}

function changesOf(db: Pick<Database, "stores" | "settings">, p: WorkbookPlan): boolean {
  const ids = [...TOUCHED, ...[p.plan, p.prior].filter((x) => x !== undefined).map((x) => planId(x.fy))];
  const probe = { stores: db.stores, settings: db.settings.map((s) => ({ ...s, value: structuredClone(s.value) })) };
  const before = snapshot(probe, ids);
  applyPromoWorkbook(probe, p, SYSTEM_USER, nowIso());
  return snapshot(probe, ids) !== before;
}

export async function promoPlanWorkbookFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { files?: FileInput[]; file?: unknown; name?: unknown } | null;
  const inputs: FileInput[] = Array.isArray(body?.files) ? body.files : body?.file ? [{ name: body.name ?? "年間チラシ計画.xlsx", base64: body.file }] : [];
  if (!inputs.length) return NextResponse.json({ error: "本文 (JSON) の files: [{ name, base64 }] を送ってください" }, { status: 400 });
  const problems: string[] = [];
  const sheets: XlsxSheet[] = [];
  const names: string[] = [];
  for (const [i, f] of inputs.entries()) {
    const name = String(f.name ?? "").trim() || `ファイル ${i + 1}`;
    const b64 = typeof f.base64 === "string" ? f.base64 : "";
    if (!b64) {
      problems.push(`${name}: base64 がありません`);
      continue;
    }
    try {
      const got = sheetsFromFile(name, Buffer.from(b64, "base64"));
      if (!got.length) problems.push(`${name}: 取り込むタブ (町別反応率・個人件数売上・YYYY年度チラシ計画) がありません`);
      sheets.push(...got);
      names.push(name);
    } catch (e) {
      problems.push(`${name}: 読めません (${(e as Error).message})`);
    }
  }
  const db0 = await syncDb();
  const start = promoKpiSettings(db0).fyStartMonth;
  const p = planPromoWorkbook(db0, sheets, start);
  if (!p.sheets.length) problems.push("取り込めるタブがありません");
  const changed = !problems.length && changesOf(db0, p);
  const report = {
    sheets: p.sheets,
    skipped: p.skipped,
    counts: p.counts,
    historyYears: p.historyYears,
    plan: p.plan ? { fy: p.plan.fy, lines: p.plan.lines.length, budget: p.plan.budget } : null,
    prior: p.prior ? { fy: p.prior.fy, lines: p.prior.lines.length } : null,
    review: p.review,
    warnings: p.warnings,
    summary: planSummary(p),
    changed,
  };
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, ...report, problems });
  if (!changed) return NextResponse.json({ ok: true, applied: false, ...report, note: "前回の取込と同じ内容のため書き込みませんでした", problems });
  await mutate((db) => {
    const plan = planPromoWorkbook(db, sheets, promoKpiSettings(db).fyStartMonth);
    const now = nowIso();
    applyPromoWorkbook(db, plan, SYSTEM_USER, now);
    const summary = planSummary(plan);
    const state = readImportState(db);
    writeSetting(db, PROMO_PLAN_IMPORT_ID, { ...(state.pending ? { pending: state.pending } : {}), last: { names, by: SYSTEM_USER, at: now, summary } }, SYSTEM_USER, now);
    addAudit(db, { userId: SYSTEM_USER, action: "import", entity: "settings", entityId: PROMO_PLAN_IMPORT_ID, entityLabel: "年間チラシ計画の取込", summary: `年間チラシ計画のスプレッドシートを取込 (${plan.sheets.join("・")})`, changes: [{ field: "取込の内容", before: "", after: summary }] });
  });
  return NextResponse.json({ ok: true, applied: true, ...report, problems, at: nowIso() });
}
