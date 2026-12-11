import "server-only";
import { NextResponse } from "next/server";
import { syncDb } from "@/lib/db/store";
import type { KnowledgeVisibility } from "@/lib/db/types";
import { SYSTEM_USER } from "@/lib/notify/inbound";
import { ownerCandidates } from "@/lib/knowledge-review";
import { materialsPath, openMaterials } from "@/lib/registry/materials-db";
import { knowledgeSelectionOf, previewPromote, resolveMaterialDoc, type KnowledgeSelection, type MaterialSelection } from "@/lib/registry/promote";
import { runPromote } from "@/lib/registry/promote-run";

/**
 * 開発担当用の手直し task = knowledge-promote (/api/cron/data-fix。2026-12-11 社内総合マニュアル・覚書・議事録)
 * データ台帳の資料庫 (VPS の SQLite = materialsPath) の資料を選んで社内資料に登録する。
 * 選んだ資料は資料庫の扱いが「社内資料」でなくても登録し (個人の情報として取り込まない資料・中身の重複は除く)、
 * 節 (シート・タブ) を名前で選び、分類・見られる人を決められる。minutes = 議事録として会議ごとに登録する。
 * 指定は settings の knowledge_selection に残し、データ台帳の「社内資料をそろえる」・資料の読み直しでも同じ指定を使う。
 * 画面で直した社内資料は上書き・削除しない。変える前の内容は版の履歴に残る。
 *
 * 本文 (JSON):
 * {
 *   docs: [{
 *     doc: "資料の ID か名前 (拡張子・空白・全角半角は無視。フォルダーからの場所でも可)",
 *     sections?: ["節・タブの名前 (完全に同じ名前 → 名前に含む の順。* は何文字でも)"],  // なし = すべての節
 *     exclude?: ["登録しない節・タブの名前"],
 *     category?: "社内資料の分類",            // なし = 資料庫の分類 (議事録は「議事録・決定事項」)
 *     visibility?: "all" | "manager" | "hq" | "admin",  // 資料庫の見られる人より広げない (widen: true のときだけ広げる)
 *     widen?: true,
 *     minutes?: true                          // 議事録として会議ごとに登録
 *   }],
 *   owner?: "新しく登録する資料の担当者 (社員の ID かログイン ID)",
 *   remove?: ["指定をやめる資料 (資料庫の扱いのとおりに戻す)"],
 *   replace?: true                            // 今の指定をすべてこの本文の指定に置き換える (既定は資料ごとに足す・置き換える)
 * }
 * 確認だけ (資料ごとの登録する節・社内資料の件数・追加 / 更新 / 削除 / 画面で直したため残す の数) → apply=1 で書く。何度実行しても同じ
 */

type DocInput = { doc?: unknown; sections?: unknown; exclude?: unknown; category?: unknown; visibility?: unknown; widen?: unknown; minutes?: unknown };

const VIS: KnowledgeVisibility[] = ["all", "manager", "hq", "admin"];
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 100) : undefined);

