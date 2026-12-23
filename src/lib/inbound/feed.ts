import type { Database, StoreId, User } from "@/lib/db/types";
import { canSeeInboundMessage } from "@/lib/auth/permissions";

/**
 * 外部から届いたメッセージ (LINE・メール・Slack・Chatwork) の通知の一覧
 * ------------------------------------------------------------
 * お客様のご要望 2026-11-26「Slack や LINE、メールで送信されたメッセージが、システム上で通知として表示されるように」。
 * - 受信の処理 (src/lib/notify/inbound.ts の LINE・Chatwork、src/lib/inbound/slack.ts、src/lib/inbound/mail.ts) が 1 件ずつここに足す。
 *   正本の記録 (やりとり履歴・問い合わせ・LINE グループの保留) はこれまでどおりで、ここは「通知」のための写し (本文は先頭だけ)
 * - 保存先は settings の id = "inbound_feed" (新しい 500 件・30 日。テーブルを増やさない。試験期間の引き継ぎはしない = carryover.ts の RUNTIME_SETTINGS)
 * - 見られる人は permissions.ts の canSeeInboundMessage (届いた店舗の社員と、本部・管理者。お店の決まらないものは本部・管理者だけ)
 * - 画面: ヘッダーのベル (経路ごとに 1 行・確認していない件数。src/app/(app)/layout.tsx) → トースト、一覧 /notices/inbound
 * - 設定 (メールの受信のオン・オフ、Slack のチャンネルの店舗) は settings の id = "inbound_settings" (設定 → 外部連携・AI)
 */

export const INBOUND_FEED_ID = "inbound_feed";
export const INBOUND_SETTINGS_ID = "inbound_settings";
export const INBOUND_MAX_ITEMS = 500;
export const INBOUND_KEEP_DAYS = 30;
/** ベルに出す期間 (日) */
export const INBOUND_BELL_DAYS = 7;
const TEXT_MAX = 600;

export type InboundChannel = "line" | "email" | "slack" | "chatwork";
export const INBOUND_CHANNELS: InboundChannel[] = ["line", "email", "slack", "chatwork"];
export const INBOUND_CHANNEL_LABEL: Record<InboundChannel, string> = { line: "LINE", email: "メール", slack: "Slack", chatwork: "Chatwork" };

export interface InboundItem {
  /** line_<メッセージ ID> / mail_<UIDVALIDITY>_<UID> / slack_<チャンネル>_<ts> / cw_<メッセージ ID> (同じ受信は 1 件) */
  id: string;
  channel: InboundChannel;
  /** 届いた日時 (ISO) */
  at: string;
  /** 送り主 (お客様のお名前・会社名・メールの差出人・Slack のユーザー) */
  from: string;
  /** メールアドレス・LINE のグループ名・Slack のチャンネル名 */
  fromDetail?: string;
  /** メールの件名 */
  subject?: string;
  /** 本文の先頭 */
  text: string;
  /** 知らせる店舗 (hq = 本部・管理者だけ) */
  storeId: StoreId;
  /** 関係する記録の画面 (お客様・案件・問い合わせ・取引先) */
  href?: string;
  /** 記録の説明 (例: お客様 / 案件 O-2026-0012 / 未登録) */
  ref?: string;
  /** 自動送信・メールマガジン (ベルには出さず、一覧だけ) */
  bulk?: boolean;
  /** Slack: 名前を後から入れるための ID */
  slack?: { channel: string; user?: string };
  /**
   * 相手の種類 (お客様 / 仕入先・協力業者 / 関係先 (メールを表示する差出人の一覧の行政・金融機関・取引先など)。
   * お客様のご要望 2026-12-09「お客様とのやり取りと仕入先・協力業者とのやり取りを分かりやすく区別」)
   */
  party?: InboundParty;
  /** メールの送信元を確かめられなかった (転送・送信元の設定のない会社など。なりすましの可能性もあるため一覧に印を出す) */
  unverified?: boolean;
  /**
   * メールサーバーの迷惑メールフィルタで「迷惑メール」フォルダに振り分けられたメール (登録した差出人のメールだけを拾う。
   * お客様のご要望 2026-12-11「■15」: 業務に必要なメールが迷惑メールとして除外されないように)
   */
  junk?: boolean;
  /**
   * 知らせる社員 (空でなければこの社員だけ。仕入先様からの発注の返信 = 発注した社員だけ。お客様のご要望 2026-12-09
   * 「仕入先からの返信については、発注した社員のみに通知」。src/lib/supplier-talk.ts の talkOrderers)
   */
  toUserIds?: string[];
  /** LINE の 1 対 1 のユーザー ID (同じお客様のやり取りを一つの会話としてまとめる) */
  lineUserId?: string;
}

