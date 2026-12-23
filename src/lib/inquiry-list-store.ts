/**
 * 問い合わせ一覧の店舗の絞り込み (お客様のご要望 2026-12-22「■1」・2026-12-23 のスタッフのご報告)
 * 全社員が全店舗の問い合わせを確認・対応できる。店舗の一覧は初めは自店舗だけ。
 * store=all で全店舗、store=<店舗> でその店舗。本部・管理者は初めから全店舗。
 * 名前・電話での検索は全店舗から探す。
 */
import { canSeeAllStores } from "@/lib/auth/permissions";
import type { User } from "@/lib/db/types";

export function inquiryListCanAllStores(user: Pick<User, "active">): boolean {
  return Boolean(user.active);
}

export function inquiryListStoreView(
  user: Pick<User, "active" | "role" | "storeId">,
  storeParam: string | undefined,
  storeIds: readonly string[],
): { canAllStores: boolean; hqAll: boolean; viewAll: boolean; filterStore: string; selectValue: string } {
  const canAllStores = inquiryListCanAllStores(user);
  const hqAll = canSeeAllStores(user as User);
  const param = storeParam ?? "";
  const known = Boolean(param && param !== "all" && storeIds.includes(param));
  const viewAll = canAllStores && (param === "all" || (hqAll && !param));
  const filterStore = !canAllStores ? user.storeId : viewAll ? "" : known ? param : user.storeId;
  const selectValue = viewAll ? "all" : filterStore || user.storeId;
  return { canAllStores, hqAll, viewAll, filterStore, selectValue };
}

/** 検索のときは全店舗から探す (一覧の店舗の絞り込みは使わない) */
export function inquiryListSearchAll(user: Pick<User, "active">, q: string | undefined): boolean {
  return Boolean((q ?? "").trim()) && inquiryListCanAllStores(user);
}

/** 一覧のタブ・件数のリンクで、選んでいる店舗を落とさない */
export function inquiriesListHref(sp: Record<string, string | undefined>, extra: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams();
  for (const k of ["store", "q", "channel", "media", "from", "to", "lead"] as const) {
    const v = extra[k] !== undefined ? extra[k] : sp[k];
    if (v) q.set(k, v);
  }
  const flow = extra.flow !== undefined ? extra.flow : sp.flow;
  const status = extra.status !== undefined ? extra.status : sp.status;
  if (flow) q.set("flow", flow);
  if (status) q.set("status", status);
  const s = q.toString();
  return s ? `/inquiries?${s}` : "/inquiries";
}
