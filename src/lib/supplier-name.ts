import type { Supplier } from "@/lib/db/types";

/**
 * 仕入先・協力業者の宛名 (正式名称。お客様のご要望 2026-12-17「■2」: 発注書に発注先の正式名称を印字する)。
 * 一覧・選択肢は社内の呼び名 (name) のまま、発注書・FAX・メール・LINE の宛名はこちら。正式名称が空なら name
 */
export function supplierFormalName(s: Pick<Supplier, "name" | "formalName"> | undefined | null): string {
  return (s?.formalName ?? "").trim() || (s?.name ?? "").trim();
}

/** 会社の種類 (法人格) の書き方: 正式な書き方・かっこの略し方・1 文字の記号 */
const LEGAL_FORM_RE = /株式会社|有限会社|合資会社|合名会社|合同会社|[(（]\s*[株有資名同]\s*[)）]|㈱|㈲/g;

/**
 * 発注書の宛名 (お客様のご要望 2026-12-17 夜「■2」: 材料発注から発注書を発行するときは、請求書に書かれた正式名称を使い、株式会社などの法人格は省く)。
 * 正式名称 (なければ呼び名) から法人格を外す。例: 株式会社インハウス久永 → インハウス久永。外すと何も残らないときは元のまま
 */
export function supplierPoName(s: Pick<Supplier, "name" | "formalName"> | undefined | null): string {
  const name = supplierFormalName(s);
  const stripped = name.replace(LEGAL_FORM_RE, " ").replace(/[\s　]+/g, " ").trim();
  return stripped || name;
}

/** 会社の種類の略し方を正式な書き方に (請求書の発行元の読み取りから正式名称の候補を作るとき) */
export function expandLegalAbbr(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/[(（]\s*株\s*[)）]|㈱/g, "株式会社")
    .replace(/[(（]\s*有\s*[)）]|㈲/g, "有限会社")
    .replace(/[(（]\s*資\s*[)）]|^資\s*[)）]/g, "合資会社")
    .replace(/[(（]\s*名\s*[)）]/g, "合名会社")
    .replace(/[(（]\s*同\s*[)）]/g, "合同会社")
    .replace(/(株式会社|有限会社|合資会社|合名会社|合同会社)\s+/g, "$1")
    .replace(/\s+(株式会社|有限会社|合資会社|合名会社|合同会社)/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}
