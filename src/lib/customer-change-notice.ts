import type { AuditChange, Customer, Database, Message, StoreId, Thread, User } from "@/lib/db/types";
import { isDemoAccount, isReviewAccount } from "@/lib/auth/permissions";
import { ROLE_LABEL } from "@/lib/constants";
import { fieldLabel, fieldValue } from "@/lib/field-labels";
import { CUSTOMER_IMPORTANT_FIELDS } from "@/lib/approval-rules";
import { addAudit, newId, nowIso } from "@/lib/db/store";

/**
 * 顧客情報の変更のお知らせ (お客様のご要望 2026-12-01「■4」)
 * ------------------------------------------------------------
 * 顧客情報の変更は誰でも承認なしですぐに反映する (approval-rules.ts の customerChange = 既定オフ)。かわりに重要な情報
 * (氏名・フリガナ・区分・電話・ほかの電話番号・メール・郵便番号・住所) を変えたときは、社内連絡 (threads) で知らせる:
 * - 店舗スタッフが変更 → 担当店舗 (お客様の店舗) の店長・本部・管理者
 * - 店長が変更 → 本部・管理者
 * - 本部・管理者が変更 → 知らせない (承認もなし)
 * 宛先はメンションする (チャットの「要対応」・プッシュ通知・各自の設定のメール)。見積・受注・顧客の登録は知らせない。
 * 変更の内容 (いつ・誰が・何を・変更前と変更後) は、知らせるかどうかにかかわらず変更履歴 (監査ログ) に残す (actions/customers.ts)
 */

/** 知らせる項目: 承認ルールの重要情報 + ほかの電話番号 (現場で確かめた電話番号を足す・直すことが多いため) */
export const CUSTOMER_NOTICE_FIELDS: readonly string[] = [...CUSTOMER_IMPORTANT_FIELDS, "contacts"];

/** お知らせの社内連絡の件名の頭 (同じお客様の開いているスレッドに続けて書く) */
export const CUSTOMER_NOTICE_PREFIX = "【顧客情報の変更】";

type Actor = Pick<User, "id" | "name" | "role" | "storeId" | "email">;

/** 本部・管理者 (ロールが管理者・本部スタッフ、または所属が本部の店舗) */
function isHqOrAdmin(db: Pick<Database, "stores">, u: Pick<User, "role" | "storeId">): boolean {
  return u.role === "admin" || u.role === "hq_staff" || db.stores.find((s) => s.id === u.storeId)?.kind === "hq";
}

/**
 * 知らせる相手。変更した本人・無効なアカウント・確認用アカウントは除き、変更した人と同じ種類 (社員 / デモ用) だけ。
 * 担当店舗の店長 = その店舗の店長のロールの社員 + 設定 → 店舗 の責任者 (managerUserId)
 */
export function customerChangeRecipients(db: Pick<Database, "users" | "stores">, actor: Actor, customerStoreId: StoreId): User[] {
  if (isHqOrAdmin(db, actor)) return [];
  const demo = isDemoAccount(actor);
  const pool = db.users.filter((u) => u.active && u.id !== actor.id && !isReviewAccount(u) && isDemoAccount(u) === demo && u.signupStatus !== "pending" && u.signupStatus !== "rejected");
  const hq = pool.filter((u) => isHqOrAdmin(db, u));
  if (actor.role === "store_manager") return hq;
  const store = db.stores.find((s) => s.id === customerStoreId);
  const managers = store?.kind === "hq" ? [] : pool.filter((u) => (u.role === "store_manager" && u.storeId === customerStoreId) || (store?.managerUserId && u.id === store.managerUserId));
  const seen = new Set<string>();
  return [...managers, ...hq].filter((u) => (seen.has(u.id) ? false : (seen.add(u.id), true)));
}

/** 画面の案内: この人が重要な情報を変えたときに知らせる相手 (知らせないときは undefined) */
export function customerNoticeAudience(db: Pick<Database, "stores">, actor: Pick<User, "role" | "storeId">): string | undefined {
  if (isHqOrAdmin(db, actor)) return undefined;
  return actor.role === "store_manager" ? "本部・管理者" : "担当店舗の店長・本部・管理者";
}

/** 知らせる変更 (重要な情報だけ。空だった項目に入れる追記は除く) */
export function noticeChanges(changes: AuditChange[], isFillingBlank: (field: string, before: unknown) => boolean): AuditChange[] {
  return changes.filter((c) => CUSTOMER_NOTICE_FIELDS.includes(c.field) && !isFillingBlank(c.field, c.before));
}

/** お知らせの本文 (変更前 → 変更後) */
export function customerNoticeBody(db: Pick<Database, "stores">, actor: Actor, c: Pick<Customer, "code" | "name" | "storeId">, changes: AuditChange[], reason?: string): string {
  const store = db.stores.find((s) => s.id === c.storeId)?.name ?? "";
  const lines = changes.map((x) => `・${fieldLabel("customer", x.field)}: ${fieldValue(x.field, x.before)} → ${fieldValue(x.field, x.after)}`);
  return [
    `${actor.name} さん (${ROLE_LABEL[actor.role] ?? actor.role}) が顧客情報を変更しました。変更はすでに反映されています。`,
    `お客様: ${c.code} ${c.name} 様${store ? ` (${store})` : ""}`,
    ...lines,
    ...(reason ? [`理由: ${reason}`] : []),
    "変更前と変更後は、顧客の画面の「変更履歴」でも確かめられます。",
  ].join("\n");
}

/**
 * 顧客情報の変更を社内連絡で知らせる (mutate の中で呼ぶ)。知らせる相手・変更がなければ何もしない (undefined)。
 * 同じお客様の開いているお知らせのスレッドがあれば返信として足す。返り値で、保存の後に mentionNotices → sendAndRecord を呼ぶ
 */
export function addCustomerChangeNotice(db: Database, actor: Actor, c: Customer, changes: AuditChange[], opts: { reason?: string; now?: string } = {}): { thread: Thread; message: Message } | undefined {
  if (!changes.length) return undefined;
  const to = customerChangeRecipients(db, actor, c.storeId);
  if (!to.length) return undefined;
  const now = opts.now ?? nowIso();
  const mentions = to.map((u) => u.id);
  const title = `${CUSTOMER_NOTICE_PREFIX}${c.code} ${c.name} 様`;
  let th = db.threads.find((t) => t.status === "open" && t.kind === "notice" && t.relatedType === "customer" && t.relatedId === c.id && t.title.startsWith(CUSTOMER_NOTICE_PREFIX));
  if (!th) {
    th = { id: newId("th"), title, kind: "notice", storeId: c.storeId, createdBy: actor.id, participants: [...new Set([actor.id, ...mentions])], relatedType: "customer", relatedId: c.id, relatedLabel: c.name, status: "open", createdAt: now, updatedAt: now };
    db.threads.push(th);
  } else {
    th.title = title;
    th.relatedLabel = c.name;
    th.participants = [...new Set([...th.participants, actor.id, ...mentions])];
    th.updatedAt = now;
  }
  const message: Message = { id: newId("msg"), threadId: th.id, userId: actor.id, body: customerNoticeBody(db, actor, c, changes, opts.reason), at: now, mentions };
  db.messages.push(message);
  addAudit(db, {
    userId: actor.id,
    action: "create",
    entity: "thread",
    entityId: th.id,
    entityLabel: th.title,
    summary: `顧客情報の変更を社内連絡で知らせました (${changes.map((x) => fieldLabel("customer", x.field)).join("・")} / 宛先: ${to.map((u) => u.name).join("・")})`,
    storeId: c.storeId,
  });
  return { thread: th, message };
}
