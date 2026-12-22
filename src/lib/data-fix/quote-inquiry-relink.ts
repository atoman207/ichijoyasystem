import "server-only";
import { NextResponse } from "next/server";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import type { AuditChange, Database, InquiryStatus } from "@/lib/db/types";
import { SYSTEM_USER } from "@/lib/notify/inbound";

/**
 * 見積・受注・予定の問い合わせの付け替え (開発担当の data-fix `quote-inquiry-relink`)。
 * お客様のご連絡 2026-12-22: 満原様の見積を浦田様の問い合わせから撮影して登録し、お客様は直したが案件のつながりが残った。
 * 本文 (JSON) = { quote, fromInquiry, toInquiry, reason, linkSchedule?: 予定の ID (正しい問い合わせへ inquiryId だけ付ける) }。
 * 見積のお客様と toInquiry のお客様が一致するときだけ。既定は確認、apply=1 で書く。済んだ付け替えは飛ばす。
 */
export interface QuoteInquiryRelinkSpec {
  quote: string;
  fromInquiry: string;
  toInquiry: string;
  reason: string;
  /** 誤った案件から外したあとの予定 (例: 正しいお客様の見積り) に inquiryId を付ける */
  linkSchedule?: string[];
}

function findQuote(db: Database, key: string) {
  return db.quotes.find((q) => q.id === key || q.number === key);
}
function findInquiry(db: Database, key: string) {
  return db.inquiries.find((i) => i.id === key || i.number === key);
}

export function planQuoteInquiryRelink(db: Database, spec: QuoteInquiryRelinkSpec) {
  const problems: string[] = [];
  const reason = String(spec.reason ?? "").trim();
  if (!reason) problems.push("理由 (reason) を入れてください");
  const q = findQuote(db, String(spec.quote ?? ""));
  const from = findInquiry(db, String(spec.fromInquiry ?? ""));
  const to = findInquiry(db, String(spec.toInquiry ?? ""));
  if (!q) problems.push("見積が見つかりません");
  if (!from) problems.push("付け替え元の問い合わせが見つかりません");
  if (!to) problems.push("付け替え先の問い合わせが見つかりません");
  if (q && to && q.customerId !== to.customerId) problems.push("見積のお客様と付け替え先の問い合わせのお客様が違います");
  if (from && to && from.id === to.id) problems.push("付け替え元と付け替え先が同じです");
  if (q && from && q.inquiryId && q.inquiryId !== from.id && q.inquiryId !== to?.id) {
    problems.push(`見積は別の問い合わせ (${q.inquiryId}) に付いています`);
  }
  const order = q ? db.orders.find((o) => o.quoteId === q.id && !o.deleted) : undefined;
  // 見積・受注に紐づく予定だけ (元の問い合わせに付いた別の予定は動かさない)
  const moveSchedules = q
    ? db.schedule.filter((e) => e.quoteId === q.id || (order != null && e.orderId === order.id))
    : [];
  const linkSchedules = (spec.linkSchedule ?? []).map((id) => {
    const e = db.schedule.find((x) => x.id === id);
    if (!e) problems.push(`予定 ${id} が見つかりません`);
    else if (from && e.customerId && e.customerId !== from.customerId) problems.push(`予定 ${e.title} のお客様が付け替え元と違います`);
    return e;
  });

  const done = Boolean(q && to && q.inquiryId === to.id && from && from.quoteId !== q.id && to.quoteId === q.id);
  const changes: Record<string, { before: unknown; after: unknown }> = {};
  if (q && to && q.inquiryId !== to.id) changes.quoteInquiryId = { before: q.inquiryId ?? null, after: to.id };
  if (from && q && from.quoteId === q.id) changes.fromQuoteId = { before: from.quoteId, after: null };
  if (from && from.status === "won" && q && from.quoteId === q.id) changes.fromStatus = { before: from.status, after: "in_progress" };
  if (to && q && to.quoteId !== q.id) changes.toQuoteId = { before: to.quoteId ?? null, after: q.id };
  if (to && q) {
    const next: InquiryStatus = order ? "won" : "quoted";
    if (to.status !== next && to.status !== "closed" && to.status !== "lost") changes.toStatus = { before: to.status, after: next };
  }
  for (const e of moveSchedules) {
    if (to && e.inquiryId !== to.id) changes[`schedule:${e.id}`] = { before: e.inquiryId ?? null, after: to.id };
  }
  for (const e of linkSchedules) {
    if (!e || !from) continue;
    if (e.inquiryId !== from.id) changes[`linkSchedule:${e.id}`] = { before: e.inquiryId ?? null, after: from.id };
  }

  return {
    ok: !problems.length,
    problems,
    done,
    quote: q ? { id: q.id, number: q.number, customerId: q.customerId, inquiryId: q.inquiryId, title: q.title } : undefined,
    order: order ? { id: order.id, number: order.number } : undefined,
    from: from ? { id: from.id, number: from.number, customerId: from.customerId, status: from.status, quoteId: from.quoteId } : undefined,
    to: to ? { id: to.id, number: to.number, customerId: to.customerId, status: to.status, quoteId: to.quoteId } : undefined,
    moveSchedules: moveSchedules.map((e) => ({ id: e.id, title: e.title, kind: e.kind, date: e.date, inquiryId: e.inquiryId })),
    linkSchedules: linkSchedules.filter(Boolean).map((e) => ({ id: e!.id, title: e!.title, inquiryId: e!.inquiryId })),
    changes,
    reason,
  };
}

