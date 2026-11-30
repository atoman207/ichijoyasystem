import type { AppSetting, Database } from "@/lib/db/types";
import { cleanMakers, type DocKind, type MakerTerm, type PresentUse } from "./partno";

/**
 * 商品資料 (メーカー・品番から探して取り込んだ資料) の記録 (オプション機能 第 2 段階)
 * ------------------------------------------------------------
 * - 1 件 = 原価・粗利の計算ごとの settings の行 (id = maker_docs:<計算の ID>): 検索の記録 (候補) と取り込んだ資料 (出典の URL・取り込んだ日・ハッシュ)
 * - 資料の本体は案件の資料 (attachments。受注 → 見積 → 問い合わせ → お客様 の順の記録に「資料」として登録) なので、案件の画面からも見られる
 * - メーカーごとの公式サイトと利用条件 (お客様への提示に使ってよいか) は settings の maker_terms (原価・粗利の計算の設定の画面)
 */

export const MAKER_DOCS_PREFIX = "maker_docs:";
export const MAKER_TERMS_ID = "maker_terms";

export interface MakerCandidate {
  url: string;
  title: string;
  kind: DocKind;
  /** メーカーの公式サイトか */
  official: boolean;
  host: string;
  note?: string;
}

export interface MakerSearch {
  id: string;
  at: string;
  by: string;
  maker: string;
  partNo: string;
  name: string;
  /** どの原価の行から探したか */
  lineId?: string;
  candidates: MakerCandidate[];
  error?: string;
  ai?: string;
}

export interface MakerDoc {
  id: string;
  attachmentId: string;
  /** 取り込んだファイルの URL (出典)。アップロードしたファイルは空 */
  url?: string;
  /** 見つけたページ (商品のページ) */
  pageUrl?: string;
  title: string;
  kind: DocKind;
  maker?: string;
  partNo?: string;
  fetchedAt: string;
  by: string;
  sha256: string;
  contentType: string;
  size: number;
  /** 取り込んだときのメーカーの利用条件 */
  present: PresentUse;
  /** 提案資料 (見積書と一緒に印刷する) に添える */
  forProposal?: boolean;
  lineId?: string;
}

export interface MakerDocRecord {
  costingId: string;
  searches: MakerSearch[];
  docs: MakerDoc[];
}

export function makerTerms(db: Pick<Database, "settings">): MakerTerm[] {
  const v = db.settings.find((s) => s.id === MAKER_TERMS_ID)?.value as { makers?: unknown } | undefined;
  return cleanMakers(v?.makers);
}

function fromRow(row: AppSetting | undefined, costingId: string): MakerDocRecord {
  const v = (row?.value ?? {}) as Partial<MakerDocRecord>;
  return { costingId, searches: Array.isArray(v.searches) ? v.searches : [], docs: Array.isArray(v.docs) ? v.docs : [] };
}

export function makerDocsOf(db: Pick<Database, "settings">, costingId: string): MakerDocRecord {
  return fromRow(db.settings.find((s) => s.id === MAKER_DOCS_PREFIX + costingId), costingId);
}

export function putMakerDocs(db: Database, rec: MakerDocRecord, userId: string, now: string): void {
  rec.searches = rec.searches.slice(0, 15);
  rec.docs = rec.docs.slice(0, 100);
  const id = MAKER_DOCS_PREFIX + rec.costingId;
  const value = JSON.parse(JSON.stringify(rec)) as Record<string, unknown>;
  const row = db.settings.find((s) => s.id === id);
  if (row) {
    row.value = value;
    row.updatedAt = now;
    row.updatedBy = userId;
  } else db.settings.push({ id, value, updatedAt: now, updatedBy: userId });
}

/** 見積の提案資料に添える資料 (見積に反映した計算の、提示に使う印のある資料) */
export function proposalDocs(db: Pick<Database, "settings" | "attachments">, costingIds: string[]): (MakerDoc & { costingId: string })[] {
  const ids = new Set(db.attachments.map((a) => a.id));
  return costingIds.flatMap((cid) => makerDocsOf(db, cid).docs.filter((d) => d.forProposal && ids.has(d.attachmentId)).map((d) => ({ ...d, costingId: cid })));
}
