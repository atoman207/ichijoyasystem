import type { Customer } from "@/lib/db/types";

/**
 * 基本情報 (お名前・住所・電話番号) がそろっていない問い合わせ・お客様 (お客様のご確認 2026-11-29:
 * 「氏名・住所・電話番号のうち、いずれか 1 つしか分からない場合でも登録し、後から情報を追記できるように」)
 * ------------------------------------------------------------
 * - 問い合わせの登録 (手入力・問合せ登録) は、お名前・住所・電話番号のどれか 1 つ (または既存のお客様) があれば登録できる
 * - お名前が分からないときは、お客様の名前を「お名前未確認」で登録する (あとで顧客の画面で直す)
 * - 空の基本情報をあとから入れる (お名前未確認 → お名前を含む) のは「変更」ではないので、顧客の重要情報の承認を通さない
 * import は型だけ (画面・サーバー・テストで共通)
 */

/** お名前が分からないときのお客様の名前 */
export const UNKNOWN_NAME = "お名前未確認";

export const isUnknownName = (name: string | undefined | null): boolean => !name?.trim() || name.trim() === UNKNOWN_NAME;

/** 登録に使うお名前 (空なら「お名前未確認」) */
export const nameOrUnknown = (name: string | undefined | null): string => (name?.trim() ? name.trim().slice(0, 60) : UNKNOWN_NAME);

/** 新しいお客様の基本情報が 1 つもない (お名前・住所・電話番号のどれもない) ときの断りの文。どれかあれば undefined */
export function basicsMissingError(v: { name?: string; phone?: string; address?: string }): string | undefined {
  if (v.name?.trim() || v.phone?.trim() || v.address?.trim()) return undefined;
  return "お名前・住所・電話番号のうち、分かるものを 1 つ以上入れてください (ほかはあとから顧客の画面で追記できます)。";
}

export type BasicField = "name" | "address" | "phone";
export const BASIC_LABEL: Record<BasicField, string> = { name: "お名前", address: "住所", phone: "電話番号" };

/** まだ入っていない基本情報 (画面の「未入力」の知らせ用) */
export function missingBasics(c: Pick<Customer, "name" | "address" | "phone" | "contacts">): BasicField[] {
  const out: BasicField[] = [];
  if (isUnknownName(c.name)) out.push("name");
  if (!c.address?.trim()) out.push("address");
  if (!c.phone?.trim() && !(c.contacts ?? []).some((x) => x.phone?.trim())) out.push("phone");
  return out;
}

/**
 * 顧客の重要情報の変更のうち、空 (お名前は「お名前未確認」) だった項目に入れるもの = 追記。承認を通さずに反映してよい。
 * changes は approval の changes と同じ形 (field・before)
 */
export function isFillingBlank(field: string, before: unknown): boolean {
  if (field === "name") return isUnknownName(typeof before === "string" ? before : "");
  if (field === "type") return false;
  // 空の一覧 (ほかの電話番号がまだない) への追加も追記
  return before === undefined || before === null || (typeof before === "string" && !before.trim()) || (Array.isArray(before) && before.length === 0);
}
