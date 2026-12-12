import type { Customer, CustomerContact } from "@/lib/db/types";
import { fmtFax, isValidFax, normFax } from "@/lib/fax/numbers";

/**
 * 顧客の FAX 番号 (お客様のご要望 2026-12-13「■5」。import は FAX 番号の部品だけ = 画面とサーバーで共通)
 * ------------------------------------------------------------
 * 以前は FAX 番号の欄がなく、「ほかの電話番号」に名前「FAX」として登録していた (花鏡様など)。
 * 帳票の FAX の送信先の初期値は customerFaxOf (FAX 番号の欄 → 「FAX」と書いたほかの電話番号)。
 * 携帯電話の番号 (060・070・080・090) は FAX を受けられないので登録しない
 */

const MOBILE = /^0[6789]0/;

/** 登録する形にする: 空 = undefined、正しくなければ error */
export function customerFaxForSave(raw: string | undefined | null): { fax?: string; error?: string } {
  const text = String(raw ?? "").trim();
  if (!text) return {};
  const d = normFax(text);
  if (!isValidFax(d)) return { error: "FAX 番号は 0 から始まる 10〜11 桁で入力してください (例: 096-123-4567)。" };
  if (MOBILE.test(d)) return { error: "携帯電話の番号は FAX 番号として登録できません (FAX を受けられません)。携帯電話は「ほかの電話番号」に登録してください。" };
  return { fax: fmtFax(text) };
}

/** 「ほかの電話番号」に FAX として書いた連絡先か (名前・続柄・メモに「FAX」。担当者は除く) */
export function isFaxContact(c: Pick<CustomerContact, "name" | "relation" | "note" | "person">): boolean {
  if (c.person) return false;
  const label = `${c.name ?? ""} ${c.relation ?? ""}`.normalize("NFKC");
  if (/fax|ファックス|ファクス/i.test(label)) return !/旧/.test(`${label} ${c.note ?? ""}`);
  return false;
}

/** 帳票の FAX の送信先: FAX 番号の欄 → 「FAX」と書いたほかの電話番号 (携帯は除く) */
export function customerFaxOf(c: Pick<Customer, "fax" | "contacts"> | undefined | null): { fax: string; from: "fax" | "contact" } | null {
  if (!c) return null;
  if (c.fax && isValidFax(normFax(c.fax))) return { fax: fmtFax(c.fax), from: "fax" };
  for (const x of c.contacts ?? []) {
    const d = normFax(x.phone);
    if (isFaxContact(x) && isValidFax(d) && !MOBILE.test(d)) return { fax: fmtFax(x.phone), from: "contact" };
  }
  return null;
}

/* ------------------------------------------------------------------ 以前の登録の移し替え (data-fix customer-fax) */

export interface CustomerFaxFix {
  customerId: string;
  code: string;
  name: string;
  /** 入れる FAX 番号 */
  fax: string;
  /** どこから: contact = ほかの電話番号の「FAX」/ compass = 販売管理ソフト (コンパス) の備考の「FAX:」 */
  from: "contact" | "compass";
  /** 外すほかの電話番号 (contact のとき) */
  contactId?: string;
  /** コンパスの FAX が主の電話番号と同じ (電話・FAX 兼用) */
  samePhone?: boolean;
}

const COMPASS_FAX = /【販売管理ソフト】[^\n]*?FAX:\s*([0-9０-９()（）\-－ー‐ ]{9,20})/;

/**
 * FAX 番号の欄が空のお客様に入れる番号の計画 (何も書かない):
 *  - 「ほかの電話番号」に名前・続柄「FAX」で登録した番号 (お客様が便宜上そう登録していた。いつも対象)
 *  - compass = true のときだけ、販売管理ソフト (コンパス) から移行した備考の「FAX:」の番号 (携帯は除く。古いことがあるのでお客様が望んだときだけ)
 */
export function planCustomerFax(customers: Customer[], opts: { compass?: boolean } = {}): CustomerFaxFix[] {
  const out: CustomerFaxFix[] = [];
  for (const c of customers) {
    if (c.fax) continue;
    const hit = (c.contacts ?? []).find((x) => isFaxContact(x) && isValidFax(normFax(x.phone)) && !MOBILE.test(normFax(x.phone)));
    if (hit) {
      out.push({ customerId: c.id, code: c.code, name: c.name, fax: fmtFax(hit.phone), from: "contact", contactId: hit.id });
      continue;
    }
    if (!opts.compass) continue;
    const m = COMPASS_FAX.exec(c.notes ?? "");
    if (!m) continue;
    const d = normFax(m[1]);
    if (!isValidFax(d) || MOBILE.test(d)) continue;
    out.push({ customerId: c.id, code: c.code, name: c.name, fax: fmtFax(m[1]), from: "compass", samePhone: normFax(c.phone) === d });
  }
  return out;
}

/** 計画どおりに入れる (mutate の中)。FAX の欄が埋まったお客様・連絡先が変わったお客様は飛ばす。入れた件数を返す */
export function applyCustomerFax(customers: Customer[], fixes: CustomerFaxFix[], ctx: { now: string; audit: (e: { action: "update"; entity: "customer"; entityId: string; entityLabel: string; summary: string; storeId?: string; changes: { field: string; before: unknown; after: unknown }[] }) => void }): number {
  let n = 0;
  for (const f of fixes) {
    const c = customers.find((x) => x.id === f.customerId);
    if (!c || c.fax) continue;
    const beforeContacts = (c.contacts ?? []).map((x) => `${x.relation}${x.name ? ` ${x.name}` : ""} ${x.phone}`);
    if (f.contactId) {
      const hit = (c.contacts ?? []).find((x) => x.id === f.contactId);
      if (!hit || fmtFax(hit.phone) !== f.fax) continue;
      c.contacts = (c.contacts ?? []).filter((x) => x.id !== f.contactId);
      if (!c.contacts.length) c.contacts = undefined;
    }
    c.fax = f.fax;
    c.updatedAt = ctx.now;
    n++;
    const changes: { field: string; before: unknown; after: unknown }[] = [{ field: "fax", before: null, after: f.fax }];
    if (f.contactId) changes.push({ field: "contacts", before: beforeContacts, after: (c.contacts ?? []).map((x) => `${x.relation}${x.name ? ` ${x.name}` : ""} ${x.phone}`) });
    ctx.audit({
      action: "update",
      entity: "customer",
      entityId: c.id,
      entityLabel: `${c.code} ${c.name}`,
      summary: f.from === "contact" ? `FAX 番号の欄を追加したため、ほかの電話番号に「FAX」として登録していた ${f.fax} を FAX 番号の欄に移しました` : `販売管理ソフト (コンパス) に登録されていた FAX 番号 ${f.fax} を FAX 番号の欄に入れました${f.samePhone ? " (電話・FAX 兼用)" : ""}`,
      storeId: c.storeId,
      changes,
    });
  }
  return n;
}
