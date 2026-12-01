/**
 * 操作の結果の知らせ (?msg=) にボタンのリンクを付ける (お客様のご要望 2026-11-26「■8 日程登録後の予定表への遷移」)。
 * msg の文の最後に「[[ボタンの名前]](/同じサイトの場所)」を付け、トースト (src/components/ui/Toaster.tsx) がボタンにする。
 * 別の検索の値にしないのは、画面が戻り先 (returnTo) を作るときに msg・err だけを外しているため (別の値だと次の知らせに古いリンクが付く)。
 * import は site-path.ts だけ (サーバー・ブラウザーの両方)。知らせの文は URL から誰でも作れるので、リンクは同じサイトの場所だけ
 */
import { isSitePath } from "./site-path";

const LINK_RE = /\s*\[\[([^\]\n]{1,30})\]\]\((\/[^\s)]*)\)\s*$/;

/** 文の最後にリンクの印を付ける */
export function msgWithLink(msg: string, link?: { href: string; label: string }): string {
  if (!link || !isSitePath(link.href)) return msg;
  return `${msg} [[${link.label.replace(/[[\]\n]/g, "")}]](${link.href.replace(/[\s)]/g, encodeURIComponent)})`;
}

/** 文とリンクに分ける (印がなければリンクなし) */
export function splitMsgLink(msg: string): { text: string; link?: { href: string; label: string } } {
  const m = msg.match(LINK_RE);
  if (!m || !isSitePath(m[2])) return { text: msg };
  return { text: msg.slice(0, m.index).trimEnd(), link: { label: m[1], href: m[2] } };
}

/**
 * 予定表の週の表示 (その日を含む週・その店舗。店舗がなければ見る人の初期表示の店舗 = src/lib/schedule-default.ts)。
 * ほかの画面から予定表へ移るときはすべてこの形で開く (お客様のご要望 2026-12-01「■1」: 「予定を見る」などは該当店舗の週の表示)。
 * highlightId = 目印を付けて見える位置まで動かす予定 (予定表の hl。予定の小さな画面は開かない)
 */
export function scheduleWeekHref(date: string, storeId?: string, highlightId?: string): string {
  const q = new URLSearchParams({ view: "week", date });
  if (storeId) q.set("store", storeId);
  if (highlightId) q.set("hl", highlightId);
  return `/schedule?${q.toString()}`;
}

/** 予定の店舗 (全社共通の予定は店舗を決めない = 見る人の初期表示の店舗。全社共通の予定はどの店舗の予定表にも出る) */
export function eventStoreOf(e: { storeId?: string; companyWide?: boolean }): string | undefined {
  return e.companyWide ? undefined : e.storeId || undefined;
}

/** 予定の週の予定表 (その予定の店舗・その予定に目印) */
export function eventWeekHref(e: { id: string; date: string; storeId?: string; companyWide?: boolean }): string {
  return scheduleWeekHref(e.date, eventStoreOf(e), e.id);
}

/**
 * 日程を登録・変更したあとの「予定表で確認」 (いくつもの日程のときは引き取りの日 → いちばん早い日)。
 * その日を含む週の、その店舗の予定表で開く (お客様のご要望 2026-12-01「■1」。以前 (2026-11-29) は日の表示)。highlightId = 登録した予定に目印
 */
export function scheduleCheckLink(dates: { date?: string; pickup?: boolean }[], storeId?: string, highlightId?: string): { href: string; label: string } | undefined {
  const ok = dates.filter((d): d is { date: string; pickup?: boolean } => Boolean(d.date && /^\d{4}-\d{2}-\d{2}$/.test(d.date)));
  if (!ok.length) return undefined;
  const pickups = ok.filter((d) => d.pickup).map((d) => d.date).sort();
  const date = pickups[0] ?? ok.map((d) => d.date).sort()[0];
  return { href: scheduleWeekHref(date, storeId, highlightId), label: "予定表で確認" };
}
