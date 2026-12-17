import type { Database } from "@/lib/db/types";
import { expandLegalAbbr } from "@/lib/supplier-name";

/**
 * 仕入先の正式名称の候補 (お客様のご要望 2026-12-17「■2」)。届いた請求書の発行元 (AI の読み取り = 取込書類 kind supplier_invoice の supplier) のうち、
 * その仕入先の請求書 (受信箱で選んだ仕入先・登録した仕入請求書の仕入先) のもの。多い順。「(株)」などは正式な書き方に直す
 */
export function formalNameCandidates(db: Pick<Database, "documents" | "purchases">, supplierId: string): string[] {
  const purchaseSupplier = new Map(db.purchases.map((p) => [p.id, p.supplierId]));
  const count = new Map<string, number>();
  for (const d of db.documents) {
    if (d.kind !== "supplier_invoice") continue;
    const ex = (d.extracted ?? {}) as Record<string, unknown>;
    const inbox = (ex._inbox ?? {}) as Record<string, unknown>;
    const sid = (typeof inbox.supplierId === "string" ? inbox.supplierId : undefined) ?? (d.linkedId ? purchaseSupplier.get(d.linkedId) : undefined);
    if (sid !== supplierId || typeof ex.supplier !== "string") continue;
    const name = expandLegalAbbr(ex.supplier).slice(0, 120);
    if (name.length < 2) continue;
    count.set(name, (count.get(name) ?? 0) + 1);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n).slice(0, 5);
}

/* ---------------- 正式名称のまとめての登録 (開発担当の data-fix supplier-formal-names) ---------------- */

const LEGAL_WORDS = /株式会社|有限会社|合資会社|合名会社|合同会社|協同組合|事業協同組合|一般社団法人|一般財団法人|独立行政法人|\(株\)|\(有\)/g;

/** 名前の芯 (会社の種類・かっこの中・空白・記号を外す) */
function core(name: string): string {
  return name
    .normalize("NFKC")
    .replace(/\([^)]*\)/g, "")
    .replace(LEGAL_WORDS, "")
    .replace(/[\s・･.,、。'"’`-]/g, "")
    .toLowerCase();
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

/** 請求書の発行元の名前が、仕入先の呼び名と同じ会社らしいか (どちらかがもう一方を含む・2 文字の組の半分以上が同じ) */
export function sameCompanyName(formal: string, name: string): boolean {
  const a = core(formal);
  const b = core(name);
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  const x = bigrams(a);
  const y = bigrams(b);
  const small = Math.min(x.size, y.size);
  if (!small) return false;
  let hit = 0;
  for (const g of x) if (y.has(g)) hit++;
  return hit / small >= 0.5;
}

export interface FormalNamePlanRow {
  supplierId: string;
  name: string;
  current?: string;
  next?: string;
  how: "invoice" | "given" | "kept" | "skipped";
  reason?: string;
  candidates: string[];
}

/**
 * 正式名称の計画 (何も書かない)。given = 本文で指定した正式名称 (仕入先の ID か呼び名 → 正式名称) / invoice = 請求書の発行元から (呼び名と同じ会社らしいときだけ) /
 * kept = 登録済み (変えない) / skipped = 候補なし・呼び名と違う会社に見える (人が確かめる)
 */
export function planFormalNames(db: Pick<Database, "suppliers" | "documents" | "purchases">, given: Record<string, string> = {}): FormalNamePlanRow[] {
  const rows: FormalNamePlanRow[] = [];
  for (const s of db.suppliers) {
    if (s.active === false) continue;
    const candidates = formalNameCandidates(db, s.id);
    const want = (given[s.id] ?? given[s.name] ?? "").trim();
    const base = { supplierId: s.id, name: s.name, current: s.formalName, candidates };
    if (want) {
      rows.push({ ...base, next: want === s.formalName ? undefined : expandLegalAbbr(want), how: want === s.formalName ? "kept" : "given" });
      continue;
    }
    if (s.formalName) {
      rows.push({ ...base, how: "kept" });
      continue;
    }
    const top = candidates.find((c) => sameCompanyName(c, s.name));
    if (top) rows.push({ ...base, next: top, how: "invoice" });
    else rows.push({ ...base, how: "skipped", reason: candidates.length ? `請求書の発行元 (${candidates.join(" / ")}) が呼び名と違う会社に見えます` : "届いた請求書がありません" });
  }
  return rows;
}
