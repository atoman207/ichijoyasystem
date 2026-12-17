import "server-only";
import type { Database, Delivery, PurchaseOrder, User } from "@/lib/db/types";
import { addAudit, nowIso, syncDb } from "@/lib/db/store";
import { canEditPurchaseOrder } from "@/lib/auth/permissions";
import { isLineTarget } from "@/lib/notify/channels";
import { docLink } from "@/lib/notify/doc-link";
import { sendAndRecord } from "@/lib/notify/send";
import { lineGroupName, lineGroups } from "@/lib/line-groups";
import { onPurchaseOrderSent } from "@/lib/material-orders/po-link";
import { FaxError } from "@/lib/fax/inbound";
import { curtainProblems, formKindOf, PO_FORM_LABEL, scanProblem } from "@/lib/po-form";
import { lineOrderIds, siteLabel } from "@/lib/purchase-orders";
import { supplierFormalName } from "@/lib/supplier-name";

/**
 * 発注書を LINE で送る (お客様のご要望 2026-12-09「⑤」: 松本建具・古庄大工・村田大工 (秀工務店) は LINE で発注している)
 * ------------------------------------------------------------
 * 送り先 = 仕入先に登録した LINE (仕入先の画面の「LINE のユーザー ID」= 公式アカウントを友だち追加した相手) と、
 * 仕入先にひも付けた LINE グループ (設定 → 外部連携・AI。公式アカウントを招待したグループ)。ほかの宛先には送らない。
 * LINE では PDF を添付できないため、発注書の要点と、ログインなしで開ける期限つきのリンク (発注書の PDF。版つき) を送る。
 * 送れたら FAX と同じく発注書を「送信済み」にし (材料発注の材料も発注済み)、送信履歴 (deliveries) と変更履歴に残す
 */

/** リンクの有効期限 (日) */
export const PO_LINE_LINK_DAYS = 30;

export interface PoLineTarget {
  to: string;
  label: string;
  kind: "user" | "group";
}

export function poLineTargets(db: Database, po: Pick<PurchaseOrder, "supplierId">): PoLineTarget[] {
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  const out: PoLineTarget[] = [];
  if (supplier && isLineTarget(supplier.lineId)) out.push({ to: supplier.lineId, label: `${supplier.name} (LINE)`, kind: "user" });
  for (const g of lineGroups(db)) {
    if (g.status === "joined" && g.supplierId === po.supplierId && isLineTarget(g.id) && !out.some((x) => x.to === g.id)) out.push({ to: g.id, label: `${lineGroupName(g)} (グループ)`, kind: "group" });
  }
  return out;
}

/** リンクの ID (発注書の ID + 版。訂正したあとの古いリンクでは新しい内容を開かない) */
export const poDocId = (po: Pick<PurchaseOrder, "id" | "version">) => `${po.id}.v${po.version}`;
export function parsePoDocId(id: string): { poId: string; version: number } | undefined {
  const m = /^(po_[A-Za-z0-9_-]+)\.v(\d{1,4})$/.exec(id);
  return m ? { poId: m[1], version: Number(m[2]) } : undefined;
}

const WEEK = ["日", "月", "火", "水", "木", "金", "土"];
const md = (d?: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d ?? "");
  return m ? `${Number(m[2])}/${Number(m[3])}(${WEEK[new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay()]})` : "";
};

