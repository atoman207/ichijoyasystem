"use server";

import { getDb } from "@/lib/db/store";
import { addressForSave } from "@/lib/address-save";
import { postalFromAddress } from "@/lib/postal/lookup";
import { requireActionUser } from "./guards";

export interface PostalLookup {
  /** 郵便番号 (決まらなければなし) */
  postalCode?: string;
  place?: string;
  /** 登録するときの住所 (市・郡から。県外は県名から)。入力と違うときだけ */
  formal?: string;
}

/** 入力中の住所の郵便番号と、登録するときの書き方 (顧客の登録・変更の画面。src/lib/postal/lookup.ts・src/lib/address-save.ts)。何も決まらなければ null */
export async function lookupPostal(address: string): Promise<PostalLookup | null> {
  const user = await requireActionUser();
  const raw = String(address ?? "").slice(0, 200).trim();
  const formal = addressForSave(getDb(), raw, { storeId: user.storeId });
  const r = postalFromAddress(formal);
  const out: PostalLookup = { ...(r.ok ? { postalCode: r.hit.postalCode, place: `${r.hit.pref}${r.hit.city}${r.hit.town}` } : {}), ...(formal && formal !== raw ? { formal } : {}) };
  return out.postalCode || out.formal ? out : null;
}
