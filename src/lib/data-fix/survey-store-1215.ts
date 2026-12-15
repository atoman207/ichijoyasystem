import "server-only";
import { NextResponse } from "next/server";
import type { Database, StoreId, SurveyResponse } from "@/lib/db/types";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { isSurveyStore, storeFromPostcard } from "@/lib/survey-link";

/**
 * 開発担当用の手直し (/api/cron/data-fix?task=survey-store。お客様のご連絡 2026-12-15「■3」):
 * 写真・手入力で登録したアンケートはがきのうち、店舗が本部 (合志店・中央店・西店・玉名店のどれでもない) で登録されたアンケートはがきを、案件の店舗 → はがき No. の決まり
 * (14,000 番台 = 合志店・13,000 番台と M = 西店・H = 中央店・T = 玉名店) の店舗にする。決まらないはがきは変えずに一覧に出す。
 * 確認だけ → apply=1 で書く。何度実行しても同じ
 */
export function planSurveyStores(db: Pick<Database, "surveys" | "stores" | "orders">): { survey: SurveyResponse; to?: StoreId; from: "order" | "number" | "none" }[] {
  const out: { survey: SurveyResponse; to?: StoreId; from: "order" | "number" | "none" }[] = [];
  for (const s of db.surveys) {
    // 移行したはがき (source = import・なし) は以前の KPI のシートのとおりの店舗のまま。写真・手入力で登録したはがきだけ
    if ((s.source !== "capture" && s.source !== "manual") || isSurveyStore(db, s.storeId)) continue;
    const order = s.orderId ? db.orders.find((o) => o.id === s.orderId) : undefined;
    if (order && isSurveyStore(db, order.storeId)) {
      out.push({ survey: s, to: order.storeId, from: "order" });
      continue;
    }
    const byNo = storeFromPostcard(s.postcardNo);
    out.push(byNo && isSurveyStore(db, byNo) ? { survey: s, to: byNo, from: "number" } : { survey: s, from: "none" });
  }
  return out;
}

export async function surveyStoreFix(url: URL) {
  const db = await syncDb();
  const storeName = (id?: string) => (id ? db.stores.find((x) => x.id === id)?.name ?? id : "");
  const rows = planSurveyStores(db).map((r) => ({ id: r.survey.id, postcardNo: r.survey.postcardNo, before: storeName(r.survey.storeId), after: storeName(r.to), from: r.from }));
  if (url.searchParams.get("apply") !== "1") return NextResponse.json({ apply: false, count: rows.filter((r) => r.after).length, rows });
  let n = 0;
  if (rows.some((r) => r.after))
    await mutate((d) => {
      for (const r of planSurveyStores(d)) {
        if (!r.to) continue;
        const before = r.survey.storeId;
        r.survey.storeId = r.to;
        r.survey.updatedAt = nowIso();
        addAudit(d, { userId: SYSTEM_USER, action: "update", entity: "survey", entityId: r.survey.id, entityLabel: `はがき No.${r.survey.postcardNo ?? "-"}`, summary: `はがきの店舗を直した (本部は使わない・${r.from === "order" ? "案件の店舗" : "はがき No. の決まり"}): ${storeName(before)} → ${storeName(r.to)}`, storeId: r.to, changes: [{ field: "storeId", before, after: r.to }] });
        n++;
      }
    });
  return NextResponse.json({ apply: true, count: n, rows });
}
