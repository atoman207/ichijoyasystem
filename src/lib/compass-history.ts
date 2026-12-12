import type { CommLog, Customer, Database, Order, User } from "@/lib/db/types";
import { customerPhoneDigits, phoneDigits } from "@/lib/customer-contacts";
import { nameKey } from "@/lib/name-key";
import { slipCustomerResolver } from "@/lib/sales-cutover";
import { slipNosOf } from "@/lib/sales-relink";

/**
 * 販売管理ソフト (コンパス) の最新のデータから、まだ移していなかったものを移す (お客様のご要望 2026-12-11「■17」)
 * ------------------------------------------------------------
 * ① 取引停止: 得意先の「取引停止」→ 顧客の取引停止 (Customer.tradeStopped)。統合したお客様に取引中の得意先コードもあれば決めない (一覧で知らせる)
 * ② 案件ごとの媒体: 伝票の「売上媒体名」→ 受注の Order.slipMedia (販促の分析は src/lib/media.ts の orderMedia が案件の媒体として使う)
 * ③ CTI の着信履歴: 1 件の着信 → お客様のやりとり履歴 (CommLog。id = cl_cti<NO>)。お客様は得意先コード → なければ電話番号 (1 人に決まるときだけ)
 * 得意先コード → 今のお客様は売上の取込と同じ (sales-cutover.ts の slipCustomerResolver: c_s<コード> → 統合先 → 旧コードのタグ)。
 * どれも何度実行しても同じ。人が決めた値 (取引停止の理由など) は変えない。このファイルは import だけで、データを読み書きしない
 */

type Db = Pick<Database, "customers" | "auditLogs">;

/* ---------------- ① 取引停止 ---------------- */

export const COMPASS_STOP_NOTE = "販売管理ソフト (コンパス) で取引停止";
/** 取込で取引停止にしたときの変更履歴の要約の書き出し (data-fix/compass-1211.ts)。人が外した取引停止を取込で戻さないために見る */
export const COMPASS_STOP_AUDIT_PREFIX = "取引停止 (販売管理ソフトの得意先";

export interface CompassStopInput {
  /** 取引停止の得意先コード */
  stopped: string[];
  /** 取引停止でない得意先コード (統合したお客様に取引中のコードが混ざっていないかを確かめる) */
  active?: string[];
  /**
   * お客様に確かめて取引停止にすると決めた得意先コード (取引中のコードが混ざっていても取引停止にする)。
   * そのお客様のどの得意先コード (取引停止・取引中) を書いてもよい
   */
  confirmed?: string[];
}

export interface CompassStopRow {
  customerId: string;
  code: string;
  name: string;
  /** このお客様の取引停止の得意先コード */
  stopCodes: string[];
  /** このお客様の取引中の得意先コード (mixed のとき) */
  activeCodes: string[];
  /** set = 取引停止にする / same = 登録済み / mixed = 取引中のコードもある / released = 以前の取込で取引停止にしたあと、人が外した (戻さない) */
  status: "set" | "same" | "mixed" | "released";
  /** 取引中のコードもあるが、お客様の確認で取引停止にすると決めた (confirmed) */
  confirmed?: boolean;
}

export interface CompassStopPlan {
  rows: CompassStopRow[];
  /** お客様の決まらない得意先コード */
  unresolved: string[];
  summary: { stopCodes: number; set: number; same: number; mixed: number; released: number; unresolved: number; confirmed: number };
}

const cleanCode = (v: unknown) => String(v ?? "").replace(/\D/g, "").replace(/^0+(?=\d)/, "");

