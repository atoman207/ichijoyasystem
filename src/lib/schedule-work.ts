import type { Database, JobSpec, Order, OrderHandover, Quote, ScheduleEvent } from "@/lib/db/types";
import { HANDOVER_WORK_KEY, classifyLines, handoverLabel, parseHandoverRef, splitLabelBase } from "@/lib/handover";
import { loadMasters, type Masters } from "@/lib/scheduling/masters";
import { specId } from "@/lib/scheduling/spec";
import { NEW_WORK, WORK_KEYS, countsFromLines, countsFromText, emptyCounts, hasWork, isCountsOnlyText, maxCounts, mergeCounts, workNoteOf, type WorkCounts, type WorkKey, type WorkLine } from "@/lib/work-summary";

/**
 * 予定表の予定ごとの仕事内容と数量 (お客様のご要望 2026-11-23「■2」。表示は src/lib/work-summary.ts の workTokens)
 * ------------------------------------------------------------
 * 優先順位:
 * 0. 予定表で手で決めた仕事内容 (ScheduleEvent.work。予定を押したときの小さな画面の「仕事内容」。お客様のご要望 2026-11-24)
 * 1. 予定の作業の内容 (job_specs の event。/schedule/spec で登録したもの)
 * 2. 受注の引取・納品の予定 (sourceRef = handover:…): その予定の品目 (畳・襖など) の見積の明細だけ。同じ品目を分けて納品するときは、日程の行の名前の枚数 (handoverCounts)
 * 3. 受注・見積にひも付く予定: 見積の明細 (移行した受注は経過メモの「明細 (税込): …」)
 * 4. 受注・見積・問い合わせの作業の内容 (job_specs)
 * 5. 予定の件名・メモ (移行した予定表の「畳 表替え12 / 襖 張替3」、手書きの「タ6フ1」「縁無半12」)
 * 6. 問い合わせにひも付く予定: その問い合わせの見積 (1 つに決まるとき) の明細 → 問い合わせの要件と内容の文・種別 (畳・襖・障子・網戸)
 * 同じ数量を 2 か所に書いたもの (件名とメモ・要件と内容) は足さずに多いほうを使う (お客様のご要望 2026-12-03「数量が二倍」。maxCounts)
 * 施工 (リフォーム) と社内の予定は対象外 (これまでどおりの表示)
 * 移行した予定表の見積・現調・現場管理などの行の「襖 3」は実際の枚数ではなく 1 件の仕事量の目安 (お客様のご説明 2026-11-25) なので読まない
 */

const CASE_KINDS = new Set(["pickup", "delivery", "survey", "site_survey", "onsite_quote", "measure", "visit", "inspection", "store_visit", "carry_in", "pull_back", "site"]);
/** 予定表 (スプレッドシート) で 1 件の仕事量の目安として「襖 3」を書いていた種類 */
const PLACEHOLDER_KINDS = new Set(["survey", "site_survey", "site", "visit", "inspection", "store_visit", "measure"]);
const PLACEHOLDER_LINE = "襖 張替3";

/** 移行した予定のメモの 1 行目が 1 件の仕事量の目安の「襖 張替3」(見積・現調・現場管理など) */
export function isLoadPlaceholder(e: Pick<ScheduleEvent, "source" | "kind" | "memo">): boolean {
  return e.source === "import" && PLACEHOLDER_KINDS.has(e.kind) && (e.memo ?? "").split("\n")[0].trim() === PLACEHOLDER_LINE;
}

const CATEGORY_KEY: Partial<Record<string, WorkKey>> = { tatami: "tatami", fusuma: "fusuma", shoji: "shoji", amido: "amido", curtain: "curtain" };

interface Lookup {
  orders: Map<string, Order>;
  quotes: Map<string, Quote>;
  products: Map<string, string>;
  specs: Map<string, JobSpec>;
  inquiries: Map<string, Database["inquiries"][number]>;
  /** 問い合わせ → 生きている見積 (失注・期限切れ・削除を除く) */
  quotesByInquiry: Map<string, Quote[]>;
  masters?: Masters;
}

