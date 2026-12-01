/**
 * ログインのあとの最初の画面 (お客様のご要望 2026-12-01「ログイン後の初期画面は予定表」)
 * ------------------------------------------------------------
 * - ログインのあと (行き先の指定がないとき)・ホーム画面のアプリ (start_url = /login) を開いたとき・
 *   ログイン済みで公開ホーム (/home)・新規登録を開いたとき → 予定表 (LANDING_PATH)
 * - ログイン済みの人がブックマーク・アドレスバー・ほかのアプリのリンクから / を開いたときも予定表 (`opensHomeFromOutside`)
 * - ホーム (/ = ダッシュボード) はメニューの「ホーム」・ロゴからこれまでどおり開く (画面の中の移動は文書の読み込みではない)。
 *   ホームで読み込み直したとき・システムの中のリンクを新しいタブで開いたときもホームのまま
 * import は site-path.ts だけ (proxy.ts・session.ts・テストで共通)
 */
import { isSitePath } from "./site-path";

/** 最初の画面 = 予定表 (表示の店舗・週は予定表の初期表示 schedule-default.ts のまま) */
export const LANDING_PATH = "/schedule";

/**
 * ログインのあとの移動先。同じサイト内のパスだけを許可する (//example.com などの外部 URL・改行・/login は拒否)。
 * 指定がない・/ (ホーム)・使えない値は最初の画面 = 予定表
 */
export function nextAfterLogin(next: string | undefined | null): string {
  const v = String(next ?? "");
  // 制御文字 (タブ・改行など)・\ も拒否 (src/lib/site-path.ts。「/<タブ>/evil.example」はブラウザーが //evil.example と読む)
  if (!isSitePath(v) || v.startsWith("/login")) return LANDING_PATH;
  if (v === "/") return LANDING_PATH;
  return v;
}

/** ヘッダーを読むだけの形 (Headers・テストの Map) */
interface HeaderLike {
  get(name: string): string | null | undefined;
}

/**
 * ログイン済みの人の / (検索の文字なし) の読み込みが「外から開いた」ものか。
 * - 画面の中の移動 (Next.js のリンク・先読み) は文書の読み込みではない (Sec-Fetch-Dest: empty・RSC のヘッダー) → ホームのまま
 * - 読み込み直し (Cache-Control: max-age=0 / no-cache) → ホームのまま
 * - Sec-Fetch-Site = none (ブックマーク・アドレスバー・ホーム画面のアイコン) / cross-site (ほかのサイト・アプリのリンク) → 外から
 * - Sec-Fetch-Site を送らない古いブラウザーは、Referer がないときだけ外から
 */
export function opensHomeFromOutside(h: HeaderLike): boolean {
  const dest = h.get("sec-fetch-dest");
  if (dest) {
    if (dest !== "document") return false;
  } else if (h.get("rsc") || h.get("next-router-state-tree") || !/text\/html/i.test(h.get("accept") ?? "")) {
    return false;
  }
  if (/max-age=0|no-cache/i.test(h.get("cache-control") ?? "") || /no-cache/i.test(h.get("pragma") ?? "")) return false;
  const site = h.get("sec-fetch-site");
  if (site) return site === "none" || site === "cross-site";
  return !h.get("referer");
}
