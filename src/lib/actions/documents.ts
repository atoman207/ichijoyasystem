"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, newId, nowIso } from "@/lib/db/store";
import type { User } from "@/lib/db/types";
import { toDateKey } from "@/lib/format";
import { CHANNEL_LABEL } from "@/lib/constants";
import { canEditCaseStore } from "@/lib/auth/permissions";
import { renderTarget } from "@/lib/doc-print";
import { parseSendDoc, sendDocInfo, type SendDocTarget } from "@/lib/doc-send";
import { isEmail } from "@/lib/notify/channels";
import { lineConfig, mailConfig } from "@/lib/notify/config";
import { markSent } from "@/lib/invoice-send";
import { docLink } from "@/lib/notify/doc-link";
import { sendAndRecord, type Outgoing } from "@/lib/notify/send";
import { buildProposalPdf, PROPOSAL_ATTACH_MAX, proposalKey, proposalOptions } from "@/lib/proposal";
import { choice, fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 帳票 (見積書・請求書・納品書・領収書) をお客様へ送る (メール: PDF を添付 / LINE: 期限つきの PDF のリンク)。
 * 帳票の送信の画面 (/docs/send。お客様のご要望 2026-12-13「■3」) から呼ぶ: doc = q:<見積> / i:<請求書> / d:<受注 = 納品書> / r:<領収書>。
 * 送れたら、やりとり履歴 (案件の「やりとり」)・送信履歴・変更履歴に残し、見積は「送付済」、請求書は送付の状況を記録する。
 * 送信の設定がないとき・送れなかったときは何も変えない (手渡し・郵送は「送付の記録」で残す)
 */
export async function sendDocumentMessage(formData: FormData) {
  const user = await requireActionUser();
  const target = parseSendDoc(str(formData, "doc"));
  if (!target) fail("/", "送る帳票が正しくありません。");
  await sendDocCore(user, target, formData);
}

async function sendDocCore(user: User, target: SendDocTarget, formData: FormData) {
  const fallback = target.kind === "quote" ? `/quotes/${target.id}` : target.kind === "invoice" ? `/invoices/${target.id}` : target.kind === "delivery" ? `/orders/${target.id}` : "/invoices";
  const back = safeReturn(str(formData, "back"), fallback);
  // 入力の誤りは送信の画面に戻す (入れた文面は残らないので、短い理由で知らせる)
  const errTo = safeReturn(str(formData, "errorTo"), back);
  const channel = choice(formData, "channel", ["email", "line"] as const, "email");
  const to = str(formData, "to");
  const subject = str(formData, "subject").slice(0, 150);
  const message = str(formData, "message").slice(0, 4000);
  if (channel === "email" && !mailConfig()) fail(errTo, "メールの送信設定がありません (設定 → 外部連携・AI)。郵送・手渡しなどで送った場合は「送付の記録」に残してください。");
  if (channel === "line" && !lineConfig()) fail(errTo, "LINE の送信設定がありません (設定 → 外部連携・AI)。");
  if (channel === "email" && !isEmail(to)) fail(errTo, "送信先のメールアドレスを正しく入力してください。");
  if (channel === "line" && !/^U[0-9a-f]{32}$/.test(to)) fail(errTo, "LINE のユーザー ID (U で始まる 33 文字) を入力してください。お客様の LINE ID は顧客情報に登録できます。");
  if (!message) fail(errTo, "本文を入力してください。");

  const db = getDb();
  const info = sendDocInfo(db, user, target);
  if ("error" in info) fail(back, info.error);
  if (info.sendBlock) fail(errTo, info.sendBlock);
  const rendered = await renderTarget(db, user, target, "download");
  if (!rendered.ok) fail(errTo, rendered.error);
  const { label, number, storeId, total } = info;
  const customerId = info.customer?.id ?? "";
  // LINE の PDF のリンク: 見積書・請求書・納品書・領収書 (署名つき・14 日)
  const linkKind = target.kind === "delivery" ? "delivery" : target.kind;
  const link = docLink(linkKind, target.id, 14);
  const until = `${link.expiresAt.getFullYear()}/${link.expiresAt.getMonth() + 1}/${link.expiresAt.getDate()}`;
  const related = target.kind === "quote" ? { relatedType: "quote" as const, relatedId: target.id } : target.kind === "invoice" ? { relatedType: "invoice" as const, relatedId: target.id } : target.kind === "delivery" ? { relatedType: "order" as const, relatedId: target.id } : { relatedType: "invoice" as const, relatedId: (db.receipts ?? []).find((r) => r.id === target.id)?.invoiceId ?? target.id };
  const outRelated = target.kind === "quote" || target.kind === "invoice" ? { relatedType: target.kind, relatedId: target.id } : {};
  const out: Outgoing =
    channel === "email"
      ? { channel, to, toLabel: info.customer?.name, subject: subject || info.texts.mailSubject, body: message, attachments: [{ filename: rendered.fileName, contentType: "application/pdf", base64: Buffer.from(rendered.bytes).toString("base64") }], purpose: "document", ...outRelated }
      : { channel, to, toLabel: info.customer?.name, body: `${message}\n\n${label} (PDF): ${link.url}\n(リンクの有効期限: ${until})`, purpose: "document", ...outRelated };

  const [d] = await sendAndRecord([out], user.id, (d2, deliveries) => {
    const dl = deliveries[0];
    if (dl.status !== "sent") return;
    const now = nowIso();
    if (customerId) d2.commLogs.push({ id: newId("cl"), customerId, storeId, channel, direction: "outbound", subject: `${label} ${number} 送付`, body: `${label} ${number} (合計 ¥${total.toLocaleString("ja-JP")}) を${CHANNEL_LABEL[channel]}で送信しました (宛先: ${to})。`, at: now, userId: user.id, ...related, deliveryId: dl.id });
    if (target.kind === "quote") {
      const q = d2.quotes.find((x) => x.id === target.id);
      if (q) {
        if (q.status === "approved") q.status = "sent";
        q.issuedAt = q.issuedAt ?? toDateKey(new Date());
        q.sentVia = channel;
        q.updatedAt = now;
        const inq = d2.inquiries.find((i) => i.id === q.inquiryId);
        if (inq && inq.status !== "won" && inq.status !== "closed" && inq.status !== "lost") inq.status = "quoted";
      }
    } else if (target.kind === "invoice") {
      const inv = d2.invoices.find((x) => x.id === target.id);
      if (inv) markSent(inv, channel, user.id, now);
    }
    const entity = target.kind === "quote" ? "quote" : target.kind === "delivery" ? "order" : target.kind === "receipt" ? "receipt" : "invoice";
    addAudit(d2, { userId: user.id, action: "send", entity, entityId: target.id, entityLabel: number, summary: `${label}を${CHANNEL_LABEL[channel]}で送信 (宛先: ${to}${channel === "email" ? " / PDF 添付" : " / PDF のリンク"})`, storeId });
  });
  if (d.status === "failed") fail(errTo, `送信できませんでした: ${d.error ?? "原因不明"}`);
  if (d.status !== "sent") fail(errTo, "送信の設定がないため送れませんでした (設定 → 外部連携・AI)。");
  revalidatePath(info.backHref.split(/[?#]/)[0]);
  redirect(withMsg(back, `${label} ${number} を${CHANNEL_LABEL[channel]}で送信しました。案件のやりとり・送信履歴に残りました。`));
}

/**
 * 提案資料 (見積書 + 工程表 + 商品資料を 1 つの PDF) をお客様へ送る (メール: PDF を添付 / LINE: 期限つきの PDF のリンク)。
 * 見積書だけを送る sendDocumentMessage と同じ決まり (承認済みの見積だけ・送れたらやりとり履歴・送信履歴・変更履歴・見積は「送付済」)。
 * 添付が大きいとき (10 MB より大きい) はメールでも開くリンクを本文に入れる。原価・粗利は入らない
 */
export async function sendProposal(quoteId: string, formData: FormData) {
  const user = await requireActionUser();
  const back = `/quotes/${quoteId}`;
  const channel = choice(formData, "channel", ["email", "line"] as const, "email");
  const to = str(formData, "to");
  const subject = str(formData, "subject").slice(0, 150);
  const message = str(formData, "message").slice(0, 3000);
  if (channel === "email" && !mailConfig()) fail(back, "メールの送信設定がありません (設定 → 外部連携・AI)。郵送・手渡しなどで送った場合は「送付の記録」に残してください。");
  if (channel === "line" && !lineConfig()) fail(back, "LINE の送信設定がありません (設定 → 外部連携・AI)。");
  if (channel === "email" && !isEmail(to)) fail(back, "送信先のメールアドレスを正しく入力してください。");
  if (channel === "line" && !/^U[0-9a-f]{32}$/.test(to)) fail(back, "LINE のユーザー ID (U で始まる 33 文字) を入力してください。お客様の LINE ID は顧客情報に登録できます。");
  if (!message) fail(back, "本文を入力してください。");
  const db = getDb();
  const q = db.quotes.find((x) => x.id === quoteId && !x.deleted);
  if (!q) fail("/quotes", "見積が見つかりません。");
  if (!canEditCaseStore(user, q.storeId)) fail("/quotes", "この見積を送る権限がありません。");
  if (q.status !== "approved" && q.status !== "sent" && q.status !== "accepted") fail(back, "承認済みの見積のみ送付できます。");
  // 選んだ工程表・商品資料 (見られるものだけ。提示に使わないメーカーの資料は送らない)
  const opts = proposalOptions(db, q, user);
  const kouteiId = opts.kouteis.find((k) => k.id === str(formData, "koutei"))?.id;
  const wanted = new Set(formData.getAll("docs").map(String));
  const docs = opts.docs.filter((d) => wanted.has(d.id));
  const ng = docs.filter((d) => d.present === "ng");
  if (ng.length) fail(back, `メーカーの利用条件で「お客様への提示に使わない」資料は送れません (${ng.map((d) => d.title).join("・").slice(0, 120)})。選択から外してください。`);
  if (!kouteiId && !docs.length) fail(back, "工程表か商品資料を 1 つ以上選んでください (見積書だけを送るときは「見積書をお客様へ送信」をお使いください)。");
  const pick = { kouteiId, docIds: docs.map((d) => d.id) };
  const built = await buildProposalPdf(db, q, pick, user);
  if ("error" in built) fail(back, built.error);
  if (built.parts.length < 2) fail(back, `提案資料を作れませんでした (${built.skipped.join(" / ").slice(0, 200) || "工程表・商品資料を入れられません"})。`);
  const customer = db.customers.find((c) => c.id === q.customerId);
  const link = docLink("proposal", proposalKey(q.id, pick), 14);
  const until = `${link.expiresAt.getFullYear()}/${link.expiresAt.getMonth() + 1}/${link.expiresAt.getDate()}`;
  const contents = built.parts.join("・");
  const attach = channel === "email" && built.bytes.length <= PROPOSAL_ATTACH_MAX;
  const linkText = `ご提案資料 (${contents} / PDF): ${link.url}\n(リンクの有効期限: ${until})`;
  const out: Outgoing = attach
    ? { channel, to, toLabel: customer?.name, subject: subject || `ご提案資料 ${q.number} 株式会社一畳屋`, body: message, attachments: [{ filename: `ご提案資料_${q.number}.pdf`, contentType: "application/pdf", base64: Buffer.from(built.bytes).toString("base64") }], purpose: "document", relatedType: "quote", relatedId: q.id }
    : { channel, to, toLabel: customer?.name, ...(channel === "email" ? { subject: subject || `ご提案資料 ${q.number} 株式会社一畳屋` } : {}), body: `${message}\n\n${linkText}`, purpose: "document", relatedType: "quote", relatedId: q.id };
  const how = attach ? "PDF 添付" : "PDF のリンク";
  const [d] = await sendAndRecord([out], user.id, (d2, deliveries) => {
    const dl = deliveries[0];
    if (dl.status !== "sent") return;
    const now = nowIso();
    d2.commLogs.push({ id: newId("cl"), customerId: q.customerId, storeId: q.storeId, channel, direction: "outbound", subject: `ご提案資料 ${q.number} 送付`, body: `ご提案資料 (${contents} / 見積の合計 ¥${q.total.toLocaleString("ja-JP")}) を${CHANNEL_LABEL[channel]}で送信しました (宛先: ${to} / ${how})。`, at: now, userId: user.id, relatedType: "quote", relatedId: q.id, deliveryId: dl.id });
    const cur = d2.quotes.find((x) => x.id === q.id);
    if (cur) {
      if (cur.status === "approved") cur.status = "sent";
      cur.issuedAt = cur.issuedAt ?? toDateKey(new Date());
      cur.sentVia = channel;
      cur.updatedAt = now;
      const inq = d2.inquiries.find((i) => i.id === cur.inquiryId);
      if (inq && inq.status !== "won") inq.status = "quoted";
    }
    addAudit(d2, { userId: user.id, action: "send", entity: "quote", entityId: q.id, entityLabel: q.number, summary: `ご提案資料 (${contents}) を${CHANNEL_LABEL[channel]}で送信 (宛先: ${to} / ${how})`, storeId: q.storeId });
  });
  if (d.status === "failed") fail(back, `送信できませんでした: ${d.error ?? "原因不明"}`);
  if (d.status !== "sent") fail(back, "送信の設定がないため送れませんでした (設定 → 外部連携・AI)。");
  revalidatePath(back);
  redirect(withMsg(back, `ご提案資料 (${contents}) を${CHANNEL_LABEL[channel]}で送信しました${attach ? "" : channel === "email" ? " (ファイルが大きいため、開くリンクを本文に入れました)" : ""}。やりとり履歴・送信履歴に残りました。${built.skipped.length ? ` 入れられなかったもの: ${built.skipped.join(" / ").slice(0, 200)}` : ""}`));
}
