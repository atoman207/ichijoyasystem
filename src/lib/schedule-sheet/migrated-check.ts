import type { Customer, Database, ScheduleEvent, ScheduleKind, StoreId } from "@/lib/db/types";
import { customerPhonesText } from "@/lib/customer-contacts";
import { isPlaceholderCustomer } from "@/lib/placeholder-match";
import { foldName } from "@/lib/survey-workbook/staff";
import { SHEET_REF_PREFIX, areaMatches, sheetMigratedTester, surnameOf } from "./plan";

/**
 * スプレッドシートから移行した予定のお客様の確認 (画面 予定表 →「移行した予定の確認」/schedule/migrated)
 * ------------------------------------------------------------
 * 予定表の取込は、スプレッドシートの「(地区) 名字」から既存のお客様を推定してひも付けた (src/lib/schedule-sheet/plan.ts)。
 * 推定が違っていないかを、お客様ごとに社内で確かめる。以前は一覧の Excel をお送りして記入をお願いしていたが、
 * システムの中で確かめて「正しい」を押す / 予定を開いて「お客様の付け替え」ができるようにした。
 * - 対象: 移行した予定 (isSheetMigratedEvent) のうち、お客様につながる予定か、案件の種類の予定 (お客様のない引取など)。会議・メモは対象外
 * - お客様ごとに 1 行 (同じお客様の引取・納品をまとめて確かめる)。お客様のない予定は予定ごとに 1 行
 * - 確かめた印は settings の id = schedule_sheet_checks (予定 ID → 誰・いつ・そのときのお客様)。
 *   確かめたあとにお客様が変わった予定は、もう一度確かめる (印のお客様と今のお客様が違えば未確認)
 * - 「確認の目安」は機械的な目印 (名字・地区が違う・同じ名字のお客様がほかにもいる・仮に登録したお客様)。決めるのは人
 * このファイルは import だけで、データを読み書きしない (書き込みは src/lib/actions/schedule-migrated.ts)
 */

export const MIGRATED_CHECK_SETTING = "schedule_sheet_checks";
/** 以前お送りした一覧と同じ始まりの日 (この日より前の予定は対象にしない) */
export const MIGRATED_CHECK_FROM = "2026-12-08";

/** お客様につながる案件の種類 (plan.ts の CASE_KINDS と同じ) */
const CASE_KINDS = new Set<ScheduleKind>(["pickup", "delivery", "survey", "site_survey", "onsite_quote", "measure", "visit", "inspection", "store_visit", "carry_in", "pull_back", "install", "reform", "site", "purchase"]);

export interface MigratedCheck {
  by: string;
  at: string;
  /** 確かめたときのお客様 (お客様が変わったら確かめ直す) */
  customerId?: string;
}

export function readMigratedChecks(db: Pick<Database, "settings">): Record<string, MigratedCheck> {
  const v = db.settings.find((s) => s.id === MIGRATED_CHECK_SETTING)?.value as { checks?: Record<string, MigratedCheck> } | undefined;
  return v?.checks && typeof v.checks === "object" ? v.checks : {};
}

export function writeMigratedChecks(db: Pick<Database, "settings">, checks: Record<string, MigratedCheck>, userId: string, at: string): void {
  const value = { checks } as unknown as Record<string, unknown>;
  const row = db.settings.find((s) => s.id === MIGRATED_CHECK_SETTING);
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: at });
  else db.settings.push({ id: MIGRATED_CHECK_SETTING, value, updatedBy: userId, updatedAt: at });
}

export interface MigratedEventRow {
  id: string;
  date: string;
  startTime?: string;
  kind: ScheduleKind;
  storeId: StoreId;
  title: string;
  /** スプレッドシートの書き込み (取込の印から。印のない予定は件名) */
  sheetText: string;
  check?: MigratedCheck;
}

export interface MigratedGroup {
  key: string;
  customer?: { id: string; code: string; name: string; address: string; phone: string; placeholder: boolean };
  events: MigratedEventRow[];
  /** スプレッドシートの地区・名字 (件名の「(地区) 名字」) */
  sheetArea?: string;
  sheetName?: string;
  /** 確認の目安 (機械的な目印) */
  hints: string[];
  /** checked = すべての予定を今のお客様で確かめた / open = まだ / changed = 確かめたあとにお客様が変わった */
  state: "checked" | "open" | "changed";
  /** 確かめた人・日時 (いちばん新しい印) */
  checkedBy?: string;
  checkedAt?: string;
  /** いちばん近い予定 (今日以降。なければ最後の予定): 開いて直すときに使う */
  openEvent: MigratedEventRow;
  storeId: StoreId;
}

