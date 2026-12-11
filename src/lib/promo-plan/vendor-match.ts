/**
 * 業者の部数表のファイル (1 回分) と年間チラシ計画の行の突き合わせ (import は型だけ)。
 * 1. ファイル 1 つ (すぱいすは月の列ごと) について、種類 (ポスティング / 折込 = 新聞・フリーペーパー) と店舗・配布日の合う行のうち、
 *    部数の裏付け (ファイルの合計か名前の部数が行の部数と同じ・5% 以内) のある行に点数を付け、一番の行が 60 点以上で
 *    2 番目と 15 点以上離れているときだけ決める
 * 2. 決まらなかったファイルは、同じ店舗・同じ配布日のファイルの合計が 1 つの行の部数と同じなら、その行の分けた部数表とみなす
 *    (玉名店の 11/7 = 13,700 部 + 12,570 部 の 2 つのファイル)
 * 3. 1 つの行に 1 で決まったファイルが 2 つ以上あれば、点数の高いほう (同じなら先のファイル) を使い、ほかは「同じ回の別のファイル」
 * 「変更削除」「削除」のフォルダー・名前のファイル (取りやめた発注) は使わない
 */
import type { PlanLine, PromoMedium } from "./model";
import type { VendorFileHints } from "./vendor-files";

export interface MatchLine extends Pick<PlanLine, "id" | "storeId" | "date" | "medium" | "copies" | "alloc" | "content"> {
  fy: number;
}

export interface LineMatch {
  line: MatchLine;
  score: number;
  reasons: string[];
}

/** 突き合わせる 1 回分 (ファイル × 回) */
export interface MatchItem {
  key: string;
  path: string;
  hints: VendorFileHints;
  medium: PromoMedium;
  total: number;
  /** すぱいすの月の列 */
  month?: number;
}

export interface ItemResult {
  item: MatchItem;
  /** 使う行 */
  lineId?: string;
  /** 2 = 同じ店舗・配布日のファイルを足して行の部数 */
  how?: "single" | "sum";
  score?: number;
  reasons: string[];
  /** 使わない理由 */
  why?: string;
  candidates: LineMatch[];
}

const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
/** 新聞折込とフリーペーパー折込は同じ「折込」(西店は西日本新聞の折込をすぱいすの欄に書いている) */
const sameKind = (a: PromoMedium, b: PromoMedium) => a === b || (a !== "posting" && b !== "posting" && a !== "other" && b !== "other");
export const isCancelledPath = (path: string) => /削除|取消|取りやめ|中止/.test(path.normalize("NFKC"));

/** 店舗・種類・配布日の合う行と点数 (部数の裏付けは copies に) */
function scoreLines(item: MatchItem, lines: MatchLine[], storeShort: Map<string, string>): (LineMatch & { copies: boolean })[] {
  const { hints, medium, total, month } = item;
  const out: (LineMatch & { copies: boolean })[] = [];
  for (const l of lines) {
    if (!sameKind(l.medium, medium)) continue;
    const reasons: string[] = [];
    let score = l.medium === medium ? 0 : -5;
    const short = storeShort.get(l.storeId) ?? "";
    if (hints.storeWords.length) {
      if (!hints.storeWords.includes(short)) continue;
      score += 10;
      reasons.push(`店舗 ${short}`);
    }
    const [y, m] = l.date.split("-").map(Number);
    if (month !== undefined && m !== month) continue;
    const days = hints.dates.filter((x) => x.day !== undefined && (month === undefined || x.month === month));
    const months = hints.dates.filter((x) => month === undefined || x.month === month);
    if (months.length && !months.some((x) => x.month === m && (x.year === undefined || x.year === y))) continue;
    const hit = days.find((x) => x.month === m && (x.year === undefined || x.year === y) && Math.abs(dayDiff(l.date, iso(x.year ?? y, x.month, x.day!))) <= 2);
    if (hit) {
      score += hit.year ? 45 : 35;
      reasons.push(`配布日 ${hit.month}/${hit.day}`);
    } else {
      score += 15;
      reasons.push(`${m}月`);
    }
    let copies = true;
    if (total > 0 && l.copies === total) {
      score += 50;
      reasons.push("部数が同じ");
    } else if (hints.copies.includes(l.copies)) {
      score += 35;
      reasons.push("名前の部数と同じ");
    } else if (hit && total > 0 && l.copies > 0 && Math.abs(l.copies - total) / l.copies <= 0.05) {
      score += 20;
      reasons.push(`部数が近い (ファイル ${total.toLocaleString("ja-JP")} 部)`);
    } else copies = false;
    if (hints.alloc && hints.alloc === l.alloc) score += 5;
    out.push({ line: l, score, reasons, copies });
  }
  return out.sort((a, b) => b.score - a.score);
}

