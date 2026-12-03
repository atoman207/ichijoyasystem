import type { AuditChange, Customer, Database } from "@/lib/db/types";
import { contactLine, customerHasPhone, phoneDigits } from "@/lib/customer-contacts";
import { isMobileNumber } from "@/lib/sales-ledger";

/**
 * コンパスの FAX 番号の欄に入っていた携帯電話番号を、携帯電話として登録し直す (お客様のご連絡 2026-12-03「■3 FAX番号欄に間違って登録しているもの」)
 * ------------------------------------------------------------
 * 移行したお客様の FAX は備考の「【販売管理ソフト】… / FAX: 096-… / 得意先コード: …」に書かれている。この FAX が携帯電話番号 (070・080・090 など) の
 * お客様だけ、備考から FAX を外し、「ほかの電話番号」(主の電話が空なら主の電話) に入れる。登録済みの番号は重ねない。固定電話の番号の FAX は変えない。
 * 誰の携帯か (奥様など) は、呼び出す側が電話の着信履歴の記録 (得意先コードごとの続柄・名前) で渡す (お客様の情報をコードに書かない)
 */

export const FAX_MOBILE_RELATION = "携帯電話";
const NOTE_BEGIN = "【販売管理ソフト】";

export interface FaxMobileHint {
  relation?: string;
  name?: string;
  note?: string;
}

export interface FaxMobileFix {
  customerId: string;
  code: string;
  name: string;
  number: string;
  /** 主の電話番号にする / ほかの電話番号に足す / 登録済み (備考から外すだけ) */
  how: "phone" | "contact" | "already";
  relation: string;
  contactName?: string;
  note?: string;
  notesBefore: string;
  notesAfter: string;
}

/** 備考の販売管理ソフトの行の FAX (なければ undefined) */
export function faxInNotes(notes: string | undefined): string | undefined {
  for (const line of (notes ?? "").split("\n")) {
    if (!line.startsWith(NOTE_BEGIN)) continue;
    for (const seg of line.slice(NOTE_BEGIN.length).split(" / ")) if (seg.startsWith("FAX: ")) return seg.slice(5).trim();
  }
  return undefined;
}

/** 備考の販売管理ソフトの行の FAX を外す (next を渡すと置き換える。FAX がない行には得意先コードの前に足す) */
export function cleanFaxNote(notes: string | undefined, fax: string, next?: string): string {
  return (notes ?? "")
    .split("\n")
    .map((line) => {
      if (!line.startsWith(NOTE_BEGIN)) return line;
      const segs = line.slice(NOTE_BEGIN.length).split(" / ").filter((x) => !(x.startsWith("FAX: ") && (!fax || x.slice(5).trim() === fax)));
      if (next && !segs.some((x) => x.startsWith("FAX: "))) {
        const at = segs.findIndex((x) => x.startsWith("得意先コード"));
        segs.splice(at < 0 ? segs.length : at, 0, `FAX: ${next}`);
      }
      return `${NOTE_BEGIN}${segs.join(" / ")}`;
    })
    .filter((line) => line !== NOTE_BEGIN)
    .join("\n");
}

export function planFaxMobile(db: Pick<Database, "customers">, hints: Record<string, FaxMobileHint> = {}): FaxMobileFix[] {
  const out: FaxMobileFix[] = [];
  for (const c of db.customers) {
    const fax = faxInNotes(c.notes);
    if (!fax || !isMobileNumber(fax)) continue;
    const without = cleanFaxNote(c.notes, fax);
    const rest: Pick<Customer, "phone" | "contacts" | "notes"> = { phone: c.phone, contacts: c.contacts, notes: without };
    const hint = hints[c.code] ?? {};
    const how = customerHasPhone(rest, phoneDigits(fax)) ? "already" : c.phone ? "contact" : "phone";
    out.push({ customerId: c.id, code: c.code, name: c.name, number: fax, how, relation: hint.relation || FAX_MOBILE_RELATION, ...(hint.name ? { contactName: hint.name } : {}), ...(hint.note ? { note: hint.note } : {}), notesBefore: c.notes, notesAfter: without });
  }
  return out.sort((a, b) => a.code.localeCompare(b.code, "en", { numeric: true }));
}

/** 書く (mutate の中で呼ぶ)。計画のあとに備考が変わったお客様は飛ばす */
export function applyFaxMobile(
  db: Pick<Database, "customers">,
  fixes: FaxMobileFix[],
  opts: { now: string; newId: (prefix: string) => string; audit: (e: { action: "update"; entity: string; entityId: string; entityLabel: string; summary: string; storeId?: string; changes: AuditChange[] }) => void },
): number {
  const byId = new Map(db.customers.map((c) => [c.id, c]));
  let n = 0;
  for (const f of fixes) {
    const c = byId.get(f.customerId);
    if (!c || c.notes !== f.notesBefore) continue;
    const changes: AuditChange[] = [{ field: "notes", before: c.notes, after: f.notesAfter }];
    c.notes = f.notesAfter;
    if (f.how === "phone") {
      changes.push({ field: "phone", before: c.phone, after: f.number });
      c.phone = f.number;
    } else if (f.how === "contact") {
      const before = (c.contacts ?? []).map(contactLine).join("、");
      c.contacts = [...(c.contacts ?? []), { id: opts.newId("cc"), relation: f.relation, ...(f.contactName ? { name: f.contactName } : {}), phone: f.number, ...(f.note ? { note: f.note } : {}) }];
      changes.push({ field: "contacts", before, after: c.contacts.map(contactLine).join("、") });
    }
    c.updatedAt = opts.now;
    opts.audit({ action: "update", entity: "customer", entityId: c.id, entityLabel: `${c.code} ${c.name}`, summary: `FAX 番号の欄に入っていた携帯電話番号を、携帯電話として登録し直しました (${f.number})`, storeId: c.storeId, changes });
    n++;
  }
  return n;
}
