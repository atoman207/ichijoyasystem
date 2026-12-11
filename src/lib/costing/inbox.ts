import type { AppSetting, Database, StoreId, Supplier, User } from "@/lib/db/types";
import { buildCaseMap, type CaseMembers } from "@/lib/case-group";
import { addressMatch, addressParts } from "@/lib/customer-match";
import { canManageCostingSettings, canUseCosting } from "@/lib/auth/permissions";
import { quotesOf, type RawContractorQuote } from "./read";

/**
 * 届いた協力業者様の見積書 (オプション機能「AI によるリフォーム見積の作成」第 1 段階 (6))
 * ------------------------------------------------------------
 * 会社のメール (添付ファイル)・LINE (協力業者様の 1 対 1・業者・現場のグループのファイル)・FAX (AI が見積書と判定)・画面からのアップロードを
 * 同じ形の「届いた見積書」にし、差出人・お客様のお名前・現場の住所・案件番号から該当する案件の候補を出す。
 * 担当者が案件を選ぶと、その案件の原価・粗利の計算に読み取る (src/lib/actions/costing-inbox.ts)。
 * 記録は settings の行 (id = quote_inbox:<ID>)。ファイルの本体は storage.ts の quote-inbox/<ID>/ (FAX は FAX のファイルをそのまま使う)
 */

export const INBOX_PREFIX = "quote_inbox:";
export const INBOX_KEEP_DAYS = 180;

export type InboxVia = "mail" | "line" | "fax" | "upload";
export const INBOX_VIA_LABEL: Record<InboxVia, string> = { mail: "メール", line: "LINE", fax: "FAX", upload: "画面から追加" };

export interface InboxFile {
  name: string;
  key: string;
  contentType: string;
  size: number;
  /** doc = 見積書ではなく商品資料・図面・写真 (AI で読み取らず、案件の資料に登録する)。空 = 見積書 */
  role?: "doc";
}

/** 見積書として読み取るファイル / 案件の資料に登録するファイル */
export const quoteFilesOf = (it: { files: InboxFile[] }): InboxFile[] => it.files.filter((f) => f.role !== "doc");
export const docFilesOf = (it: { files: InboxFile[] }): InboxFile[] => it.files.filter((f) => f.role === "doc");

export interface InboxCandidate {
  caseId: string;
  score: number;
  reasons: string[];
}

export interface InboxItem {
  id: string;
  via: InboxVia;
  /** 同じものを二重に取り込まないための印 (mail_<UIDVALIDITY>_<UID> / line_<メッセージ> / fax_<ID> / upload_<ID>) */
  sourceKey: string;
  receivedAt: string;
  /** 差出人 (会社名・お名前・メールアドレス) */
  from: string;
  fromDetail?: string;
  supplierId?: string;
  /** 差出人の印 (m:メールアドレス / f:FAX 番号 / l:LINE のユーザー / g:LINE のグループ)。前に同じ差出人から届いた見積書の案件を候補にする */
  senderKey?: string;
  subject?: string;
  /** 本文 (先頭 1,000 文字) */
  body?: string;
  files: InboxFile[];
  /** PDF の文字 (案件の候補に使う。先頭 6,000 文字) */
  text?: string;
  /** LINE のグループ・FAX の案件番号から分かった案件 */
  caseHint?: string;
  candidates: InboxCandidate[];
  /** 見る店舗 (案件の候補の店舗。分からなければ hq = 店長・本部・管理者) */
  storeId: StoreId;
  status: "new" | "assigned" | "ignored";
  /** AI の読み取り (案件の候補を探すときに読んだら、原価の計算に使い回す) */
  read?: { data: RawContractorQuote; ai?: string; at: string; error?: string };
  costingId?: string;
  doneAt?: string;
  doneBy?: string;
  note?: string;
  createdBy: string;
}

