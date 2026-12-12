import type { BillingSendBy, Channel, Customer, Database, DocOutput, Invoice } from "@/lib/db/types";
import { normalizeTerms } from "@/lib/billing";

/**
 * 請求書の送付の状況 (経理の第 1 段階「請求・送付」2026-12-03)
 * ------------------------------------------------------------
 * 請求書ごとに 未送付 / 送付済み (方法・日・送った人) を持つ。メール・LINE・FAX で送る (帳票の送信の画面 /docs/send・まとめての送信) と自動で送付済み、
 * 郵送・手渡し・専用の請求書などは一覧で選んで「送付済みにする」(Invoice.sentAt・sentBy・sentVia)。
 * - sentVia は発行のときに選んだ「送付方法」でもある (発行しただけでは送付済みにしない)
 * - 手渡し (来店・対面) の請求書は、印刷 (PDF の出力) の記録があれば「お渡し済み (印刷)」とみなす (納品・施工の日に現場でお渡しするため)
 * - この機能より前に発行した請求書は送付の記録がないので「送付の記録なし」(未送付の一覧には出さない)
 * import は型と billing だけ
 */

/** この日時より後に発行した請求書から、送付の状況を追う */
export const SEND_TRACK_FROM = "2026-12-02T15:00:00.000Z";

export type SendStateKey = "none" | "legacy" | "unsent" | "handed" | "sent";

export const SEND_STATE: Record<SendStateKey, { label: string; tone: "neutral" | "warn" | "good" }> = {
  none: { label: "対象外", tone: "neutral" },
  legacy: { label: "送付の記録なし", tone: "neutral" },
  unsent: { label: "未送付", tone: "warn" },
  handed: { label: "お渡し済み (印刷)", tone: "good" },
  sent: { label: "送付済み", tone: "good" },
};

/** 請求書ごとの最後の出力 (印刷・表示) の日時 (納品書は除く) */
export function lastPrinted(outputs: Pick<DocOutput, "kind" | "refId" | "at" | "doc">[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const o of outputs) if (o.kind === "invoice" && !o.doc && (m.get(o.refId) ?? "") < o.at) m.set(o.refId, o.at);
  return m;
}

export function sendStateOf(inv: Pick<Invoice, "status" | "sentAt" | "unsentAt" | "createdAt" | "sentVia">, printedAt?: string): SendStateKey {
  if (inv.status === "void" || inv.status === "draft") return "none";
  if (inv.sentAt) return "sent";
  if (inv.createdAt < SEND_TRACK_FROM && !inv.unsentAt) return "legacy";
  if (inv.sentVia === "visit" && printedAt && printedAt > (inv.unsentAt ?? "")) return "handed";
  return "unsent";
}

/** 送付済みにする (mutate の中) */
export function markSent(inv: Invoice, via: Channel, userId: string, now: string): void {
  inv.sentVia = via;
  inv.sentAt = now;
  inv.sentBy = userId;
  inv.unsentAt = undefined;
  inv.updatedAt = now;
}

/** 未送付に戻す (mutate の中) */
export function markUnsent(inv: Invoice, now: string): void {
  inv.sentAt = undefined;
  inv.sentBy = undefined;
  inv.unsentAt = now;
  inv.updatedAt = now;
}

/** お客様の請求の方法 (設定 → 希望の連絡手段から) */
export function sendByOf(c: Pick<Customer, "billingTerms" | "preferredChannel" | "type"> | undefined): { by: BillingSendBy; set: boolean; to?: string; memo?: string } {
  const t = c?.billingTerms ? normalizeTerms(c.billingTerms) : undefined;
  if (t?.sendBy) return { by: t.sendBy, set: true, to: t.sendTo, memo: t.sendMemo };
  return { by: c?.preferredChannel === "email" ? "email" : c?.type === "corporate" ? "mail" : "visit", set: false, to: t?.sendTo, memo: t?.sendMemo };
}

/** メールで送るときの送り先 (請求の締めの送り先 → お客様のメール) */
export function billingEmailOf(c: Pick<Customer, "billingTerms" | "email"> | undefined): string | undefined {
  const t = c?.billingTerms ? normalizeTerms(c.billingTerms) : undefined;
  const ok = (v?: string) => (v && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(v.trim()) ? v.trim() : undefined);
  return ok(t?.sendTo) ?? ok(c?.email);
}

export const CHANNEL_OF_SEND_BY: Record<BillingSendBy, Channel> = { mail: "mail", email: "email", form: "mail", web: "web", visit: "visit" };

export const sendIndex = (db: Pick<Database, "docOutputs">) => {
  const printed = lastPrinted(db.docOutputs ?? []);
  return (inv: Invoice) => sendStateOf(inv, printed.get(inv.id));
};
