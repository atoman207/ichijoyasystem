import { createHash } from "node:crypto";
import { nameKey } from "./model";

/** 品目の ID (店舗・分類・名前から決める。以前の棚卸表を何度取り込んでも同じ品目になる) */
export const stocktakeItemId = (storeId: string, category: string, name: string) => `sti_${createHash("sha1").update(`${storeId}|${category}|${nameKey(name)}`).digest("hex").slice(0, 12)}`;
