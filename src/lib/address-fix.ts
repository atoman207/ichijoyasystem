import type { Customer, Database } from "@/lib/db/types";
import data from "@/lib/postal/kyushu.json";
import { HOME_PREF, isBareName } from "@/lib/postal/formal";
import { postalFromAddress } from "@/lib/postal/lookup";
import { formalOf } from "@/lib/address-save";
import { normalizeAddress } from "@/lib/maps/address";
import { findLocation, mapIndex } from "@/lib/maps/resolve";

/**
 * 登録済みのお客様の住所をそろえる (お客様のご要望 2026-12-01「■3 既に登録されている顧客情報についても、市・郡が抜けている住所は修正」)
 * ------------------------------------------------------------
 * - 住所: 市・郡から (県外は県名から)。1 つに決まるときだけ。決まらない住所・会社名などの文字は変えない (一覧で返す)
 * - 郵便番号: 住所を直したお客様で空なら入れる。直した住所と別の市町村の郵便番号 (以前の自動設定が、町名だけの住所
 *   「植木」「清水」などに遠くの同じ町名の番号を入れていたもの) は入れ直す (決まらなければ空)
 * - 住宅地図・場所の結び付けが外れるお客様は、結び付けを直せるように一覧に印を付ける (変更は data-fix の address-formal が行う)
 */

const PREFS = (data as { prefs: Record<string, Record<string, Record<string, string | string[]>>> }).prefs;

let zipCity: Map<string, Set<string>> | undefined;
/** 郵便番号 → 市区町村 (県 + 市区町村) */
function citiesOfZip(zip: string): Set<string> | undefined {
  if (!zipCity) {
    zipCity = new Map();
    for (const [pref, cities] of Object.entries(PREFS)) {
      for (const [city, towns] of Object.entries(cities)) {
        for (const z of Object.values(towns)) for (const one of Array.isArray(z) ? z : [z]) zipCity.set(one, (zipCity.get(one) ?? new Set()).add(`${pref}${city}`));
      }
    }
  }
  return zipCity.get(zip);
}

/** 正式な住所の市区町村 (県 + 市区町村。一覧にないときは undefined) */
function cityOfFormal(text: string): string | undefined {
  const t = text.normalize("NFKC").replace(/\s/g, "");
  for (const c of Object.keys(PREFS[HOME_PREF])) if (t.startsWith(c)) return `${HOME_PREF}${c}`;
  for (const [pref, cities] of Object.entries(PREFS)) if (pref !== HOME_PREF && t.startsWith(pref)) for (const c of Object.keys(cities)) if (t.startsWith(`${pref}${c}`)) return `${pref}${c}`;
  return undefined;
}

const digits = (z: string | undefined) => (z ?? "").normalize("NFKC").replace(/\D/g, "");
const fmt = (z: string) => (z.length === 7 ? `${z.slice(0, 3)}-${z.slice(3)}` : "");

export interface AddressFix {
  id: string;
  code: string;
  before: string;
  after: string;
  zipBefore: string;
  zipAfter: string;
  /** 番地まである住所 (施工場所・予定の場所にも反映する) */
  house: boolean;
  /** 登録済みの場所 (住宅地図) が住所のキーで結び付いていて、書き方が変わると外れる → 結び付けを残す */
  locationId?: string;
}

export interface AddressFixPlan {
  fixes: AddressFix[];
  /** 住所はそのままで、郵便番号だけ直す (決まらない町名に入っていた遠くの番号) */
  zipOnly: AddressFix[];
  unresolved: { code: string; address: string; reason: string; candidates: string[] }[];
  /** 住所の変更の承認待ちがあるため変えない */
  pending: string[];
  total: number;
}

export function planAddressFix(db: Database): AddressFixPlan {
  const out: AddressFixPlan = { fixes: [], zipOnly: [], unresolved: [], pending: [], total: db.customers.length };
  const waiting = new Set(db.approvals.filter((a) => a.type === "customer_change" && a.status === "pending").map((a) => a.targetId));
  const idx = mapIndex(db);
  for (const c of db.customers) {
    const before = c.address ?? "";
    if (!before.trim()) continue;
    const f = formalOf(db, before, { storeId: c.storeId, postalCode: c.postalCode });
    const cur = digits(c.postalCode);
    if (f.status === "unresolved") {
      out.unresolved.push({ code: c.code, address: before, reason: f.reason ?? "", candidates: (f.candidates ?? []).map((x) => `${x.city}${x.town}`) });
      // 決まらない町名 (熊本市の清水・合志市か南区合志か) に、以前の自動設定で遠くの同じ町名の番号が入っているもの
      if (cur && /^(清水|合志)$/.test(before.trim())) out.zipOnly.push({ id: c.id, code: c.code, before, after: before, zipBefore: c.postalCode ?? "", zipAfter: "", house: false });
      continue;
    }
    if (!f.changed) continue;
    if (waiting.has(c.id)) {
      out.pending.push(c.code);
      continue;
    }
    const want = postalFromAddress(f.text);
    let zipAfter = c.postalCode ?? "";
    if (cur.length !== 7) zipAfter = want.ok ? want.hit.postalCode : f.postalCode ? fmt(f.postalCode) : zipAfter;
    else {
      const cities = citiesOfZip(cur);
      const city = cityOfFormal(f.text);
      // 郵便番号の市町村が、正式な住所の市町村と違う → 入れ直す (決まらなければ空)
      if (cities?.size && city && !cities.has(city)) zipAfter = want.ok ? want.hit.postalCode : "";
      // 市・町だけの住所 (「熊本市北区植木町」) に、町の中の 1 つの町名の番号が入っている → 空にする
      else if (isBareName(before) && want.ok === false) zipAfter = "";
    }
    const norm = normalizeAddress(before);
    const house = norm.precision === "house" || /\d/.test(before.normalize("NFKC"));
    const loc = findLocation(idx, "customer", c.id, before, norm);
    const after = loc ? findLocation(idx, "customer", c.id, f.text, normalizeAddress(f.text)) : undefined;
    out.fixes.push({ id: c.id, code: c.code, before, after: f.text, zipBefore: c.postalCode ?? "", zipAfter, house, ...(loc && after?.id !== loc.id ? { locationId: loc.id } : {}) });
  }
  return out;
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
export function addressFixCsv(plan: AddressFixPlan): string {
  const rows = [["区分", "顧客コード", "今の住所", "直した住所", "今の郵便番号", "直した郵便番号", "備考"]];
  for (const f of plan.fixes) rows.push(["住所を直す", f.code, f.before, f.after, f.zipBefore, f.zipAfter, f.locationId ? "住宅地図の結び付けを残す" : ""]);
  for (const f of plan.zipOnly) rows.push(["郵便番号を空にする", f.code, f.before, f.after, f.zipBefore, f.zipAfter, ""]);
  for (const u of plan.unresolved) rows.push(["そのまま", u.code, u.address, "", "", "", u.candidates.length ? `候補: ${u.candidates.join(" / ")}` : "住所として読めない・市町村が決まらない"]);
  return "﻿" + rows.map((r) => r.map(q).join(",")).join("\r\n") + "\r\n";
}

/** 1 人分を書く (mutate の中)。変わっていたら何もしない */
export function applyAddressFixTo(c: Customer, f: AddressFix): boolean {
  if ((c.address ?? "") !== f.before || (c.postalCode ?? "") !== f.zipBefore) return false;
  c.address = f.after;
  c.postalCode = f.zipAfter;
  return true;
}
