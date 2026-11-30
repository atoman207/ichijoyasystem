import { guessKind, normPartNo, type DocKind } from "./partno";

/**
 * 商品のページ (HTML) から取り込める資料を探す (import なし。テストは npm run test:costing)
 * - 商品の写真: og:image・twitter:image・<img> (ロゴ・アイコン・小さな画像は除く。品番・商品名が alt・ファイル名にある画像を先に)
 * - PDF: <a href="….pdf"> (リンクの文字で カタログ・仕様書・寸法図・施工説明書 を見分ける)
 * 取り込むのは選んだものだけ (ここでは取ってこない)
 */

export interface PageAsset {
  url: string;
  kind: DocKind;
  label: string;
  score: number;
}

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
const attr = (tag: string, name: string) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? decode(m[2] ?? m[3] ?? m[4] ?? "").trim() : "";
};
const strip = (s: string) => decode(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

function abs(u: string, base: string): string | undefined {
  if (!u || u.startsWith("data:") || u.startsWith("javascript:")) return undefined;
  try {
    const x = new URL(u, base);
    return x.protocol === "http:" || x.protocol === "https:" ? x.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function pageTitle(html: string): string {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]*>/i)?.[0];
  if (og) return attr(og, "content").slice(0, 160);
  return strip(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").slice(0, 160);
}

export function pageAssets(html: string, baseUrl: string, hints: string[] = []): PageAsset[] {
  const h = html.slice(0, 3_000_000);
  const keys = hints.map((x) => normPartNo(x).replace(/[-\s]/g, "")).filter((x) => x.length >= 3);
  const hit = (s: string) => {
    const n = normPartNo(s).replace(/[-\s]/g, "");
    return keys.some((k) => n.includes(k));
  };
  const out = new Map<string, PageAsset>();
  const add = (url: string | undefined, kind: DocKind, label: string, score: number) => {
    if (!url) return;
    const cur = out.get(url);
    if (!cur || cur.score < score) out.set(url, { url, kind, label: label.slice(0, 120), score });
  };
  for (const m of h.matchAll(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::src)?["'][^>]*>/gi)) add(abs(attr(m[0], "content"), baseUrl), "photo", "ページの代表の画像", 60);
  for (const m of h.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const src = attr(tag, "data-src") || attr(tag, "data-original") || attr(tag, "src") || (attr(tag, "srcset").split(",").pop() ?? "").trim().split(/\s+/)[0];
    const u = abs(src, baseUrl);
    // 取り込めない形 (SVG・GIF) と、ページの飾り (見出し・メニュー・ヘッダー・フッター) は除く
    if (!u || /\.(svg|gif)(\?|$)/i.test(u) || /\/(global|common|header|footer|nav)\/|gnav|h\d_txt|no_?image|dummy|placeholder/i.test(u)) continue;
    const alt = attr(tag, "alt");
    const w = Number(attr(tag, "width")) || 0;
    const hgt = Number(attr(tag, "height")) || 0;
    if (/logo|icon|sprite|banner|btn|button|arrow|spacer|blank|loading|\/sns\/|facebook|twitter|instagram|youtube|pagetop/i.test(u + alt)) continue;
    if ((w && w < 120) || (hgt && hgt < 90)) continue;
    const score = (hit(u) || hit(alt) ? 50 : 0) + (w >= 400 ? 15 : 0) + (alt ? 5 : 0) + 10;
    add(u, guessKind(`${alt} ${u}`, "image/"), alt || "商品の画像", score);
  }
  for (const m of h.matchAll(/<a\b[^>]*href\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]{0,400}?)<\/a>/gi)) {
    const href = decode(m[2] ?? m[3] ?? m[4] ?? "");
    if (!/\.pdf(\?|#|$)/i.test(href)) continue;
    const u = abs(href, baseUrl);
    const text = strip(m[5] ?? "") || attr(m[0], "title") || (href.split("/").pop() ?? "");
    const kind = guessKind(`${text} ${href}`, "application/pdf");
    const score = (hit(href) || hit(text) ? 50 : 0) + (kind === "drawing" || kind === "spec" ? 25 : kind === "catalog" ? 10 : 5) + 10;
    add(u, kind, text || "PDF", score);
  }
  return [...out.values()].sort((a, b) => b.score - a.score).slice(0, 30);
}
