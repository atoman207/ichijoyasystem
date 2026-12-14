"use server";

import { revalidatePath } from "next/cache";
import { addAudit, getDb, newId } from "@/lib/db/store";
import type { CommLog, Database, StoreId, User } from "@/lib/db/types";
import { canSeeAllStores, canSeeInboundMessage } from "@/lib/auth/permissions";
import { mailConfig } from "@/lib/notify/config";
import { sendAndRecord, type Outgoing } from "@/lib/notify/send";
import type { MailAttachment } from "@/lib/notify/channels";
import { inboundItems } from "@/lib/inbound/feed";
import { matchMailSender, type MailSenderMatch } from "@/lib/inbound/mail-record";
import { dropSeenSenders, mailSenderOf, mailSenders, ownDomainsOf, writeMailSenders, MAIL_SENDERS_ID, MAIL_SENDERS_MAX } from "@/lib/inbound/senders";
import { MAIL_BODY_MAX, MAIL_SUBJECT_MAX, MAIL_TO_MAX, cleanMailFileName, mailFilesProblem, parseMailRecipients, replyRegisterPlan } from "@/lib/mail-compose";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { caseCommAnchor } from "@/lib/case-comms";
import { requireActionUser, str } from "./guards";

/**
 * 通常のメールを送る (お客様のご質問 2026-12-11「■14」。画面は /mail/new)。
 * - 送信元は会社のメール (SMTP の送信元)。宛先は 5 件まで・1 通ずつ別々に送る (ほかの宛先は相手に見えない)
 * - 送ったメールは送信履歴 (deliveries)。お客様・先方の担当者・仕入先のアドレスなら、その相手のやりとり履歴にも残す
 * - 登録のない相手に送ったときは、返信が「届いたメッセージ」に表示されるように、そのアドレスを「メールを表示する差出人」に登録する
 *   (チェックを外せば登録しない。2026-12-10「■15」の、登録した差出人のメールだけを表示する決まりのため)。
 *   自社のドメイン (社員・会社のアドレス) と登録済みのアドレスは登録しない。一覧の上限 (MAIL_SENDERS_MAX) を超える分は登録せず、そう知らせる
 * - 画面の入力を消さないように redirect せず結果を返す。一部の宛先に送れなかったときは failed に送れなかった宛先 (画面は宛先の欄をその宛先だけにする)
 */
export type MailSendResult = { ok: true; message: string; failed?: string[] } | { ok: false; error: string };

const storeOf = (user: User, m: MailSenderMatch): StoreId => (m.customer?.storeId ?? (canSeeAllStores(user) ? "hq" : user.storeId)) as StoreId;