export function planCompassStops(db: Db, input: CompassStopInput): CompassStopPlan {
  const resolve = slipCustomerResolver(db);
  const byId = new Map(db.customers.map((c) => [c.id, c]));
  const per = new Map<string, { stop: string[]; active: string[] }>();
  const unresolved: string[] = [];
  const stopCodes = [...new Set((input.stopped ?? []).map(cleanCode).filter(Boolean))];
  for (const code of stopCodes) {
    const id = resolve(code);
    if (!id) {
      unresolved.push(code);
      continue;
    }
    const e = per.get(id) ?? per.set(id, { stop: [], active: [] }).get(id)!;
    e.stop.push(code);
  }
  for (const code of new Set((input.active ?? []).map(cleanCode).filter(Boolean))) {
    if (stopCodes.includes(code)) continue;
    const id = resolve(code);
    const e = id ? per.get(id) : undefined;
    if (e) e.active.push(code);
  }
  // 以前の取込で取引停止にしたお客様 (変更履歴)。いま取引停止でなければ、人が外した = 取込で戻さない
  const importedStop = new Set((db.auditLogs ?? []).filter((a) => a.entity === "customer" && a.action === "update" && typeof a.summary === "string" && a.summary.startsWith(COMPASS_STOP_AUDIT_PREFIX)).map((a) => a.entityId));
  // お客様が取引停止にすると決めたお客様 (取引中のコードが混ざっていても決める。人が外した取引停止もこの確認を優先する)
  const confirmedIds = new Set([...new Set((input.confirmed ?? []).map(cleanCode).filter(Boolean))].map((code) => resolve(code)).filter((id): id is string => Boolean(id)));
  const rows: CompassStopRow[] = [];
  for (const [id, e] of per) {
    const c = byId.get(id)!;
    const confirmed = e.active.length > 0 && confirmedIds.has(id);
    const status: CompassStopRow["status"] = e.active.length && !confirmed ? "mixed" : c.tradeStopped ? "same" : importedStop.has(id) && !confirmed ? "released" : "set";
    rows.push({ customerId: id, code: c.code, name: c.name, stopCodes: e.stop, activeCodes: e.active, status, ...(confirmed ? { confirmed: true } : {}) });
  }
  rows.sort((a, b) => (a.status === b.status ? a.code.localeCompare(b.code) : a.status === "mixed" ? -1 : b.status === "mixed" ? 1 : a.status.localeCompare(b.status)));
  const count = (s: CompassStopRow["status"]) => rows.filter((r) => r.status === s).length;
  return { rows, unresolved, summary: { stopCodes: stopCodes.length, set: count("set"), same: count("same"), mixed: count("mixed"), released: count("released"), unresolved: unresolved.length, confirmed: rows.filter((r) => r.confirmed).length } };
}

/** 取引停止にする (理由が空なら「販売管理ソフト (コンパス) で取引停止」)。戻り値 = 変えたお客様 */
export function applyCompassStops(db: Pick<Database, "customers">, plan: CompassStopPlan, now: string): Customer[] {
  const ids = new Set(plan.rows.filter((r) => r.status === "set").map((r) => r.customerId));
  const out: Customer[] = [];
  for (const c of db.customers) {
    if (!ids.has(c.id) || c.tradeStopped) continue;
    c.tradeStopped = true;
    if (!c.tradeStopNote?.trim()) c.tradeStopNote = COMPASS_STOP_NOTE;
    c.updatedAt = now;
    out.push(c);
  }
  return out;
}

/* ---------------- ② 案件ごとの媒体 ---------------- */

export interface SlipMediaInput {
  slips: { no: string; date?: string; media?: string }[];
}

export interface SlipMediaChange {
  orderId: string;
  number: string;
  before?: string;
  after: string;
}

export interface SlipMediaPlan {
  changes: SlipMediaChange[];
  /** 受注の見つからない伝票№ */
  notFound: string[];
  summary: { slips: number; orders: number; withMedia: number; same: number; change: number; noMedia: number; conflicts: number; notFound: number };
}

/** 伝票の日付 (2023/9/9 など) → 並べるためのキー */
function dateKey(s: string | undefined): string {
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec((s ?? "").trim());
  return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "9999-99-99";
}

/** 受注が持つ伝票№ (伝票から作った受注 o_s<№> と、経過メモ pn_s<№>_…) */
export function slipNosOfOrder(o: Pick<Order, "id" | "progressNotes">): string[] {
  const out = new Set(slipNosOf(o));
  if (o.id.startsWith("o_s")) out.add(o.id.slice(3));
  return [...out];
}