/** 取込の印 (sheet:<日付>|<欄>|<ハギ・シキ>|<人>|<書き込み>) の書き込みの部分 */
export function sheetTextOf(e: Pick<ScheduleEvent, "sourceRef" | "title">): string {
  const ref = e.sourceRef ?? "";
  if (ref.startsWith(SHEET_REF_PREFIX)) {
    const text = ref.slice(SHEET_REF_PREFIX.length).split("|").slice(4).join("|").trim();
    if (text) return text;
  }
  return e.title;
}

/** 件名の「(地区) 名字 種類」から地区と名字 (取込の件名の書き方 = plan.ts の titleOf) */
export function titleParts(title: string): { area?: string; name?: string } {
  const t = title.normalize("NFKC").trim();
  const m = t.match(/^\(([^)]+)\)\s*(.*)$/);
  const rest = (m ? m[2] : t).trim();
  const name = rest.split(/\s+/)[0]?.replace(/様$/u, "");
  return { area: m?.[1]?.trim() || undefined, name: name || undefined };
}

export interface MigratedListOptions {
  /** この日以降の予定 (既定 MIGRATED_CHECK_FROM) */
  from?: string;
  today: string;
  /** 過ぎた予定だけのお客様も出す (既定は今日以降の予定のあるお客様だけ) */
  includePast?: boolean;
  /** 店舗で絞る (空 = すべて) */
  storeId?: StoreId | "";
  /** 確認の目安を作らない (予定表の上のお知らせの件数だけのとき。全顧客の名字の索引を作らずに済む) */
  noHints?: boolean;
}

export function migratedCheckGroups(db: Pick<Database, "settings" | "schedule" | "customers" | "orders" | "quotes" | "inquiries" | "users">, opts: MigratedListOptions): MigratedGroup[] {
  const from = opts.from ?? MIGRATED_CHECK_FROM;
  const checks = readMigratedChecks(db);
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const orders = new Map(db.orders.map((o) => [o.id, o.customerId]));
  const quotes = new Map(db.quotes.map((q) => [q.id, q.customerId]));
  const inquiries = new Map(db.inquiries.map((i) => [i.id, i.customerId]));
  const users = new Map(db.users.map((u) => [u.id, u.name]));
  const customerOf = (e: ScheduleEvent): string | undefined => e.customerId || (e.orderId && orders.get(e.orderId)) || (e.quoteId && quotes.get(e.quoteId)) || (e.inquiryId && inquiries.get(e.inquiryId)) || undefined;

  const isMigrated = sheetMigratedTester(db);
  const groups = new Map<string, { customerId?: string; events: MigratedEventRow[]; storeId: StoreId; titles: string[] }>();
  for (const e of db.schedule) {
    if (!e.date || e.date < from || !isMigrated(e)) continue;
    const cid = customerOf(e);
    if (!cid && !CASE_KINDS.has(e.kind)) continue; // 会議・メモなど
    const key = cid ? `c:${cid}` : `e:${e.id}`;
    const g = groups.get(key) ?? groups.set(key, { customerId: cid, events: [], storeId: e.storeId, titles: [] }).get(key)!;
    g.events.push({ id: e.id, date: e.date, startTime: e.startTime, kind: e.kind, storeId: e.storeId, title: e.title, sheetText: sheetTextOf(e), check: checks[e.id] });
    g.titles.push(e.title);
  }

  // 同じ名字のお客様 (仮に登録したお客様は除く)。目安が要るときだけ、はじめて使うときに作る
  let bySurname: Map<string, Customer[]> | undefined;
  const sameSurname = (key: string): Customer[] => {
    if (!bySurname) {
      bySurname = new Map();
      for (const c of db.customers) {
        if (isPlaceholderCustomer(c)) continue;
        for (const k of new Set([surnameOf(c.name), foldName(c.name)])) if (k) (bySurname.get(k) ?? bySurname.set(k, []).get(k)!).push(c);
      }
    }
    return bySurname.get(key) ?? [];
  };

  const out: MigratedGroup[] = [];
  for (const [key, g] of groups) {
    g.events.sort((a, b) => a.date.localeCompare(b.date) || (a.startTime ?? "").localeCompare(b.startTime ?? ""));
    const upcoming = g.events.find((e) => e.date >= opts.today);
    if (!upcoming && !opts.includePast) continue;
    const storeIds = new Set(g.events.map((e) => e.storeId));
    if (opts.storeId && !storeIds.has(opts.storeId)) continue;
    const c = g.customerId ? customers.get(g.customerId) : undefined;
    // 件名の地区・名字 (どれかの予定の件名から)
    const parts = g.titles.map(titleParts).find((p) => p.name) ?? {};
    const hints: string[] = [];
    if (opts.noHints) {
      // 件数だけ (目安は作らない)
    } else if (!c) {
      hints.push("お客様がつながっていません");
    } else {
      const placeholder = isPlaceholderCustomer(c);
      if (placeholder) hints.push("予定表から仮に登録したお客様です (住所・電話番号の登録がありません)");
      const sheetName = parts.name ? foldName(parts.name) : "";
      const custName = foldName(c.name);
      const sur = surnameOf(c.name);
      if (sheetName && !placeholder && !custName.includes(sheetName) && !sheetName.includes(sur)) hints.push(`スプレッドシートの名前「${parts.name}」と、お客様のお名前が違います`);
      if (parts.area && !placeholder && !areaMatches(parts.area, c)) hints.push(`スプレッドシートの地区「${parts.area}」が、お客様の住所にありません`);
      if (sheetName) {
        const others = sameSurname(sheetName).filter((o) => o.id !== c.id && !o.tradeStopped && (parts.area ? areaMatches(parts.area, o) : o.storeId === c.storeId));
        if (others.length) hints.push(`同じ名字${parts.area ? "・地区" : "・店舗"}のお客様がほかに ${others.length} 人います`);
      }
    }
    // 確かめた印: すべての予定に、今のお客様で印があれば確認済み
    const marks = g.events.map((e) => e.check);
    const valid = marks.filter((m): m is MigratedCheck => Boolean(m && (m.customerId ?? "") === (g.customerId ?? "")));
    const state: MigratedGroup["state"] = valid.length === g.events.length ? "checked" : marks.some((m) => m && (m.customerId ?? "") !== (g.customerId ?? "")) ? "changed" : "open";
    if (state === "changed") hints.unshift("確かめたあとに、お客様が変わりました");
    const last = [...valid].sort((a, b) => b.at.localeCompare(a.at))[0];
    out.push({
      key,
      customer: c ? { id: c.id, code: c.code, name: c.name, address: c.address, phone: customerPhonesText(c), placeholder: isPlaceholderCustomer(c) } : undefined,
      events: g.events,
      sheetArea: parts.area,
      sheetName: parts.name,
      hints,
      state,
      checkedBy: last ? (users.get(last.by) ?? "") : undefined,
      checkedAt: last?.at,
      openEvent: upcoming ?? g.events[g.events.length - 1],
      storeId: upcoming?.storeId ?? g.storeId,
    });
  }
  // 未確認 (目安のあるもの) → 未確認 → 確認済み。それぞれ近い予定の順
  const rank = (g: MigratedGroup) => (g.state === "checked" ? 2 : g.hints.length ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || a.openEvent.date.localeCompare(b.openEvent.date) || a.key.localeCompare(b.key));
}