export type InboundParty = "customer" | "supplier" | "other";
export const INBOUND_PARTY_LABEL: Record<InboundParty, string> = { customer: "お客様", supplier: "仕入先・協力業者", other: "関係先" };
export const INBOUND_PARTIES: InboundParty[] = ["customer", "supplier", "other"];

export interface InboundMailState {
  /** メールボックスの UIDVALIDITY (変わったら読み直しの起点を作り直す) */
  uidValidity?: string;
  /** 最後に読んだメールの UID */
  lastUid?: number;
  lastRunAt?: string;
  lastOkAt?: string;
  lastError?: string;
  /** これまでに受け取った件数 */
  received?: number;
  /** 迷惑メールのフォルダ (Xserver の INBOX.Junk など) の読んだところ。登録した差出人のメールだけを拾う (mail.ts)。
   * retry = 添付ファイルを読めなかったメール (次の回に読み直す。3 回まで) */
  junk?: { mailbox: string; uidValidity: string; lastUid: number; retry?: { uid: number; n: number } };
  /**
   * 受信箱・迷惑メール以外のフォルダ (メールソフトの仕分けのルールで移したメール。お客様のご質問 2026-12-14「■2」) の読んだところ。
   * キー = フォルダの場所。ないとき = まだ 1 回も読んでいない (最初の 1 回は今の最後の番号を起点にする)
   */
  folders?: Record<string, { uidValidity: string; lastUid: number; retry?: { uid: number; n: number } }>;
  /**
   * 取り込んだメールの印 (Message-ID などの短いハッシュ。新しい SEEN_MAILS_MAX 件)。迷惑メールのフォルダから受信箱へ移したメール
   * (メールソフトの「迷惑メールではない」= 番号が変わる) を、もう一度記録・取り込みしないため (mail.ts の mailIdentity)
   */
  seen?: string[];
}

/** 取り込んだメールの印を残す数 (1 日に取り込むメールの数より十分に多く) */
export const SEEN_MAILS_MAX = 1500;

/** 取り込んだメールの印を足す (mutate の中で呼ぶ。古いものから消す) */
export function rememberSeenMails(db: Database, keys: readonly string[]): void {
  if (!keys.length) return;
  const v = feedRow(db);
  const cur = v.mail?.seen ?? [];
  const add = keys.filter((k, i) => k && !cur.includes(k) && keys.indexOf(k) === i);
  if (!add.length) return;
  v.mail = { ...(v.mail ?? {}), seen: [...cur, ...add].slice(-SEEN_MAILS_MAX) };
}

export interface SlackSeenChannel {
  name?: string;
  lastAt: string;
  count: number;
}

interface FeedValue {
  items?: InboundItem[];
  mail?: InboundMailState;
  /** Slack の名前の控え (users.info・conversations.info で取得) */
  slackNames?: { users?: Record<string, string>; channels?: Record<string, string> };
  /** 届いたことのある Slack のチャンネル (設定でお店を決める一覧) */
  slackChannels?: Record<string, SlackSeenChannel>;
}