/**
 * 受注ごとの売上媒体名: その受注の伝票のうち、いちばん古い伝票の空でない売上媒体名 (最初の伝票 = 元の案件。
 * 追加の伝票の媒体が違えば conflicts に数える)。売上媒体名が空の受注は変えない
 */
export function planSlipMedia(db: Pick<Database, "orders">, input: SlipMediaInput): SlipMediaPlan {
  const slipByNo = new Map<string, { no: string; date: string; media: string }>();
  for (const s of input.slips ?? []) {
    const no = cleanCode(s.no);
    if (!no) continue;
    slipByNo.set(no, { no, date: dateKey(s.date), media: String(s.media ?? "").replace(/\s+/g, " ").trim().slice(0, 60) });
  }
  const found = new Set<string>();
  const changes: SlipMediaChange[] = [];
  let orders = 0;
  let withMedia = 0;
  let same = 0;
  let noMedia = 0;
  let conflicts = 0;
  for (const o of db.orders) {
    const slips = slipNosOfOrder(o).map((no) => slipByNo.get(no)).filter((x): x is { no: string; date: string; media: string } => Boolean(x));
    if (!slips.length) continue;
    orders++;
    for (const s of slips) found.add(s.no);
    slips.sort((a, b) => a.date.localeCompare(b.date) || Number(a.no) - Number(b.no));
    const values = [...new Set(slips.map((s) => s.media).filter(Boolean))];
    if (values.length > 1) conflicts++;
    const media = values[0];
    if (!media) {
      noMedia++;
      continue;
    }
    withMedia++;
    if (o.slipMedia === media) {
      same++;
      continue;
    }
    changes.push({ orderId: o.id, number: o.number, before: o.slipMedia, after: media });
  }
  const notFound = [...slipByNo.keys()].filter((no) => !found.has(no));
  return { changes, notFound, summary: { slips: slipByNo.size, orders, withMedia, same, change: changes.length, noMedia, conflicts, notFound: notFound.length } };
}

export function applySlipMedia(db: Pick<Database, "orders">, plan: SlipMediaPlan): number {
  const want = new Map(plan.changes.map((c) => [c.orderId, c.after]));
  let n = 0;
  for (const o of db.orders) {
    const v = want.get(o.id);
    if (!v || o.slipMedia === v) continue;
    o.slipMedia = v;
    n++;
  }
  return n;
}

/* ---------------- ③ CTI の着信履歴 ---------------- */

/** CTI の着信履歴の 1 行 (CTI.CSV の列: NO・着信時刻・表示電話番号・得意先コードの先頭・仕入先コードの先頭・メモ・その他コメント・受付者名・担当者名) */
export interface CtiRow {
  no: string;
  /** 着信時刻 (日本時間。2026/01/02 11:39:00) */
  at: string;
  phone?: string;
  code?: string;
  supplierCode?: string;
  memo?: string;
  comment?: string;
  receiver?: string;
  staff?: string;
}

export const CTI_LOG_PREFIX = "cl_cti";
export const CTI_SUBJECT = "着信 (販売管理ソフトの着信履歴)";
/** 販売管理ソフトを起動していないときの決まった文 (中身ではない) */
const BOILERPLATE = /[ＣC][ＯO][ＭM][ＰP][ＡA][ＳS][ＳS]が起動していない時の着信です。?/g;

export type CtiSkip = "supplier" | "no_customer" | "exists" | "bad_date" | "duplicate";

export interface CtiPlan {
  logs: CommLog[];
  skipped: Record<CtiSkip, number>;
  summary: { rows: number; add: number; byCode: number; byPhone: number; withMemo: number; withoutMemo: number; from?: string; to?: string };
}

