import type { Database, StoreId } from "@/lib/db/types";

/**
 * 証憑 (電子取引のデータ) の保存 (経理の第 2・第 3 段階。税理士事務所の回答 2026-12-03「■8」: メール・写真で届いた証憑を元のまま電子で保存し、
 * 印刷して綴じない運用でよい / 「■9」: カードの加盟店控えは撮影してシステムに保存してよい)
 * ------------------------------------------------------------
 * 電子帳簿保存法の電子取引のデータの保存のために、届いた・撮影したファイルを元のまま保存し、次の 3 つで探せるようにする:
 * 取引の年月日 (date)・取引の金額 (amount)・取引先 (counterparty)。訂正・削除は記録を消さずに履歴 (history) に残す (削除は印だけ)。
 * - 1 件 = EvidenceDoc。ファイルの本体はディスク (storage.ts の evidence/<受け取った月>/<ID>/)。消さない
 * - 記録は settings の行 (id = evidence:<受け取った月 YYYY-MM>、value.list)。表は増やさない。受け取った月は変えないので行は移らない
 * - 取り込む機能 (PayPay の決済のメール・カードの控えの写真・決済会社と銀行の明細・仕入先の請求書・会社のカードの明細) が addEvidence を呼ぶ
 * import は型だけ (画面・サーバー・テストで共通)。ファイルの保存は store.ts (サーバーだけ)
 */

export type EvidenceKind = "paypay_mail" | "card_slip" | "settlement_statement" | "bank_statement" | "supplier_invoice" | "bill_notice" | "card_statement" | "purchase_history" | "receipt" | "other";

export const EVIDENCE_KIND_LABEL: Record<EvidenceKind, string> = {
  paypay_mail: "PayPay の決済・入金のメール",
  card_slip: "カードの加盟店控え (写真)",
  settlement_statement: "決済会社の取引・入金の明細",
  bank_statement: "銀行の入出金明細",
  supplier_invoice: "仕入先・業者の請求書",
  bill_notice: "請求書の発行のお知らせ (Web で受け取る請求書)",
  card_statement: "会社のカードの利用明細",
  purchase_history: "ネット通販の購入データ (Amazon など)",
  receipt: "領収書・レシート",
  other: "そのほかの証憑",
};

export type EvidenceSource = "mail" | "fax" | "line" | "upload" | "photo";
export const EVIDENCE_SOURCE_LABEL: Record<EvidenceSource, string> = { mail: "メール", fax: "FAX", line: "LINE", upload: "ファイルの取込", photo: "撮影" };

export interface EvidenceFile {
  key: string;
  name: string;
  type: string;
  size: number;
  sha256: string;
}

export interface EvidenceRef {
  /** payment / invoice / purchase / settlement / bank_line / card_line / document / expense / order など */
  type: string;
  id: string;
  label?: string;
}

export interface EvidenceChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface EvidenceEvent {
  at: string;
  by: string;
  action: "create" | "update" | "link" | "delete" | "restore";
  reason?: string;
  changes?: EvidenceChange[];
}

export interface EvidenceDoc {
  id: string;
  /** 受け取った月 (settings の行。変えない) */
  month: string;
  kind: EvidenceKind;
  title: string;
  /** 取引の年月日 */
  date?: string;
  /** 取引の金額 (円・税込) */
  amount?: number;
  /** 取引先 (決済会社・銀行・仕入先・加盟店など) */
  counterparty?: string;
  source: EvidenceSource;
  /** 取り込んだ元の印 (同じメール・FAX・ファイルを 2 回保存しない) */
  sourceRef?: string;
  receivedAt: string;
  registeredBy: string;
  storeId?: StoreId;
  files: EvidenceFile[];
  refs: EvidenceRef[];
  note?: string;
  history: EvidenceEvent[];
  deleted?: { at: string; by: string; reason: string };
}

export const EVIDENCE_PREFIX = "evidence:";
export const evidenceRowId = (month: string) => `${EVIDENCE_PREFIX}${month}`;