export function applyQuoteInquiryRelink(db: Database, spec: QuoteInquiryRelinkSpec) {
  const plan = planQuoteInquiryRelink(db, spec);
  if (!plan.ok) throw new Error(plan.problems.join(" / "));
  if (plan.done) return plan;
  const now = nowIso();
  const q = findQuote(db, spec.quote)!;
  const from = findInquiry(db, spec.fromInquiry)!;
  const to = findInquiry(db, spec.toInquiry)!;
  const order = db.orders.find((o) => o.quoteId === q.id && !o.deleted);
  const auditChanges: AuditChange[] = [];

  if (q.inquiryId !== to.id) {
    auditChanges.push({ field: "inquiryId", before: q.inquiryId ?? null, after: to.id });
    q.inquiryId = to.id;
    q.updatedAt = now;
  }
  if (from.quoteId === q.id) {
    auditChanges.push({ field: "from.quoteId", before: from.quoteId, after: null });
    delete from.quoteId;
    if (from.status === "won") {
      auditChanges.push({ field: "from.status", before: "won", after: "in_progress" });
      from.status = "in_progress";
    }
    from.updatedAt = now;
  }
  if (to.quoteId !== q.id) {
    auditChanges.push({ field: "to.quoteId", before: to.quoteId ?? null, after: q.id });
    to.quoteId = q.id;
  }
  const next: InquiryStatus = order ? "won" : "quoted";
  if (to.status !== next && to.status !== "closed" && to.status !== "lost") {
    auditChanges.push({ field: "to.status", before: to.status, after: next });
    to.status = next;
  }
  to.updatedAt = now;

  for (const e of db.schedule.filter((x) => x.quoteId === q.id || (order && x.orderId === order.id))) {
    if (e.inquiryId === to.id) continue;
    auditChanges.push({ field: `schedule.inquiryId:${e.id}`, before: e.inquiryId ?? null, after: to.id });
    e.inquiryId = to.id;
    e.updatedAt = now;
    e.updatedBy = SYSTEM_USER;
  }

  for (const id of spec.linkSchedule ?? []) {
    const e = db.schedule.find((x) => x.id === id);
    if (!e || e.inquiryId === from.id) continue;
    auditChanges.push({ field: `linkSchedule.inquiryId:${e.id}`, before: e.inquiryId ?? null, after: from.id });
    e.inquiryId = from.id;
    e.updatedAt = now;
    e.updatedBy = SYSTEM_USER;
  }

  const doc = q.documentId ? db.documents.find((d) => d.id === q.documentId) : undefined;
  const extracted = doc?.extracted as Record<string, unknown> | undefined;
  const caseMeta = extracted?._case as Record<string, unknown> | undefined;
  if (caseMeta && (caseMeta.inquiryId === from.id || caseMeta.customerId === from.customerId)) {
    auditChanges.push({
      field: "document._case",
      before: JSON.stringify(caseMeta),
      after: JSON.stringify({ ...caseMeta, inquiryId: to.id, customerId: to.customerId }),
    });
    extracted!._case = { ...caseMeta, inquiryId: to.id, customerId: to.customerId };
  }

  addAudit(db, {
    userId: SYSTEM_USER,
    action: "update",
    entity: "quote",
    entityId: q.id,
    entityLabel: q.number,
    summary: `見積の問い合わせを付け替え (${from.number} → ${to.number}: ${plan.reason})`.slice(0, 1000),
    storeId: q.storeId,
    changes: auditChanges,
  });
  return planQuoteInquiryRelink(db, spec);
}

export async function quoteInquiryRelinkFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as QuoteInquiryRelinkSpec | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "本文 (JSON) を送ってください" }, { status: 400 });
  const plan = planQuoteInquiryRelink(await syncDb(), body);
  if (url.searchParams.get("apply") !== "1" || !plan.ok) return NextResponse.json({ ...plan, applied: false });
  const done = await mutate((db) => applyQuoteInquiryRelink(db, body));
  return NextResponse.json({ ...done, applied: true, at: nowIso() });
}
