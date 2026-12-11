import type { Customer, Database, InspectionCall, InspectionPhone, Order, StoreId } from "@/lib/db/types";
import { notesPhones, otherPhonesOf } from "@/lib/customer-contacts";
import { isPlaceholderCustomer } from "@/lib/placeholder-match";
import { isMobileNumber, phoneDigitsOf, uniquePhones, type InspectionCampaign } from "./model";

/**
 * 点検電話の対象の一覧を作る (過去の点検リストと同じ項目: 得意先名・住所・郵便番号・最新売上日・初回売上日・電話・携帯)
 * ------------------------------------------------------------
 * 対象 = 個人のお客様で、お客様の最新の売上日 (システムの受注 + 移行した受注の売上日) が回の施工時期の中・電話番号あり・取引停止を除く。
 * 同じお客様は 1 回に 1 行。店舗 = 最新の売上の受注の店舗 (その店舗が電話をかける)。
 * 最新の売上が施工時期より後のお客様は、その新しい施工の時期の回で電話する (過去の点検リストの「最終施工日」と同じ考え方)
 */

type Db = Pick<Database, "customers" | "orders" | "inspectionCalls" | "stores">;

/** 売上になった受注 (削除・取消を除き、売上日のあるもの) */
export const isSoldOrder = (o: Pick<Order, "deleted" | "status" | "salesDate">) => !o.deleted && o.status !== "cancelled" && Boolean(o.salesDate);

/** お客様の電話番号 (主の番号・ほかの電話番号・備考の番号。携帯は「携帯」) */
export function customerPhones(c: Pick<Customer, "phone" | "contacts" | "notes">): InspectionPhone[] {
  const list: InspectionPhone[] = [];
  if (c.phone) list.push({ label: isMobileNumber(c.phone) ? "携帯" : "自宅", number: c.phone });
  for (const x of otherPhonesOf(c)) if (x.phone) list.push({ label: x.relation || (isMobileNumber(x.phone) ? "携帯" : "電話"), number: x.phone });
  for (const p of notesPhones(c.notes)) list.push({ label: isMobileNumber(p) ? "携帯" : "電話", number: p });
  return uniquePhones(list);
}

/** 電話の行の今の電話番号 (お客様がいればお客様の今の登録、なければ一覧を作ったときの写し) */
export function phonesOfCall(db: Pick<Database, "customers">, call: Pick<InspectionCall, "customerId" | "phones">): InspectionPhone[] {
  const c = call.customerId ? db.customers.find((x) => x.id === call.customerId) : undefined;
  if (!c) return uniquePhones(call.phones ?? []);
  const live = customerPhones(c);
  // お客様の登録から消した番号でも、一覧の写しにある番号はあとに残す (取込の行の携帯など)
  return uniquePhones([...live, ...(call.phones ?? [])]);
}

export interface TargetCandidate {
  customerId: string;
  storeId: StoreId;
  name: string;
  kana?: string;
  address?: string;
  postalCode?: string;
  phones: InspectionPhone[];
  lastSaleDate: string;
  firstSaleDate: string;
  lastOrderId: string;
  lastOrderTitle: string;
  /** ほかの回に入っているお客様 (回の名前) */
  otherCampaigns: string[];
}

export interface TargetPlan {
  candidates: TargetCandidate[];
  /** 対象にしなかったお客様の数 (理由ごと) */
  skipped: { corporate: number; noPhone: number; tradeStopped: number; placeholder: number; newerSale: number; otherStore: number; already: number; otherCampaign: number };
  byStore: Record<string, number>;
}