/** すべての証憑 (新しい順) */
export function evidenceDocs(db: Pick<Database, "settings">): EvidenceDoc[] {
  const out: EvidenceDoc[] = [];
  for (const s of db.settings ?? []) {
    if (!s.id.startsWith(EVIDENCE_PREFIX)) continue;
    const list = (s.value as { list?: unknown })?.list;
    if (Array.isArray(list)) for (const d of list as EvidenceDoc[]) if (d && typeof d.id === "string" && Array.isArray(d.files)) out.push(d);
  }
  return out.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

export function findEvidence(db: Pick<Database, "settings">, id: string): EvidenceDoc | undefined {
  return evidenceDocs(db).find((d) => d.id === id);
}

/** 記録 (支払い・請求書・仕入など) にひも付いた証憑 */
export function evidenceOf(db: Pick<Database, "settings">, ref: { type: string; id: string }): EvidenceDoc[] {
  return evidenceDocs(db).filter((d) => !d.deleted && d.refs.some((r) => r.type === ref.type && r.id === ref.id));
}

function rowOf(db: Pick<Database, "settings">, month: string, userId: string, now: string): EvidenceDoc[] {
  const id = evidenceRowId(month);
  let row = db.settings.find((s) => s.id === id);
  if (!row) {
    row = { id, value: { list: [] }, updatedBy: userId, updatedAt: now };
    db.settings.push(row);
  }
  const v = row.value as { list?: EvidenceDoc[] };
  if (!Array.isArray(v.list)) v.list = [];
  row.updatedBy = userId;
  row.updatedAt = now;
  return v.list;
}

function touch(db: Pick<Database, "settings">, d: EvidenceDoc, userId: string, now: string) {
  const row = db.settings.find((s) => s.id === evidenceRowId(d.month));
  if (row) {
    row.updatedBy = userId;
    row.updatedAt = now;
  }
}

export interface NewEvidence {
  id: string;
  month: string;
  kind: EvidenceKind;
  title: string;
  date?: string;
  amount?: number;
  counterparty?: string;
  source: EvidenceSource;
  sourceRef?: string;
  receivedAt: string;
  storeId?: StoreId;
  files: EvidenceFile[];
  refs?: EvidenceRef[];
  note?: string;
}

/**
 * 証憑を記録する (mutate の中で呼ぶ)。同じ元 (sourceRef) か、同じ種類で中身の同じファイル (sha256) の証憑があれば、新しく作らずにそれを返す
 * (ひも付けがあれば足す)。created = 新しく作った
 */
export function addEvidence(db: Pick<Database, "settings">, input: NewEvidence, userId: string, now: string): { doc: EvidenceDoc; created: boolean } {
  const all = evidenceDocs(db);
  const hashes = new Set(input.files.map((f) => f.sha256));
  const same = all.find((d) => !d.deleted && ((input.sourceRef && d.sourceRef === input.sourceRef) || (hashes.size > 0 && d.kind === input.kind && d.files.length === input.files.length && d.files.every((f) => hashes.has(f.sha256)))));
  if (same) {
    for (const r of input.refs ?? []) if (!same.refs.some((x) => x.type === r.type && x.id === r.id)) same.refs.push(r);
    touch(db, same, userId, now);
    return { doc: same, created: false };
  }
  const doc: EvidenceDoc = {
    id: input.id,
    month: input.month,
    kind: input.kind,
    title: input.title.slice(0, 200),
    ...(input.date ? { date: input.date } : {}),
    ...(typeof input.amount === "number" && Number.isFinite(input.amount) ? { amount: Math.round(input.amount) } : {}),
    ...(input.counterparty?.trim() ? { counterparty: input.counterparty.trim().slice(0, 120) } : {}),
    source: input.source,
    ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
    receivedAt: input.receivedAt,
    registeredBy: userId,
    ...(input.storeId ? { storeId: input.storeId } : {}),
    files: input.files,
    refs: input.refs ?? [],
    ...(input.note?.trim() ? { note: input.note.trim().slice(0, 1000) } : {}),
    history: [{ at: now, by: userId, action: "create" }],
  };
  rowOf(db, input.month, userId, now).push(doc);
  return { doc, created: true };
}

export type EvidencePatch = Partial<Pick<EvidenceDoc, "title" | "date" | "amount" | "counterparty" | "note" | "storeId" | "kind">>;

/** 項目の訂正 (理由は必須。変える前と後を履歴に残す)。問題があれば理由の文 */
export function updateEvidence(db: Pick<Database, "settings">, id: string, patch: EvidencePatch, userId: string, reason: string, now: string): string | undefined {
  const d = findEvidence(db, id);
  if (!d) return "証憑が見つかりません。";
  if (d.deleted) return "削除した証憑は訂正できません (元に戻してから訂正してください)。";
  if (!reason.trim()) return "訂正の理由を入れてください。";
  const changes: EvidenceChange[] = [];
  for (const k of Object.keys(patch) as (keyof EvidencePatch)[]) {
    const after = patch[k];
    const before = d[k];
    if ((before ?? "") === (after ?? "")) continue;
    changes.push({ field: k, before: before ?? null, after: after ?? null });
    if (after === undefined || after === "") delete (d as unknown as Record<string, unknown>)[k];
    else (d as unknown as Record<string, unknown>)[k] = after;
  }
  if (!changes.length) return "変わった項目がありません。";
  d.history.push({ at: now, by: userId, action: "update", reason: reason.trim().slice(0, 300), changes });
  touch(db, d, userId, now);
  return undefined;
}

/** 記録へのひも付けを足す (履歴に残す) */
export function linkEvidence(db: Pick<Database, "settings">, id: string, ref: EvidenceRef, userId: string, now: string): void {
  const d = findEvidence(db, id);
  if (!d || d.refs.some((r) => r.type === ref.type && r.id === ref.id)) return;
  d.refs.push(ref);
  d.history.push({ at: now, by: userId, action: "link", changes: [{ field: "refs", before: null, after: `${ref.type}:${ref.id}` }] });
  touch(db, d, userId, now);
}

/** 削除 (印だけ。ファイルと記録は残す。理由は必須) */
export function deleteEvidence(db: Pick<Database, "settings">, id: string, userId: string, reason: string, now: string): string | undefined {
  const d = findEvidence(db, id);
  if (!d) return "証憑が見つかりません。";
  if (d.deleted) return "すでに削除しています。";
  if (!reason.trim()) return "削除の理由を入れてください。";
  d.deleted = { at: now, by: userId, reason: reason.trim().slice(0, 300) };
  d.history.push({ at: now, by: userId, action: "delete", reason: d.deleted.reason });
  touch(db, d, userId, now);
  return undefined;
}

export function restoreEvidence(db: Pick<Database, "settings">, id: string, userId: string, reason: string, now: string): string | undefined {
  const d = findEvidence(db, id);
  if (!d?.deleted) return "削除した証憑が見つかりません。";
  d.history.push({ at: now, by: userId, action: "restore", reason: reason.trim().slice(0, 300) || undefined, changes: [{ field: "deleted", before: d.deleted, after: null }] });
  delete d.deleted;
  touch(db, d, userId, now);
  return undefined;
}

export interface EvidenceQuery {
  from?: string;
  to?: string;
  min?: number;
  max?: number;
  counterparty?: string;
  kind?: EvidenceKind;
  text?: string;
  storeId?: StoreId;
  includeDeleted?: boolean;
}

/** 比べるための文字 (全角・半角・ひらがな / カタカナ・大文字 / 小文字・空白の違いをそろえる) */
const fold = (s: string | undefined) =>
  (s ?? "")
    .normalize("NFKC")
    .replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .toLowerCase()
    .replace(/\s+/g, "");

/**
 * 探す (取引の年月日・金額の範囲・取引先。電子帳簿保存法の検索の 3 つ + 種類・言葉)。
 * 取引の年月日のない証憑は受け取った日で比べる
 */
export function searchEvidence(docs: EvidenceDoc[], q: EvidenceQuery): EvidenceDoc[] {
  const cp = fold(q.counterparty);
  const tx = fold(q.text);
  return docs.filter((d) => {
    if (d.deleted && !q.includeDeleted) return false;
    const day = d.date ?? d.receivedAt.slice(0, 10);
    if (q.from && day < q.from) return false;
    if (q.to && day > q.to) return false;
    if (q.min !== undefined && !(typeof d.amount === "number" && d.amount >= q.min)) return false;
    if (q.max !== undefined && !(typeof d.amount === "number" && d.amount <= q.max)) return false;
    if (q.kind && d.kind !== q.kind) return false;
    if (q.storeId && d.storeId !== q.storeId) return false;
    if (cp && !fold(d.counterparty).includes(cp)) return false;
    if (tx && !fold(`${d.title} ${d.note ?? ""} ${d.counterparty ?? ""} ${d.files.map((f) => f.name).join(" ")}`).includes(tx)) return false;
    return true;
  });
}

/** 月の文字 (YYYY-MM) を受け取った日時から */
export const monthOf = (iso: string) => iso.slice(0, 7);