/** 数えるのに使う表 (問い合わせがなければ問い合わせの文からは数えない) */
export type WorkDb = Parameters<typeof loadMasters>[0] & Pick<Database, "jobSpecs" | "quotes" | "orders" | "products"> & Partial<Pick<Database, "inquiries">>;

function lookup(db: WorkDb): Lookup {
  const specs = new Map((db.jobSpecs ?? []).filter((s) => s.items?.length).map((s) => [s.id, s]));
  let masters: Masters | undefined;
  if (specs.size) {
    try {
      masters = loadMasters(db);
    } catch {
      masters = undefined;
    }
  }
  const quotesByInquiry = new Map<string, Quote[]>();
  for (const q of db.quotes) {
    if (!q.inquiryId || q.deleted || q.status === "rejected" || q.status === "expired") continue;
    const list = quotesByInquiry.get(q.inquiryId);
    if (list) list.push(q);
    else quotesByInquiry.set(q.inquiryId, [q]);
  }
  return {
    orders: new Map(db.orders.map((o) => [o.id, o])),
    quotes: new Map(db.quotes.map((q) => [q.id, q])),
    products: new Map((db.products ?? []).map((p) => [p.id, p.category as string])),
    specs,
    inquiries: new Map((db.inquiries ?? []).map((i) => [i.id, i])),
    quotesByInquiry,
    masters,
  };
}

const quoteLines = (lk: Lookup, q: Quote | undefined): WorkLine[] =>
  (q?.items ?? []).map((i) => ({ name: i.name, spec: i.spec, qty: i.qty, unit: i.unit, productCategory: i.productId ? lk.products.get(i.productId) : undefined }));

/** 移行した受注の経過メモ「明細 (税込): 畳 きずな 6×¥…」 */
function noteLines(o: Order): WorkLine[] {
  const out: WorkLine[] = [];
  for (const p of o.progressNotes ?? []) {
    const line = p.body.match(/明細 \((?:税込|税抜)\): (.*)/);
    if (!line) continue;
    for (const part of line[1].split(" / ")) {
      const r = part.match(/^(\S+) (.+?) (-?[\d.]+)×¥/);
      if (r) out.push({ name: `${r[1]} ${r[2]}`, qty: Number(r[3]) });
    }
  }
  return out;
}

function orderLines(lk: Lookup, o: Order): WorkLine[] {
  const q = o.quoteId ? lk.quotes.get(o.quoteId) : undefined;
  const lines = quoteLines(lk, q);
  return lines.length ? lines : noteLines(o);
}

/** 作業の内容 (job_specs) の数量 */
function specCounts(lk: Lookup, s: JobSpec | undefined): WorkCounts | undefined {
  if (!s || !lk.masters) return undefined;
  const c = emptyCounts();
  for (const it of s.items) {
    const wt: { name: string; category: string } | undefined = lk.masters.workTypeById.get(it.workTypeId);
    const key = wt ? CATEGORY_KEY[wt.category] : undefined;
    if (!wt || !key) continue;
    if (it.qty > 0) {
      c[key] += it.qty;
      if (NEW_WORK.test(wt.name)) c.fresh[key] = (c.fresh[key] ?? 0) + it.qty;
    } else c.seen[key] = true;
    if (key === "tatami" && /縁無|へり無|ヘリ無|琉球/.test(wt.name)) {
      c.herinashiSeen = true;
      c.herinashi += it.qty;
    }
  }
  return hasWork(c) ? c : undefined;
}

/* ---------------- 受注の引取・納品の予定 (品目ごと) ---------------- */

