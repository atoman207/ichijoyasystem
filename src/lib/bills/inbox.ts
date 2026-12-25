import { sameBillNo } from "./bill-no";
import { billCarry, withCarryFields, type BillCarry } from "@/lib/payables/bill-carry";
import type { CapturedDocument, Database, PurchaseInvoice, StoreId, Supplier, User } from "@/lib/db/types";
import { canAccessStore, canUseBillInbox } from "@/lib/auth/permissions";
import { supplierBySender } from "./senders";
import { isAeonSpamMail, noticeSenderTrust } from "./mail-kind";

/**
 * 仕入先の請求書の受信箱 (経理の第 3 段階。お客様のご要望 2026-12-01「■7」「■8」・2026-12-02「■7」)
 * ------------------------------------------------------------
 * 表は増やさない:
 * - 届いた請求書 1 通 = 取込書類 (db.documents の kind = supplier_invoice)。受信箱の記録は extracted._inbox (BillInboxMeta)。
 *   ファイルは添付 (parentType = document)。仕入請求書に登録すると今までどおり添付が仕入請求書に移る (relinkDocumentAttachments)
 *   状態: uploaded = 読み取り待ち / extracted・failed = 確認待ち / confirmed = 登録済み (linkedId = 仕入請求書) / discarded = 破棄 (証憑は残す)
 * - Web で受け取る請求書 (ZAC・Bill One・Web 帳票) の発行のお知らせ = settings の行 (id = bill_notices:<受け取った月 YYYY-MM>、value.list)
 * - 差出人 → 仕入先の覚え = settings の行 (id = bill_learning、value.senders)
 * import は型と権限だけ (画面・サーバー・テストで共通)。取り込み・読み取りは intake.ts (サーバーだけ)
 */

export type BillInboxVia = "upload" | "mail" | "fax";
export const BILL_INBOX_VIA_LABEL: Record<BillInboxVia, string> = { upload: "画面から追加", mail: "メール", fax: "FAX" };

/** 仕入先を決めた手がかり */
export type SupplierBy = "registration" | "email" | "bill_sender" | "sender" | "domain" | "name" | "fax" | "service" | "manual";
export const SUPPLIER_BY_LABEL: Record<SupplierBy, string> = {
  registration: "登録番号",
  email: "メールアドレス",
  bill_sender: "登録した送信元のアドレス",
  sender: "前回と同じ差出人",
  domain: "メールのドメイン",
  name: "会社名",
  fax: "FAX 番号",
  service: "請求書の受け取り方",
  manual: "手で選択",
};

/** 1 つの PDF を請求書ごとに分けた方法 */
export type BillSplit = "single" | "text" | "ai" | "manual" | "unclear";
export const BILL_SPLIT_LABEL: Record<BillSplit, string> = { single: "1 通", text: "文字で分けた", ai: "AI で分けた", manual: "手で分けた", unclear: "分け方の確認が必要" };