export interface InboundSettings {
  /** 会社のメールボックス (IMAP) の受信を通知する (既定はオフ。管理者が 設定 → 外部連携・AI でオンにする) */
  mailEnabled?: boolean;
  /**
   * 会社のメールに届いた協力業者様の見積書 (添付の PDF・写真) を「届いた見積書」に取り込む (オプション機能「AI によるリフォーム見積の作成」のご契約 2026-11-30)。
   * 既定はオン (false で止める)。メールの受信の通知 (mailEnabled) がオフでも、見積書のメールだけを読み取り専用で確かめる
   */
  quoteMail?: boolean;
  /**
   * 会社のメールに届いた経理のメール (PayPay の決済・入金のお知らせ・仕入先の請求書・Web で受け取る請求書の発行のお知らせ) を取り込む
   * (経理の第 2・第 3 段階のご契約 2026-12-01)。既定はオン (false で止める)。通知 (mailEnabled) がオフでも動く。src/lib/finance-mail.ts
   */
  financeMail?: boolean;
  /**
   * 会社のメールに届いたホームページのお問い合わせのフォームのメールを、問合せ登録の確認待ちに取り込む (お客様のご質問 2026-12-10「■15」。
   * src/lib/inbound/web-form.ts)。既定はオン (false で止める)。通知 (mailEnabled) がオフでも動く
   */
  formMail?: boolean;
  /** Slack のチャンネル → 知らせる店舗 (決めていないチャンネルは本部・管理者だけ) */
  slackStores?: Record<string, StoreId>;
}

function feedValue(db: Pick<Database, "settings">): FeedValue {
  const v = (db.settings ?? []).find((s) => s.id === INBOUND_FEED_ID)?.value;
  return v && typeof v === "object" ? (v as FeedValue) : {};
}

/** mutate の中で書き換える (なければ作る) */
export function feedRow(db: Database, by = "system"): FeedValue {
  let row = db.settings.find((s) => s.id === INBOUND_FEED_ID);
  if (!row) {
    row = { id: INBOUND_FEED_ID, value: { items: [] }, updatedBy: by, updatedAt: new Date().toISOString() };
    db.settings.push(row);
  }
  if (!row.value || typeof row.value !== "object") row.value = { items: [] };
  const v = row.value as FeedValue;
  if (!Array.isArray(v.items)) v.items = [];
  row.updatedAt = new Date().toISOString();
  row.updatedBy = by;
  return v;
}

export function inboundItems(db: Pick<Database, "settings">): InboundItem[] {
  const items = feedValue(db).items;
  return Array.isArray(items) ? items : [];
}

/**
 * 同じメールの記録が一覧にあるか (差出人のアドレス・受け取った日時・件名 (迷惑メールの印を外したもの) が同じ。メールソフトで受信箱と迷惑メールの
 * フォルダのあいだを移したメールは番号が変わるため)。prefix = 記録の ID の始まり (mail_ = 受信箱 / mailj_ = 迷惑メールのフォルダ)
 */
export function hasMailItem(db: Pick<Database, "settings">, fromAddress: string | undefined, at: string, subject: string | undefined, prefix?: string): boolean {
  const addr = (fromAddress ?? "").trim().toLowerCase();
  if (!addr) return false;
  const subj = (subject ?? "").trim() || "(件名なし)";
  return inboundItems(db).some((i) => i.channel === "email" && i.fromDetail === addr && i.at === at && (i.subject ?? "") === subj && (!prefix || i.id.startsWith(prefix)));
}

export function inboundMailState(db: Pick<Database, "settings">): InboundMailState {
  return feedValue(db).mail ?? {};
}

export function slackNames(db: Pick<Database, "settings">): { users: Record<string, string>; channels: Record<string, string> } {
  const n = feedValue(db).slackNames;
  return { users: n?.users ?? {}, channels: n?.channels ?? {} };
}

export function slackSeenChannels(db: Pick<Database, "settings">): Record<string, SlackSeenChannel> {
  return feedValue(db).slackChannels ?? {};
}

