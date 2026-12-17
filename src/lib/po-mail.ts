import "server-only";
import type { Database, Delivery, PurchaseOrder, User } from "@/lib/db/types";
import { syncDb } from "@/lib/db/store";
import { sendAndRecord } from "@/lib/notify/send";
import { FaxError } from "@/lib/fax/inbound";
import { formKindOf, PO_FORM_LABEL } from "@/lib/po-form";
import { lineOrderIds, siteLabel } from "@/lib/purchase-orders";
import { checkPoSendable, markPoSent } from "@/lib/po-line";
import { purchaseOrderPdfBytes } from "@/lib/po-pdf";
import { supplierFormalName } from "@/lib/supplier-name";

/**
 * 発注書をメールで送る (お客様のご要望 2026-12-09「■1 LINE・メールでの発注」。ご提案 2026-12-08 の「メールで発注するときの流れ」)
 * ------------------------------------------------------------
 * 差出人は会社のメール (info@)。発注書の PDF を添付し、件名に発注番号を入れる。
 * 仕入先様の返信 (同じ件名の「Re:」) は会社のメールに届き、src/lib/inbound/mail-record.ts が仕入先のメールアドレスで見分けて
 * 発注のトークに残し、発注番号の発注書を発注した社員に知らせる (src/lib/supplier-talk.ts)。
 * 送れたら LINE・FAX と同じく発注書を「送信済み」にし、送信履歴 (deliveries) と変更履歴に残す
 */

const MAIL_RE = /^[^\s@<>()"',;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/** 件名 (発注番号を必ず入れる = 返信の照合に使う) */
export function poMailSubject(db: Database, po: PurchaseOrder): string {
  const store = db.stores.find((s) => s.id === po.storeId);
  const kind = formKindOf(po.formSheet);
  return `【${kind === "standard" ? "発注書" : PO_FORM_LABEL[kind]}】${po.number}${po.version > 1 ? ` 第${po.version}版 (訂正)` : ""} 株式会社一畳屋 ${store?.name ?? ""}`.trim();
}

/** 本文 (PDF は添付) */
export function poMailText(db: Database, po: PurchaseOrder, note?: string): string {
  const store = db.stores.find((s) => s.id === po.storeId);
  const staff = db.users.find((u) => u.id === po.createdBy);
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  const sites = lineOrderIds(po.lines)
    .map((id) => db.orders.find((o) => o.id === id))
    .filter((o): o is NonNullable<typeof o> => Boolean(o))
    .map((o) => `${siteLabel(db, o, Boolean(po.showCustomer))} (${o.number})`);
  return [
    `${supplierFormalName(supplier)} 御中${supplier?.contactName ? `\n${supplier.contactName} 様` : ""}`,
    "",
    "いつもお世話になっております。",
    `株式会社一畳屋 ${store?.name ?? ""}${staff ? ` の ${staff.name}` : ""} です。`,
    "",
    `発注書 ${po.number}${po.version > 1 ? ` (第${po.version}版・訂正)` : ""} を添付いたします。`,
    sites.length ? `現場名：${sites.join("・")}` : "",
    `納品先：${[po.deliveryPlace, po.deliveryAddress].filter(Boolean).join("　")}`,
    note ? `\n${note}` : "",
    "",
    "ご確認のうえ、お受けいただけるかこのメールへのご返信をお願いいたします。",
    "よろしくお願いいたします。",
  ]
    .filter((l, i, a) => l !== "" || a[i - 1] !== "")
    .join("\n");
}

/** 送り先のメールアドレス (空なら仕入先のメール) */
export function poMailTo(db: Database, po: PurchaseOrder, to?: string): string {
  const addr = (to ?? "").trim() || (db.suppliers.find((s) => s.id === po.supplierId)?.email ?? "").trim();
  return addr;
}

/** 発注書をメールで送る。送れなければ FaxError */
export async function sendPurchaseOrderMail(user: User, poId: string, input: { to?: string; note?: string; resend: boolean }): Promise<Delivery> {
  const db = await syncDb();
  const po = checkPoSendable(db, user, poId);
  const to = poMailTo(db, po, input.to);
  if (!to) throw new FaxError("送り先のメールアドレスがありません (仕入先の画面でメールアドレスを登録するか、送り先を入力してください)。");
  if (!MAIL_RE.test(to)) throw new FaxError("送り先のメールアドレスの形が正しくありません。");
  const subject = poMailSubject(db, po);
  const done = db.deliveries.find((d) => d.relatedType === "purchase_order" && d.relatedId === po.id && d.channel === "email" && d.status === "sent" && d.recipient.toLowerCase() === to.toLowerCase() && d.subject === subject);
  if (done && !input.resend) throw new FaxError(`この版はすでにメールで送っています (${new Date(done.createdAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })})。もう一度送るときは「同じ内容をもう一度送る」を選んでください。`);
  const bytes = await purchaseOrderPdfBytes(db, po);
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  const [d] = await sendAndRecord(
    [{ channel: "email", to, toLabel: `${supplier?.name ?? "仕入先"} (メール)`, subject, body: poMailText(db, po, (input.note ?? "").trim().slice(0, 1000) || undefined), attachments: [{ filename: `発注書_${po.number}${po.version > 1 ? `_第${po.version}版` : ""}.pdf`, contentType: "application/pdf", base64: Buffer.from(bytes).toString("base64") }], purpose: "document", relatedType: "purchase_order", relatedId: po.id }],
    user.id,
    (d2, deliveries) => {
      const r = deliveries[0];
      if (!r || r.status !== "sent") return;
      markPoSent(d2, po, user.id, `発注書をメールで送信 (${to}${po.version > 1 ? `・第${po.version}版` : ""})`);
    },
  );
  if (!d) throw new FaxError("メールで送れませんでした。");
  if (d.status === "skipped") throw new FaxError("メールの送信の設定がないため送れませんでした (設定 → 外部連携・AI)。");
  if (d.status !== "sent") throw new FaxError(`メールで送れませんでした: ${d.error ?? "原因不明"}`);
  return d;
}