export interface BillInboxMeta {
  /** 人が決めた支払日 (今月末の支払の「今月末に支払う」)。仕入請求書に登録すると支払予定日になる */
  payDate?: string;
  via: BillInboxVia;
  /** 取り込んだ元の印 (mail_<UIDVALIDITY>_<UID> / fax_<FAX の ID> / up_<ファイルの sha256 の先頭>)。同じ元を 2 回取り込まない */
  sourceKey: string;
  receivedAt: string;
  from?: string;
  fromAddress?: string;
  subject?: string;
  /** メールの本文の先頭 */
  body?: string;
  /** 元のファイル (分ける前) */
  origName: string;
  origSha: string;
  /** 元のファイルの何通目か (1 始まり) と、全部で何通か */
  part: number;
  parts: number;
  /** 元の PDF のページ (1 始まり・両端を含む) と全ページ数 */
  pages?: [number, number];
  totalPages?: number;
  split: BillSplit;
  /** 証憑 (元のファイルのまま。src/lib/evidence/evidence.ts) */
  evidenceId?: string;
  attachmentId?: string;
  supplierId?: string;
  supplierBy?: SupplierBy;
  /** 差出人の印 (m:メールアドレス / f:FAX 番号) */
  senderKey?: string;
  /** 送信元の確認 (DMARC) に失敗したメールの理由 (なりすましの可能性。差出人で仕入先を決めていない) */
  spoofed?: string;
  /** Web の請求書のお知らせから取り込んだとき */
  noticeId?: string;
  /** 店舗を自動で決めた (人が選んでいない) */
  storeAuto?: boolean;
  readAttempts?: number;
  readError?: string;
  readAt?: string;
  /** 読み取りのときに AI に伝えた、この仕入先の読み取りの癖 (src/lib/bills/reading-habits.ts の HabitKind) */
  habitsApplied?: string[];
  /** PDF の文字 (このページの範囲。先頭 3000 文字) */
  text?: string;
  /** 文字のない PDF のページの向き・分け方を AI で見分けた (src/lib/bills/ai-pages.ts。もう一度は聞かない) */
  pagesChecked?: boolean;
  /** 正しい向きに回したページの数 (横向き・逆さまにスキャンしたページ) */
  rotatedPages?: number;
  discarded?: { at: string; by: string; reason: string; prevStatus: CapturedDocument["status"] };
}

export type BillState = "waiting" | "review" | "registered" | "discarded";
export const BILL_STATE: Record<BillState, { label: string; tone: "neutral" | "warn" | "good" | "info" }> = {
  waiting: { label: "読み取り待ち", tone: "neutral" },
  review: { label: "確認待ち", tone: "warn" },
  registered: { label: "登録済み", tone: "good" },
  discarded: { label: "破棄", tone: "neutral" },
};

export const billMeta = (d: Pick<CapturedDocument, "extracted">): BillInboxMeta | undefined => {
  const m = d.extracted?._inbox as BillInboxMeta | undefined;
  return m && typeof m === "object" && typeof m.sourceKey === "string" ? m : undefined;
};

export const isBillInboxDoc = (d: Pick<CapturedDocument, "kind" | "extracted">): boolean => {
  if (d.kind !== "supplier_invoice") return false;
  const m = billMeta(d);
  if (!m) return false;
  return !isAeonSpamMail({ fromName: m.from, fromAddress: m.fromAddress, subject: m.subject });
};

export function billState(d: Pick<CapturedDocument, "status" | "linkedId">): BillState {
  if (d.status === "discarded") return "discarded";
  if (d.status === "confirmed" || d.linkedId) return "registered";
  if (d.status === "uploaded") return "waiting";
  return "review";
}

/** 受信箱の請求書 (新しい順) */
export function billDocs(db: Pick<Database, "documents">): CapturedDocument[] {
  return db.documents.filter(isBillInboxDoc).sort((a, b) => (billMeta(b)!.receivedAt || b.uploadedAt).localeCompare(billMeta(a)!.receivedAt || a.uploadedAt) || (billMeta(a)!.part - billMeta(b)!.part));
}

export function canSeeBillDoc(user: User, d: Pick<CapturedDocument, "storeId">): boolean {
  return canUseBillInbox(user) && canAccessStore(user, d.storeId);
}

const toNum = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const toStr = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export interface BillFields {
  supplierName?: string;
  invoiceNo?: string;
  invoiceDate?: string;
  dueDate?: string;
  registration?: string;
  amount?: number;
  taxAmount?: number;
  items: { name: string; spec?: string; qty?: number; unit?: string; unitPrice?: number; amount?: number; storeName?: string; siteName?: string; code?: string; poNumber?: string; category?: string; uncertain?: boolean }[];
  /** 宛名 (一畳屋の店舗名が書かれていれば、登録の初期値の店舗にする) */
  addressee?: string;
  /** 前回の繰越を含む請求書の内訳 (src/lib/payables/bill-carry.ts) */
  carry?: BillCarry;
}