/** 日程の行の名前の枚数 (「襖 4枚」= 4・「2 階の襖 2枚」= 2)。書いていなければ 0 */
function labelQty(r: OrderHandover, key: WorkKey | undefined): number {
  const label = handoverLabel(r);
  const n = key ? countsFromText(label)[key] : 0;
  if (n > 0) return n;
  const m = label.normalize("NFKC").match(/(\d{1,3}(?:\.\d)?)\s*(?:枚|帖|本|面|組|畳(?!間))/);
  return m ? Number(m[1]) : 0;
}

/**
 * 同じ品目を何回かに分けて納品するときの、行ごとの枚数 (行の名前の枚数。書いていない行は残り)。
 * 「分けて納品」で複製したまま枚数を書き分けていない行 (「襖 6枚」「襖 6枚 (2回目)」) は、合計が明細の枚数を超えるので枚数なしとみなす (二重に数えない)
 */
function splitQty(siblings: OrderHandover[], key: WorkKey | undefined, total: number): Map<string, number> {
  const out = new Map(siblings.map((r) => [r.id, labelQty(r, key)]));
  const sum = () => [...out.values()].reduce((a, b) => a + b, 0);
  if (total <= 0 || sum() > total) {
    siblings.forEach((r, i) => {
      const { base, nth } = splitLabelBase(handoverLabel(r));
      const copied = nth && siblings.some((x, j) => j < i && splitLabelBase(handoverLabel(x)).base === base);
      if (copied) out.set(r.id, 0);
    });
  }
  if (total > 0) {
    const first = siblings.find((r) => !out.get(r.id));
    if (first) out.set(first.id, Math.max(0, Math.round((total - sum()) * 10) / 10));
  }
  return out;
}

/** 受注の引取・納品の予定に載せた品目の数量 (見積の明細。同じ品目が別の予定にも分かれているときは、この予定の行の枚数だけ) */
function handoverCounts(lk: Lookup, order: Order, rowIds: string[]): WorkCounts {
  const all = order.handovers ?? [];
  const rows = all.filter((r) => rowIds.includes(r.id));
  const all0 = orderLines(lk, order);
  const items = classifyLines(all0);
  const lines = all0.map((l, i) => ({ l, item: items[i] }));
  let out = emptyCounts();
  for (const item of new Set(rows.map((r) => r.item))) {
    const key = HANDOVER_WORK_KEY[item];
    const siblings = all.filter((r) => r.item === item);
    const mine = rows.filter((r) => r.item === item);
    let c = countsFromLines(lines.filter((x) => x.item === item).map((x) => x.l));
    const partial = mine.length < siblings.length;
    if (!hasWork(c) || (partial && key)) {
      const qty = splitQty(siblings, key, key ? c[key] : 0);
      const n = Math.round(mine.reduce((a, r) => a + (qty.get(r.id) ?? 0), 0) * 10) / 10;
      if (hasWork(c) && key) {
        // 新調・へり無しは、その品目のすべての枚数がそうなら この予定の枚数も同じ。混ざっていれば「縁無」があることだけ
        const part = emptyCounts();
        part[key] = n;
        if (!n) part.seen[key] = true;
        if (n && c[key] > 0 && (c.fresh[key] ?? 0) >= c[key]) part.fresh[key] = n;
        part.herinashiSeen = c.herinashiSeen;
        part.herinashiHalf = c.herinashiHalf;
        part.herinashi = c.herinashi > 0 && c.herinashi >= c[key] ? n : 0;
        c = part;
      } else if (key) {
        // 見積の明細から数えられないとき: 行の名前
        c = emptyCounts();
        if (n) c[key] = n;
        else c.seen[key] = true;
        if (n && item === "tatami_new") c.fresh[key] = n;
        const named = mine.reduce((acc, r) => maxCounts(acc, countsFromText(handoverLabel(r))), emptyCounts());
        c.herinashiSeen = named.herinashiSeen;
        c.herinashiHalf = named.herinashiHalf;
        c.herinashi = Math.min(named.herinashi, n);
      } else c = mine.reduce((acc, r) => mergeCounts(acc, countsFromText(handoverLabel(r))), emptyCounts());
    }
    out = mergeCounts(out, c);
  }
  return out;
}

