import "server-only";
import { NextResponse } from "next/server";
import type { Database, SurveyResponse } from "@/lib/db/types";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { deliveryOf } from "@/lib/kpi-core";
import { matchStaff } from "@/lib/survey-link";

/**
 * 開発担当用の手直し (/api/cron/data-fix?task=survey-written-staff。お客様のご確認 2026-12-14「■13」):
 * 写真から登録したアンケートはがきの ③ (職人の対応) の相手を、はがきの「工事担当」に書かれた人にそろえる。
 * 以前は受注の作業の担当を先に入れていた。書かれた名前がすべて社員に当たるはがきだけ・手入力と移行したはがきは変えない。
 * 確認だけ → apply=1 で書く。何度実行しても同じ
 */
export function planWrittenStaff(db: Pick<Database, "surveys" | "users">): { survey: SurveyResponse; before: string[]; after: string[] }[] {
  const out: { survey: SurveyResponse; before: string[]; after: string[] }[] = [];
  for (const s of db.surveys) {
    if (s.source !== "capture" || !s.craftsmanName?.trim()) continue;
    const names = s.craftsmanName.split(/[、,，・/／\n]+/).map((x) => x.trim()).filter(Boolean);
    if (names.some((n) => !matchStaff(db.users, n, s.storeId).length)) continue;
    const after = matchStaff(db.users, s.craftsmanName, s.storeId);
    const before = deliveryOf(s);
    if (!after.length || [...after].sort().join() === [...before].sort().join()) continue;
    out.push({ survey: s, before, after });
  }
  return out;
}

export async function surveyWrittenStaffFix(url: URL) {
  const db = await syncDb();
  const name = (id: string) => db.users.find((u) => u.id === id)?.name ?? id;
  const rows = planWrittenStaff(db).map((r) => ({ id: r.survey.id, postcardNo: r.survey.postcardNo, written: r.survey.craftsmanName, before: r.before.map(name), after: r.after.map(name), score: r.survey.craftsmanScore }));
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ apply: false, count: rows.length, rows });
  let n = 0;
  if (rows.length)
    await mutate((d) => {
      for (const r of planWrittenStaff(d)) {
        r.survey.deliveryUserIds = r.after;
        r.survey.craftsmanUserId = r.after[0];
        r.survey.updatedAt = nowIso();
        addAudit(d, { userId: SYSTEM_USER, action: "update", entity: "survey", entityId: r.survey.id, entityLabel: `はがき No.${r.survey.postcardNo ?? "-"}`, summary: `③ の評価の相手を、はがきの「工事担当」の記入にそろえた: ${r.before.map(name).join("・") || "(なし)"} → ${r.after.map(name).join("・")}`, storeId: r.survey.storeId, changes: [{ field: "deliveryUserIds", before: r.before, after: r.after }] });
        n++;
      }
    });
  return NextResponse.json({ apply: true, count: n, rows });
}