/** 読み取った項目 (読み取っていなければ空) */
export function billFields(d: Pick<CapturedDocument, "extracted">): BillFields {
  const x = withCarryFields(d.extracted);
  const items = Array.isArray(x.items) ? (x.items as Record<string, unknown>[]).filter((i) => i && toStr(i.name)).map((i) => ({ name: toStr(i.name)!, spec: toStr(i.spec), qty: toNum(i.qty), unit: toStr(i.unit), unitPrice: toNum(i.unitPrice), amount: toNum(i.amount), storeName: toStr(i.storeName), siteName: toStr(i.siteName), ...(toStr(i.code) ? { code: toStr(i.code) } : {}), ...(toStr(i.poNumber) ? { poNumber: toStr(i.poNumber) } : {}), ...(toStr(i.category) ? { category: toStr(i.category) } : {}), ...(i.uncertain === true ? { uncertain: true } : {}) })) : [];
  const date = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
  // 繰越の読み取りが違うと登録のときに確かめた請求書 (_carryIgnored) は、繰越のない請求書として扱う
  const carry = x._carryIgnored ? undefined : billCarry(x);
  return { supplierName: toStr(x.supplier), invoiceNo: toStr(x.invoiceNumber), invoiceDate: date(x.invoiceDate), dueDate: date(x.dueDate), registration: normRegistration(toStr(x.registrationNumber)), amount: toNum(x.amount), taxAmount: toNum(x.taxAmount), items, ...(toStr(x.addressee) ? { addressee: toStr(x.addressee) } : {}), ...(carry ? { carry } : {}) };
}

/* ---------------- 仕入先の照合 ---------------- */

/** 登録番号を T + 13 桁にそろえる (形が違えば undefined) */
export function normRegistration(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const t = v.normalize("NFKC").replace(/[\s\-‐ー－]/g, "").toUpperCase();
  const m = /^T?(\d{13})$/.exec(t);
  return m ? `T${m[1]}` : undefined;
}

/** 文の中の登録番号 (T と 13 桁。区切りの空白・ハイフンも) */
export function registrationsIn(text: string | undefined): string[] {
  const out = new Set<string>();
  for (const m of (text ?? "").normalize("NFKC").matchAll(/T\s*[-‐]?\s*((?:\d[\s\-‐]?){12}\d)(?!\d)/g)) {
    const r = normRegistration(m[1]);
    if (r) out.add(r);
  }
  return [...out];
}

/** 会社名をそろえる (法人格・敬称・記号・空白を外す) */
export function companyKey(name: string | undefined): string {
  return (name ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|一般財団法人|\(株\)|\(有\)|\(合\)|㈱|㈲|御中|様|殿/g, "")
    .replace(/[\s・.,、。()（）「」『』\-‐ー_/]/g, "");
}

/** 名前の近さ (0〜1。同じ = 1・片方がもう片方を含む = 0.85 以上・ほかは 2 文字の組の重なり) */
export function nameScore(a: string | undefined, b: string | undefined): number {
  const x = companyKey(a);
  const y = companyKey(b);
  if (!x || !y) return 0;
  // 「総合インテリアの拓飾」と「インテリア拓飾」: 名前の中の「の」を外しても比べる (お客様のご連絡 2026-12-13「■9」)
  const xn = x.replace(/の/g, "");
  const yn = y.replace(/の/g, "");
  if ((xn !== x || yn !== y) && xn.length >= 2 && yn.length >= 2) return Math.max(keyScore(x, y), keyScore(xn, yn));
  return keyScore(x, y);
}

