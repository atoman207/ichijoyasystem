import type { Inquiry } from "@/lib/db/types";

/**
 * 進行中の案件への追加の問い合わせの種類 (お客様のご要望 2026-11-28「■5」。src/lib/case-additions.ts)。
 * import は型だけ (登録の画面の部品・予定表の小さな画面・サーバーで共通)
 */

export type AddKind = NonNullable<Inquiry["addKind"]>;
export const ADD_KINDS: AddKind[] = ["note", "change", "extra", "schedule"];
export const ADD_KIND: Record<AddKind, { label: string; hint: string }> = {
  note: { label: "連絡・要望・注意事項", hint: "現場の社員に伝えること (気になっていること・要望・注意事項)" },
  change: { label: "施工内容の追加・変更・一部キャンセル", hint: "あとで見積の明細 (枚数・仕様・金額) も直してください" },
  extra: { label: "別の日の追加工事", hint: "同じ案件に追加工事の見積と予定を登録してください" },
  schedule: { label: "時間・日程の変更", hint: "予定表の予定の日時を変えて対応します (現場情報の「追加問い合わせ」には出しません。問い合わせと写真は案件の履歴に残ります)" },
};

export function parseAddKind(v: unknown): AddKind | undefined {
  return typeof v === "string" && (ADD_KINDS as string[]).includes(v) ? (v as AddKind) : undefined;
}

/** 文から種類を推定する (登録の画面の初期値・種類を選んでいない以前の問い合わせ) */
export function guessAddKind(text: string): AddKind {
  const t = text.normalize("NFKC");
  if (/追加工事|別の日|別日|後日.{0,6}(工事|施工)|もう一部屋|ほかの部屋も|他の部屋も/.test(t)) return "extra";
  if (/キャンセル|取りやめ|取り止め|やめ(る|たい|ます)|減ら|増や|追加|枚数を|仕様を|品番を/.test(t)) return "change";
  if (/日程|日にち|日時|時間|何時|延期|都合|午前|午後|AM|PM|\d{1,2}\s*[/月]\s*\d{1,2}/.test(t)) return "schedule";
  if (/変更|変え(る|たい|て)/.test(t)) return "change";
  return "note";
}

export const addKindOf = (i: Pick<Inquiry, "addKind" | "summary" | "detail">): AddKind => i.addKind ?? guessAddKind(`${i.summary ?? ""}\n${i.detail ?? ""}`);

