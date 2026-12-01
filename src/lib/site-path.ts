/**
 * 同じサイトの中の場所か (戻り先 returnTo・ログインのあとの next・知らせのボタンのリンク)。import なし (画面・サーバー・proxy・テストで共通)
 * - / で始まり // で始まらない
 * - 制御文字 (タブ・改行など) と \ をどこにも含まない: ブラウザーはタブ・改行を消し、\ を / として読むので、
 *   「/<タブ>/evil.example」「/\evil.example」は //evil.example = 外部のサイトになる
 */
export function isSitePath(v: string | undefined | null): v is string {
  return typeof v === "string" && v.startsWith("/") && !v.startsWith("//") && !/[\x00-\x1f\x7f\\]/.test(v);
}