/** 確かめた印を付ける (ok = true) / 外す (ok = false)。戻り値 = 変えた予定の数 */
export function markMigratedChecks(db: Pick<Database, "settings" | "schedule" | "customers" | "orders" | "quotes" | "inquiries">, eventIds: string[], ok: boolean, userId: string, at: string): number {
  const checks = { ...readMigratedChecks(db) };
  const orders = new Map(db.orders.map((o) => [o.id, o.customerId]));
  const quotes = new Map(db.quotes.map((q) => [q.id, q.customerId]));
  const inquiries = new Map(db.inquiries.map((i) => [i.id, i.customerId]));
  const events = new Map(db.schedule.map((e) => [e.id, e]));
  const isMigrated = sheetMigratedTester(db);
  let n = 0;
  for (const id of new Set(eventIds)) {
    const e = events.get(id);
    if (!e || !isMigrated(e)) continue;
    if (!ok) {
      if (checks[id]) {
        delete checks[id];
        n++;
      }
      continue;
    }
    const customerId = e.customerId || (e.orderId && orders.get(e.orderId)) || (e.quoteId && quotes.get(e.quoteId)) || (e.inquiryId && inquiries.get(e.inquiryId)) || undefined;
    if (!customerId && !CASE_KINDS.has(e.kind)) continue; // 会議・メモは確かめる対象ではない (一覧と同じ)
    if (checks[id] && (checks[id].customerId ?? "") === (customerId ?? "")) continue;
    checks[id] = { by: userId, at, ...(customerId ? { customerId } : {}) };
    n++;
  }
  if (n) writeMigratedChecks(db, checks, userId, at);
  return n;
}

/** 予定表の上のお知らせ: 今日以降の予定のある未確認のお客様の数 (店舗で絞る) */
export function openMigratedCount(db: Parameters<typeof migratedCheckGroups>[0], today: string, storeId?: StoreId | ""): number {
  return migratedCheckGroups(db, { today, storeId, noHints: true }).filter((g) => g.state !== "checked").length;
}
