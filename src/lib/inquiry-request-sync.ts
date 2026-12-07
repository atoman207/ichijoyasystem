import type { Database, Inquiry, Thread } from "@/lib/db/types";
import { addAudit } from "@/lib/db/store";

/**
 * 問い合わせの内容を直したとき、その問い合わせの依頼 (業務依頼。チャットの「要対応」・依頼の画面に出る) の文もそろえる
 * (お客様のご要望 2026-12-07「■1 読み取り違いなどで問い合わせ内容を修正したら、チャットの依頼内容 (太文字部分も含む) も連動して変更」)。
 * ------------------------------------------------------------
 * 依頼の作り方は 3 つ (どれも件名 = チャットの太文字、最初のメッセージ = 依頼の内容):
 * - 問い合わせの依頼 (inquiry-requests.ts の createInquiryRequest): 件名「訪問日程の打ち合わせ: INQ-… 田中 様 <要件>」
 * - 受付・AI 受付の引き継ぎ (ai-intake.ts の createHandoffTask): 件名「引き継ぎ: INQ-… <要件>」
 * - 最初のメッセージには登録のときの問い合わせの内容 (detail) がそのまま入っている (問合せ登録・AI 受付)
 * 件名は今の要件・お名前で作り直し、最初のメッセージは登録のときの内容の部分だけを今の内容に置き換える (依頼した人が書いた文はそのまま)。
 * 案件の画面からの依頼 (case-requests.ts。caseRequest のあるもの) は別の書き方なので変えない。mutate の中で呼ぶ
 */

export interface InquiryTextBefore {
  summary: string;
  detail?: string;
  /** 依頼の件名のお名前 (お客様の名前。お客様が未登録なら聞いたお名前) */
  who?: string;
}

/** 依頼の件名のお名前 (inquiry-requests.ts と同じ決め方) */
export function requestWho(db: Pick<Database, "customers">, inq: Pick<Inquiry, "customerId" | "contactName">): string {
  const c = inq.customerId ? db.customers.find((x) => x.id === inq.customerId) : undefined;
  return c?.name ?? inq.contactName ?? "";
}

/** 件名の上限 (作るときと同じ) */
const TITLE_MAX = 120;

/** a が b の先頭と同じか (件名は 120 文字で切っているため、切れた要件も同じとみなす) */
const samePrefix = (cut: string, full: string) => cut === full || (cut.length > 0 && full.startsWith(cut));

/** 今の問い合わせに合わせた件名 (この問い合わせの依頼の書き方でなければ undefined = 変えない) */
export function syncedTitle(t: Pick<Thread, "title" | "purpose">, inq: Pick<Inquiry, "number" | "summary">, who: string, before: InquiryTextBefore): string | undefined {
  const at = t.title.indexOf(`${inq.number} `);
  if (at < 0) return undefined;
  const head = t.title.slice(0, at + inq.number.length + 1);
  const rest = t.title.slice(head.length);
  let next: string;
  if (t.purpose) {
    // 「<お名前> 様 <要件>」
    const m = /^(.*?) 様 ([\s\S]*)$/.exec(rest);
    if (!m || !samePrefix(m[2], before.summary)) return undefined;
    next = `${who || m[1]} 様 ${inq.summary}`;
  } else {
    if (!samePrefix(rest, before.summary)) return undefined;
    next = inq.summary;
  }
  const title = `${head}${next}`.slice(0, TITLE_MAX);
  return title === t.title ? undefined : title;
}

/** 最初のメッセージの登録のときの内容を今の内容に (内容が入っていなければ undefined) */
export function syncedBody(body: string, before: InquiryTextBefore, inq: Pick<Inquiry, "detail">): string | undefined {
  const old = (before.detail ?? "").trim();
  const now = (inq.detail ?? "").trim();
  if (!old || old === now || !body.includes(old)) return undefined;
  return body.split(old).join(now || "(内容なし)");
}

/**
 * 問い合わせの依頼の件名・内容を今の問い合わせにそろえる。直した依頼の数を返す。
 * before = 直す前の要件・内容・お名前 (お名前を省いたら今のお名前と同じとみなす)
 */
export function syncInquiryRequests(db: Database, inq: Inquiry, before: InquiryTextBefore, userId: string, now: string): number {
  const who = requestWho(db, inq);
  const prev: InquiryTextBefore = { ...before, who: before.who ?? who };
  let n = 0;
  for (const t of db.threads) {
    if (t.relatedType !== "inquiry" || t.relatedId !== inq.id || t.kind !== "request" || t.caseRequest) continue;
    const title = syncedTitle(t, inq, who, prev);
    const first = db.messages.filter((m) => m.threadId === t.id && !m.event).sort((a, b) => a.at.localeCompare(b.at))[0];
    const body = first ? syncedBody(first.body, prev, inq) : undefined;
    if (!title && body === undefined) continue;
    const changes: { field: string; before: unknown; after: unknown }[] = [];
    if (title) {
      changes.push({ field: "title", before: t.title, after: title });
      t.title = title;
    }
    if (first && body !== undefined) {
      changes.push({ field: "body", before: first.body.slice(0, 500), after: body.slice(0, 500) });
      first.body = body;
    }
    t.updatedAt = now;
    addAudit(db, { userId, action: "update", entity: "thread", entityId: t.id, entityLabel: t.title, summary: `問い合わせ ${inq.number} の内容の修正にあわせて、依頼の内容をそろえました`, storeId: t.storeId, changes });
    n += 1;
  }
  return n;
}

/** お客様の名前を直したとき、そのお客様の問い合わせの依頼の件名のお名前もそろえる (要件・内容は変えない) */
export function syncCustomerRequests(db: Database, customerId: string, oldName: string, userId: string, now: string): number {
  let n = 0;
  for (const inq of db.inquiries) {
    if (inq.customerId !== customerId) continue;
    n += syncInquiryRequests(db, inq, { summary: inq.summary, detail: undefined, who: oldName }, userId, now);
  }
  return n;
}