function fromRow(row: AppSetting): InboxItem | undefined {
  const v = row.value as Partial<InboxItem> | undefined;
  if (!v || typeof v !== "object" || !v.id || !Array.isArray(v.files)) return undefined;
  return { candidates: [], status: "new", storeId: "hq", from: "", createdBy: "system", ...v } as InboxItem;
}

export function inboxItems(db: Pick<Database, "settings">): InboxItem[] {
  return db.settings
    .filter((s) => s.id.startsWith(INBOX_PREFIX))
    .map(fromRow)
    .filter((x): x is InboxItem => Boolean(x))
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

export function inboxItem(db: Pick<Database, "settings">, id: string): InboxItem | undefined {
  const row = db.settings.find((s) => s.id === INBOX_PREFIX + id);
  return row ? fromRow(row) : undefined;
}

export function putInboxItem(db: Database, item: InboxItem, userId: string, now: string): void {
  const id = INBOX_PREFIX + item.id;
  const value = JSON.parse(JSON.stringify(item)) as Record<string, unknown>;
  const row = db.settings.find((s) => s.id === id);
  if (row) {
    row.value = value;
    row.updatedAt = now;
    row.updatedBy = userId;
  } else db.settings.push({ id, value, updatedAt: now, updatedBy: userId });
}

export function hasInboxSource(db: Pick<Database, "settings">, sourceKey: string): boolean {
  return db.settings.some((s) => s.id.startsWith(INBOX_PREFIX) && (s.value as { sourceKey?: string } | undefined)?.sourceKey === sourceKey);
}

/**
 * 同じメールから取り込んだ見積書があるか (受信箱と迷惑メールのフォルダのあいだで移したメールは番号 (sourceKey) が変わる。
 * 差出人のアドレスと受け取った日時 (フォルダを移しても変わらない) で見分ける)
 */
export function hasInboxMail(db: Pick<Database, "settings">, m: { fromDetail?: string; receivedAt: string }): boolean {
  const from = (m.fromDetail ?? "").trim().toLowerCase();
  if (!from || !m.receivedAt) return false;
  return db.settings.some((s) => {
    if (!s.id.startsWith(INBOX_PREFIX)) return false;
    const v = s.value as { via?: string; fromDetail?: string; receivedAt?: string } | undefined;
    return v?.via === "mail" && (v.fromDetail ?? "").trim().toLowerCase() === from && v.receivedAt === m.receivedAt;
  });
}

/** 古い記録を外す (対応済み・対象外で 180 日を過ぎたもの)。消した記録のファイルの場所を返す */
export function pruneInbox(db: Database, now: string): string[] {
  const limit = new Date(Date.parse(now) - INBOX_KEEP_DAYS * 86400000).toISOString();
  const keys: string[] = [];
  db.settings = db.settings.filter((s) => {
    if (!s.id.startsWith(INBOX_PREFIX)) return true;
    const v = s.value as Partial<InboxItem> | undefined;
    if (!v || v.status === "new" || (v.receivedAt ?? now) >= limit) return true;
    for (const f of v.files ?? []) if (f.key?.startsWith("quote-inbox/")) keys.push(f.key);
    return false;
  });
  return keys;
}

/* ------------------------------------------------------------------ */
/* 見る人                                                               */
/* ------------------------------------------------------------------ */

/** 届いた見積書を見られるか: 店長・本部・管理者はすべて、店舗の社員は見る店舗か案件の候補の店舗が自店舗のもの */
export function canSeeInboxItem(user: User, db: Pick<Database, "inquiries" | "quotes" | "orders">, item: InboxItem): boolean {
  if (!user.active) return false;
  if (canManageCostingSettings(user)) return true;
  if (canUseCosting(user, item.storeId)) return true;
  const stores = candidateStores(db, item);
  return stores.some((s) => canUseCosting(user, s));
}

function candidateStores(db: Pick<Database, "inquiries" | "quotes" | "orders">, item: InboxItem): StoreId[] {
  const ids = new Set(item.candidates.map((c) => c.caseId));
  const out = new Set<StoreId>();
  for (const r of [...db.orders, ...db.quotes, ...db.inquiries]) if (ids.has(r.id)) out.add(r.storeId);
  return [...out];
}

/* ------------------------------------------------------------------ */
/* 見積書のメールか (メールの添付ファイルを取り込むか)                     */
/* ------------------------------------------------------------------ */

const QUOTE_WORDS = /見積|御見積|お見積|内訳|見積り|積算/;
const FILE_RE = /\.(pdf|jpe?g|png|webp)$/i;

/**
 * メールの添付ファイルを届いた見積書にするか:
 * 添付に PDF・写真があり、件名・本文・ファイル名に「見積」「内訳」がある (協力業者様の登録のアドレスからなら言葉がなくても PDF は取り込む)。
 * 自動送信・メールマガジンは除く
 */
export function isQuoteMail(m: { subject?: string; text?: string; fromAddress?: string; fileNames: string[]; bulk?: boolean }, suppliers: Pick<Supplier, "email">[]): boolean {
  if (m.bulk) return false;
  const files = m.fileNames.filter((n) => FILE_RE.test(n));
  if (!files.length) return false;
  const words = `${m.subject ?? ""}\n${(m.text ?? "").slice(0, 3000)}\n${files.join("\n")}`.normalize("NFKC");
  if (QUOTE_WORDS.test(words)) return true;
  const addr = (m.fromAddress ?? "").trim().toLowerCase();
  return Boolean(addr) && suppliers.some((s) => (s.email ?? "").trim().toLowerCase() === addr) && files.some((n) => /\.pdf$/i.test(n));
}

/**
 * LINE のファイルを届いた見積書にするか: 協力業者様 (登録済み) からの PDF・写真 / 案件にひも付けた現場のグループの PDF (名前に関わらず。現場の写真は除く) /
 * そのほかは名前に「見積」「内訳」のある PDF だけ (グループの写真は現場の写真が多いため)
 */
export function isQuoteLineFile(fileName: string | undefined, opts: { fromSupplier: boolean; siteGroup?: boolean }): boolean {
  if (!fileName || !FILE_RE.test(fileName)) return false;
  if (opts.fromSupplier) return true;
  if (opts.siteGroup && /\.pdf$/i.test(fileName)) return true;
  return QUOTE_WORDS.test(fileName.normalize("NFKC")) && /\.pdf$/i.test(fileName);
}

/** PDF の文字に見積書の言葉があるか (件名・ファイル名に言葉のないメールの PDF を確かめる) */
export const hasQuoteWords = (text: string) => QUOTE_WORDS.test(text.normalize("NFKC"));

/** 差出人の印 (前に同じ差出人から届いた見積書の案件を候補にするため) */
export function senderKeyOf(item: Pick<InboxItem, "senderKey" | "supplierId">): string | undefined {
  return item.supplierId ? `s:${item.supplierId}` : item.senderKey || undefined;
}

/** 同じ差出人から前に届いて案件に読み取った見積書の案件 (計算の案件) */
function senderCaseIds(db: Database, keys: string[]): string[] {
  if (!keys.length) return [];
  const out: string[] = [];
  for (const it of inboxItems(db)) {
    if (it.status !== "assigned" || !it.costingId) continue;
    const k = senderKeyOf(it);
    if (!k || !keys.includes(k)) continue;
    // 計算の案件 (案件から作った計算は caseId、見積書から作った計算は見積の ID = buildCaseMap で案件になる)
    const sheet = db.settings.find((x) => x.id === `quote_costing:${it.costingId}`)?.value as { caseId?: string; quoteId?: string } | undefined;
    const caseId = sheet?.caseId || sheet?.quoteId;
    if (caseId && !out.includes(caseId)) out.push(caseId);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 案件の候補                                                           */
/* ------------------------------------------------------------------ */

const CLOSED_ORDER = new Set(["completed", "invoiced", "paid", "cancelled"]);
const RECENT_DAYS = 240;

function lastAt(m: CaseMembers): string {
  return [...m.inquiries.map((i) => i.updatedAt ?? i.receivedAt), ...m.quotes.map((q) => q.updatedAt ?? q.createdAt), ...m.orders.map((o) => o.updatedAt ?? o.createdAt)].filter(Boolean).sort().at(-1) ?? "";
}

/** 候補にする案件: 施工が終わっていない受注のある案件、受注のない案件は 240 日以内に動いたもの */
function activeCase(m: CaseMembers, since: string): boolean {
  if (m.orders.length) return m.orders.some((o) => !CLOSED_ORDER.has(o.status));
  if (m.quotes.length && m.quotes.every((q) => q.status === "rejected" || q.status === "expired")) return false;
  return lastAt(m) >= since;
}

const norm = (s: string) => s.normalize("NFKC").replace(/[\s　]+/g, "");
const surnameOf = (name: string) => name.trim().split(/[\s　]+/)[0] ?? "";

export interface MatchInput {
  text: string;
  clientName?: string;
  siteAddress?: string;
  supplierId?: string;
  caseHint?: string;
  /** 差出人の印 (senderKeyOf) */
  senderKey?: string;
}

/**
 * 届いた見積書の案件の候補 (点数の高い順・5 件まで)。
 * - LINE のグループ・FAX の案件番号の案件 = 100 / 本文・PDF に受注・見積・問い合わせの番号 = 95
 * - お客様のお名前: フルネーム 70・名字 + 様 / 邸 55 (1 文字の名字は「様」「邸」が続くときだけ)
 * - 現場の住所: AI が読んだ工事場所と案件の住所が同じ 80 (号の省略 65・同じ建物 50) / 本文に町名と番地 60
 * - お名前と住所の両方なら +25、この業者に発注・仕入のある案件・同じ差出人から前に見積書が届いた案件なら +10
 * - 同じ差出人から前に見積書が届いた進行中の案件が 1 つだけなら、お名前・住所が書かれていなくても候補 (50)
 */
export function inboxCandidates(db: Database, input: MatchInput, today: string): InboxCandidate[] {
  const map = buildCaseMap(db);
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - RECENT_DAYS * 86400000).toISOString().slice(0, 10);
  const text = norm(`${input.text}\n${input.clientName ?? ""}`);
  const customers = new Map(db.customers.map((c) => [c.id, c]));
  const supplierOrders = new Set<string>();
  if (input.supplierId) {
    for (const p of db.purchases) if (p.supplierId === input.supplierId && p.orderId) supplierOrders.add(p.orderId);
    for (const po of db.purchaseOrders ?? []) if (po.supplierId === input.supplierId) for (const id of po.orderIds ?? []) supplierOrders.add(id);
  }
  const fromSender = new Set(senderCaseIds(db, [input.senderKey, input.supplierId ? `s:${input.supplierId}` : undefined].filter((x): x is string => Boolean(x))).map((c) => map.caseOf(c)).filter(Boolean));
  const activeSender = [...fromSender].filter((id) => {
    const mm = map.members(id!);
    return mm && activeCase(mm, since);
  });
  const out: InboxCandidate[] = [];
  for (const m of map.all()) {
    const hinted = input.caseHint && map.caseOf(input.caseHint) === m.id;
    if (!hinted && !activeCase(m, since)) continue;
    const reasons: string[] = [];
    let score = 0;
    if (hinted) {
      score = 100;
      reasons.push("LINE のグループ・FAX の案件番号の案件");
    }
    const numbers = [...m.orders.map((o) => o.number), ...m.quotes.map((q) => q.number), ...m.inquiries.map((i) => i.number)].filter(Boolean);
    const num = numbers.find((n) => n.length >= 6 && text.includes(norm(n)));
    if (num) {
      score = Math.max(score, 95);
      reasons.push(`番号 ${num} が書かれています`);
    }
    const custIds = new Set([...m.orders, ...m.quotes, ...m.inquiries].map((r) => r.customerId).filter(Boolean) as string[]);
    let nameScore = 0;
    let addrScore = 0;
    for (const cid of custIds) {
      const c = customers.get(cid);
      if (!c || c.tags?.includes("予定表から登録")) continue;
      const full = norm(c.name);
      const sur = norm(surnameOf(c.name));
      if (full.length >= 3 && text.includes(full)) {
        nameScore = Math.max(nameScore, 70);
        reasons.push(`お名前「${c.name}」`);
      } else if (sur.length >= 2 ? new RegExp(`${escapeRe(sur)}(様|邸|殿|宅|さま)`).test(text) : sur.length === 1 && new RegExp(`${escapeRe(sur)}(様邸|様|邸)`).test(text)) {
        nameScore = Math.max(nameScore, 55);
        reasons.push(`名字「${surnameOf(c.name)}」`);
      }
      const addrs = [c.address, ...m.quotes.map((q) => q.siteAddress), ...m.orders.map((o) => o.siteAddress), ...m.inquiries.map((i) => i.siteAddress)].filter((a): a is string => Boolean(a && a.trim()));
      for (const a of addrs) {
        if (input.siteAddress) {
          const r = addressMatch(input.siteAddress, a);
          const s = r === "exact" ? 80 : r === "partial" ? 65 : r === "building" ? 50 : 0;
          if (s > addrScore) {
            addrScore = s;
            reasons.push(`工事場所「${input.siteAddress}」`);
          }
        }
        const p = addressParts(a);
        const town = norm(p.core || p.town);
        if (town.length >= 2 && p.num && text.includes(town) && text.includes(`${town}${norm(p.num).split("-")[0]}`) && addrScore < 60) {
          addrScore = 60;
          reasons.push(`住所「${p.core || p.town}${p.num}」`);
        }
      }
    }
    if (nameScore && addrScore) score = Math.max(score, Math.min(99, Math.max(nameScore, addrScore) + 25));
    else score = Math.max(score, nameScore, addrScore);
    if (score && m.orders.some((o) => supplierOrders.has(o.id))) {
      score = Math.min(100, score + 10);
      reasons.push("この業者に発注・仕入のある案件");
    }
    if (fromSender.has(m.id)) {
      if (score) {
        score = Math.min(100, score + 10);
        reasons.push("同じ差出人から前にも見積書が届いた案件");
      } else if (activeSender.length === 1 && activeSender[0] === m.id) {
        score = 50;
        reasons.push("同じ差出人から前にも見積書が届いた案件 (進行中はこの案件だけ)");
      }
    }
    if (score >= 50) out.push({ caseId: m.id, score, reasons: [...new Set(reasons)].slice(0, 4) });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 5);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 見る店舗: いちばん点数の高い候補の案件の店舗 (なければ hq) */
export function inboxStoreOf(db: Pick<Database, "inquiries" | "quotes" | "orders">, candidates: InboxCandidate[], fallback: StoreId = "hq"): StoreId {
  const top = candidates[0];
  if (!top) return fallback;
  const r = [...db.orders, ...db.quotes, ...db.inquiries].find((x) => x.id === top.caseId);
  return r?.storeId ?? fallback;
}

/** AI の読み取り (1 つのファイルに複数の見積書があればそれぞれ) から案件の候補 (案件ごとに高い点数) */
export function readCandidates(db: Database, item: Pick<InboxItem, "text" | "supplierId" | "caseHint" | "senderKey">, read: RawContractorQuote | undefined, today: string): InboxCandidate[] {
  const base = { text: item.text ?? "", supplierId: item.supplierId, caseHint: item.caseHint, senderKey: senderKeyOf(item) };
  const quotes = read ? quotesOf(read) : [];
  const all = (quotes.length ? quotes : [{} as RawContractorQuote]).flatMap((q) => inboxCandidates(db, { ...base, clientName: q.clientName, siteAddress: q.siteAddress }, today));
  const best = new Map<string, InboxCandidate>();
  for (const c of all) {
    const cur = best.get(c.caseId);
    if (!cur || c.score > cur.score) best.set(c.caseId, c);
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, 5);
}
