/**
 * 一覧の検索の文字の照合 (お客様のご要望 2026-12-11「■16」: お名前の全角・半角のスペースとスペースのあるなしで検索の結果が変わらないように)。
 * ------------------------------------------------------------
 * 「山田　太郎」(全角)・「山田 太郎」(半角)・「山田太郎」(なし) を同じ名前として探す。
 * 全角・半角 (英数字・カタカナ・スペース) は NFKC でそろえ、大文字・小文字を区別しない。
 * 画面 (クライアント)・サーバー・テストから読むため、import をしない
 */

/** 照合用に整える: NFKC・小文字・空白 (全角・半角・タブ・改行) をすべて外す */
export function foldSearchText(s: string | null | undefined): string {
  return String(s ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, "");
}

/** 検索の言葉を空白で分ける (全角の空白も区切り) */
function terms(query: string): string[] {
  return String(query ?? "").normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * 項目 (お名前・フリガナ・番号・住所…) のどれかが検索の言葉に当たるか。
 * - 言葉の空白を外したものが、項目の空白を外したものに含まれる (「山田太郎」→「山田　太郎」・「山田 太郎」→「山田太郎」)
 * - 言葉が空白で 2 つ以上に分かれているときは、どの言葉もいずれかの項目に含まれる (「山田 合志」= お名前と住所)
 * 言葉が空なら true
 */
export function matchesSearch(parts: readonly (string | null | undefined)[], query: string): boolean {
  const q = foldSearchText(query);
  if (!q) return true;
  const folded = parts.map(foldSearchText).filter(Boolean);
  if (folded.some((p) => p.includes(q))) return true;
  const ts = terms(query);
  return ts.length >= 2 && ts.every((t) => folded.some((p) => p.includes(t)));
}