export async function knowledgePromoteFix(url: URL, req: Request) {
  const body = (await req.json().catch(() => null)) as { docs?: DocInput[]; owner?: unknown; remove?: unknown; replace?: unknown } | null;
  const inputs = Array.isArray(body?.docs) ? body.docs : [];
  const removeKeys = strList(body?.remove) ?? [];
  if (!inputs.length && !removeKeys.length) return NextResponse.json({ error: "本文 (JSON) の docs (登録する資料) か remove (指定をやめる資料) を送ってください" }, { status: 400 });
  const file = materialsPath();
  const mdb = file ? openMaterials(file) : null;
  if (!mdb) return NextResponse.json({ error: `資料庫を開けません (${file ?? "設定なし"})` }, { status: 503 });
  const db0 = await syncDb();
  const problems: string[] = [];
  // 担当者
  let ownerId: string | undefined;
  const ownerKey = String(body?.owner ?? "").trim();
  if (ownerKey) {
    const u = db0.users.find((x) => x.id === ownerKey || x.email?.toLowerCase() === ownerKey.toLowerCase());
    if (!u || !ownerCandidates(db0).some((c) => c.id === u.id)) problems.push(`担当者「${ownerKey}」は社内資料を編集できる有効な社員に見つかりません`);
    else ownerId = u.id;
  }
  // 資料
  const cur = knowledgeSelectionOf(db0);
  const chosen = new Map<string, MaterialSelection>();
  const now = new Date().toISOString();
  const docsOut: Record<string, unknown>[] = [];
  const findDoc = (key: string, label: string) => {
    const r = resolveMaterialDoc(mdb, key);
    if (r.doc) return r.doc;
    problems.push(r.candidates.length ? `${label}: 「${key}」に当たる資料が ${r.candidates.length} 件あります。ID で指定してください (${r.candidates.map((d) => `${d.id} = ${d.folder}/${d.path}`).join("、")})` : `${label}: 「${key}」に当たる資料が資料庫にありません`);
    return undefined;
  };
  inputs.forEach((x, i) => {
    const key = String(x?.doc ?? "").trim();
    const label = `${i + 1} 件目`;
    if (!key) {
      problems.push(`${label}: doc (資料の ID か名前) を入れてください`);
      return;
    }
    const doc = findDoc(key, label);
    if (!doc) return;
    if (chosen.has(doc.id)) problems.push(`${label}: 「${doc.name}」が 2 回あります (1 つにまとめてください)`);
    const visRaw = String(x.visibility ?? "").trim();
    if (visRaw && !VIS.includes(visRaw as KnowledgeVisibility)) problems.push(`${label}: visibility は ${VIS.join(" / ")} のどれかです`);
    if (doc.duplicateOf) problems.push(`${label}: 「${doc.name}」は ${doc.duplicateOf} と同じ中身です (そちらを指定してください)`);
    if (doc.status !== "ok") problems.push(`${label}: 「${doc.name}」は文字のない資料です`);
    const sel: MaterialSelection = {
      ...(strList(x.sections)?.length ? { sections: strList(x.sections) } : {}),
      ...(strList(x.exclude)?.length ? { exclude: strList(x.exclude) } : {}),
      ...(String(x.category ?? "").trim() ? { category: String(x.category).trim().slice(0, 40) } : {}),
      ...(VIS.includes(visRaw as KnowledgeVisibility) ? { visibility: visRaw as KnowledgeVisibility } : {}),
      ...(x.widen === true ? { widen: true } : {}),
      ...(x.minutes === true ? { minutes: true } : {}),
      name: doc.name,
      by: SYSTEM_USER,
      at: now,
    };
    chosen.set(doc.id, sel);
    const p = previewPromote(db0, mdb, doc.id, sel);
    if (!p) return;
    if (p.unmatched.length) problems.push(`${label}: 「${doc.name}」に当たらない節の名前があります: ${p.unmatched.join("、")} (資料の節: ${[...new Set((p.sections.length ? p.sections : []).map((s) => s.name))].join("、") || "なし"})`);
    if (!p.drafts.length) problems.push(`${label}: 「${doc.name}」から登録する社内資料がありません (節・扱いを確かめてください)`);
    const vis: Record<string, number> = {};
    const cats: Record<string, number> = {};
    for (const d of p.drafts) {
      vis[d.visibility] = (vis[d.visibility] ?? 0) + 1;
      cats[d.category] = (cats[d.category] ?? 0) + 1;
    }
    docsOut.push({
      key,
      doc: { id: doc.id, name: doc.name, path: p.path, action: p.action },
      selection: sel,
      sections: p.sections,
      unmatched: p.unmatched,
      entries: p.drafts.length,
      counts: p.counts,
      visibility: vis,
      categories: cats,
      ...(p.minutes ? { minutes: p.minutes } : {}),
      titles: p.drafts.slice(0, 40).map((d) => `[${d.visibility}] ${d.title}`),
    });
  });
  const removed: string[] = [];
  removeKeys.forEach((key, i) => {
    const doc = findDoc(key, `remove ${i + 1} 件目`);
    if (doc) removed.push(doc.id);
  });
  const next = (sel: KnowledgeSelection): KnowledgeSelection => {
    const docs: Record<string, MaterialSelection> = body?.replace === true ? {} : { ...sel.docs };
    for (const id of removed) delete docs[id];
    for (const [id, s] of chosen) {
      // 同じ指定なら選んだ人・日時を変えない (何度実行しても同じ)
      const prev = sel.docs[id];
      const same = prev && JSON.stringify({ ...prev, by: undefined, at: undefined }) === JSON.stringify({ ...s, by: undefined, at: undefined });
      docs[id] = same ? prev : s;
    }
    return { ...sel, docs };
  };
  const target = next(cur);
  const dropped = Object.keys(cur.docs).filter((id) => !target.docs[id]);
  const totals = {
    docs: docsOut.length,
    entries: docsOut.reduce((a, d) => a + Number(d.entries ?? 0), 0),
    added: docsOut.reduce((a, d) => a + (d.counts as { added: number }).added, 0),
    updated: docsOut.reduce((a, d) => a + (d.counts as { updated: number }).updated, 0),
    removed: docsOut.reduce((a, d) => a + (d.counts as { removed: number }).removed, 0),
    kept: docsOut.reduce((a, d) => a + (d.counts as { kept: number }).kept, 0),
    selectionDropped: dropped.length,
  };
  if (url.searchParams.get("apply") !== "1" || problems.length) {
    return NextResponse.json({ ok: !problems.length, applied: false, materials: file, totals, docs: docsOut, ...(dropped.length ? { dropSelection: dropped } : {}), problems });
  }
  const docIds = [...new Set([...chosen.keys(), ...removed, ...dropped])];
  const r = await runPromote(SYSTEM_USER, mdb, { docIds, label: "資料を選んで社内資料に登録", select: next, ownerId, runBy: "data-fix" });
  return NextResponse.json({ ok: true, applied: true, materials: file, totals, result: { added: r.added, updated: r.updated, removed: r.removed, kept: r.kept, docs: r.docs }, docs: docsOut.map((d) => ({ key: d.key, doc: d.doc, entries: d.entries, counts: d.counts })) });
}
