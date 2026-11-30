import "server-only";
import { AiError, aiEnabled, webSearch } from "@/lib/ai/provider";
import { findMaker, guessKind, hostIn, hostOf, isDocKind, partNoVariants, type DocKind, type MakerTerm } from "./partno";
import type { MakerCandidate } from "./store";

/**
 * メーカー名・品番から商品資料を探す (AI の Web 検索。メーカーの公式サイトを優先)。
 * AI には 候補の URL と種類を答えさせるだけ。取り込むのは担当者が選んだものだけ (src/lib/actions/maker-docs.ts)
 */

const SYSTEM = [
  "あなたはリフォーム会社 (株式会社一畳屋) の資料担当です。見積書に書かれた商品の、メーカーの公式の資料を Web で探します。",
  "- 探すもの: 商品のページ、商品の写真、カタログ (PDF)、仕様書・取扱説明書・施工説明書 (PDF)、寸法図・図面、施工イメージ (施工例)。",
  "- メーカーの公式サイトを最優先にしてください。販売店・通販サイトは公式で見つからないときだけ、最大 3 件まで。",
  "- 品番は、ハイフンの有無・全角半角・色やサイズの記号で書き方が変わります。候補の書き方を試してください。品番の本体が違う商品は入れないでください (色違い・サイズ違いは可。note に書く)。",
  "- 答えは次の JSON の配列だけを ```json と ``` の間に書いてください。説明の文はいりません:",
  '  [{"url": "https://…", "title": "ページ・資料の名前", "kind": "page|photo|catalog|spec|drawing|install", "note": "色違い・該当ページ番号など (なければ空)"}]',
  "- 見つからなければ [] を返してください。URL は実際に検索で見たものだけにし、作らないでください。",
].join("\n");

const s = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** AI の答えの JSON (```json … ```・前後の文があっても) を読む */
export function parseCandidates(text: string): { url: string; title: string; kind: DocKind; note: string }[] {
  const block = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? text;
  const a = block.indexOf("[");
  const b = block.lastIndexOf("]");
  if (a < 0 || b <= a) return [];
  try {
    const arr = JSON.parse(block.slice(a, b + 1)) as unknown[];
    return arr.flatMap((x) => {
      const o = (x ?? {}) as Record<string, unknown>;
      const url = s(o.url, 600);
      if (!/^https?:\/\//i.test(url)) return [];
      const kind = isDocKind(o.kind) ? o.kind : guessKind(`${s(o.title, 200)} ${url}`);
      return [{ url, title: s(o.title, 160), kind, note: s(o.note, 200) }];
    });
  } catch {
    return [];
  }
}

/** 候補をまとめる: AI の答え → 検索で見たページ (公式サイトのものだけ)。公式を先に・15 件まで */
export function mergeCandidates(answer: { url: string; title: string; kind: DocKind; note: string }[], sources: { url: string; title: string }[], term: MakerTerm | undefined): MakerCandidate[] {
  const domains = term?.domains ?? [];
  const out = new Map<string, MakerCandidate>();
  for (const c of answer) {
    const host = hostOf(c.url);
    if (!host) continue;
    out.set(c.url, { url: c.url, title: c.title || host, kind: c.kind, official: hostIn(host, domains), host, ...(c.note ? { note: c.note } : {}) });
  }
  for (const src of sources) {
    const host = hostOf(src.url);
    if (!host || out.has(src.url) || !hostIn(host, domains)) continue;
    out.set(src.url, { url: src.url, title: src.title || host, kind: guessKind(`${src.title} ${src.url}`), official: true, host });
  }
  return [...out.values()].sort((a, b) => Number(b.official) - Number(a.official)).slice(0, 15);
}

export async function searchMaker(q: { maker: string; partNo: string; name: string }, makers: MakerTerm[]): Promise<{ candidates: MakerCandidate[]; ai: string; note?: string }> {
  if (!aiEnabled()) throw new AiError("config", "AI が設定されていないため検索できません。資料の URL を指定して取り込んでください。");
  const term = findMaker(q.maker, makers);
  const variants = partNoVariants(q.partNo);
  const prompt = [
    `メーカー: ${q.maker || "(不明)"}${term && term.name !== q.maker ? ` (${term.name})` : ""}`,
    `品番: ${q.partNo || "(不明)"}${variants.length > 1 ? ` (書き方の候補: ${variants.join(" / ")})` : ""}`,
    q.name ? `品名: ${q.name}` : "",
    term?.domains.length ? `公式サイト: ${term.domains.join(", ")}` : "公式サイトは分かりません (メーカー名から探してください)",
  ]
    .filter(Boolean)
    .join("\n");
  // 公式サイトだけで探す → 見つからなければ範囲を広げてもう 1 回
  const first = await webSearch({ system: SYSTEM, prompt, allowedDomains: term?.domains, maxUses: 4 });
  let cands = mergeCandidates(parseCandidates(first.text), first.sources, term);
  let note: string | undefined;
  if (!cands.length && term?.domains.length) {
    const second = await webSearch({ system: SYSTEM, prompt: `${prompt}\n\n公式サイトで見つからなかったため、販売店などのサイトも含めて探してください。`, maxUses: 4 });
    cands = mergeCandidates(parseCandidates(second.text), second.sources, term);
    note = cands.length ? "公式サイトで見つからなかったため、ほかのサイトの候補です。資料の出所と利用条件を確かめてください。" : undefined;
  }
  return { candidates: cands, ai: `${first.provider}:${first.model}`, note };
}
