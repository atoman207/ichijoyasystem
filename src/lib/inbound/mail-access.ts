import type { Database, User } from "@/lib/db/types";
import { canManageMailSenders } from "@/lib/auth/permissions";
import { inboundForUser } from "@/lib/inbound/feed";
import { seenSenders } from "@/lib/inbound/senders";

/** メールボックスのメールの番号 (全文を読める ID) か */
export const isMailId = (id: string): boolean => /^(mail|mailj)_\d+_\d+$/.test(id) || /^mailf_[0-9a-f]{8}_\d+_\d+$/.test(id);

export interface MailAccess {
  id: string;
  at: string;
  fromAddress?: string;
  from: string;
  subject?: string;
  /** 登録のない差出人のメール (「メールの確認」に並んでいる) */
  waiting?: boolean;
  /** 関係する記録 (お客様・仕入先の画面) */
  href?: string;
  /** 返信できるか (届いたメッセージに出ているメール) */
  canReply?: boolean;
}

/** 届いたメールの全文を見られるか: 届いたメッセージの一覧で見られる人 / 登録のない差出人のメールは本部・管理者 */
export function mailAccess(db: Pick<Database, "settings">, user: User, id: string): MailAccess | undefined {
  const i = inboundForUser(db, user, { includeBulk: true }).find((x) => x.id === id && x.channel === "email");
  if (i) {
    const addr = i.fromDetail?.includes("@") ? i.fromDetail : undefined;
    return { id, at: i.at, fromAddress: addr, from: i.from, subject: i.subject, href: i.href, canReply: !i.bulk && Boolean(addr) };
  }
  if (!canManageMailSenders(user)) return undefined;
  for (const s of seenSenders(db)) {
    const m = s.mails?.find((x) => x.id === id);
    if (m) return { id, at: m.at, fromAddress: s.address, from: s.name || s.address, subject: m.subject, waiting: true };
  }
  return undefined;
}
