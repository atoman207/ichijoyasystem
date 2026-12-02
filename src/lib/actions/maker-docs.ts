"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import { canManageCostingSettings } from "@/lib/auth/permissions";
import { fail, requireActionUser, str, withMsg } from "./guards";
import { withAiContext } from "@/lib/ai/usage";
import { AiError } from "@/lib/ai/provider";
import { cleanMakers, isDocKind, type DocKind } from "@/lib/maker-docs/partno";
import { FetchError, isHtml, safeFetch, sniffDoc } from "@/lib/maker-docs/fetch";
import { pageAssets, pageTitle, type PageAsset } from "@/lib/maker-docs/page";
import { searchMaker } from "@/lib/maker-docs/search";
import { MAKER_TERMS_ID, makerDocsOf, makerTerms, putMakerDocs, type MakerCandidate } from "@/lib/maker-docs/store";
import { docsView, type MakerDocView } from "@/lib/maker-docs/view";
import { MAX_DOC, makerGuard as guard, registerMakerDoc as storeDoc, type MakerResult } from "@/lib/maker-docs/register";

/**
 * 商品資料 (オプション機能「AI によるリフォーム見積の作成」第 2 段階) の操作。
 * 画面 (src/components/costing/MakerDocsPanel.tsx) から直接呼び { ok, error, data } を返す。設定はフォーム (redirect)
 * - 探す: AI の Web 検索 (公式サイトを優先) → 候補 (取り込まない)
 * - ページを開く: 商品のページ (HTML) から写真・PDF の候補を出す (取り込まない)
 * - 取り込む: 選んだ PDF・写真だけを取ってきて、種類と安全性 (PDF のスクリプト・埋め込みファイル) を確かめ、案件の資料に登録。出典の URL・取り込んだ日を残す
 */

const MAX_PAGE = 4 * 1024 * 1024;

const cleanQ = (q: { maker?: string; partNo?: string; name?: string }) => ({ maker: (q.maker ?? "").trim().slice(0, 60), partNo: (q.partNo ?? "").trim().slice(0, 80), name: (q.name ?? "").trim().slice(0, 100) });

/** メーカー名・品番から探す (AI の Web 検索)。検索の記録を残す */
export async function searchMakerDocs(costingId: string, query: { maker?: string; partNo?: string; name?: string; lineId?: string }): Promise<MakerResult<{ candidates: MakerCandidate[]; note?: string }>> {
  const user = await requireActionUser();
  const db = getDb();
  const s = guard(db, user, costingId);
  if (typeof s === "string") return { ok: false, error: s };
  const q = cleanQ(query);
  if (!q.partNo && !q.name) return { ok: false, error: "品番か品名を入れてください。" };
  const makers = makerTerms(db);
  let res: Awaited<ReturnType<typeof searchMaker>> | undefined;
  let error = "";
  try {
    res = await withAiContext({ kind: "maker_docs", userId: user.id }, () => searchMaker(q, makers));
  } catch (err) {
    error = err instanceof AiError ? err.message : "検索に失敗しました。時間をおいてもう一度お試しください。";
    console.warn("[maker-docs] search failed:", (err as Error).message);
  }
  await mutate((d) => {
    const rec = makerDocsOf(d, costingId);
    rec.searches.unshift({ id: newId("ms"), at: nowIso(), by: user.id, ...q, ...(query.lineId ? { lineId: String(query.lineId).slice(0, 40) } : {}), candidates: res?.candidates ?? [], ...(error ? { error } : {}), ...(res?.ai ? { ai: res.ai } : {}) });
    putMakerDocs(d, rec, user.id, nowIso());
  });
  if (!res) return { ok: false, error };
  return { ok: true, data: { candidates: res.candidates, note: res.note ?? (res.candidates.length ? undefined : "見つかりませんでした。品番の書き方を変えるか、メーカーのページの URL を指定してください。") } };
}

/** 商品のページ (HTML) を開いて、取り込める写真・PDF の候補を出す。PDF・写真の URL ならそのまま取り込める印を返す */
export async function inspectMakerUrl(costingId: string, url: string, hints: string[]): Promise<MakerResult<{ kind: "file" | "page"; title?: string; assets?: PageAsset[] }>> {
  const user = await requireActionUser();
  const s = guard(getDb(), user, costingId);
  if (typeof s === "string") return { ok: false, error: s };
  try {
    const f = await safeFetch(url, { maxBytes: MAX_PAGE, timeoutMs: 15_000 });
    if (sniffDoc(f.bytes)) return { ok: true, data: { kind: "file" } };
    if (!isHtml(f)) return { ok: false, error: "PDF・写真・Web ページではないため取り込めません。" };
    const html = f.bytes.toString("utf8");
    return { ok: true, data: { kind: "page", title: pageTitle(html), assets: pageAssets(html, f.url, hints) } };
  } catch (err) {
    // ページにしては大きい = PDF などのファイル (取り込むときに 20 MB まで取ってくる)
    if ((err as Error).message?.includes("大きすぎ")) return { ok: true, data: { kind: "file" } };
    if (err instanceof FetchError) return { ok: false, error: err.message };
    return { ok: false, error: `開けませんでした (${(err as Error).message.slice(0, 80)})。` };
  }
}

