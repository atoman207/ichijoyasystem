import type { Database } from "./types";
import { orderStores } from "@/lib/store-order";
import { normTime } from "@/lib/calendar";

/** 管理会計のコレクション (後から追加。無ければ空で作る) */
export const MGMT_COLLECTIONS = ["mgmtRules", "itemCategories", "salesAreas", "orderAttributions", "salesAdjustments", "materials", "materialCosts", "boms", "materialUsages", "stockMoves", "materialTransfers", "purchaseLineAllocs", "expenseClasses", "mgmtEntries", "allocationRuns", "periodCloses"] as const;

/** 予定の計画のコレクション (後から追加。無ければ空で作る) */
export const PLAN_COLLECTIONS = ["jobSpecs", "productionJobs", "resourceBookings", "scheduleHolds"] as const;

/** 有給・休日出勤・勤怠月次のコレクション (後から追加。無ければ空で作る) */
export const HR_COLLECTIONS = ["leaveRequests", "leaveGrants", "holidayWorks", "attendanceMonths", "attendanceLines", "attendanceDays", "attendanceRequests"] as const;

/** 作業日報の手入力・販促の記録のコレクション (後から追加。無ければ空で作る) */
export const OPS_COLLECTIONS = ["workReportDays", "promotions"] as const;

/** 畳製造予定のコレクション (後から追加。無ければ空で作る) */
export const PRODUCTION_COLLECTIONS = ["tatamiProduction"] as const;
/** 材料発注 (src/lib/material-orders) */
export const MATERIAL_COLLECTIONS = ["materialOrders"] as const;

/** 事務 (事務改善シート・慶弔リスト) のコレクション (後から追加。無ければ空で作る) */
export const OFFICE_COLLECTIONS = ["officeImprovements", "condolences"] as const;

/** 文書の下書き (AI アシスタントの「文書の作成」) のコレクション (後から追加。無ければ空で作る) */
export const DRAFT_COLLECTIONS = ["docDrafts"] as const;

/** 案件の変更のお知らせ (後から追加。無ければ空で作る) */
export const NOTICE_COLLECTIONS = ["changeNotices"] as const;

/** 帳票の出力記録・領収書の発行台帳のコレクション (後から追加。無ければ空で作る) */
export const DOC_COLLECTIONS = ["receipts", "docOutputs"] as const;

/** 施工事例の投稿・整理整頓チェックのコレクション (後から追加。無ければ空で作る) */
export const POST_COLLECTIONS = ["casePosts", "tidyChecks"] as const;

/** 点検電話 (src/lib/inspections) のコレクション (後から追加。無ければ空で作る) */
export const INSPECTION_COLLECTIONS = ["inspectionCalls"] as const;
/** 社内資料の以前の版のコレクション (後から追加。無ければ空で作る) */
export const KNOWLEDGE_COLLECTIONS = ["knowledgeVersions"] as const;
/** 共有の表 (src/lib/shared-tables。後から追加。無ければ空で作る) */
export const SHARED_TABLE_COLLECTIONS = ["sharedTables", "sharedRows"] as const;

/** アンケートの過去の集計 (お客様アンケート集計表の H26〜R4) のコレクション (後から追加。無ければ空で作る) */
export const SURVEY_HISTORY_COLLECTIONS = ["surveyHistory"] as const;

/** 現在のデータ形式のバージョン (seed.ts の meta.version もこの値) */
export const DATA_VERSION = 3;

/**
 * 旧バージョンのデータを現在の形式にそろえる。読み込み時に 1 回だけ実行する。
 * v2 (全社カレンダー): 予定の時刻を HH:MM に統一、受注の施工予定と連動する予定に source="order"、案件 ID の補完
 * v3 (クライアント資料の取込): 休業日・アンケート・資料台帳・写真台帳のコレクション
 * (添付ファイル attachments・現金出納 cashEntries・送信履歴 deliveries・社内資料 knowledge・発注書 purchaseOrders・FAX faxMessages / faxNumbers・
 *  地図 mapLocations / mapLocationRefs / mapDocuments / mapDocumentLinks は後から追加したコレクション。無ければ空で作る)
 */
export function migrateDb(db: Database): Database {
  const version = db.meta?.version ?? 1;
  if (version < 2) migrateV2(db);
  for (const key of ["holidays", "surveys", "qualityIssues", "reviews", "sourceFiles", "photoAlbums", "settings", "attachments", "cashEntries", "deliveries", "knowledge", "purchaseOrders", "faxMessages", "faxNumbers", "mapLocations", "mapLocationRefs", "mapDocuments", "mapDocumentLinks", ...MGMT_COLLECTIONS, ...PLAN_COLLECTIONS, ...HR_COLLECTIONS, ...OPS_COLLECTIONS, ...PRODUCTION_COLLECTIONS, ...MATERIAL_COLLECTIONS, ...OFFICE_COLLECTIONS, ...DRAFT_COLLECTIONS, ...SURVEY_HISTORY_COLLECTIONS, ...POST_COLLECTIONS, ...NOTICE_COLLECTIONS, ...DOC_COLLECTIONS, ...INSPECTION_COLLECTIONS, ...KNOWLEDGE_COLLECTIONS, ...SHARED_TABLE_COLLECTIONS] as const) {
    if (!Array.isArray(db[key])) (db as unknown as Record<string, unknown[]>)[key] = [];
  }
  if (version < DATA_VERSION) db.meta = { ...db.meta, version: DATA_VERSION };
  // 店舗は表示順 (合志 → 中央 → 西 → 玉名 → 本部) に並べる (src/lib/store-order.ts)
  orderStores(db);
  return db;
}

function migrateV2(db: Database) {
  db.schedule = Array.isArray(db.schedule) ? db.schedule : [];
  const quotes = new Map(db.quotes.map((q) => [q.id, q]));
  const orders = new Map(db.orders.map((o) => [o.id, o]));
  const linked = new Set<string>();
  for (const e of db.schedule) {
    e.startTime = normTime(e.startTime);
    e.endTime = e.startTime ? normTime(e.endTime) : undefined;
    if (!Array.isArray(e.assigneeIds)) e.assigneeIds = [];
    if (e.endDate && e.endDate <= e.date) e.endDate = undefined;
    const o = e.orderId ? orders.get(e.orderId) : undefined;
    if (o) {
      e.quoteId ??= o.quoteId;
      e.inquiryId ??= o.quoteId ? quotes.get(o.quoteId)?.inquiryId : undefined;
      e.customerId ??= o.customerId;
      if (e.kind === "install" && !e.source && !linked.has(o.id)) {
        e.source = "order";
        linked.add(o.id);
      }
      continue;
    }
    if (e.kind === "survey" && e.customerId && !e.inquiryId) {
      const from = new Date(e.date);
      from.setDate(from.getDate() - 14);
      const inq = db.inquiries
        .filter((i) => i.customerId === e.customerId && i.receivedAt.slice(0, 10) <= e.date && new Date(i.receivedAt) >= from)
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))[0];
      if (inq) {
        e.inquiryId = inq.id;
        const q = inq.quoteId ? quotes.get(inq.quoteId) : undefined;
        if (q) {
          e.quoteId = q.id;
          e.orderId = q.orderId;
        }
      }
    }
  }
}