/** 問い合わせの要件と内容から。予定表の取込の問い合わせは内容に予定ごとの行が並ぶため要件 (なければ 1 行ごとの多いほう) */
function inquiryCounts(inq: Database["inquiries"][number]): WorkCounts {
  const summary = countsFromText(inq.summary);
  if (inq.source === "import" || inq.sourceRef?.startsWith("sheet:")) {
    if (hasWork(summary)) return summary;
    return (inq.detail ?? "").split("\n").reduce((acc, l) => maxCounts(acc, countsFromText(l)), emptyCounts());
  }
  return maxCounts(summary, countsFromText(inq.detail));
}

const specOf = (lk: Lookup, type: JobSpec["recordType"], id: string | undefined) => (id ? lk.specs.get(specId(type, id)) : undefined);

/** 受注の引取・納品の予定に載っている品目 (畳・襖など) */
function handoverKeysOf(order: Order | undefined, e: ScheduleEvent): Set<WorkKey> | undefined {
  const ref = parseHandoverRef(e.sourceRef);
  if (!order || !ref) return undefined;
  const keys = new Set<WorkKey>();
  for (const r of order.handovers ?? []) {
    if (!ref.rowIds.includes(r.id)) continue;
    const k = HANDOVER_WORK_KEY[r.item];
    if (k) keys.add(k);
  }
  return keys.size ? keys : undefined;
}

/** 手入力の仕事内容が、この予定にない品目を含んでいないか (納品を分けたあとに前の品目が残っていたとき) */
function workFitsHandover(order: Order | undefined, e: ScheduleEvent): boolean {
  const allowed = handoverKeysOf(order, e);
  if (!allowed || !e.work?.trim()) return true;
  const mentioned = countsFromText(e.work, { shorthand: true });
  return WORK_KEYS.every((k) => !(mentioned[k] > 0 || mentioned.seen[k]) || allowed.has(k));
}

