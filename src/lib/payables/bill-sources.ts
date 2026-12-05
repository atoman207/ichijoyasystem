import type { BillVia, Supplier } from "@/lib/db/types";
import { normSender } from "@/lib/bills/senders";

/**
 * 請求書・領収書の受け取り方の一覧 (支払の管理 →「請求書の受け取り方」。お客様のご連絡 2026-12-05「メール・WEB 経由で請求書を受け取っている取引先」)
 * ------------------------------------------------------------
 * 仕入先ごとの 受け取り方 (payProfile.via)・送ってくるアドレス (email + billSenders)・取得するページ (billUrl) と、足りない設定。
 * - メール (PDF): info@ に届いた請求書は自動で受信箱へ。送信元のアドレスがなければ仕入先が決まらない (人が選ぶ) ので「アドレス未登録」
 * - Bill One・ZAC・Web 帳票: 発行のお知らせのメールが届けば「取得が必要な請求書」に出る。ダウンロードのページ (billUrl) がなければ「取得先未登録」
 *   (Bill One はお知らせのメールのリンクから開くので、ページがなくてもよい)
 * システムは各サイトにログインしない (ID・パスワードを預からない)
 * import は型と senders.ts だけ
 */

export type BillSourceIssue = "no_sender" | "no_url";
export const BILL_SOURCE_ISSUE: Record<BillSourceIssue, string> = {
  no_sender: "送ってくるアドレスが未登録 (届いたメールの仕入先が自動で決まりません)",
  no_url: "取得するページが未登録",
};

export interface BillSourceRow {
  supplier: Supplier;
  via?: BillVia;
  senders: string[];
  url?: string;
  issues: BillSourceIssue[];
}

const MAIL_VIAS: BillVia[] = ["email"];
const WEB_VIAS: BillVia[] = ["zac", "web"];
const VIA_ORDER: (BillVia | "")[] = ["email", "billone", "zac", "web", "fax", "mail", "hand", ""];

export function billSourceRow(s: Supplier): BillSourceRow {
  const via = s.payProfile?.via;
  const senders = [...new Set([normSender(s.email), ...(s.payProfile?.billSenders ?? []).map(normSender)].filter(Boolean) as string[])];
  const url = s.payProfile?.billUrl;
  const issues: BillSourceIssue[] = [];
  if (via && MAIL_VIAS.includes(via) && !senders.length) issues.push("no_sender");
  if (via && WEB_VIAS.includes(via) && !url) issues.push("no_url");
  return { supplier: s, via, senders, url, issues };
}

/** 有効な仕入先の一覧 (受け取り方の決まっている仕入先 → 未設定)。unset = 受け取り方が未設定の仕入先 */
export function billSourceRows(suppliers: Supplier[]): { rows: BillSourceRow[]; unset: Supplier[] } {
  const active = suppliers.filter((s) => s.active !== false);
  const rows = active
    .filter((s) => s.payProfile?.via || s.payProfile?.billSenders?.length || s.payProfile?.billUrl)
    .map(billSourceRow)
    .sort((a, b) => VIA_ORDER.indexOf(a.via ?? "") - VIA_ORDER.indexOf(b.via ?? "") || (a.supplier.payProfile?.code ?? "~").localeCompare(b.supplier.payProfile?.code ?? "~", "ja", { numeric: true }) || a.supplier.name.localeCompare(b.supplier.name, "ja"));
  const unset = active.filter((s) => !rows.some((r) => r.supplier.id === s.id)).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  return { rows, unset };
}
