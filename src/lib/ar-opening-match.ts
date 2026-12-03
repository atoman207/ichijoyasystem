import type { Customer, Database } from "@/lib/db/types";

/** コンパスの得意先 → このシステムのお客様 (得意先コードの ID → 名前が 1 人に決まるとき)。決まらなければ UNMATCHED */
export const UNMATCHED = "unmatched" as const;

const norm = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "").replace(/(様|御中)$/, "");

export function customerOfCompass(db: Pick<Database, "customers">, r: { code: string; name: string }): Customer | typeof UNMATCHED {
  if (r.code) {
    const byId = db.customers.find((c) => c.id === `c_s${r.code}`);
    if (byId) return byId;
  }
  const n = norm(r.name);
  if (n.length < 3) return UNMATCHED;
  const hits = db.customers.filter((c) => norm(c.name) === n);
  return hits.length === 1 ? hits[0] : UNMATCHED;
}