export async function sendOrdinaryMail(formData: FormData): Promise<MailSendResult> {
  const user = await requireActionUser();
  const { list: to, bad, tooMany } = parseMailRecipients(str(formData, "to"));
  if (bad.length) return { ok: false, error: `メールアドレスの形が正しくない宛先があります: ${bad.slice(0, 3).join("、")}` };
  if (tooMany) return { ok: false, error: `宛先は ${MAIL_TO_MAX} 件までです。` };
  if (!to.length) return { ok: false, error: "宛先のメールアドレスを入力してください。" };
  const subject = str(formData, "subject").replace(/[\r\n]+/g, " ").trim();
  if (!subject) return { ok: false, error: "件名を入力してください。" };
  if (subject.length > MAIL_SUBJECT_MAX) return { ok: false, error: `件名は ${MAIL_SUBJECT_MAX} 文字までです。` };
  const body = (formData.get("body")?.toString() ?? "").replace(/\r\n/g, "\n");
  if (!body.trim()) return { ok: false, error: "本文を入力してください。" };
  if (body.length > MAIL_BODY_MAX) return { ok: false, error: `本文は ${MAIL_BODY_MAX.toLocaleString()} 文字までです。` };
  const files = formData.getAll("files").filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f && (f as File).size > 0);
  const fileProblem = mailFilesProblem(files.map((f) => ({ name: f.name, size: f.size })));
  if (fileProblem) return { ok: false, error: fileProblem };
  const cfg = mailConfig();
  if (!cfg) return { ok: false, error: "メールの送信設定がないため送れません (設定 → 外部連携・AI)。" };

  // 返信のときは、元のメールを見られる人だけ (返信の記録に元のメールの ID を残す)
  const replyId = str(formData, "replyId");
  const db0 = getDb();
  if (replyId) {
    const item = inboundItems(db0).find((i) => i.id === replyId);
    if (!item || !(item.toUserIds?.length ? item.toUserIds.includes(user.id) : canSeeInboundMessage(user, item.storeId))) return { ok: false, error: "返信する元のメールが見つかりません。" };
  }

  // 案件の画面から送るメール (お客様のご要望 2026-12-14「■11」): 案件のやりとりに残し、案件の画面の「送ったメール」に出す
  const caseId = str(formData, "caseId");
  const anchor = caseId ? caseCommAnchor(db0, caseId) : null;
  if (caseId && (!anchor || !canEditCaseStore(user, anchor.rec.storeId))) return { ok: false, error: "メールを付ける案件が見つかりません。案件の画面からもう一度お試しください。" };

  const attachments: MailAttachment[] = [];
  for (const f of files) attachments.push({ filename: cleanMailFileName(f.name), contentType: f.type || "application/octet-stream", base64: Buffer.from(await f.arrayBuffer()).toString("base64") });
  const matches = new Map(to.map((a) => [a, matchMailSender(db0, a)] as const));
  const outs: Outgoing[] = to.map((a) => {
    const m = matches.get(a)!;
    const who = m.customer ?? m.supplier;
    return { channel: "email", to: a, toLabel: who?.name ?? m.entry?.name ?? m.staff?.name, subject, body, attachments: attachments.length ? attachments : undefined, purpose: "message", ...(anchor ? { relatedType: anchor.type, relatedId: anchor.rec.id } : { relatedType: m.customer ? ("customer" as const) : m.supplier ? ("supplier" as const) : undefined, relatedId: who?.id }) };
  });
  const register = str(formData, "registerReply") === "on";
  // 自社のドメイン (送信元・会社のメールボックス・SMTP のアカウント)。社員のアドレスに送っても差出人に登録しない
  const ownDomains = ownDomainsOf([cfg.provider === "smtp" ? cfg.user : undefined, cfg.from, process.env.MAIL_FROM, process.env.INBOUND_MAIL_USER, process.env.SMTP_USER]);
  const fileNote = attachments.length ? `\n\n(添付: ${attachments.map((a) => a.filename).join("、")})` : "";
  const registered: string[] = [];
  const notRegistered: string[] = []; // 一覧の上限で登録できなかった宛先

  const deliveries = await sendAndRecord(outs, user.id, (db: Database, ds) => {
    const now = new Date().toISOString();
    registered.length = 0; // 送信履歴の記録に失敗して書き直すときに重ねない
    notRegistered.length = 0;
    const senders = mailSenders(db);
    const unknown: string[] = [];
    for (const d of ds) {
      if (d.status !== "sent") continue;
      const m = matches.get(d.recipient) ?? {};
      if (m.customer || m.supplier || anchor) {
        // 案件のメールは案件のお客様のやりとり履歴に (仕入先・協力業者あてはその会社にも)。宛先のアドレスが登録と違っても残す
        const log: CommLog = {
          id: newId("cl"),
          customerId: anchor?.rec.customerId ?? m.customer?.id,
          supplierId: m.customer ? undefined : m.supplier?.id,
          storeId: (anchor?.rec.storeId ?? storeOf(user, m)) as StoreId,
          channel: "email",
          direction: "outbound",
          subject,
          body: `${body}${fileNote}`.slice(0, 8000),
          at: now,
          userId: user.id,
          deliveryId: d.id,
          ...(anchor ? { relatedType: anchor.type, relatedId: anchor.rec.id } : {}),
          ...(anchor && d.recipient !== (db.customers.find((c) => c.id === anchor.rec.customerId)?.email ?? "") ? { contactName: (d.recipientLabel ?? d.recipient).slice(0, 60) } : {}),
        };
        db.commLogs.push(log);
      }
      if (!m.customer && !m.supplier && !m.entry && !m.staff) unknown.push(d.recipient);
    }
    if (register && unknown.length) {
      const plan = replyRegisterPlan(unknown, { ownDomains, known: (a) => Boolean(mailSenderOf(senders, a)), room: MAIL_SENDERS_MAX - senders.length });
      const store = db.stores.find((s) => s.id === user.storeId);
      for (const a of plan.add) {
        senders.push({ address: a, name: a, kind: "other", storeId: store && store.kind !== "hq" ? store.id : undefined, note: `${user.name} さんがメールを送った相手 (返信を表示するため、送信のときに登録)`, addedBy: user.id, addedAt: now });
        registered.push(a);
      }
      notRegistered.push(...plan.full);
    }
    if (registered.length) {
      writeMailSenders(db, senders, user.id);
      dropSeenSenders(db, registered);
      addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAIL_SENDERS_ID, entityLabel: "メールを表示する差出人", summary: `メールを送った相手を差出人に登録: ${registered.join("、")}`, changes: registered.map((a) => ({ field: "mailSender", before: "", after: a })) });
    }
    const sent = ds.filter((x) => x.status === "sent").map((x) => x.recipient);
    if (sent.length) addAudit(db, { userId: user.id, action: "send", entity: "delivery", entityId: ds[0].id, entityLabel: subject.slice(0, 60), summary: `メールを送信: ${sent.join("、")}「${subject.slice(0, 60)}」${attachments.length ? ` (添付 ${attachments.length} つ)` : ""}${replyId ? " (届いたメールへの返信)" : ""}` });
  });

  revalidatePath("/mail/new");
  revalidatePath("/mail/sent");
  if (anchor) revalidatePath(`/cases/${anchor.caseId}`);
  const sent = deliveries.filter((d) => d.status === "sent");
  const failed = deliveries.filter((d) => d.status === "failed");
  if (!sent.length) {
    const why = failed[0]?.error ?? "メールの送信設定がありません";
    return { ok: false, error: `送信できませんでした: ${why}` };
  }
  const parts = [`${sent.map((d) => d.recipientLabel && d.recipientLabel !== d.recipient ? `${d.recipientLabel} (${d.recipient})` : d.recipient).join("、")} にメールを送りました。`];
  if (failed.length) parts.push(`${failed.map((d) => d.recipient).join("、")} には送れませんでした (${failed[0].error ?? "原因不明"})。`);
  if (registered.length) parts.push("返信は「届いたメッセージ」に表示します。");
  if (notRegistered.length) parts.push(`「メールを表示する差出人」が上限 (${MAIL_SENDERS_MAX} 件) のため、${notRegistered.join("、")} は登録できませんでした。返信を表示するには、届いたメッセージ →「メールを表示する差出人」で使わない差出人を外してから登録してください。`);
  return { ok: true, message: parts.join(""), ...(failed.length ? { failed: failed.map((d) => d.recipient) } : {}) };
}
