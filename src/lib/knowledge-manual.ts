import type { KnowledgeEntry } from "@/lib/db/types";
import { countHits, findTerms, hasAllTerms, hitSnippet } from "@/lib/text-find";

/**
 * 社内総合マニュアル・覚書の画面 (/knowledge/manual)
 * ------------------------------------------------------------
 * 資料庫から登録した社内資料 (outline = 資料の名前・節・何番目の部分か) を 資料 → 節 → 部分 にまとめ、
 * 分けて登録した部分を順につないで読む。節の名前の【共通】【事務】などはタブ (まとまり) にする。
 * import は型と text-find.ts だけ (画面・テストで共通)
 */

export interface ManualPart {
  entry: KnowledgeEntry;
  /** 出典の行を外した本文 */
  text: string;
}

export interface ManualSection {
  key: string;
  name: string;
  order: number;
  /** 節の名前の頭の【…】(タブ) */
  group?: string;
  /** 出典 (最初の部分の 1 行目) */
  source?: string;
  parts: ManualPart[];
}

export interface ManualBook {
  name: string;
  /** 資料の主な分類 (いちばん多い分類) */
  category: string;
  sections: ManualSection[];
  /** タブ (出てくる順) */
  groups: string[];
  updatedAt: string;
  /** 画面で直した部分の数 */
  edited: number;
}

/** 本文の頭の「出典: …」の行を分ける */
export function splitSource(body: string): { source?: string; text: string } {
  const m = /^出典[:：][^\n]*\n?/.exec(body);
  if (!m) return { text: body };
  return { source: m[0].trim().replace(/\s*\(\d+\/\d+\)$/, ""), text: body.slice(m[0].length).replace(/^\n+/, "") };
}

/** 節の名前の頭の【…】 */
export function sectionGroup(name: string): string | undefined {
  const m = /^\s*【([^】]+)】/.exec(name);
  return m ? `【${m[1].trim()}】` : undefined;
}

/** マニュアルにする社内資料 (資料庫から登録し、部分の位置のあるもの。議事録は除く) */
export const isManualEntry = (k: Pick<KnowledgeEntry, "outline" | "meeting">): boolean => Boolean(k.outline?.book) && !k.meeting;

export function manualBooks(entries: KnowledgeEntry[]): ManualBook[] {
  const books = new Map<string, Map<number, ManualSection>>();
  const meta = new Map<string, { cats: Map<string, number>; updatedAt: string; edited: number }>();
  for (const k of entries) {
    if (!isManualEntry(k)) continue;
    const o = k.outline!;
    const secs = books.get(o.book) ?? new Map<number, ManualSection>();
    books.set(o.book, secs);
    const m = meta.get(o.book) ?? { cats: new Map<string, number>(), updatedAt: "", edited: 0 };
    meta.set(o.book, m);
    m.cats.set(k.category, (m.cats.get(k.category) ?? 0) + 1);
    if (k.updatedAt > m.updatedAt) m.updatedAt = k.updatedAt;
    if (k.editedAt) m.edited++;
    const sec = secs.get(o.order) ?? { key: `${o.book}#${o.order}`, name: o.section, order: o.order, group: sectionGroup(o.section), parts: [] };
    secs.set(o.order, sec);
    const { source, text } = splitSource(k.body);
    if (source && (!sec.source || o.part === 1)) sec.source = source;
    sec.parts.push({ entry: k, text });
  }
  const out: ManualBook[] = [];
  for (const [name, secs] of books) {
    const sections = [...secs.values()].sort((a, b) => a.order - b.order);
    for (const s of sections) s.parts.sort((a, b) => (a.entry.outline!.part ?? 1) - (b.entry.outline!.part ?? 1));
    const m = meta.get(name)!;
    const category = [...m.cats.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? "";
    const groups = [...new Set(sections.map((s) => s.group).filter((g): g is string => Boolean(g)))];
    out.push({ name, category, sections, groups, updatedAt: m.updatedAt, edited: m.edited });
  }
  return out.sort((a, b) => a.category.localeCompare(b.category, "ja") || a.name.localeCompare(b.name, "ja"));
}

/** 分類ごとの資料 (目次) */
export function manualToc(books: ManualBook[]): { category: string; books: ManualBook[] }[] {
  const by = new Map<string, ManualBook[]>();
  for (const b of books) {
    const list = by.get(b.category || "その他") ?? [];
    list.push(b);
    by.set(b.category || "その他", list);
  }
  return [...by.entries()].map(([category, list]) => ({ category, books: list }));
}

export interface ManualHit {
  book: string;
  section: ManualSection;
  part: ManualPart;
  hits: number;
  snippet: string;
}

/** ページの中の検索 (すべての言葉が入っている部分。当たった数の多い順) */
export function searchManual(books: ManualBook[], q: string | undefined, limit = 60): ManualHit[] {
  const terms = findTerms(q);
  if (!terms.length) return [];
  const out: ManualHit[] = [];
  for (const b of books) {
    for (const s of b.sections) {
      for (const p of s.parts) {
        const text = `${s.name}\n${p.text}`;
        if (!hasAllTerms(text, terms)) continue;
        out.push({ book: b.name, section: s, part: p, hits: countHits(text, terms), snippet: hitSnippet(p.text, terms, 50) });
      }
    }
  }
  return out.sort((a, b) => b.hits - a.hits).slice(0, limit);
}
