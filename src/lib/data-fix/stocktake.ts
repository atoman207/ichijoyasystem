import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { isStocktakeDate } from "@/lib/inventory/model";
import { applyStocktakeImport, planStocktakeImport, type StocktakeImportPlan } from "@/lib/inventory/import";
import { IMPORT_MAX } from "@/lib/inventory/import-file";

/**
 * 開発担当用の手直し task = stocktake-import (/api/cron/data-fix)。以前の棚卸表 (スプレッドシートの .xlsx) を取り込む
 * (画面の 棚卸 →「以前の棚卸表の取込」と同じ処理。src/lib/inventory/import.ts)。
 * 本文 (JSON) = { file: ".xlsx の base64", fileName?: "棚卸 試作版.xlsx", date?: "YYYY-MM-DD" (ファイルの棚卸日と違う日にするときだけ) }。
 * 既定は確認だけ (店舗ごとの行数・金額・表紙との違い・品目の数)、apply=1 で書く。同じファイルを何度送っても同じ (変わらなければ書かない)
 */

const n0 = (n: number) => Math.round(n * 100) / 100;

function summary(plan: StocktakeImportPlan) {
  return {
    fileName: plan.fileName,
    date: plan.date ?? null,
    rows: plan.rows.length,
    total: n0(plan.total),
    stores: plan.stores.map((s) => ({ store: s.label, storeId: s.storeId, lines: s.lines, amount: n0(s.amount), status: s.skip ? `取り込まない: ${s.skip}` : s.unchanged ? "変わらない" : s.replace ? "取り込み直す" : "新しく取り込む" })),
    cover: plan.cover.map((c) => ({ label: c.label, sheet: n0(c.sheet), computed: n0(c.computed), diff: n0(c.computed - c.sheet) })),
    items: { total: plan.items.length, new: plan.newItems, updated: plan.updatedItems },
    groups: plan.groups.length,
    stripped: plan.stripped.length,
    dittos: plan.dittos.length,
    oneOff: plan.rows.filter((r) => r.oneOff).map((r) => `${r.row} 行目 ${r.storeText} ${r.name}`),
    warnings: plan.warnings,
  };
}

/** 書く必要があるか (品目が増える・変わる、または取り込む店舗がある) */
const hasChanges = (plan: StocktakeImportPlan) => plan.newItems > 0 || plan.updatedItems > 0 || plan.stores.some((s) => !s.skip && !s.unchanged);

export async function stocktakeImportFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { file?: unknown; fileName?: unknown; date?: unknown } | null;
  const b64 = typeof body?.file === "string" ? body.file.replace(/^data:[^,]*,/, "") : "";
  if (!b64) return NextResponse.json({ error: "本文 (JSON) の file に棚卸表 (.xlsx) の base64 を入れてください" }, { status: 400 });
  const buf = Buffer.from(b64, "base64");
  if (!buf.length || buf.length > IMPORT_MAX) return NextResponse.json({ error: `ファイルの大きさを確かめてください (${(buf.length / 1048576).toFixed(1)} MB。4 MB まで)` }, { status: 400 });
  const fileName = String(body?.fileName ?? "棚卸表.xlsx").slice(0, 120);
  const date = typeof body?.date === "string" && body.date ? body.date : undefined;
  if (date && !isStocktakeDate(date)) return NextResponse.json({ error: "date は YYYY-MM-DD で送ってください" }, { status: 400 });
  const db0 = await syncDb();
  let plan: StocktakeImportPlan;
  try {
    plan = planStocktakeImport(db0, buf, { fileName, date, userId: SYSTEM_USER, at: nowIso() });
  } catch (e) {
    return NextResponse.json({ error: `棚卸表を読めません: ${e instanceof Error ? e.message : String(e)}` }, { status: 400 });
  }
  const apply = url.searchParams.get("apply") === "1";
  if (!apply || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, changes: hasChanges(plan), summary: summary(plan), problems: plan.problems });
  if (!hasChanges(plan)) return NextResponse.json({ ok: true, applied: false, changes: false, summary: summary(plan), problems: [], note: "取り込み済みの内容と同じです (書いていません)" });
  let result: ReturnType<typeof applyStocktakeImport> | undefined;
  let problems: string[] = [];
  await mutate((db) => {
    const at = nowIso();
    const p = planStocktakeImport(db, buf, { fileName, date, userId: SYSTEM_USER, at });
    if (p.problems.length) {
      problems = p.problems;
      return;
    }
    if (!hasChanges(p)) return;
    result = applyStocktakeImport(db, p, SYSTEM_USER, at);
    addAudit(db, {
      userId: SYSTEM_USER,
      action: "import",
      entity: "stocktake",
      entityId: `stocktake:${p.date}`,
      entityLabel: `${p.date!.replaceAll("-", "/")} の棚卸 (以前の棚卸表)`,
      summary: `以前の棚卸表を取り込み: ${fileName} (品目 ${result.items} 件・新しく ${result.newItems} 件・棚卸 ${result.stocktakes} 店舗・合計 ${Math.round(p.total).toLocaleString("ja-JP")} 円)`,
      changes: p.stores.map((s) => ({ field: s.label, before: null, after: { lines: s.lines, amount: n0(s.amount), skip: s.skip } })),
    });
  });
  if (problems.length) return NextResponse.json({ ok: false, applied: false, summary: summary(plan), problems }, { status: 409 });
  return NextResponse.json({ ok: true, applied: Boolean(result), result: result ?? null, summary: summary(plan) });
}
