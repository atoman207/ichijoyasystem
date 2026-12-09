import type { Database, FaxAiResult, FaxMessage, StoreId, User } from "@/lib/db/types";
import { canTriageFax, canViewFax } from "@/lib/auth/permissions";
import { poOrderers } from "@/lib/supplier-talk";

/**
 * 受信 FAX の「未対応」と通知 (お客様のご要望 2026-12-08「■8 FAX 受信時の運用」)
 * ------------------------------------------------------------
 * - 店舗あての FAX は、その店舗の社員全員が見て、全員の未対応 (ヘッダーの数字・ベル) に出る
 * - 店舗の誰か 1 人が「対応済み」を押すと (FaxMessage.checkedAt)、ほかの社員の未対応からも消える
 * - 店舗を判別できない FAX (振り分け待ち) は本部・管理者の未対応に出し、店舗に振り分けると店舗の社員へ移る
 * - 広告・営業 (AI の判定) と「不要」に仕分けた FAX は知らせない。AI の判定の前は知らせない (広告を知らせないため)
 * - プッシュ通知 (スマートフォン) は 発注書への回答 と 見積書 だけ (faxPushPlan。同じ店舗に二度送らない)
 * 紙への自動の印刷はしない (必要なものを画面で選んで印刷する)。import は型と permissions.ts だけ (テストで直接読む)
 */

/** 振り分け待ち (店舗を判別できない受信 FAX) */
export function isUnrouted(f: Pick<FaxMessage, "direction" | "storeBy" | "storeId">): boolean {
  return f.direction === "inbound" && !f.storeBy && f.storeId === "hq";
}

/** 対応が要る受信 FAX (不要・広告・対応済み・AI の判定待ちを除く) */
export function faxNeedsAction(f: FaxMessage): boolean {
  return f.direction === "inbound" && f.triage !== "junk" && !f.checkedAt && !f.aiPending && f.ai?.label !== "ad";
}

/** AI の判定で見積書の FAX か (業務関連・書類の種類に「見積」) */
export function isQuoteAi(ai: FaxAiResult | undefined): boolean {
  return Boolean(ai && !ai.error && ai.label === "business" && /見積|内訳/.test(`${ai.documentType} ${ai.summary}`.slice(0, 400)) && !/請求書|注文請書|納期/.test(ai.documentType ?? ""));
}

export interface FaxAttention {
  /** 自分の店舗あて (と自分が担当) の未対応の受信 FAX */
  store: FaxMessage[];
  /** 振り分け待ち (本部・管理者だけ) */
  sort: FaxMessage[];
  /** 自分が送って失敗した送信 (自動の再送の予定のないもの) */
  failed: FaxMessage[];
}

export function faxAttention(db: Pick<Database, "faxMessages">, user: User): FaxAttention {
  const list = db.faxMessages ?? [];
  const sorter = canTriageFax(user);
  const store: FaxMessage[] = [];
  const sort: FaxMessage[] = [];
  for (const f of list) {
    if (!faxNeedsAction(f) || !canViewFax(user, f)) continue;
    if (isUnrouted(f)) {
      if (sorter) sort.push(f);
    } else if (f.storeId === user.storeId || f.assignedUserId === user.id) store.push(f);
  }
  const failed = list.filter((f) => f.direction === "outbound" && f.userId === user.id && (f.status === "failed" || f.status === "unknown") && !f.nextRetryAt);
  return { store, sort, failed };
}

export type FaxPushKind = "po_reply" | "quote";

/** プッシュ通知で知らせる種類 (発注書への回答・見積書)。ほかの FAX は画面の通知だけ */
export function faxPushKind(f: FaxMessage): FaxPushKind | undefined {
  if (f.direction !== "inbound" || f.triage === "junk" || f.aiPending || !f.ai || f.ai.label === "ad") return undefined;
  if (f.purchaseOrderId) return "po_reply";
  if (isQuoteAi(f.ai)) return "quote";
  return undefined;
}

export interface FaxPushPlan {
  kind: FaxPushKind;
  /** 送った印 (店舗の ID。振り分け待ちは "sort") */
  scope: StoreId | "sort";
  userIds: string[];
  title: string;
  body: string;
  url: string;
}

/**
 * プッシュ通知の宛先と文。店舗あて = その店舗の社員 (と担当者)、振り分け待ち = 本部・管理者。
 * 同じ宛先 (scope) にはもう送っていれば null (振り分けたあとは、振り分けた店舗に改めて送る)。対応済みの FAX は送らない
 */
export function faxPushPlan(db: Pick<Database, "users" | "suppliers" | "purchaseOrders" | "stores"> & Partial<Pick<Database, "deliveries" | "faxMessages">>, f: FaxMessage): FaxPushPlan | null {
  const kind = faxPushKind(f);
  if (!kind || f.checkedAt) return null;
  const scope: StoreId | "sort" = isUnrouted(f) ? "sort" : f.storeId;
  if (f.events.some((e) => e.kind === "notify" && e.storeId === scope)) return null;
  const po = f.purchaseOrderId ? db.purchaseOrders.find((p) => p.id === f.purchaseOrderId) : undefined;
  // 発注書への回答は、発注した社員だけに知らせる (お客様のご要望 2026-12-09「仕入先からの返信については、発注した社員のみに通知」)。
  // 発注した社員が FAX を見られない・いないときは、これまでどおり店舗の社員
  const orderers = kind === "po_reply" && po ? poOrderers({ users: db.users, deliveries: db.deliveries ?? [], faxMessages: db.faxMessages ?? [] }, po).filter((id) => db.users.some((u) => u.id === id && canViewFax(u, f))) : [];
  const users = orderers.length ? db.users.filter((u) => orderers.includes(u.id)) : db.users.filter((u) => u.active && canViewFax(u, f) && (scope === "sort" ? canTriageFax(u) : u.storeId === f.storeId || u.id === f.assignedUserId));
  if (!users.length) return null;
  const from = f.remoteName ?? db.suppliers.find((s) => s.id === f.supplierId)?.name ?? f.ai?.senderName ?? "送信元不明";
  const store = db.stores.find((s) => s.id === f.storeId);
  const what = kind === "po_reply" ? `発注書${po ? ` ${po.number}` : ""}への回答` : "見積書";
  const title = `【FAX】${what} (${from})`;
  const where = orderers.length ? "発注した社員あて" : scope === "sort" ? "店舗を判別できないため、振り分けてください" : `${store?.name ?? ""}あて`;
  const body = [where, f.ai?.summary ?? f.ai?.documentType ?? ""].filter(Boolean).join(" / ").slice(0, 180);
  return { kind, scope, userIds: users.map((u) => u.id), title, body, url: `/fax/${f.id}` };
}
