import "server-only";
import { getDb, mutate, syncDb } from "@/lib/db/store";
import type { CapturedDocument } from "@/lib/db/types";
import { billDocs, billMeta, jstDay } from "./inbox";
import { readBillsLater, resplitBill } from "./intake";

/**
 * 受信箱の請求書を今の読み方で読み直す (開発担当の /api/cron/data-fix?task=bill-reread)
 * ------------------------------------------------------------
 * 2026-12-12 にお客様がスキャン・撮影した請求書は、以前の読み方 (PDF をまるごと AI に渡す・小さな画像で読む) で、
 * 日付・金額の読み違いと、同じ請求元の 3 通を 1 通にまとめる誤りがあった。まだ仕入請求書に登録していない請求書を読み直す:
 * - 文字のない PDF (スキャン) を何通かに分けた・何ページかある元: 1 通に戻して (resplitBill の unclear)、AI がページを見分け直してから読む
 * - それ以外 (写真・1 ページ・文字のある PDF): そのまま読み直す
 * 同じ元の請求書のどれかを登録済みなら、その元は読み直さない (登録した内容を変えない)。破棄した請求書も読み直さない
 */

export interface RereadRow {
  /** 元のファイル (origSha の先頭) */
  orig: string;
  name: string;
  receivedAt: string;
  docs: string[];
  pages: number;
  action: "resplit" | "reread" | "skip";
  reason?: string;
}

export async function rereadBills(opts: { since: string; until?: string; ids?: string[]; apply: boolean; userId: string }): Promise<{ rows: RereadRow[]; queued: string[]; errors: string[] }> {
  await syncDb();
  const db = getDb();
  const groups = new Map<string, CapturedDocument[]>();
  for (const d of billDocs(db)) {
    const m = billMeta(d)!;
    const day = jstDay(m.receivedAt);
    if (opts.ids?.length ? !opts.ids.includes(d.id) : day < opts.since || (opts.until && day > opts.until)) continue;
    const list = groups.get(m.origSha) ?? [];
    list.push(d);
    groups.set(m.origSha, list);
  }
  const rows: RereadRow[] = [];
  for (const sha of groups.keys()) {
    // 同じ元の請求書すべて (ID で選んだときも、元ごとに判断する)
    const list = billDocs(db).filter((d) => billMeta(d)!.origSha === sha);
    const m = billMeta(list[0])!;
    const total = m.totalPages ?? 1;
    const base = { orig: sha.slice(0, 12), name: m.origName, receivedAt: m.receivedAt, docs: list.map((d) => d.id), pages: total };
    if (list.some((d) => d.status === "confirmed" || d.linkedId)) {
      rows.push({ ...base, action: "skip", reason: "仕入請求書に登録済みの請求書がある" });
      continue;
    }
    const live = list.filter((d) => d.status !== "discarded");
    if (!live.length) {
      rows.push({ ...base, action: "skip", reason: "破棄した請求書" });
      continue;
    }
    const scanned = list.every((d) => !billMeta(d)!.text) && list.some((d) => d.fileName.toLowerCase().endsWith(".pdf") || billMeta(d)!.origName.toLowerCase().endsWith(".pdf"));
    if (scanned && (total > 1 || list.length > 1)) rows.push({ ...base, action: "resplit" });
    else rows.push({ ...base, docs: live.map((d) => d.id), action: "reread" });
  }
  rows.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const queued: string[] = [];
  const errors: string[] = [];
  if (!opts.apply) return { rows, queued, errors };
  for (const r of rows) {
    if (r.action === "skip") continue;
    if (r.action === "resplit") {
      const re = await resplitBill(r.docs[0], [[1, r.pages]], "unclear", opts.userId);
      if (re.ids?.length) queued.push(...re.ids);
      else errors.push(`${r.name}: ${re.error ?? "1 通に戻せませんでした"}`);
    } else queued.push(...r.docs);
  }
  // 読み直す前の「ページを見分けた」印を外す (1 ページのスキャンも向きを見直す)
  await mutate((x) => {
    for (const d of x.documents) {
      if (!queued.includes(d.id)) continue;
      const m = billMeta(d);
      if (!m) continue;
      const next = { ...m, readAttempts: 0 };
      delete next.pagesChecked;
      d.extracted = { ...(d.extracted ?? {}), _inbox: next };
    }
  });
  readBillsLater(queued, opts.userId);
  return { rows, queued, errors };
}