function keyScore(x: string, y: string): number {
  if (x === y) return 1;
  const [s, l] = x.length <= y.length ? [x, y] : [y, x];
  if (s.length >= 2 && l.includes(s)) return 0.85 + 0.15 * (s.length / l.length);
  const grams = (t: string) => {
    const g = new Map<string, number>();
    for (let i = 0; i < t.length - 1; i++) g.set(t.slice(i, i + 2), (g.get(t.slice(i, i + 2)) ?? 0) + 1);
    return g;
  };
  const ga = grams(x);
  const gb = grams(y);
  let both = 0;
  for (const [k, n] of ga) both += Math.min(n, gb.get(k) ?? 0);
  const total = Math.max(1, x.length - 1 + (y.length - 1));
  return (2 * both) / total;
}

/** 誰でも使えるメールのドメイン (ドメインだけでは会社を決めない) */
const FREE_DOMAINS = /(^|\.)(gmail\.com|googlemail\.com|yahoo\.co\.jp|ymail\.ne\.jp|icloud\.com|me\.com|mac\.com|outlook\.(com|jp)|hotmail\.(com|co\.jp)|live\.(jp|com)|msn\.com|docomo\.ne\.jp|ezweb\.ne\.jp|au\.com|softbank\.ne\.jp|i\.softbank\.jp|ybb\.ne\.jp|nifty\.com|biglobe\.ne\.jp|ocn\.ne\.jp|so-net\.ne\.jp|dion\.ne\.jp|plala\.or\.jp|kcn\.jp|aol\.com)$/i;
export const domainOf = (addr: string | undefined): string | undefined => {
  const d = (addr ?? "").trim().toLowerCase().split("@")[1];
  return d && !FREE_DOMAINS.test(d) ? d : undefined;
};

export const LEARNING_ID = "bill_learning";
export interface SenderMemory {
  supplierId: string;
  at: string;
  by: string;
}

export function senderMemory(db: Pick<Database, "settings">): Record<string, SenderMemory> {
  const v = db.settings.find((s) => s.id === LEARNING_ID)?.value as { senders?: Record<string, SenderMemory> } | undefined;
  return v?.senders && typeof v.senders === "object" ? v.senders : {};
}

/** 差出人 → 仕入先を覚える (mutate の中で呼ぶ。人が選んだ・登録したとき) */
export function rememberSender(db: Pick<Database, "settings">, senderKey: string | undefined, supplierId: string, userId: string, now: string): void {
  if (!senderKey || !supplierId) return;
  let row = db.settings.find((s) => s.id === LEARNING_ID);
  if (!row) {
    row = { id: LEARNING_ID, value: { senders: {} }, updatedBy: userId, updatedAt: now };
    db.settings.push(row);
  }
  const v = row.value as { senders?: Record<string, SenderMemory> };
  v.senders = { ...(v.senders ?? {}), [senderKey]: { supplierId, at: now, by: userId } };
  row.updatedBy = userId;
  row.updatedAt = now;
}

export const senderKeyOf = (via: BillInboxVia, from: { fromAddress?: string; faxNumber?: string }): string | undefined => {
  if (via === "mail" && from.fromAddress) return `m:${from.fromAddress.trim().toLowerCase()}`;
  if (via === "fax" && from.faxNumber) return `f:${from.faxNumber.replace(/\D/g, "")}`;
  return undefined;
};

export interface SupplierCandidate {
  supplier: Supplier;
  score: number;
  reason: string;
}

export interface SupplierMatch {
  supplierId?: string;
  by?: SupplierBy;
  candidates: SupplierCandidate[];
}

export interface SupplierHints {
  /** 届いたときに分かっている仕入先 (メールアドレス・FAX 番号が登録済み) */
  supplierId?: string;
  supplierBy?: SupplierBy;
  registration?: string;
  /** PDF の文字 (登録番号を探す) */
  text?: string;
  fromAddress?: string;
  senderKey?: string;
  supplierName?: string;
}

const activeSuppliers = (db: Pick<Database, "suppliers">) => db.suppliers.filter((s) => s.active !== false);