function eventCounts(lk: Lookup, e: ScheduleEvent): WorkCounts | undefined {
  const order = e.orderId ? lk.orders.get(e.orderId) : undefined;
  // 0. 予定表で手で決めた仕事内容 (ScheduleEvent.work。「タ12 フ6」「畳 表替え12」の形)。
  //    自由な作業内容の文 (「養生、廃材撤去」「タ3間、フ1部屋」) は表示だけ (workNoteOf)。作業量の枚数は下の自動の数え方のまま
  //    引取・納品の予定は、その予定の品目以外が書いてある手入力は使わない (お客様のご連絡 2026-12-22「■5」)
  if (e.work?.trim() && isCountsOnlyText(e.work) && workFitsHandover(order, e)) {
    const c = countsFromText(e.work, { shorthand: true });
    if (hasWork(c)) return c;
  }
  const fromEventSpec = specCounts(lk, specOf(lk, "event", e.id));
  if (fromEventSpec) return fromEventSpec;

  // 受注の引取・納品の予定: その予定に載せた品目の明細だけ (畳の引き取りと襖の引き取りが別の日でも、それぞれの数量)
  const ref = parseHandoverRef(e.sourceRef);
  if (order && ref) {
    const c = handoverCounts(lk, order, ref.rowIds);
    if (hasWork(c)) return c;
  }
  if (order) {
    const c = countsFromLines(orderLines(lk, order));
    if (hasWork(c)) return c;
  }
  const quote = e.quoteId ? lk.quotes.get(e.quoteId) : order?.quoteId ? lk.quotes.get(order.quoteId) : undefined;
  if (quote && !order) {
    const c = countsFromLines(quoteLines(lk, quote));
    if (hasWork(c)) return c;
  }
  const fromSpecs = specCounts(lk, specOf(lk, "order", e.orderId)) ?? specCounts(lk, specOf(lk, "quote", e.quoteId)) ?? specCounts(lk, specOf(lk, "inquiry", e.inquiryId));
  if (fromSpecs) return fromSpecs;

  // 件名・メモ: 「畳 表替え12 / 襖 張替3」(移行した予定表はメモの 1 行目が数量の欄。2 行目からは手書きのメモ)。
  // なければメモの手書きの省略「タ6フ1」。へり無し畳 (「縁無半12」) はメモのどこに書いてあっても見る
  const memoText = isLoadPlaceholder(e) ? (e.memo ?? "").split("\n").slice(1).join("\n") : (e.memo ?? "");
  const structuredMemo = e.source === "import" ? memoText.split("\n")[0] : memoText;
  const herinashi = countsFromText(memoText);
  const withHerinashi = (c: WorkCounts): WorkCounts => (herinashi.herinashiSeen ? { ...c, herinashi: Math.max(c.herinashi, herinashi.herinashi), herinashiSeen: true, herinashiHalf: c.herinashiHalf || herinashi.herinashiHalf, seen: { ...c.seen, ...(c.tatami ? {} : { tatami: true }) } } : c);
  // 件名とメモの両方に同じ数量が書いてあることが多いので、足さずに多いほう
  const structured = maxCounts(countsFromText(e.title), countsFromText(structuredMemo));
  if (structured.tatami || structured.fusuma || structured.shoji || structured.amido || structured.curtain) return withHerinashi(structured);
  const memo = countsFromText(memoText, { shorthand: true });
  if (hasWork(memo)) return memo;

  // 問い合わせの見積 (1 つに決まるとき) の明細: 見積を登録すると、問い合わせの文ではなく見積の数量になる
  const quotes = !order && !quote && e.inquiryId ? (lk.quotesByInquiry.get(e.inquiryId) ?? []) : [];
  if (quotes.length === 1) {
    const c = countsFromLines(quoteLines(lk, quotes[0]));
    if (hasWork(c)) return c;
  }
  // 見積の予定 (現地調査・採寸・顧客訪問): 問い合わせの内容と種別
  const inq = e.inquiryId ? lk.inquiries.get(e.inquiryId) : undefined;
  if (inq) {
    const c = inquiryCounts(inq);
    if (hasWork(c)) return c;
    const key = CATEGORY_KEY[inq.category];
    if (key) {
      const only = emptyCounts();
      only.seen[key] = true;
      return only;
    }
  }
  return hasWork(structured) ? withHerinashi(structured) : undefined;
}

/** 予定表で手入力した自由な作業内容 (src/lib/work-summary.ts の workNoteOf) */
export { workNoteOf } from "@/lib/work-summary";

/**
 * 予定表のチップに出す手入力の作業内容。引取・納品の予定で、その予定にない品目が書いてあるときは使わない
 * (分けて納品したあとに前の「タ6 フ4」が残ると、同じ品目が別の日にもあるように見える)
 */
export function workNoteForEvent(db: WorkDb, e: ScheduleEvent): string | undefined {
  const note = workNoteOf(e);
  if (!note) return undefined;
  const order = e.orderId ? db.orders.find((o) => o.id === e.orderId) : undefined;
  return workFitsHandover(order, e) ? note : undefined;
}

/** 予定ごとの仕事内容と数量 (案件の予定だけ。仕事内容の分からない予定は入れない) */
export function scheduleWork(db: WorkDb, events: ScheduleEvent[]): Map<string, WorkCounts> {
  const out = new Map<string, WorkCounts>();
  const targets = events.filter((e) => CASE_KINDS.has(e.kind) || Boolean(e.work?.trim()));
  if (!targets.length) return out;
  const lk = lookup(db);
  for (const e of targets) {
    const c = eventCounts(lk, e);
    if (c && hasWork(c)) out.set(e.id, c);
  }
  return out;
}
