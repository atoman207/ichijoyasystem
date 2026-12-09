/**
 * 追加したチャンネル (グループ) のアイコンの文字と色
 * ------------------------------------------------------------
 * お客様のご要望 (2026-12-09「■6」): 新しく作ったグループのアイコンが「#」だけで見分けにくい。
 * 画像を登録していないグループは、名前の先頭の 1 文字をアイコンにする (「整理整頓」→「整」)。
 * 色はグループごとに決まる (同じグループはいつも同じ色)。画像を登録すれば画像が優先 (parts.tsx の ChannelIcon)。
 * import なし (画面とテストで共通)
 */

/** 名前の先頭の記号・空白 (「#」「【」「・」など) を飛ばした最初の 1 文字。英字は大文字。なければ空 */
export function channelInitial(name: string | undefined): string {
  const t = (name ?? "").normalize("NFKC").replace(/^[\s#＃@＠・･\-‐ー−_.,、。!！?？*＊/／\\|「」『』【】\[\]()（）{}<>〈〉《》"'`~〜:：;；+=&%$^]+/u, "");
  const ch = Array.from(t)[0] ?? "";
  // 絵文字などの記号だけの名前は文字にしない (# のまま)
  if (!ch || !/[\p{L}\p{N}]/u.test(ch)) return "";
  return ch.toUpperCase();
}

/** グループの色 (白い文字が読める濃さの 10 色から、ID で決める) */
export const CHANNEL_INITIAL_COLORS = ["#0f766e", "#7c3aed", "#b45309", "#be123c", "#1d4ed8", "#4d7c0f", "#a21caf", "#0e7490", "#c2410c", "#4338ca"] as const;

export function channelInitialColor(key: string | undefined): string {
  const k = key ?? "";
  let h = 0;
  for (const c of Array.from(k)) h = (h * 31 + (c.codePointAt(0) ?? 0)) >>> 0;
  return CHANNEL_INITIAL_COLORS[h % CHANNEL_INITIAL_COLORS.length];
}