/** 着信時刻 (日本時間) → ISO */
export function ctiTime(v: string): string | undefined {
  const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec((v ?? "").trim());
  if (!m) return undefined;
  const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${m[4].padStart(2, "0")}:${m[5]}:${m[6] ?? "00"}+09:00`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/** メモの中身 (決まった文を除く。メモの後ろのタブ区切りの得意先コード・名前は除く) */
export function ctiMemo(memo: string | undefined, comment: string | undefined): string {
  const m = String(memo ?? "").split("\t")[0].replace(BOILERPLATE, "").trim();
  const c = String(comment ?? "").replace(BOILERPLATE, "").trim();
  return [m, c && c !== m ? c : ""].filter(Boolean).join("\n").slice(0, 2000);
}

type CtiDb = Pick<Database, "customers" | "auditLogs" | "commLogs" | "users">;

/** 受付者・担当者の名前 → 社員 (氏名が同じ社員が 1 人のときだけ) */
function staffResolver(users: User[]): (name: string | undefined) => string | undefined {
  const by = new Map<string, string | null>();
  for (const u of users) {
    const k = nameKey(u.name);
    if (!k) continue;
    by.set(k, by.has(k) && by.get(k) !== u.id ? null : u.id);
  }
  return (name) => {
    const k = nameKey(name ?? "");
    return k ? (by.get(k) ?? undefined) : undefined;
  };
}

export function planCtiHistory(db: CtiDb, rows: CtiRow[]): CtiPlan {
  const resolve = slipCustomerResolver(db);
  const byId = new Map(db.customers.map((c) => [c.id, c]));
  const byPhone = new Map<string, Set<string>>();
  for (const c of db.customers) for (const d of customerPhoneDigits(c)) (byPhone.get(d) ?? byPhone.set(d, new Set()).get(d)!).add(c.id);
  const staffOf = staffResolver(db.users);
  const existing = new Set(db.commLogs.filter((l) => l.id.startsWith(CTI_LOG_PREFIX)).map((l) => l.id));
  const skipped: Record<CtiSkip, number> = { supplier: 0, no_customer: 0, exists: 0, bad_date: 0, duplicate: 0 };
  const logs: CommLog[] = [];
  const seen = new Set<string>();
  let byCode = 0;
  let byPhoneN = 0;
  let withMemo = 0;
  let withoutMemo = 0;
  for (const r of rows) {
    const no = cleanCode(r.no);
    if (!no) continue;
    const id = `${CTI_LOG_PREFIX}${no}`;
    if (seen.has(id)) {
      skipped.duplicate++;
      continue;
    }
    seen.add(id);
    if (existing.has(id)) {
      skipped.exists++;
      continue;
    }
    const at = ctiTime(r.at);
    if (!at) {
      skipped.bad_date++;
      continue;
    }
    const code = cleanCode(r.code);
    const digits = phoneDigits(r.phone);
    let customerId = code ? resolve(code) : undefined;
    let how: "code" | "phone" | undefined = customerId ? "code" : undefined;
    if (!customerId && !code && cleanCode(r.supplierCode)) {
      skipped.supplier++;
      continue;
    }
    if (!customerId && digits.length >= 10) {
      const hit = byPhone.get(digits);
      if (hit?.size === 1) {
        customerId = [...hit][0];
        how = "phone";
      }
    }
    const c = customerId ? byId.get(customerId) : undefined;
    if (!c) {
      skipped.no_customer++;
      continue;
    }
    const text = ctiMemo(r.memo, r.comment);
    if (text) withMemo++;
    else withoutMemo++;
    if (how === "code") byCode++;
    else byPhoneN++;
    const receiver = String(r.receiver ?? "").trim();
    const staff = String(r.staff ?? "").trim();
    const people = [receiver && `受付: ${receiver}`, staff && staff !== receiver && `担当: ${staff}`].filter(Boolean).join(" / ");
    const body = [text || "メモなし", `着信番号: ${String(r.phone ?? "").trim() || "-"}${how === "phone" ? " (電話番号でお客様に紐付け)" : ""}`, people].filter(Boolean).join("\n");
    logs.push({ id, customerId: c.id, channel: "phone", direction: "inbound", subject: CTI_SUBJECT, body, at, userId: staffOf(receiver) ?? staffOf(staff) ?? "system", storeId: c.storeId });
  }
  const times = logs.map((l) => l.at).sort();
  return { logs, skipped, summary: { rows: rows.length, add: logs.length, byCode, byPhone: byPhoneN, withMemo, withoutMemo, from: times[0], to: times[times.length - 1] } };
}
