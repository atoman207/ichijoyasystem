import type { Database, InspectionCall, StoreId, User } from "@/lib/db/types";
import { canCallInspectionStore, canRecordInspectionCall, canSeeAllStores } from "@/lib/auth/permissions";
import { compareCalls, defaultCampaign, matchesFilter, phoneDigitsOf, readCampaigns, type CallFilter, type InspectionCampaign } from "./model";

/**
 * 点検電話の画面・印刷・Excel で共通の絞り込み (回・店舗・状態・検索)
 * ------------------------------------------------------------
 * 見られる行 = 記録できる行 (その店舗の社員・本部・管理者と、担当に割り振られた社員。permissions.ts の canRecordInspectionCall)
 */

export interface InspectionScope {
  campaigns: InspectionCampaign[];
  campaign?: InspectionCampaign;
  /** 選べる店舗 (回の店舗のうち見られる店舗) */
  storeIds: StoreId[];
  /** 選んだ店舗 (all = 見られるすべての店舗) */
  store: StoreId | "all";
  /** 回 × 店舗の行 (状態・検索の絞り込みの前。見られる行だけ) */
  calls: InspectionCall[];
}

export interface ScopeQuery {
  campaign?: string;
  store?: string;
}

export function inspectionScope(db: Pick<Database, "settings" | "stores" | "inspectionCalls">, user: User, q: ScopeQuery, today: string): InspectionScope {
  const campaigns = readCampaigns(db);
  const campaign = campaigns.find((c) => c.id === q.campaign) ?? defaultCampaign(campaigns, today, canSeeAllStores(user) ? undefined : user.storeId);
  const inCampaign = campaign ? (db.inspectionCalls ?? []).filter((c) => c.campaignId === campaign.id && canRecordInspectionCall(user, c)) : [];
  const campaignStores = campaign?.storeIds.length ? campaign.storeIds : db.stores.filter((s) => s.kind === "store").map((s) => s.id);
  const order = db.stores.map((s) => s.id);
  const storeIds = [...new Set([...campaignStores.filter((s) => canCallInspectionStore(user, s)), ...inCampaign.map((c) => c.storeId)])].sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const store: StoreId | "all" =
    q.store && (q.store === "all" ? storeIds.length > 1 : storeIds.includes(q.store)) ? q.store : !canSeeAllStores(user) && storeIds.includes(user.storeId) ? user.storeId : storeIds.length === 1 ? storeIds[0] : "all";
  const calls = store === "all" ? inCampaign : inCampaign.filter((c) => c.storeId === store);
  return { campaigns, campaign, storeIds, store, calls };
}

/** 状態・担当・検索の絞り込み (並びは compareCalls) */
export function filterCalls(calls: InspectionCall[], f: { filter: CallFilter; mine?: string; q?: string }): InspectionCall[] {
  const q = (f.q ?? "").normalize("NFKC").trim().toLowerCase();
  const digits = phoneDigitsOf(q);
  return calls
    .filter((c) => matchesFilter(c, f.filter))
    .filter((c) => !f.mine || c.assigneeId === f.mine)
    .filter((c) => {
      if (!q) return true;
      if (digits.length >= 3 && /^[0-9\-\s()]+$/.test(q) && c.phones.some((p) => phoneDigitsOf(p.number).includes(digits))) return true;
      const hay = `${c.name} ${c.kana ?? ""} ${c.address ?? ""}`.normalize("NFKC").toLowerCase();
      return q.split(/\s+/).every((w) => hay.includes(w));
    })
    .sort(compareCalls);
}

export const isCallFilter = (v: string | undefined): v is CallFilter => v === "todo" || v === "retry" || v === "done" || v === "booked" || v === "excluded" || v === "all";
