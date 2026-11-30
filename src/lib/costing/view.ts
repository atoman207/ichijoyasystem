import type { Database } from "@/lib/db/types";
import { QUOTE_STATUS } from "@/lib/constants";
import type { CostingState } from "./calc";
import type { CostingQuoted, CostingSheet } from "./store";

/** 画面に渡す原価・粗利の計算 (版は中身を渡さず、戻すときにサーバーで読む) */
export interface CostingSheetView {
  id: string;
  title: string;
  storeId: string;
  customerId: string;
  customerName: string;
  caseId?: string;
  quoteId?: string;
  quoteNumber?: string;
  quoteStatus?: string;
  quoteEditable: boolean;
  state: CostingState;
  versions: { index: number; at: string; byName: string; note: string; totalIncl: number; margin?: number }[];
  quoted: (CostingQuoted & { quoteNumber?: string; byName: string })[];
  updatedAt: string;
  updatedByName: string;
  /** 読み取りを確かめた人の名前 (社員 ID → 名前) */
  confirmers: Record<string, string>;
}

export function sheetView(db: Database, s: CostingSheet): CostingSheetView {
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const q = s.quoteId ? db.quotes.find((x) => x.id === s.quoteId) : undefined;
  return {
    id: s.id,
    title: s.title,
    storeId: s.storeId,
    customerId: s.customerId,
    customerName: db.customers.find((c) => c.id === s.customerId)?.name ?? "(お客様)",
    caseId: s.caseId,
    quoteId: q?.id,
    quoteNumber: q ? `${q.number}${q.version > 1 ? ` 第${q.version}版` : ""}` : undefined,
    quoteStatus: q ? QUOTE_STATUS[q.status]?.label : undefined,
    quoteEditable: Boolean(q && !q.deleted && ["draft", "approved", "sent", "accepted"].includes(q.status) && !q.pendingChange),
    state: s.state,
    versions: s.versions.map((v, index) => ({ index, at: v.at, byName: users.get(v.by) ?? "", note: v.note, totalIncl: v.totalIncl, margin: v.margin })),
    quoted: (s.quoted ?? []).map((x) => ({ ...x, quoteNumber: db.quotes.find((qq) => qq.id === x.quoteId)?.number, byName: users.get(x.by) ?? "" })),
    updatedAt: s.updatedAt,
    updatedByName: users.get(s.updatedBy) ?? "",
    confirmers: Object.fromEntries(s.state.sources.filter((x) => x.confirmedBy).map((x) => [x.confirmedBy!, users.get(x.confirmedBy!) ?? ""])),
  };
}