/** 届いた見積書のメールの取り込みが動いているか (既定はオン) */
export const quoteMailOn = (set: InboundSettings): boolean => set.quoteMail !== false;
export const financeMailOn = (set: InboundSettings): boolean => set.financeMail !== false;
export const formMailOn = (set: InboundSettings): boolean => set.formMail !== false;

export function inboundSettings(db: Pick<Database, "settings">): InboundSettings {
  const v = (db.settings ?? []).find((s) => s.id === INBOUND_SETTINGS_ID)?.value;
  return v && typeof v === "object" ? (v as InboundSettings) : {};
}

/** 本文を 1 行にそろえて短くする */
export function clipText(text: string, max = TEXT_MAX): string {
  const t = text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** 古いもの (30 日より前) と多すぎる分を消す */
export function trimInbound(items: InboundItem[], now = Date.now()): InboundItem[] {
  const since = new Date(now - INBOUND_KEEP_DAYS * 86_400_000).toISOString();
  const kept = items.filter((i) => i.at >= since).sort((a, b) => a.at.localeCompare(b.at));
  return kept.length > INBOUND_MAX_ITEMS ? kept.slice(kept.length - INBOUND_MAX_ITEMS) : kept;
}

/** 1 件足す (mutate の中で呼ぶ)。同じ ID がすでにあれば足さない (再送・グループのひも付けで同じメッセージをもう一度処理したとき) */
export function addInbound(db: Database, item: InboundItem): boolean {
  const v = feedRow(db);
  if (v.items!.some((i) => i.id === item.id)) return false;
  v.items!.push({ ...item, text: clipText(item.text), subject: item.subject ? clipText(item.subject, 200) : undefined });
  v.items = trimInbound(v.items!);
  return true;
}

/** メールの受信の状態を書く (mutate の中で呼ぶ) */
export function setInboundMailState(db: Database, patch: Partial<InboundMailState>): void {
  const v = feedRow(db);
  v.mail = { ...(v.mail ?? {}), ...patch };
}

/** Slack の名前の控えとチャンネルの一覧を書く (mutate の中で呼ぶ)。名前が分かったら、届いたメッセージの送り主・チャンネル名も直す */
export function setSlackNames(db: Database, names: { users?: Record<string, string>; channels?: Record<string, string> }): void {
  const v = feedRow(db);
  const cur = { users: { ...(v.slackNames?.users ?? {}), ...(names.users ?? {}) }, channels: { ...(v.slackNames?.channels ?? {}), ...(names.channels ?? {}) } };
  v.slackNames = cur;
  for (const [id, name] of Object.entries(names.channels ?? {})) if (v.slackChannels?.[id]) v.slackChannels[id].name = name;
  for (const i of v.items!) {
    if (!i.slack) continue;
    if (i.slack.user && cur.users[i.slack.user]) i.from = cur.users[i.slack.user];
    const ch = cur.channels[i.slack.channel];
    if (ch && i.fromDetail !== "DM") i.fromDetail = `#${ch}`;
  }
}

/** Slack のチャンネルに届いたことを記録する (設定の一覧に出す。mutate の中で呼ぶ) */
export function touchSlackChannel(db: Database, channel: string, at: string, name?: string): void {
  const v = feedRow(db);
  const all = (v.slackChannels ??= {});
  const c = (all[channel] ??= { lastAt: at, count: 0 });
  c.count += 1;
  if (at > c.lastAt) c.lastAt = at;
  if (name) c.name = name;
}

/**
 * その人に知らせる受信 (新しい順)。days 日以内。bulk = true の自動送信のメールは includeBulk のときだけ
 */
export function inboundForUser(db: Pick<Database, "settings">, user: User, opts: { days?: number; includeBulk?: boolean; now?: number } = {}): InboundItem[] {
  const since = opts.days ? new Date((opts.now ?? Date.now()) - opts.days * 86_400_000).toISOString() : "";
  return inboundItems(db)
    .filter((i) => i.at >= since && (opts.includeBulk || !i.bulk) && (i.toUserIds?.length ? i.toUserIds.includes(user.id) : canSeeInboundMessage(user, i.storeId)))
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** ベルの 1 行 (経路ごと)。件数・最新の送り主と本文 */
export interface InboundBellGroup {
  channel: InboundChannel;
  /** supplier = 仕入先・協力業者 / other = 関係先 (行政・金融機関・取引先など) からのメッセージ (お客様のメッセージとは別の行にする) */
  party?: "supplier" | "other";
  items: InboundItem[];
}

export function inboundBellGroups(items: InboundItem[]): InboundBellGroup[] {
  const live = items.filter((i) => !i.bulk);
  return [
    ...INBOUND_CHANNELS.map((channel) => ({ channel, items: live.filter((i) => i.channel === channel && i.party !== "supplier" && i.party !== "other") })),
    ...INBOUND_CHANNELS.map((channel) => ({ channel, party: "supplier" as const, items: live.filter((i) => i.channel === channel && i.party === "supplier") })),
    ...INBOUND_CHANNELS.map((channel) => ({ channel, party: "other" as const, items: live.filter((i) => i.channel === channel && i.party === "other") })),
  ].filter((g) => g.items.length > 0);
}

/** LINE の 1 対 1 を、同じお客様の会話としてまとめるキー (お客様のご要望 2026-12-23「■5」) */
export function lineTalkKey(i: Pick<InboundItem, "channel" | "party" | "lineUserId" | "href" | "from" | "fromDetail">): string | undefined {
  if (i.channel !== "line" || i.party === "supplier") return undefined;
  if (i.lineUserId) return i.lineUserId;
  const m = i.href?.match(/^\/notices\/inbound\/line\/([^/?#]+)/);
  if (m) return decodeURIComponent(m[1]);
  // 以前の通知 (ユーザー ID がない) も、同じ送り主の 1 対 1 を一つの会話にする
  if (i.fromDetail?.includes("LINE (1 対 1)") && i.from) return `from:${i.from}`;
  return undefined;
}

export interface InboundTalkGroup {
  key: string;
  items: InboundItem[];
  latest: InboundItem;
}

/** 同じお客様の LINE を一つの会話にまとめる。まとめられないメッセージはそのまま 1 件 */
export function groupInboundTalks(items: InboundItem[]): ({ kind: "talk"; talk: InboundTalkGroup } | { kind: "item"; item: InboundItem })[] {
  const talks = new Map<string, InboundItem[]>();
  const order: ({ kind: "talk"; key: string } | { kind: "item"; item: InboundItem })[] = [];
  for (const item of items) {
    const key = lineTalkKey(item);
    if (!key) {
      order.push({ kind: "item", item });
      continue;
    }
    if (!talks.has(key)) {
      talks.set(key, []);
      order.push({ kind: "talk", key });
    }
    talks.get(key)!.push(item);
  }
  return order.map((row) => {
    if (row.kind === "item") return row;
    const grouped = talks.get(row.key)!.slice().sort((a, b) => b.at.localeCompare(a.at));
    return { kind: "talk" as const, talk: { key: row.key, items: grouped, latest: grouped[0] } };
  });
}

/** 送り主と本文の 1 行 (ベル・トースト) */
export function inboundLine(i: Pick<InboundItem, "from" | "subject" | "text">): string {
  const body = (i.subject ? `${i.subject} — ${i.text}` : i.text).replace(/\s+/g, " ").trim();
  return `${i.from}: ${body}`.slice(0, 120);
}

/** 経路のメッセージの一覧の画面 */
export function inboundListHref(channel?: InboundChannel, party?: InboundParty): string {
  const p = new URLSearchParams();
  if (channel) p.set("channel", channel);
  if (party) p.set("party", party);
  const q = p.toString();
  return q ? `/notices/inbound?${q}` : "/notices/inbound";
}
