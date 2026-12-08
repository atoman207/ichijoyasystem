import type { Database, Quote, QuoteItem, User } from "@/lib/db/types";
import { addAudit, newId, nextNumber, nowIso } from "@/lib/db/store";
import { quoteTotals, taxModeOf } from "@/lib/quote-calc";
import { titleFromItems } from "@/lib/doc-title";
import { quotePatterns, type PatternSplit } from "@/lib/quote-patterns";
import { toDateKey } from "@/lib/format";

/**
 * 登録済みの見積を、手書き見積書のパターンごとの見積に分ける (お客様のご要望 2026-12-09「⑤」。mutate の中で呼ぶ)
 * ------------------------------------------------------------
 * 2 パターンを 1 枚に書いた見積書を、1 件の見積 (合計を足し合わせた金額) として登録してしまったときに使う
 * (例: 高崎 様の見積 = 表替え 430,000 円 + 新調 670,000 円 = 1,100,000 円)。
 * - パターン 1 は今の見積のまま (番号・状態・送付の記録を残す)。版を 1 つ上げ、分ける前の明細は版の履歴に残す
 * - パターン 2 以降は同じお客様・同じ案件・同じ状態の新しい見積 (取込書類・現場の情報・担当も同じ)
 * - パターンは、撮影した見積書の AI の読み取りにパターンがあればそれ、なければ明細の並び (src/lib/quote-patterns.ts)
 * - 受注にした見積・承認待ちの見積・欄外の値引き (明細の値引きの行でない) がある見積は分けない
 */

export interface QuoteSplitPlan {
  split: PatternSplit;
  /** パターンごとの明細 */
  parts: QuoteItem[][];
  /** 分けられない理由 (なければ分けられる) */
  blocker?: string;
}

/** 撮影した見積書の読み取りの明細が今の明細と同じ並びなら、そのパターンの名前を使う */
function patternsFromDocument(db: Database, q: Quote): (string | undefined)[] | undefined {
  const doc = q.documentId ? db.documents.find((d) => d.id === q.documentId) : undefined;
  const read = Array.isArray(doc?.extracted?.items) ? (doc!.extracted!.items as { name?: string; pattern?: string }[]) : [];
  if (read.length !== q.items.length || !read.some((r) => r?.pattern)) return undefined;
  const same = (a?: string, b?: string) => (a ?? "").normalize("NFKC").replace(/\s/g, "") === (b ?? "").normalize("NFKC").replace(/\s/g, "");
  if (!read.every((r, i) => same(r?.name, q.items[i].name))) return undefined;
  return read.map((r) => r?.pattern);
}

export function quoteSplitPlan(db: Database, q: Quote): QuoteSplitPlan {
  const labels = patternsFromDocument(db, q);
  const ex = q.documentId ? db.documents.find((d) => d.id === q.documentId)?.extracted : undefined;
  const written = ex ? [ex.subtotal, ex.total, ex.totalTaxIncluded].map((v) => (typeof v === "number" ? v : undefined)) : [];
  const split = quotePatterns(q.items.map((it, i) => ({ name: it.name, spec: it.spec, qty: it.qty, unitPrice: it.unitPrice, amount: it.amount, pattern: labels?.[i] })), { written });
  const parts = split.patterns.map((p) => p.indexes.map((i) => q.items[i]));
  const blocker = q.deleted
    ? "削除した見積です。"
    : db.orders.some((o) => o.quoteId === q.id && o.status !== "cancelled")
      ? "受注にした見積は分けられません。"
      : q.pendingChange || db.approvals.some((a) => a.targetId === q.id && a.status === "pending")
        ? "承認待ちの申請がある見積は分けられません。"
        : q.discount > 0
          ? "明細とは別の値引きがある見積は分けられません (見積の編集で各パターンの値引きを明細の行にしてください)。"
          : split.patterns.length < 2
            ? "明細からパターンを見分けられませんでした。"
            : parts.some((p) => quoteTotals(p, 0, taxModeOf(q)).total <= 0)
              ? "合計が 0 円以下になるパターンがあります。"
              : undefined;
  return { split, parts, ...(blocker ? { blocker } : {}) };
}

