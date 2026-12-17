import type { Supplier } from "@/lib/db/types";

/**
 * 仕入先・協力業者の宛名 (正式名称。お客様のご要望 2026-12-17「■2」: 発注書に発注先の正式名称を印字する)。
 * 一覧・選択肢は社内の呼び名 (name) のまま、発注書・FAX・メール・LINE の宛名はこちら。正式名称が空なら name
 */
export function supplierFormalName(s: Pick<Supplier, "name" | "formalName"> | undefined | null): string {
  return (s?.formalName ?? "").trim() || (s?.name ?? "").trim();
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
