/**
 * 予定の Web 会議の URL (Zoom など。import なし。予定表・予定の画面・テストが使う)
 * ------------------------------------------------------------
 * お客様のご質問 2026-12-08「⑦ Zoom 会議の URL」: これまではスプレッドシートの予定表の当日の予定に URL を貼り、各店舗から参加していた。
 * 新システムでは、会議の予定 (全社共通にすると全店舗の予定表に出る) のメモに URL を貼ると、予定を押した画面に「Zoom に参加する」のボタンを出す。
 * 予定表から移行した会議は店舗ごとの予定に分かれ、URL は本部の予定 (光子さんの欄) のメモにしかないため、
 * 同じ日・同じ開始時刻の会議の予定に URL があれば、その URL も使う (sameMeetingUrl)。
 */

export interface MeetingLink {
  url: string;
  /** Zoom / Google Meet / Microsoft Teams / Web 会議 */
  service: string;
}

const URL_RE = /https?:\/\/[^\s"'<>（）「」、。]+/gi;

const SERVICES: [RegExp, string][] = [
  [/(^|\.)zoom\.us$|(^|\.)zoom\.com$/i, "Zoom"],
  [/(^|\.)meet\.google\.com$/i, "Google Meet"],
  [/(^|\.)teams\.microsoft\.com$|(^|\.)teams\.live\.com$/i, "Microsoft Teams"],
  [/(^|\.)webex\.com$/i, "Webex"],
];

/** 文の中の Web 会議の URL (Zoom・Google Meet・Teams・Webex。ほかの URL は会議とみなさない)。同じ URL は 1 回 */
export function meetingLinks(text: string | undefined | null): MeetingLink[] {
  if (!text) return [];
  const out: MeetingLink[] = [];
  for (const m of text.normalize("NFKC").matchAll(URL_RE)) {
    const url = m[0].replace(/[).,]+$/, "");
    let host = "";
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      host = u.hostname;
    } catch {
      continue;
    }
    const service = SERVICES.find(([re]) => re.test(host))?.[1];
    if (!service || out.some((x) => x.url === url)) continue;
    out.push({ url, service });
  }
  return out;
}

type EventLike = { id: string; date: string; startTime?: string; kind: string; title: string; memo?: string; location?: string };

/** 予定のメモ・場所に書いた会議の URL */
export const eventMeetingLinks = (e: Pick<EventLike, "memo" | "location">): MeetingLink[] => meetingLinks([e.memo, e.location].filter(Boolean).join("\n"));

/** 会議の予定か (種類が会議、または件名に「ズーム」「Zoom」「会議」「ミーティング」) */
export const isMeetingEvent = (e: Pick<EventLike, "kind" | "title">): boolean => e.kind === "meeting" || /ズーム|zoom|会議|ミーティング|mtg/i.test(e.title.normalize("NFKC"));

/**
 * この予定で使う会議の URL: 予定のメモ・場所 → (会議の予定なら) 同じ日・同じ開始時刻の会議の予定のメモの URL
 * (移行した会議は店舗ごとの予定に分かれ、URL は 1 つの予定にしかない)。見られる予定だけを渡す
 */
export function meetingLinksOf(e: EventLike, sameDay: readonly EventLike[]): { links: MeetingLink[]; from?: string } {
  const own = eventMeetingLinks(e);
  if (own.length) return { links: own };
  if (!isMeetingEvent(e) || !e.startTime) return { links: [] };
  for (const o of sameDay) {
    if (o.id === e.id || o.date !== e.date || o.startTime !== e.startTime || !isMeetingEvent(o)) continue;
    const links = eventMeetingLinks(o);
    if (links.length) return { links, from: o.id };
  }
  return { links: [] };
}
