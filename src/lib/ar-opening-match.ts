import type { Customer, Database } from "@/lib/db/types";
import { nameKey } from "@/lib/name-key";

/** コンパスの得意先 → このシステムのお客様 (得意先コードの ID → 統合先 → 旧コードのタグ → 名前が 1 人に決まるとき)。決まらなければ UNMATCHED */
export const UNMATCHED = "unmatched" as const;

/** 名前の照合 (字体のゆれ「龍・竜」「髙・高」・空白・敬称をそろえる) */
const norm = (s: string) => nameKey(s);

/** 統合で消したお客様 → 統合先 (変更履歴の mergeInto)。sales-cutover.ts の slipCustomerResolver と同じ決め方 */
function mergedInto(db: Partial<Pick<Database, "auditLogs">>): Map<string, string> {
  const merged = new Map<string, string>();
  for (const l of db.auditLogs ?? []) {
    if (l.entity !== "customer" || l.action !== "delete") continue;
    const to = l.changes?.find((c) => c.field === "mergeInto")?.after;
    if (typeof to === "string" && to) merged.set(l.entityId, to);
  }
  return merged;
}

/** どうやってお客様を決めたか: code = 得意先コードの顧客 / merged = 統合先 / oldCode = 旧コードのタグ / name = 名前が 1 人に決まった */
export type CompassMatchBy = "code" | "merged" | "oldCode" | "name";

/** 何度も引くときの索引 (得意先コード → 統合先 → 旧コードのタグ → 名前)。決め方も返す */
export function compassCustomerResolver(db: Pick<Database, "customers"> & Partial<Pick<Database, "auditLogs">>): (r: { code: string; name: string }) => { customer: Customer; by: CompassMatchBy } | typeof UNMATCHED {
  const byId = new Map(db.customers.map((c) => [c.id, c]));
  const merged = mergedInto(db);
  const byOld = new Map<string, Customer | null>();
  for (const c of db.customers)
    for (const t of c.tags ?? []) {
      if (!t.startsWith("旧コード:T-")) continue;
      const k = t.slice(7);
      byOld.set(k, byOld.has(k) && byOld.get(k)?.id !== c.id ? null : c);
    }
  const byName = new Map<string, Customer | null>();
  for (const c of db.customers) {
    const n = norm(c.name);
    byName.set(n, byName.has(n) ? null : c);
  }
  return (r) => {
    if (r.code) {
      let id = `c_s${r.code}`;
      const hit = byId.get(id);
      if (hit) return { customer: hit, by: "code" };
      for (let i = 0; i < 10 && merged.has(id); i++) {
        id = merged.get(id)!;
        const m = byId.get(id);
        if (m) return { customer: m, by: "merged" };
      }
      const old = byOld.get(r.code);
      if (old) return { customer: old, by: "oldCode" };
    }
    const n = norm(r.name);
    if (n.length < 3) return UNMATCHED;
    const c = byName.get(n);
    return c ? { customer: c, by: "name" } : UNMATCHED;
  };
}

export function compassCustomerIndex(db: Pick<Database, "customers"> & Partial<Pick<Database, "auditLogs">>): (r: { code: string; name: string }) => Customer | typeof UNMATCHED {
  const resolve = compassCustomerResolver(db);
  return (r) => {
    const x = resolve(r);
    return x === UNMATCHED ? UNMATCHED : x.customer;
  };
}

export function customerOfCompass(db: Pick<Database, "customers"> & Partial<Pick<Database, "auditLogs">>, r: { code: string; name: string }): Customer | typeof UNMATCHED {
  return compassCustomerIndex(db)(r);
}
