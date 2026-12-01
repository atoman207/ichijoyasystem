import type { Database } from "@/lib/db/types";
import { areaKnowledge, formalAddress, type AreaKnowledge, type FormalAddress } from "@/lib/postal/formal";
import { postalFromAddress } from "@/lib/postal/lookup";
import { placeTextOrEmpty } from "@/lib/maps/address";

/**
 * 保存・帳票の住所をそろえる (お客様のご要望 2026-12-01「■3」)
 * ------------------------------------------------------------
 * 熊本県内 = 市・郡から / 県外 = 県名から (src/lib/postal/formal.ts)。県名・市・郡を省いて町名から書いた住所は、
 * 郵便番号データ + 登録済みのお客様の住所 (同じ町名が 2 つの市・区にあるとき) で 1 つに決まるときだけ補う。決まらなければ書かれたまま
 */

type Db = Pick<Database, "customers">;

let cached: { at: number; n: number; k: AreaKnowledge } | undefined;
const TTL = 10 * 60_000;

/** 登録済みのお客様の住所から作る手がかり (10 分ごとに作り直す) */
export function knowledgeOf(db: Db): AreaKnowledge {
  const now = Date.now();
  if (!cached || now - cached.at > TTL || Math.abs(cached.n - db.customers.length) > 200) cached = { at: now, n: db.customers.length, k: areaKnowledge(db.customers) };
  return cached.k;
}

/** テスト用 */
export function resetAddressKnowledge(): void {
  cached = undefined;
}

export function formalOf(db: Db, address: string | undefined | null, ctx: { storeId?: string; postalCode?: string } = {}): FormalAddress {
  return formalAddress(address, { postalCode: ctx.postalCode, pick: (c, chome) => knowledgeOf(db).pick(ctx.storeId)(c, chome) });
}

/** 保存する住所 (市・郡から。県外は県名から)。決まらない住所は書かれたまま */
export function addressForSave(db: Db, address: string | undefined | null, ctx: { storeId?: string; postalCode?: string } = {}): string {
  const t = (address ?? "").trim();
  if (!t) return "";
  return formalOf(db, t, ctx).text;
}

/** 施工場所・予定の場所の入力 (印・記号だけなら空。住所なら正式な書き方) */
export function placeForSave(db: Db, text: string | undefined | null, ctx: { storeId?: string } = {}): string {
  const t = placeTextOrEmpty(text);
  return t ? addressForSave(db, t, ctx) : "";
}

/** 帳票に印字する住所 (登録が古い書き方のままでも、そろえて印字する) */
export function addressForDoc(db: Db, address: string | undefined | null, ctx: { storeId?: string; postalCode?: string } = {}): string | undefined {
  return addressForSave(db, address, ctx) || undefined;
}

/** 帳票に印字する郵便番号 (登録があればそれ。なければ住所から) */
export function postalForDoc(postalCode: string | undefined | null, address: string | undefined | null): string | undefined {
  const d = (postalCode ?? "").normalize("NFKC").replace(/\D/g, "");
  if (d.length === 7) return `${d.slice(0, 3)}-${d.slice(3)}`;
  const r = postalFromAddress(address);
  return r.ok ? r.hit.postalCode : undefined;
}