/** LINE の本文 (発注書の要点 + PDF のリンク) */
export function poLineText(db: Database, po: PurchaseOrder, link: string): string {
  const store = db.stores.find((s) => s.id === po.storeId);
  const staff = db.users.find((u) => u.id === po.createdBy);
  const supplier = db.suppliers.find((s) => s.id === po.supplierId);
  const sites = lineOrderIds(po.lines)
    .map((id) => db.orders.find((o) => o.id === id))
    .filter((o): o is NonNullable<typeof o> => Boolean(o))
    .map((o) => `${siteLabel(db, o, Boolean(po.showCustomer))} (${o.number})`);
  const kind = formKindOf(po.formSheet);
  const lines = kind === "freehand" || kind === "tategu" ? [] : po.lines.slice(0, 15).map((l) => `・${[l.name, l.code].filter(Boolean).join(" ")}${l.spec ? ` ${l.spec}` : ""}　${l.qty}${l.unit}${l.dueDate ? `　着 ${md(l.dueDate)}` : ""}`);
  return [
    `${supplierFormalName(supplier)} 御中`,
    `【${kind === "standard" ? "発注書" : PO_FORM_LABEL[kind]}】${po.number}${po.version > 1 ? ` 第${po.version}版 (訂正)` : ""}`,
    `株式会社一畳屋 ${store?.name ?? ""}${staff ? `　担当 ${staff.name}` : ""}`,
    sites.length ? `現場名：${sites.join("・")}` : "",
    po.desiredDate ? `納期：${md(po.desiredDate)}` : "",
    `納品先：${[po.deliveryPlace, po.deliveryAddress].filter(Boolean).join("　")}`,
    lines.length ? `\n${lines.join("\n")}${po.lines.length > 15 ? `\nほか ${po.lines.length - 15} 行` : ""}` : "",
    po.notes ? `\n備考：${po.notes}` : "",
    `\n発注書 (PDF)：\n${link}`,
    `※ リンクは ${PO_LINE_LINK_DAYS} 日間開けます。`,
    "ご確認のうえ、お受けいただけるかこのトークにご返信をお願いいたします。",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 送る前の確かめ (LINE・メールで共通。FAX は fax/outbound.ts) */
export function checkPoSendable(db: Database, user: User, poId: string): PurchaseOrder {
  const po = db.purchaseOrders.find((p) => p.id === poId);
  if (!po) throw new FaxError("発注書が見つかりません。");
  if (!canEditPurchaseOrder(user, po)) throw new FaxError("この発注書を送信する権限がありません。");
  if (po.status === "cancelled" || po.status === "completed") throw new FaxError("取り消した・完了した発注書は送信できません。");
  if (!po.lines.length) throw new FaxError("明細のない発注書は送信できません。");
  const formIssue = scanProblem(po.formSheet) ?? curtainProblems(po.formSheet)[0];
  if (formIssue) throw new FaxError(formIssue);
  if (db.faxMessages.some((f) => f.purchaseOrderId === po.id && f.direction === "outbound" && (f.status === "queued" || f.status === "sending"))) throw new FaxError("この発注書の FAX を送信中です。結果が出てから送ってください。");
  return po;
}

/** 送れたあとの発注書の状態 (送信済み・材料の発注済み・変更履歴)。mutate の中 */
export function markPoSent(d2: Database, po: Pick<PurchaseOrder, "id" | "version">, userId: string, summary: string): void {
  const p = d2.purchaseOrders.find((x) => x.id === po.id);
  if (!p || p.status === "cancelled" || p.status === "completed" || p.version !== po.version) return;
  const now = nowIso();
  if (p.status === "draft") p.issuedAt = now;
  p.status = "sent";
  p.sentAt = now;
  p.updatedAt = now;
  onPurchaseOrderSent(d2, p, userId, now);
  addAudit(d2, { userId, action: "send", entity: "purchase_order", entityId: p.id, entityLabel: p.number, summary, storeId: p.storeId });
}

function check(db: Database, user: User, poId: string, to: string, resend: boolean): { po: PurchaseOrder; target: PoLineTarget } {
  const po = checkPoSendable(db, user, poId);
  const target = poLineTargets(db, po).find((t) => t.to === to);
  if (!target) throw new FaxError("LINE の送り先を選んでください (仕入先に LINE を登録すると選べます)。");
  const done = db.deliveries.find((d) => d.relatedType === "purchase_order" && d.relatedId === po.id && d.channel === "line" && d.status === "sent" && d.recipient === to && d.subject === lineSubject(po));
  if (done && !resend) throw new FaxError(`この版はすでに LINE で送っています (${new Date(done.createdAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })})。もう一度送るときは「同じ内容をもう一度送る」を選んでください。`);
  return { po, target };
}

const lineSubject = (po: Pick<PurchaseOrder, "number" | "version">) => `発注書 ${po.number} 第${po.version}版`;

/** 発注書を LINE で送る。送れなければ FaxError (設定がない・LINE の失敗) */
export async function sendPurchaseOrderLine(user: User, poId: string, input: { to: string; resend: boolean }): Promise<Delivery> {
  const db = await syncDb();
  const { po, target } = check(db, user, poId, input.to, input.resend);
  const link = docLink("purchase_order", poDocId(po), PO_LINE_LINK_DAYS).url;
  const [d] = await sendAndRecord(
    [{ channel: "line", to: target.to, toLabel: target.label, body: poLineText(db, po, link), purpose: "document", relatedType: "purchase_order", relatedId: po.id }],
    user.id,
    (d2, deliveries) => {
      const r = deliveries[0];
      // 送信履歴の件名は版で見分ける (本文には入れない)
      if (r) r.subject = lineSubject(po);
      if (!r || r.status !== "sent") return;
      markPoSent(d2, po, user.id, `発注書を LINE で送信 (${target.label}${po.version > 1 ? `・第${po.version}版` : ""})`);
    },
  );
  if (!d) throw new FaxError("LINE で送れませんでした。");
  if (d.status === "skipped") throw new FaxError("LINE の送信の設定がないため送れませんでした (設定 → 外部連携・AI)。");
  if (d.status !== "sent") throw new FaxError(`LINE で送れませんでした: ${d.error ?? "原因不明"}`);
  return d;
}