export function matchVendorFiles(items: MatchItem[], lines: MatchLine[], storeShort: Map<string, string>): ItemResult[] {
  const results: ItemResult[] = items.map((item) => ({ item, reasons: [], candidates: [] }));
  // 1. 1 つずつ
  for (const r of results) {
    if (isCancelledPath(r.item.path)) {
      r.why = "取りやめた発注のフォルダー・名前 (変更削除など) なので使いません";
      continue;
    }
    if (!r.item.total) {
      r.why = "部数の入っていないファイルです";
      continue;
    }
    const scored = scoreLines(r.item, lines, storeShort);
    r.candidates = scored.slice(0, 5).map(({ line, score, reasons }) => ({ line, score, reasons }));
    const withCopies = scored.filter((x) => x.copies);
    const [a, b] = withCopies;
    if (!a) r.why = scored.length ? "部数の合う計画の行がありません" : "店舗・配布日・種類の合う計画の行がありません";
    else if (a.score < 60) r.why = "店舗・配布日・部数の合う計画の行がありません";
    else if (b && a.score - b.score < 15) r.why = "合う計画の行が 2 つ以上あります";
    else Object.assign(r, { lineId: a.line.id, how: "single", score: a.score, reasons: a.reasons });
  }
  // 3. 同じ行に 2 つ以上
  const byLine = new Map<string, ItemResult[]>();
  for (const r of results) if (r.lineId) byLine.set(r.lineId, [...(byLine.get(r.lineId) ?? []), r]);
  for (const list of byLine.values()) {
    if (list.length < 2) continue;
    // 同じ点数なら名前の順 (渡す順に左右されない)
    const keep = [...list].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.item.path.localeCompare(b.item.path) || a.item.key.localeCompare(b.item.key))[0];
    for (const r of list) {
      if (r === keep) continue;
      r.why = `同じ回の別のファイル (「${keep.item.path.split("/").pop()}」を使います)`;
      delete r.lineId;
      delete r.how;
    }
  }
  // 2. 決まらなかったファイルを同じ店舗・配布日で足す
  const taken = new Set(results.filter((r) => r.lineId).map((r) => r.lineId!));
  const open = results.filter((r) => !r.lineId && !isCancelledPath(r.item.path) && r.item.total > 0);
  const groups = new Map<string, ItemResult[]>();
  for (const r of open) {
    const day = r.item.hints.dates.find((x) => x.day !== undefined);
    if (!day || r.item.hints.storeWords.length !== 1) continue;
    const k = `${r.item.medium === "posting" ? "p" : "i"}|${r.item.hints.storeWords[0]}|${day.year ?? ""}|${day.month}|${day.day}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const sum = list.reduce((a, r) => a + r.item.total, 0);
    const cand = new Map<string, LineMatch>();
    for (const r of list) for (const c of r.candidates) if (c.line.copies === sum && !taken.has(c.line.id) && c.reasons.some((x) => x.startsWith("配布日"))) cand.set(c.line.id, c);
    if (cand.size !== 1) continue;
    const c = [...cand.values()][0];
    taken.add(c.line.id);
    for (const r of list) Object.assign(r, { lineId: c.line.id, how: "sum", score: c.score, reasons: [...c.reasons.filter((x) => !x.startsWith("部数")), `${list.length} つのファイルの合計 ${sum.toLocaleString("ja-JP")} 部が行の部数と同じ`], why: undefined });
  }
  return results;
}
