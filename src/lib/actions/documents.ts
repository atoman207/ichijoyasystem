"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, newId, nowIso } from "@/lib/db/store";
import type { StoreId } from "@/lib/db/types";
import { toDateKey } from "@/lib/format";
import { CHANNEL_LABEL } from "@/lib/constants";
import { canAccessStore, canEditCaseStore } from "@/lib/auth/permissions";
import { invoicePdfData, quotePdfData } from "@/lib/pdf/data";
import { renderInvoicePdf, renderQuotePdf } from "@/lib/pdf/render";
import { isEmail } from "@/lib/notify/channels";
import { lineConfig, mailConfig } from "@/lib/notify/config";
import { markSent } from "@/lib/invoice-send";
import { docLink } from "@/lib/notify/doc-link";
import { sendAndRecord, type Outgoing } from "@/lib/notify/send";
import { buildProposalPdf, PROPOSAL_ATTACH_MAX, proposalKey, proposalOptions } from "@/lib/proposal";
import { choice, fail, requireActionUser, str, withMsg } from "./guards";

/**
 * 見積書・請求書をお客様へ送る (メール: PDF を添付 / LINE: 期限つきの PDF のリンク)。
 * 送れたら、やりとり履歴・送信履歴・変更履歴に残し、見積は「送付済」、請求書は送付方法を記録する。
 * 送信の設定がないとき・送れなかったときは何も変えない (手渡し・郵送は「送付の記録」で残す)
 */
export async function sendDocument(kind: "quote" | "invoice", id: string, formData: FormData) {
  const user = await requireActionUser();
  const back = kind === "quote" ? `/quotes/${id}` : `/invoices/${id}`;
  if (kind !== "quote" && kind !== "invoice") fail("/", "帳票の種類が正しくありません。");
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
  let pdf: Uint8Array;
  let fileName: string;
  let number: string;
  let storeId: StoreId;
  let customerId: string;
  let total: number;
  if (kind === "quote") {
    const q = db.quotes.find((x) => x.id === id);
    if (!q) fail("/quotes", "見積が見つかりません。");
    // 見積は店長ならほかの店舗の見積も送れる (canEditCaseStore)。請求書はその店舗の社員だけ
    if (!canEditCaseStore(user, q.storeId)) fail("/quotes", "この見積を送る権限がありません。");
    if (q.status !== "approved" && q.status !== "sent" && q.status !== "accepted") fail(back, "承認済みの見積のみ送付できます。");
    const data = quotePdfData(db, q);
    if (!data) fail(back, "見積書を作成できませんでした。");
    pdf = await renderQuotePdf(data);
    fileName = `御見積書_${q.number}${q.version > 1 ? `_第${q.version}版` : ""}.pdf`;
    number = q.number;
    storeId = q.storeId;
    customerId = q.customerId;
    total = q.total;
  } else {
    const inv = db.invoices.find((x) => x.id === id);
    if (!inv) fail("/invoices", "請求書が見つかりません。");
    if (!canAccessStore(user, inv.storeId)) fail("/invoices", "この請求書を送る権限がありません。");
    if (inv.status === "void") fail(back, "無効化した請求書は送付できません。");
    pdf = await renderInvoicePdf(invoicePdfData(db, inv));
    fileName = `御請求書_${inv.number}.pdf`;
    number = inv.number;
    storeId = inv.storeId;
    customerId = inv.customerId;
    total = inv.total;
  }
  const customer = db.customers.find((c) => c.id === customerId);
  const link = docLink(kind, id, 14);
  const until = `${link.expiresAt.getFullYear()}/${link.expiresAt.getMonth() + 1}/${link.expiresAt.getDate()}`;
  const label = kind === "quote" ? "お見積書" : "ご請求書";
  const out: Outgoing =
    channel === "email"
      ? { channel, to, toLabel: customer?.name, subject: subject || `${label} ${number} 株式会社一畳屋`, body: message, attachments: [{ filename: fileName, contentType: "application/pdf", base64: Buffer.from(pdf).toString("base64") }], purpose: "document", relatedType: kind, relatedId: id }
      : { channel, to, toLabel: customer?.name, body: `${message}\n\n${label} (PDF): ${link.url}\n(リンクの有効期限: ${until})`, purpose: "document", relatedType: kind, relatedId: id };

  const [d] = await sendAndRecord([out], user.id, (d2, deliveries) => {
    const dl = deliveries[0];
    if (dl.status !== "sent") return;
    const now = nowIso();
    d2.commLogs.push({ id: newId("cl"), customerId, storeId, channel, direction: "outbound", subject: `${label} ${number} 送付`, body: `${label} (合計 ¥${total.toLocaleString("ja-JP")}) を${CHANNEL_LABEL[channel]}で送信しました (宛先: ${to})。`, at: now, userId: user.id, relatedType: kind, relatedId: id, deliveryId: dl.id });
    if (kind === "quote") {
      const q = d2.quotes.find((x) => x.id === id);
      if (q) {
        if (q.status === "approved") q.status = "sent";
        q.issuedAt = q.issuedAt ?? toDateKey(new Date());
        q.sentVia = channel;
        q.updatedAt = now;
        const inq = d2.inquiries.find((i) => i.id === q.inquiryId);
        if (inq && inq.status !== "won") inq.status = "quoted";
      }
    } else {
      const inv = d2.invoices.find((x) => x.id === id);
      if (inv) markSent(inv, channel, user.id, now);
    }
    addAudit(d2, { userId: user.id, action: "send", entity: kind, entityId: id, entityLabel: number, summary: `${label}を${CHANNEL_LABEL[channel]}で送信 (宛先: ${to}${channel === "email" ? " / PDF 添付" : " / PDF のリンク"})`, storeId });
  });
  if (d.status === "failed") fail(back, `送信できませんでした: ${d.error ?? "原因不明"}`);
  revalidatePath(back);
  redirect(withMsg(back, `${label}を${CHANNEL_LABEL[channel]}で送信しました。やりとり履歴・送信履歴に残りました。`));
}

/**
 * 提案資料 (見積書 + 工程表 + 商品資料を 1 つの PDF) をお客様へ送る (メール: PDF を添付 / LINE: 期限つきの PDF のリンク)。
 * 見積書だけを送る sendDocument と同じ決まり (承認済みの見積だけ・送れたらやりとり履歴・送信履歴・変更履歴・見積は「送付済」)。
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
