import type { Database, User } from "@/lib/db/types";
import type { InspectionScope } from "@/lib/inspections/view";

/** 点検電話の画面のタブで共通の材料 */
export interface Ctx {
  db: Database;
  user: User;
  sp: Record<string, string | undefined>;
  scope: InspectionScope;
  today: string;
  storeName: (id: string) => string;
  userName: (id: string) => string;
  /** 回・店舗を保った URL (tab などを足す) */
  href: (extra: Record<string, string | undefined>) => string;
}

export function makeHref(base: Record<string, string | undefined>) {
  return (extra: Record<string, string | undefined>) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...base, ...extra })) if (v) q.set(k, v);
    const s = q.toString();
    return s ? `/inspections?${s}` : "/inspections";
  };
}

export const ymd = (d?: string) => (d ? d.replaceAll("-", "/") : "");