/** 分ける (新しく作った見積を返す)。分けられないときは error */
export function applyQuoteSplit(db: Database, user: Pick<User, "id">, q: Quote, reason = "手書き見積書のパターンごとの見積に分割"): { created: Quote[]; error?: string } {
  const plan = quoteSplitPlan(db, q);
  if (plan.blocker) return { created: [], error: plan.blocker };
  const now = nowIso();
  const mode = taxModeOf(q);
  const count = plan.parts.length;
  const before = { total: q.total, items: q.items.length };
  // パターン 1 = 今の見積 (版を上げる)
  q.revisions = [
    ...(q.revisions ?? []),
    { version: q.version, title: q.title, items: q.items, taxIncluded: q.taxIncluded, taxExempt: q.taxExempt, subtotal: q.subtotal, discount: q.discount, tax: q.tax, total: q.total, workDetails: q.workDetails, notes: q.notes, validUntil: q.validUntil, approvedBy: q.approvedBy, approvedAt: q.approvedAt, changeReason: reason, changeRequestedBy: user.id, replacedAt: now },
  ];
  const first = plan.parts[0];
  const t1 = quoteTotals(first, 0, mode);
  q.items = first;
  Object.assign(q, { subtotal: t1.subtotal, discount: t1.discount, tax: t1.tax, total: t1.total });
  q.title = titleFromItems(first) || q.title;
  q.version += 1;
  q.updatedAt = now;
  const created: Quote[] = [];
  const today = toDateKey(new Date());
  for (const items of plan.parts.slice(1)) {
    const t = quoteTotals(items, 0, mode);
    const nq: Quote = { ...q, id: newId("q"), number: nextNumber(db, "Q", db.quotes, today), version: 1, items, subtotal: t.subtotal, discount: t.discount, tax: t.tax, total: t.total, title: titleFromItems(items) || q.title, createdBy: user.id, createdAt: now, updatedAt: now };
    delete nq.revisions;
    delete nq.pendingChange;
    delete nq.orderId;
    if (q.tatamiRooms) delete nq.tatamiRooms;
    db.quotes.push(nq);
    created.push(nq);
  }
  // 手書き見積書の取込書類にも、どのパターンがどの見積か残す (同じ用紙から別のパターンを二重に作らない)
  const doc = q.documentId ? db.documents.find((d) => d.id === q.documentId) : undefined;
  if (doc) doc.extracted = { ...(doc.extracted ?? {}), _patternQuotes: Object.fromEntries([q, ...created].map((x, i) => [String(i + 1), x.id])) };
  const names = [q, ...created].map((x, i) => `パターン${i + 1} ${x.number} ${x.total.toLocaleString("ja-JP")}円`).join(" / ");
  addAudit(db, {
    userId: user.id,
    action: "update",
    entity: "quote",
    entityId: q.id,
    entityLabel: q.number,
    summary: `見積を ${count} パターンの見積に分割 (${names})`,
    storeId: q.storeId,
    changes: [
      { field: "total", before: before.total, after: q.total },
      { field: "items", before: `${before.items} 行`, after: `${q.items.length} 行` },
    ],
  });
  for (const nq of created) {
    addAudit(db, {
      userId: user.id,
      action: "create",
      entity: "quote",
      entityId: nq.id,
      entityLabel: nq.number,
      summary: `見積 ${q.number} から分割して作成 (手書き見積書の別パターン / ${nq.title} / ${nq.total.toLocaleString("ja-JP")}円)`,
      storeId: nq.storeId,
      changes: [
        { field: "total", before: null, after: nq.total },
        { field: "items", before: null, after: nq.items.map((i) => `${i.name}${i.spec ? ` ${i.spec}` : ""} ${i.qty}${i.unit} × ${i.unitPrice.toLocaleString("ja-JP")}円`).join(" / ").slice(0, 500) },
      ],
    });
  }
  return { created };
}

/** 同じ用紙 (同じ取込書類) から作ったほかの見積 (別パターン) */
export function sameSheetQuotes(db: Database, q: Quote): Quote[] {
  if (!q.documentId) return [];
  return db.quotes.filter((x) => x.id !== q.id && x.documentId === q.documentId && !x.deleted);
}