/** 対象の一覧の案 (何も書かない)。excludeOtherCampaigns = ほかの回に入っているお客様を除く */
export function planTargets(db: Db, campaign: InspectionCampaign, opts: { excludeOtherCampaigns?: boolean; campaignNames?: Map<string, string> } = {}): TargetPlan {
  const skipped = { corporate: 0, noPhone: 0, tradeStopped: 0, placeholder: 0, newerSale: 0, otherStore: 0, already: 0, otherCampaign: 0 };
  const byCustomer = new Map<string, Order[]>();
  for (const o of db.orders) {
    if (!isSoldOrder(o)) continue;
    const list = byCustomer.get(o.customerId);
    if (list) list.push(o);
    else byCustomer.set(o.customerId, [o]);
  }
  const already = new Set<string>();
  const inOther = new Map<string, string[]>();
  for (const c of db.inspectionCalls ?? []) {
    if (!c.customerId) continue;
    if (c.campaignId === campaign.id) already.add(c.customerId);
    else {
      const name = opts.campaignNames?.get(c.campaignId) ?? c.campaignId;
      const list = inOther.get(c.customerId) ?? [];
      if (!list.includes(name)) list.push(name);
      inOther.set(c.customerId, list);
    }
  }
  const stores = campaign.storeIds.length ? new Set(campaign.storeIds) : new Set(db.stores.filter((s) => s.kind === "store").map((s) => s.id));
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const candidates: TargetCandidate[] = [];
  for (const [customerId, orders] of byCustomer) {
    orders.sort((a, b) => a.salesDate!.localeCompare(b.salesDate!) || a.number.localeCompare(b.number));
    const last = orders[orders.length - 1];
    const first = orders[0];
    // 施工時期の外: 範囲より後に施工したお客様は数えるが (次の回で)、範囲より前だけのお客様は対象の外 (数えない)
    if (last.salesDate! < campaign.salesFrom) continue;
    const inRange = orders.some((o) => o.salesDate! >= campaign.salesFrom && o.salesDate! <= campaign.salesTo);
    if (!inRange) continue;
    if (last.salesDate! > campaign.salesTo) {
      skipped.newerSale++;
      continue;
    }
    const c = customers.get(customerId);
    if (!c) continue;
    if (c.type === "corporate") {
      skipped.corporate++;
      continue;
    }
    if (isPlaceholderCustomer(c)) {
      skipped.placeholder++;
      continue;
    }
    if (c.tradeStopped) {
      skipped.tradeStopped++;
      continue;
    }
    if (!stores.has(last.storeId)) {
      skipped.otherStore++;
      continue;
    }
    const phones = customerPhones(c);
    if (!phones.length) {
      skipped.noPhone++;
      continue;
    }
    if (already.has(customerId)) {
      skipped.already++;
      continue;
    }
    const other = inOther.get(customerId) ?? [];
    if (other.length && opts.excludeOtherCampaigns) {
      skipped.otherCampaign++;
      continue;
    }
    candidates.push({
      customerId,
      storeId: last.storeId,
      name: c.name,
      kana: c.kana || undefined,
      address: c.address || undefined,
      postalCode: c.postalCode || undefined,
      phones,
      lastSaleDate: last.salesDate!,
      firstSaleDate: first.salesDate!,
      lastOrderId: last.id,
      lastOrderTitle: last.title,
      otherCampaigns: other,
    });
  }
  candidates.sort((a, b) => a.storeId.localeCompare(b.storeId) || a.lastSaleDate.localeCompare(b.lastSaleDate) || a.name.localeCompare(b.name, "ja"));
  const byStore: Record<string, number> = {};
  for (const c of candidates) byStore[c.storeId] = (byStore[c.storeId] ?? 0) + 1;
  return { candidates, skipped, byStore };
}

/** 案の行を電話の行にする */
export function callFromCandidate(c: TargetCandidate, campaignId: string, id: string, userId: string, at: string): InspectionCall {
  return {
    id,
    key: `${campaignId}:${c.customerId}`,
    campaignId,
    customerId: c.customerId,
    storeId: c.storeId,
    name: c.name,
    kana: c.kana,
    address: c.address,
    postalCode: c.postalCode,
    phones: c.phones,
    lastSaleDate: c.lastSaleDate,
    firstSaleDate: c.firstSaleDate,
    lastOrderId: c.lastOrderId,
    status: "todo",
    attempts: [],
    source: "system",
    createdBy: userId,
    createdAt: at,
    updatedBy: userId,
    updatedAt: at,
  };
}

/** 電話番号のどれかが同じ (数字だけで比べる) */
export function samePhone(a: InspectionPhone[], b: InspectionPhone[]): boolean {
  const set = new Set(a.map((p) => phoneDigitsOf(p.number)).filter((d) => d.length >= 9));
  return b.some((p) => set.has(phoneDigitsOf(p.number)));
}