/**
 * 仕入先を決める: 登録番号 (T + 13 桁) → 届いたときに分かった仕入先 → メールアドレス → 前回と同じ差出人 (覚え) → ドメイン (1 社だけ) → 会社名 (1 社だけ近い)。
 * 決まらなければ候補だけ (人が選ぶ)
 */
export function matchSupplier(db: Pick<Database, "suppliers" | "settings">, h: SupplierHints): SupplierMatch {
  const list = activeSuppliers(db);
  const regs = [...new Set([...(h.registration ? [normRegistration(h.registration)] : []), ...registrationsIn(h.text)].filter(Boolean) as string[])];
  const byReg = list.filter((s) => regs.includes(normRegistration(s.registrationNumber) ?? ""));
  const scored = list
    .map((s) => ({ supplier: s, score: nameScore(h.supplierName, s.name), reason: "会社名" }))
    .filter((c) => c.score >= 0.5)
    .sort((a, b) => b.score - a.score);
  const candidates: SupplierCandidate[] = [...byReg.map((s) => ({ supplier: s, score: 1, reason: "登録番号" })), ...scored.filter((c) => !byReg.includes(c.supplier))].slice(0, 6);
  const done = (supplierId: string, by: SupplierBy): SupplierMatch => ({ supplierId, by, candidates });
  if (byReg.length === 1) return done(byReg[0].id, "registration");
  if (h.supplierId && list.some((s) => s.id === h.supplierId)) return done(h.supplierId, h.supplierBy ?? "email");
  const addr = (h.fromAddress ?? "").trim().toLowerCase();
  // 仕入先のメール → 「請求書・領収書の受け取り方」で登録した送信元のアドレス・ドメイン (1 社に決まるときだけ)
  const bySender = addr ? supplierBySender(list, addr) : undefined;
  if (bySender) return done(bySender.supplier.id, bySender.by === "email" ? "email" : "bill_sender");
  const mem = h.senderKey ? senderMemory(db)[h.senderKey] : undefined;
  if (mem && list.some((s) => s.id === mem.supplierId)) return done(mem.supplierId, "sender");
  const dom = domainOf(addr);
  if (dom) {
    const byDom = list.filter((s) => domainOf(s.email) === dom);
    if (byDom.length === 1) return done(byDom[0].id, "domain");
  }
  if (scored.length && scored[0].score >= 0.85 && (scored.length === 1 || scored[1].score < scored[0].score - 0.1)) return done(scored[0].supplier.id, "name");
  return { candidates };
}

/* ---------------- 二重の確かめ ---------------- */

export interface BillDuplicate {
  kind: "number" | "near";
  type: "purchase" | "document";
  id: string;
  label: string;
  href: string;
}