/** 選んだ URL (PDF・写真) を取り込む */
export async function importMakerDoc(costingId: string, input: { url: string; title?: string; kind?: string; maker?: string; partNo?: string; pageUrl?: string; lineId?: string }): Promise<MakerResult<MakerDocView[]>> {
  const user = await requireActionUser();
  const s = guard(getDb(), user, costingId);
  if (typeof s === "string") return { ok: false, error: s };
  let f;
  try {
    f = await safeFetch(input.url, { maxBytes: MAX_DOC, timeoutMs: 25_000 });
  } catch (err) {
    return { ok: false, error: err instanceof FetchError ? err.message : `取り込めませんでした (${(err as Error).message.slice(0, 80)})。` };
  }
  if (!sniffDoc(f.bytes)) return { ok: false, error: isHtml(f) ? "Web ページです。「ページの資料を探す」で写真・PDF を選んでください。" : "PDF・写真ではないため取り込めません。" };
  const name = decodeURIComponent(new URL(f.url).pathname.split("/").pop() ?? "") || "資料";
  return storeDoc(user, costingId, { bytes: f.bytes, fileName: name, url: f.url, pageUrl: input.pageUrl, title: (input.title ?? "").trim() || name, kind: isDocKind(input.kind) ? input.kind : undefined, maker: input.maker, partNo: input.partNo, lineId: input.lineId });
}

/** 手元のファイル (メーカーからもらった PDF・図面・画像) を取り込む */
export async function uploadMakerDoc(costingId: string, formData: FormData): Promise<MakerResult<MakerDocView[]>> {
  const user = await requireActionUser();
  const file = formData.get("file");
  if (!file || typeof file !== "object" || !("arrayBuffer" in file) || !(file as File).size) return { ok: false, error: "ファイルを選んでください。" };
  const f = file as File;
  if (f.size > MAX_DOC) return { ok: false, error: "20 MB までのファイルにしてください。" };
  const srcUrl = str(formData, "url");
  return storeDoc(user, costingId, { bytes: Buffer.from(await f.arrayBuffer()), fileName: f.name, url: /^https?:\/\//i.test(srcUrl) ? srcUrl.slice(0, 600) : undefined, title: str(formData, "title") || f.name, kind: isDocKind(str(formData, "kind")) ? (str(formData, "kind") as DocKind) : undefined, maker: str(formData, "maker"), partNo: str(formData, "partNo") });
}

/** 提案資料に添える・外す・一覧から外す (案件の資料は残る) */
export async function updateMakerDoc(costingId: string, docId: string, patch: { forProposal?: boolean; remove?: boolean }): Promise<MakerResult<MakerDocView[]>> {
  const user = await requireActionUser();
  let error = "";
  let view: MakerDocView[] = [];
  await mutate((db) => {
    const s = guard(db, user, costingId);
    if (typeof s === "string") {
      error = s;
      return;
    }
    const rec = makerDocsOf(db, costingId);
    const d = rec.docs.find((x) => x.id === docId);
    if (!d) {
      error = "資料が見つかりません。";
      return;
    }
    if (patch.remove) rec.docs = rec.docs.filter((x) => x.id !== docId);
    else if (patch.forProposal !== undefined) d.forProposal = patch.forProposal || undefined;
    putMakerDocs(db, rec, user.id, nowIso());
    view = docsView(db, costingId);
  });
  return error ? { ok: false, error } : { ok: true, data: view };
}

/** メーカーの公式サイトと利用条件 (1 行 1 メーカー: 名前 | 別名 | ドメイン | 提示 (可・不可・未確認) | 利用条件の URL・メモ)。店長・本部・管理者 */
export async function saveMakerTerms(formData: FormData) {
  const user = await requireActionUser();
  const back = "/quotes/costing?tab=settings#makers";
  if (!canManageCostingSettings(user)) fail(back, "設定を変える権限がありません (店長・本部・管理者)。");
  const rows = str(formData, "makers")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [name, aliases, domains, present, terms] = l.split("|").map((x) => (x ?? "").trim());
      const p = /^(可|ok|はい|使える)$/i.test(present ?? "") ? "ok" : /^(不可|ng|いいえ|使わない)$/i.test(present ?? "") ? "ng" : "unknown";
      return { name, aliases, domains, present: p, ...(/^https?:\/\//i.test(terms ?? "") ? { termsUrl: terms } : { note: terms }) };
    });
  const makers = cleanMakers(rows);
  await mutate((db) => {
    const now = nowIso();
    const row = db.settings.find((s) => s.id === MAKER_TERMS_ID);
    const before = row?.value;
    const value = JSON.parse(JSON.stringify({ makers })) as Record<string, unknown>;
    if (row) {
      row.value = value;
      row.updatedAt = now;
      row.updatedBy = user.id;
    } else db.settings.push({ id: MAKER_TERMS_ID, value, updatedAt: now, updatedBy: user.id });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: MAKER_TERMS_ID, entityLabel: "メーカーの公式サイトと利用条件", summary: `メーカーの公式サイトと利用条件を変更 (${makers.length} 社)`, changes: [{ field: "maker_terms", before: before ?? null, after: value }] });
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg(back, "メーカーの公式サイトと利用条件を保存しました。"));
}
