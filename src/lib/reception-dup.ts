import type { Database, User } from "@/lib/db/types";
import { findDuplicateCustomers, linkCandidates, type DuplicateMatch } from "@/lib/duplicates";
import { canLinkToCustomer } from "@/lib/customer-link";
import { companyMatcher } from "@/lib/company-name";
import { placeholderMatches, type PlaceholderMatch } from "@/lib/placeholder-match";
import type { ReceptionFields } from "@/lib/reception";

/**
 * 問合せ登録の「新規顧客として登録」で、「上の候補・検索のお客様とは別のお客様です」の確認が要るお客様
 * ------------------------------------------------------------
 * サーバーの確かめ (actions/reception.ts の chooseReceptionCustomer) と確認の画面 (/inquiries/reception/[id] の候補とチェックボックス) が
 * 同じこの関数を使う。お客様のご連絡 2026-11-30「■1」: サーバーは同じ町名のほかのお宅 (例: 町名だけが同じ 3 軒) を「住所が一致」として
 * 確認を求めたが、画面はそれを候補に出さず (お客様のご要望 2026-11-24: 町名だけの一致は住所の一致に数えない)、チェックボックスも出なかったため、
 * 何度押しても登録できなかった。
 * - matches: 同じお客様の可能性 (電話番号・メールアドレス・番地まで同じ住所・会社名の一致 = duplicates.ts の linkCandidates。
 *   お客様のご要望 2026-12-04「■1」: 名字・氏名・町名だけの一致は候補にも確認にも出さない)
 * - sheet: 予定表 (スプレッドシート) から移行した仮のお客様で、同じ人らしいもの
 */
export function receptionNewCustomerChecks(db: Database, user: User, f: ReceptionFields, today?: string): { matches: DuplicateMatch[]; sheet: PlaceholderMatch[] } {
  const typedName = f.customerName || f.companyName;
  const dup = findDuplicateCustomers(db, { name: typedName, kana: f.kana, phone: f.phone, otherPhones: [f.otherPhone].filter(Boolean), email: f.email, postalCode: f.postalCode, address: f.address });
  const link = linkCandidates(dup);
  const matches = [...link.high, ...link.check];
  // メモの会社名 (お名前の欄が現場のお名前のとき) が登録済みの会社に当たる (お客様のご要望 2026-12-03「■1」: 同じ会社を案件ごとに登録しない)
  if (f.companyName && f.companyName !== typedName) {
    const hit = companyMatcher(f.companyName);
    for (const c of db.customers) {
      const h = hit(c);
      if (!h || matches.some((m) => m.id === c.id)) continue;
      matches.unshift({ id: c.id, code: c.code, name: c.name, storeId: c.storeId, area: c.area, address: c.address, reasons: [h.reason] });
      if (matches.length >= 10) break;
    }
  }
  const sheet = placeholderMatches(
    { customers: db.customers, schedule: db.schedule ?? [] },
    { name: f.customerName, kana: f.kana, phones: [f.phone, f.otherPhone], addresses: [f.address, f.siteAddress], dates: (f.appointments ?? []).map((a) => a.date) },
    { visible: (c) => canLinkToCustomer(db, user, c), ...(today ? { today } : {}) },
  );
  return { matches, sheet };
}

/** 変更履歴・メッセージ用の候補の一覧 (例: C-00012 山田, C-00034 山田) */
export function checksLabel(matches: DuplicateMatch[], max = 3): string {
  return matches.slice(0, max).map((m) => `${m.code} ${m.name}`).join("、") + (matches.length > max ? ` ほか ${matches.length - max} 件` : "");
}