const normNo = (v: string | undefined) => (v ?? "").normalize("NFKC").replace(/[\s\-‐ー－_/#№]/g, "").toUpperCase().replace(/^NO\.?/, "");
const dayDiff = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000;

/**
 * 二重の受け取り・登録の注意: 同じ仕入先で ① 同じ請求書番号 (登録済みの仕入請求書・受信箱のほかの請求書) ② 同じ金額で請求日が 3 日以内。
 * 破棄した請求書・却下した仕入は数えない。この請求書から登録した仕入は除く
 */
export function billDuplicates(db: Pick<Database, "documents" | "purchases">, d: CapturedDocument, supplierId = billMeta(d)?.supplierId): BillDuplicate[] {
  if (!supplierId) return [];
  const f = billFields(d);
  const no = normNo(f.invoiceNo);
  const out: BillDuplicate[] = [];
  const near = (date: string | undefined, amount: number | undefined) => f.amount !== undefined && amount === f.amount && f.invoiceDate !== undefined && date !== undefined && dayDiff(date, f.invoiceDate) <= 3;
  for (const p of db.purchases as PurchaseInvoice[]) {
    if (p.supplierId !== supplierId || p.status === "rejected" || p.documentId === d.id || (d.linkedId && p.id === d.linkedId)) continue;
    const label = `仕入請求書 ${p.number} (${p.invoiceDate} ¥${p.amount.toLocaleString("ja-JP")})`;
    if (sameBillNo(no, normNo(p.supplierInvoiceNo), [f.amount, f.carry?.current], [p.amount])) out.push({ kind: "number", type: "purchase", id: p.id, label, href: `/purchases/${p.id}` });
    else if (near(p.invoiceDate, p.amount)) out.push({ kind: "near", type: "purchase", id: p.id, label, href: `/purchases/${p.id}` });
  }
  for (const x of db.documents) {
    if (x.id === d.id || !isBillInboxDoc(x) || x.status === "discarded" || billMeta(x)!.supplierId !== supplierId) continue;
    if (x.linkedId && out.some((o) => o.type === "purchase" && o.id === x.linkedId)) continue;
    if (d.linkedId && x.linkedId === d.linkedId) continue;
    const g = billFields(x);
    const label = `受信箱の請求書 ${x.fileName}${g.invoiceDate ? ` (${g.invoiceDate}${g.amount !== undefined ? ` ¥${g.amount.toLocaleString("ja-JP")}` : ""})` : ""}`;
    const href = `/payables/inbox?doc=${x.id}`;
    if (sameBillNo(no, normNo(g.invoiceNo), [f.amount], [g.amount])) out.push({ kind: "number", type: "document", id: x.id, label, href });
    else if (near(g.invoiceDate, g.amount)) out.push({ kind: "near", type: "document", id: x.id, label, href });
  }
  return out;
}

/* ---------------- Web で受け取る請求書の発行のお知らせ ---------------- */

export interface BillNotice {
  id: string;
  /** 受け取った月 (settings の行。変えない) */
  month: string;
  sourceKey: string;
  receivedAt: string;
  /** Bill One・ZAC など */
  service?: string;
  fromName?: string;
  fromAddress?: string;
  subject?: string;
  /** 本文の先頭 */
  text?: string;
  links: string[];
  supplierId?: string;
  supplierBy?: SupplierBy;
  /** 本文から読んだ請求元の名前 (仕入先が決まらないとき) */
  supplierGuess?: string;
  /** 送信元の確認 (DMARC) に失敗したメールの理由 (なりすましの可能性。リンクを開けない・到着チェックに数えない) */
  spoofed?: string;
  storeId: StoreId;
  evidenceId?: string;
  status: "open" | "done" | "skipped";
  /** 取得して受信箱に入れた請求書 */
  docIds?: string[];
  doneAt?: string;
  doneBy?: string;
  note?: string;
  /** お知らせの本文 (請求額・振替日) から登録した仕入請求書 */
  purchaseId?: string;
  /** 帳票の印 (帳票No・帳票ファイル名・請求書番号。mail-kind.ts の noticeDocKeys) */
  docKeys?: string[];
  /** 同じ帳票の再送のお知らせ (「まだダウンロードされていません」。新しい 10 件) */
  reminders?: { sourceKey: string; receivedAt: string }[];
}

export const NOTICE_PREFIX = "bill_notices:";
export const NOTICE_STATUS: Record<BillNotice["status"], { label: string; tone: "warn" | "good" | "neutral" }> = { open: { label: "取得が必要", tone: "warn" }, done: { label: "取得済み", tone: "good" }, skipped: { label: "対応不要", tone: "neutral" } };

export function billNotices(db: Pick<Database, "settings">): BillNotice[] {
  const out: BillNotice[] = [];
  for (const s of db.settings ?? []) {
    if (!s.id.startsWith(NOTICE_PREFIX)) continue;
    const list = (s.value as { list?: unknown })?.list;
    if (Array.isArray(list)) for (const n of list as BillNotice[]) if (n && typeof n.id === "string" && !isAeonSpamMail(n)) out.push(n);
  }
  return out.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

export const findNotice = (db: Pick<Database, "settings">, id: string) => billNotices(db).find((n) => n.id === id);

export function canSeeNotice(user: User, n: Pick<BillNotice, "storeId">): boolean {
  return canUseBillInbox(user) && canAccessStore(user, n.storeId);
}

function touchNotice(db: Pick<Database, "settings">, month: string, userId: string, now: string) {
  const row = db.settings.find((s) => s.id === `${NOTICE_PREFIX}${month}`);
  if (row) {
    row.updatedBy = userId;
    row.updatedAt = now;
  }
}

/** 同じメールのお知らせ (記録したお知らせか、その再送として数えたお知らせ) */
export const noticeOfSource = (db: Pick<Database, "settings">, sourceKey: string) => billNotices(db).find((x) => x.sourceKey === sourceKey || x.reminders?.some((r) => r.sourceKey === sourceKey));

/**
 * 同じ帳票のお知らせ (帳票の印が重なり、同じ仕入先か同じ差出人のアドレス)。Web 帳票サービスの「まだダウンロードされていません」の再送を 1 件にまとめる
 */
export function sameDocNotice(db: Pick<Database, "settings">, n: { docKeys?: string[]; supplierId?: string; fromAddress?: string }): BillNotice | undefined {
  if (!n.docKeys?.length) return undefined;
  const addr = (n.fromAddress ?? "").trim().toLowerCase();
  return billNotices(db).find((x) => x.docKeys?.some((k) => n.docKeys!.includes(k)) && ((n.supplierId && x.supplierId === n.supplierId) || (addr && (x.fromAddress ?? "").trim().toLowerCase() === addr)));
}

/** 再送のお知らせを前のお知らせに足す (mutate の中) */
export function addNoticeReminder(db: Pick<Database, "settings">, n: BillNotice, r: { sourceKey: string; receivedAt: string }, userId: string, now: string): void {
  if (n.sourceKey === r.sourceKey || n.reminders?.some((x) => x.sourceKey === r.sourceKey)) return;
  n.reminders = [...(n.reminders ?? []), r].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 10);
  touchNotice(db, n.month, userId, now);
}

/** お知らせを記録する (mutate の中。同じ元 = sourceKey は 1 件) */
export function addNotice(db: Pick<Database, "settings">, n: BillNotice, userId: string, now: string): { notice: BillNotice; created: boolean } {
  const same = noticeOfSource(db, n.sourceKey);
  if (same) return { notice: same, created: false };
  const id = `${NOTICE_PREFIX}${n.month}`;
  let row = db.settings.find((s) => s.id === id);
  if (!row) {
    row = { id, value: { list: [] }, updatedBy: userId, updatedAt: now };
    db.settings.push(row);
  }
  const v = row.value as { list?: BillNotice[] };
  if (!Array.isArray(v.list)) v.list = [];
  v.list.push(n);
  touchNotice(db, n.month, userId, now);
  return { notice: n, created: true };
}

/** お知らせの状態を変える (取得済み・対応不要・取得が必要に戻す)。問題があれば理由の文 */
export function setNoticeStatus(db: Pick<Database, "settings">, id: string, status: BillNotice["status"], userId: string, now: string, opts: { note?: string; docIds?: string[] } = {}): string | undefined {
  const n = findNotice(db, id);
  if (!n) return "お知らせが見つかりません。";
  if (status === "skipped" && !opts.note?.trim()) return "対応不要にする理由 (メモ) を入れてください。";
  n.status = status;
  if (status === "open") {
    delete n.doneAt;
    delete n.doneBy;
    delete n.note;
  } else {
    n.doneAt = now;
    n.doneBy = userId;
    if (opts.note?.trim()) n.note = opts.note.trim().slice(0, 300);
  }
  if (opts.docIds?.length) n.docIds = [...new Set([...(n.docIds ?? []), ...opts.docIds])];
  touchNotice(db, n.month, userId, now);
  return undefined;
}

/**
 * お知らせの仕入先: 差出人のアドレス (登録済み) → 人が選んだ差出人の覚え → ドメイン (1 社) → (請求書のサービスのドメインからのお知らせだけ) 本文の請求元の名前 →
 * 受け取り方がそのサービス (Bill One・ZAC) の仕入先 (1 社) → 本文に名前のある仕入先 (1 社)
 * 登録のない差出人のお知らせは、本文の名前・サービスの言葉で仕入先を決めない (なりすましのメールで仕入先の請求書が届いたように見えた。2026-12-06)。
 * そのときは名前の候補だけを guess に返す
 */
export function guessNoticeSupplier(db: Pick<Database, "suppliers" | "settings">, h: { supplierId?: string; fromAddress?: string; senderKey?: string; issuer?: string; serviceVia?: string; text?: string }): { supplierId?: string; by?: SupplierBy; guess?: string } {
  const list = activeSuppliers(db);
  if (h.supplierId && list.some((s) => s.id === h.supplierId)) return { supplierId: h.supplierId, by: "email" };
  const fromService = noticeSenderTrust({ fromAddress: h.fromAddress }) === "service";
  const nameOf = (id: string) => list.find((s) => s.id === id)?.name;
  let guess: string | undefined;
  const m = matchSupplier(db, { fromAddress: h.fromAddress, senderKey: h.senderKey, supplierName: h.issuer });
  if (m.supplierId && (m.by !== "name" || fromService)) return { supplierId: m.supplierId, by: m.by };
  if (m.supplierId) guess = nameOf(m.supplierId);
  if (h.serviceVia && h.serviceVia !== "web" && fromService) {
    const byVia = list.filter((s) => s.payProfile?.via === h.serviceVia);
    if (byVia.length === 1) return { supplierId: byVia[0].id, by: "service" };
  }
  const text = companyKey(h.text?.slice(0, 3000));
  if (text) {
    const named = list.filter((s) => companyKey(s.name).length >= 3 && text.includes(companyKey(s.name)));
    if (named.length === 1) {
      if (fromService) return { supplierId: named[0].id, by: "name" };
      guess ??= named[0].name;
    }
  }
  return guess ? { guess } : {};
}

/* ---------------- 到着チェック (src/lib/payables/arrival.ts) ---------------- */

export interface ArrivedBill {
  kind: "document" | "notice";
  id: string;
  label: string;
  href: string;
  /** 請求日 (読み取った日。なければ届いた日) */
  date: string;
}

/** 仕入先ごとの、届いて未登録の請求書 (受信箱の確認待ち・読み取り待ち) と、取得が必要な Web の請求書のお知らせ */
export function arrivedBills(db: Pick<Database, "documents" | "settings">, supplierId: string): ArrivedBill[] {
  const out: ArrivedBill[] = [];
  for (const d of db.documents) {
    const m = billMeta(d);
    if (!m || d.kind !== "supplier_invoice" || m.supplierId !== supplierId) continue;
    const st = billState(d);
    if (st !== "waiting" && st !== "review") continue;
    const f = billFields(d);
    out.push({ kind: "document", id: d.id, label: `受信箱 ${d.fileName}${f.amount !== undefined ? ` ¥${f.amount.toLocaleString("ja-JP")}` : ""}`, href: `/payables/inbox?doc=${d.id}`, date: f.invoiceDate ?? jstDay(m.receivedAt) });
  }
  for (const n of billNotices(db)) {
    // 登録のない差出人のお知らせ (なりすましかもしれない) は数えない
    if (n.supplierId !== supplierId || n.status !== "open" || noticeSenderTrust(n) === "unknown") continue;
    out.push({ kind: "notice", id: n.id, label: `Web の請求書 (取得が必要)${n.service ? ` ${n.service}` : ""}`, href: `/payables/inbox?tab=notices#${n.id}`, date: jstDay(n.receivedAt) });
  }
  return out;
}

/** 日時 (ISO) の日本時間の日付 */
export function jstDay(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso.slice(0, 10) : new Date(t + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
