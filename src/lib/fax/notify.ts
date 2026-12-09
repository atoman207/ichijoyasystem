import "server-only";
import { mutate, nowIso } from "@/lib/db/store";
import { pushLater } from "@/lib/notify/push";
import { faxPushPlan, type FaxPushPlan } from "./attention";

/**
 * 受信 FAX のプッシュ通知 (発注書への回答・見積書。お客様のご要望 2026-12-08「■8」)。
 * AI の判定のあと・店舗に振り分けたあと・発注書にひも付けたあと・取り込んだあとに呼ぶ。
 * 送った宛先は FAX の処理の記録 (kind = notify・storeId) に残し、同じ店舗には二度送らない (attention.ts の faxPushPlan)。
 * 送るのは応答のあと (pushLater)。本人がプッシュ通知をオフにしていれば送らない (push.ts)
 */
export async function notifyFax(faxId: string): Promise<FaxPushPlan | null> {
  const plan = await mutate((db) => {
    const f = db.faxMessages.find((x) => x.id === faxId);
    if (!f) return null;
    const p = faxPushPlan(db, f);
    if (!p) return null;
    f.events.push({ at: nowIso(), kind: "notify", storeId: p.scope, note: `${p.kind === "po_reply" ? "発注書への回答" : "見積書"}のため、${p.body.startsWith("発注した社員あて") ? `発注した社員 (${p.userIds.map((id) => db.users.find((u) => u.id === id)?.name ?? id).join("・")})` : p.scope === "sort" ? "本部・管理者" : `${db.stores.find((s) => s.id === p.scope)?.name ?? p.scope}の社員`} ${p.userIds.length} 人にプッシュ通知を送りました` });
    f.updatedAt = nowIso();
    return p;
  });
  if (plan) pushLater([{ userIds: plan.userIds, payload: { title: plan.title, body: plan.body, url: plan.url, tag: `fax-${faxId}`, priority: true } }]);
  return plan;
}
