import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, newId, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { PURCHASE_ACCOUNTS } from "@/lib/constants";
import { planPayeeMaster, readPayeeMaster, senderFromInput } from "@/lib/payables/payee-master";
import { summarizePayeePlan, writePayeeMaster, writeTransferSender } from "@/lib/payables/payee-master-run";
import { transferSender } from "@/lib/payables/transfer";
import { senderProblems, type TransferSender } from "@/lib/payables/zengin";
import { applyPayablesSetup, planPayablesSetup, type PayablesSetupSpec } from "@/lib/payables/payables-setup";

/**
 * 開発担当用の手直し (/api/cron/data-fix。お客様の資料 2026-12-05)
 * - payee-master: 銀行の受取人マスタ (本文 = { text: pdftotext -layout の文字, map?: { カナ名称: 取引先コードか仕入先の ID | "-" }, sender?: 依頼人マスタの値, senderReplace? })
 * - payables-setup: 毎月定額の支払・口座振替の支払先・定期の支払 (本文 = PayablesSetupSpec)
 * どちらも確認だけ → apply=1 で書く。何度実行しても同じ
 */

export async function payeeMasterFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { text?: unknown; map?: unknown; sender?: Partial<TransferSender>; senderReplace?: boolean } | null;
  if (!body || (typeof body.text !== "string" && !body.sender)) return NextResponse.json({ error: "本文 (JSON) の text (受取人マスタの文字) か sender を送ってください" }, { status: 400 });
  const map = body.map && typeof body.map === "object" ? Object.fromEntries(Object.entries(body.map as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : {};
  const read = typeof body.text === "string" ? readPayeeMaster(body.text.slice(0, 2_000_000)) : { rows: [], problems: [] };
  const db0 = await syncDb();
  const plan = planPayeeMaster(db0.suppliers, read.rows, map);
  const summary = summarizePayeePlan(plan);
  const before = transferSender(db0.settings);
  const sender = body.sender ? senderFromInput(body.sender, before) : undefined;
  const senderInfo = sender ? { problems: senderProblems(sender), registered: Boolean(before), same: before ? JSON.stringify(before) === JSON.stringify(sender) : false } : undefined;
  const problems = [...(typeof body.text === "string" ? read.problems : []), ...summary.problems, ...(senderInfo?.problems ?? []).map((p) => `振込元: ${p}`)];
  if (url.searchParams.get("apply") !== "1" || problems.length) return NextResponse.json({ ok: !problems.length, applied: false, ...summary, problems, sender: senderInfo });
  const result = await mutate((db) => {
    const now = nowIso();
    const w = read.rows.length ? writePayeeMaster(db, read.rows, map, SYSTEM_USER, now, "お客様の資料 2026-12-05") : { changed: 0 };
    const s = body.sender ? writeTransferSender(db, body.sender, SYSTEM_USER, now, Boolean(body.senderReplace)) : undefined;
    return { suppliers: w.changed, sender: s };
  });
  return NextResponse.json({ ok: true, applied: true, ...summary, result, at: nowIso() });
}

export async function payablesSetupFix(url: URL, req: Request) {
  const spec = (await req.json().catch(() => null)) as PayablesSetupSpec | null;
  if (!spec || typeof spec !== "object" || (!Array.isArray(spec.fixed) && !Array.isArray(spec.suppliers) && !Array.isArray(spec.recurring) && !Array.isArray(spec.sources))) return NextResponse.json({ error: "本文 (JSON) の fixed・suppliers・recurring・sources のどれかを送ってください" }, { status: 400 });
  const plan = planPayablesSetup(await syncDb(), spec, PURCHASE_ACCOUNTS);
  if (url.searchParams.get("apply") !== "1" || plan.problems.length) return NextResponse.json({ ok: !plan.problems.length, applied: false, ...plan });
  const result = await mutate((db) => {
    const now = nowIso();
    const p = planPayablesSetup(db, spec, PURCHASE_ACCOUNTS);
    if (p.problems.length) return { error: p.problems };
    const w = applyPayablesSetup(db, spec, p, () => newId("sup"), SYSTEM_USER, now);
    for (const s of w.created) addAudit(db, { userId: SYSTEM_USER, action: "create", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `仕入先を登録 (${s.name} / 口座振替などの支払先。お客様の資料 2026-12-05)`, storeId: "hq" });
    for (const s of w.fixed) addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "supplier", entityId: s.id, entityLabel: s.name, summary: `毎月定額の支払 (請求書なし) を設定 (${(s.payProfile?.fixedLines ?? []).map((l) => `${l.label} ¥${l.amount.toLocaleString("ja-JP")} ${l.account}`).join("・")}。お客様のご説明 2026-12-05)`, storeId: "hq", changes: [{ field: "payProfile.fixedLines", before: "", after: (s.payProfile?.fixedLines ?? []).map((l) => `${l.label} ${l.amount} ${l.account}`).join(" / ") }] });
    if (w.recurring.length) addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "accounting", entityId: "recurring_payments", entityLabel: "定期の支払", summary: `口座振替の定期の支払を ${w.recurring.length} 件登録 (${w.recurring.map((r) => r.name).join("・")}。お客様の資料 2026-12-05)`, storeId: "hq" });
    for (const x of w.sources) addAudit(db, { userId: SYSTEM_USER, action: "update", entity: "supplier", entityId: x.supplier.id, entityLabel: x.supplier.name, summary: `請求書の受け取り方を設定 (${x.fills.join("・")}。お客様のご連絡 2026-12-05)`, storeId: "hq", changes: [{ field: "payProfile.via", before: "", after: x.supplier.payProfile?.via ?? "" }, ...(x.fills.includes("取得するページ") ? [{ field: "payProfile.billUrl", before: "", after: x.supplier.payProfile?.billUrl ?? "" }] : []), ...(x.fills.includes("送ってくるアドレス") ? [{ field: "payProfile.billSenders", before: "", after: (x.supplier.payProfile?.billSenders ?? []).join("・") }] : [])] });
    return { created: w.created.length, fixed: w.fixed.length, recurring: w.recurring.length, sources: w.sources.length };
  });
  return NextResponse.json({ ok: !("error" in result), applied: !("error" in result), ...plan, result, at: nowIso() });
}
