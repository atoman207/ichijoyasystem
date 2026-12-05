import { addAudit, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import type { Database } from "@/lib/db/types";
import { decodeCsv, parseCsv } from "@/lib/csv";
import { yen } from "@/lib/format";
import { AR_OPENING_ID, arOpeningForSave, arOpeningOf, parseCompassAr, type ArOpening } from "@/lib/ar-opening";
import { planArOpening, rowsFromPlan, type ArOpeningPlan } from "@/lib/ar-opening-plan";

/**
 * コンパスの売掛一覧の取込 (画面の「取り込む」と開発担当の data-fix の ar-opening で共通)
 * 計画 (ar-opening-plan.ts) を作り、apply のときだけ settings の ar_opening に書く。止める理由 (problems) があれば書かない
 */

export interface ArOpeningImportResult {
  plan?: ArOpeningPlan;
  error?: string;
  applied: boolean;
  /** 書いた行の数 (売掛金の行 + 未収入金の行) */
  rowCount?: number;
}

const isMonth = (v: string | undefined): v is string => Boolean(v && /^\d{4}-(0[1-9]|1[0-2])$/.test(v));

export function readCompassCsv(bytes: Uint8Array): ReturnType<typeof parseCompassAr> {
  const { text } = decodeCsv(bytes);
  return parseCompassAr(parseCsv(text));
}

function saveOpening(db: Database, value: ArOpening, userId: string) {
  const now = nowIso();
  const row = db.settings.find((s) => s.id === AR_OPENING_ID);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: AR_OPENING_ID, value: value as unknown as Record<string, unknown>, updatedBy: userId, updatedAt: now });
}

export async function importCompassAr(bytes: Uint8Array, opts: { month?: string; userId: string; apply: boolean }): Promise<ArOpeningImportResult> {
  const parsed = readCompassCsv(bytes);
  if (parsed.error) return { error: parsed.error, applied: false };
  const month = isMonth(opts.month) ? opts.month : parsed.month;
  if (!month) return { error: "残高の時点の月が読み取れません。月を選んでください。", applied: false };
  if (!parsed.rows.length) return { error: "残高のある得意先がありません。", applied: false };
  const db0 = await syncDb();
  const preview = planArOpening(db0, parsed, month, arOpeningOf(db0.settings));
  if (!opts.apply || preview.problems.length) return { plan: preview, applied: false };
  let plan = preview;
  let rowCount = 0;
  await mutate((db) => {
    const prev = arOpeningOf(db.settings);
    plan = planArOpening(db, parsed, month, prev);
    if (plan.problems.length) return;
    const rows = rowsFromPlan(plan, prev, () => newId("aro"));
    rowCount = rows.length;
    const before = prev ? prev.rows.reduce((a, r) => a + r.amount, 0) : 0;
    const after = rows.reduce((a, r) => a + r.amount, 0);
    saveOpening(db, arOpeningForSave({ month, rows, by: opts.userId, at: nowIso() }), opts.userId);
    addAudit(db, {
      userId: opts.userId,
      action: "import",
      entity: "accounting",
      entityId: AR_OPENING_ID,
      entityLabel: "以前の売掛残高",
      summary: `コンパスの売掛一覧から ${month} 末の売掛残高を引き継ぎ (得意先 ${plan.rows.length} 件 · 当残 ${yen(plan.totals.compass)} · 新システムで管理する分 ${yen(plan.totals.systemShare)} を除き 売掛金 ${yen(plan.totals.receivable)} · 未収入金 ${yen(plan.totals.waiting)} · お客様とつながった ${plan.linked} 件 · 確かめること ${plan.checkCount} 件)`,
      changes: [
        { field: "openingMonth", before: prev?.month ?? "", after: month },
        { field: "openingTotal", before, after },
      ],
    });
  });
  if (plan.problems.length) return { plan, applied: false };
  return { plan, applied: true, rowCount };
}
