"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { User } from "@/lib/db/types";
import { canUseCosting } from "@/lib/auth/permissions";
import { assertCaseStore, fail, requireActionUser, str, withMsg } from "./guards";
import { buildCaseMap } from "@/lib/case-group";
import { toDateKey } from "@/lib/format";
import { putObject, readObject } from "@/lib/storage";
import type { ContractorFile } from "@/lib/ai/contractor-quote";
import { appendRead, readWithAi } from "@/lib/costing/apply-read";
import { emptyState } from "@/lib/costing/calc";
import { costingConfig, putSheet, sheetOf, sheetsOf, type CostingSheet } from "@/lib/costing/store";
import { canSeeInboxItem, docFilesOf, inboxItem, inboxStoreOf, putInboxItem, quoteFilesOf, readCandidates, type InboxItem } from "@/lib/costing/inbox";
import { registerMakerDoc } from "@/lib/maker-docs/register";
import { intakeQuote, INBOX_FILE_MAX } from "@/lib/costing/inbox-intake";

/**
 * 届いた見積書 (メール・LINE・FAX・画面から) の操作 (src/lib/costing/inbox.ts)。
 * 案件を選んで「原価・粗利の計算に読み取る」と、その案件の計算 (なければ作る) に AI で読み取った原価を足す
 */

const BACK = "/quotes/costing?tab=inbox";

function load(user: User, id: string): InboxItem | string {
  const db = getDb();
  const it = inboxItem(db, id);
  if (!it) return "届いた見積書が見つかりません。";
  if (!canSeeInboxItem(user, db, it)) return "この見積書を見る権限がありません。";
  return it;
}

/** ファイルの中身 (AI に渡す) */
async function filesOf(it: InboxItem): Promise<ContractorFile[]> {
  const out: ContractorFile[] = [];
  for (const f of quoteFilesOf(it)) {
    const bytes = await readObject(f.key);
    if (bytes) out.push({ name: f.name, mimeType: f.contentType, base64: bytes.toString("base64") });
  }
  return out;
}

/** 画面から見積書を追加する (案件の分からない見積書。PDF・写真) */
export async function uploadInboxFiles(formData: FormData) {
  const user = await requireActionUser();
  const uploads = formData.getAll("files").filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f && (f as File).size > 0);
  if (!uploads.length) fail(BACK, "見積書 (PDF・写真) を選んでください。");
  const files: { name: string; bytes: Buffer }[] = [];
  for (const f of uploads.slice(0, 6)) {
    if (f.size > INBOX_FILE_MAX) fail(BACK, `「${f.name}」が大きすぎます (15 MB まで)。`);
    files.push({ name: f.name, bytes: Buffer.from(await f.arrayBuffer()) });
  }
  const from = str(formData, "from") || "画面から追加";
  const vendorKey = str(formData, "from").normalize("NFKC").replace(/[\s　]+/g, "").replace(/^(株式会社|有限会社|\(株\)|\(有\))|(株式会社|有限会社|\(株\)|\(有\))$/g, "");
  const r = await intakeQuote({ via: "upload", sourceKey: `upload_${newId("u")}`, receivedAt: nowIso(), from, fromDetail: user.name, subject: str(formData, "memo") || undefined, files, storeId: user.storeId, createdBy: user.id, ...(vendorKey ? { senderKey: `n:${vendorKey}` } : {}) });
  if (!r.id) fail(BACK, `取り込めませんでした: ${r.skipped.join(" / ")}`);
  revalidatePath("/quotes/costing");
  redirect(withMsg(`${BACK}#${r.id}`, `見積書を追加しました${r.skipped.length ? ` (取り込めなかったファイル: ${r.skipped.join(" / ")})` : ""}。案件を選んで読み取ってください。`));
}

/** AI で読み取って案件を探す (お客様のお名前・工事場所)。読み取った結果は案件に読み取るときに使い回す */
export async function aiReadInbox(id: string) {
  const user = await requireActionUser();
  const it = load(user, id);
  if (typeof it === "string") fail(BACK, it);
  const files = await filesOf(it);
  if (!files.length) fail(`${BACK}#${id}`, quoteFilesOf(it).length ? "ファイルが見つかりません。" : "見積書として読み取るファイルがありません (すべて「商品資料・図面」になっています)。");
  const read = await readWithAi(files, user.id);
  let found = 0;
  await mutate((db) => {
    const cur = inboxItem(db, id);
    if (!cur) return;
    const at = nowIso();
    cur.read = read.data ? { data: read.data, ai: read.ai, at } : { data: {}, at, error: read.error };
    const cands = readCandidates(db, cur, read.data, toDateKey(new Date()));
    cur.candidates = cands;
    if (cur.storeId === "hq") cur.storeId = inboxStoreOf(db, cands, "hq");
    found = cands.length;
    putInboxItem(db, cur, user.id, at);
  });
  revalidatePath("/quotes/costing");
  if (!read.data) fail(`${BACK}#${id}`, `AI で読み取れませんでした: ${read.error}`);
  redirect(withMsg(`${BACK}#${id}`, found ? `読み取りました。案件の候補が ${found} 件あります。` : `読み取りました (${read.data.clientName ? `お客様: ${read.data.clientName}` : "お客様のお名前は書かれていません"})。案件の候補が見つからないため、案件を検索して選んでください。`));
}

/**
 * 案件の原価・粗利の計算に読み取る: 案件 (caseId) の最新の計算に足す (なければ作る)・計算 (costingId) を選んだらそこに足す。
 * ファイルは計算の場所 (costing/<ID>/) に写して、計算の画面から元の見積書と見比べられるようにする
 */
export async function assignInbox(id: string, formData: FormData) {
  const user = await requireActionUser();
  const it = load(user, id);
  if (typeof it === "string") fail(BACK, it);
  if (it.status === "assigned" && it.costingId) redirect(`/quotes/costing/${it.costingId}`);
  const db = getDb();
  const map = buildCaseMap(db);
  let sheet: CostingSheet | undefined;
  const costingIn = str(formData, "costingId");
  const caseIn = str(formData, "caseId");
  if (costingIn) {
    sheet = sheetOf(db, costingIn);
    if (!sheet) fail(BACK, "原価・粗利の計算が見つかりません。");
    if (!canUseCosting(user, sheet.storeId)) fail(BACK, "この計算を変える権限がありません。");
  } else {
    // 案件の ID か、受注・見積・問い合わせの番号 (O-2026-0123 など)
    const num = caseIn.normalize("NFKC").trim().toUpperCase();
    const byNumber = num ? [...db.orders, ...db.quotes, ...db.inquiries].find((r) => !r.deleted && r.number?.toUpperCase() === num) : undefined;
    const caseId = map.caseOf(caseIn) ?? map.caseOf(byNumber?.id);
    if (!caseId) fail(BACK, caseIn ? `案件「${caseIn}」が見つかりません (受注・見積・問い合わせの番号を入れてください)。` : "案件を選んでください。");
    // 案件の計算: 案件から作った計算か、案件の見積に反映した計算
    sheet = sheetsOf(db).find((s) => s.caseId === caseId || (s.quoteId && map.caseOf(s.quoteId) === caseId));
    if (sheet && !canUseCosting(user, sheet.storeId)) fail(BACK, "この案件の計算を変える権限がありません。");
    if (!sheet) {
      const m = map.members(caseId)!;
      const recs = [...m.orders, ...m.quotes, ...m.inquiries];
      const customerId = recs.find((r) => r.customerId)?.customerId;
      if (!customerId) fail(BACK, "お客様の分からない案件です。");
      const storeId = (m.orders.at(-1) ?? m.quotes.at(-1) ?? m.inquiries.at(-1))!.storeId;
      assertCaseStore(user, storeId, BACK);
      if (!canUseCosting(user, storeId)) fail(BACK, "この店舗の計算を作る権限がありません。");
      const now = nowIso();
      const newSheet: CostingSheet = {
        id: newId("cost"),
        customerId,
        caseId,
        inquiryId: m.inquiries.at(-1)?.id,
        storeId,
        title: (m.quotes.at(-1)?.title || m.inquiries.at(-1)?.summary || it.subject || "リフォーム工事").slice(0, 120),
        state: emptyState(costingConfig(db)),
        versions: [],
        quoted: [],
        createdBy: user.id,
        createdAt: now,
        updatedBy: user.id,
        updatedAt: now,
      };
      await mutate((d) => {
        putSheet(d, newSheet, user.id, now);
        addAudit(d, { userId: user.id, action: "create", entity: "quote_costing", entityId: newSheet.id, entityLabel: newSheet.title, summary: `原価・粗利の計算を作成 (届いた見積書から / ${newSheet.title})`, storeId });
      });
      sheet = newSheet;
    }
  }
  const target = sheet!;
  // ファイルを計算の場所に写す (計算の画面の「元の見積書」から開ける)
  const stored: CostingSheet["state"]["sources"][number]["files"] = [];
  const files: ContractorFile[] = [];
  // 商品資料・図面・写真 (見積書と一緒に届いた資料): AI で読み取らず、案件の資料 (商品資料) に登録する
  const docNotes: string[] = [];
  let docsDone = 0;
  for (const f of docFilesOf(it)) {
    const bytes = await readObject(f.key);
    if (!bytes) {
      docNotes.push(`${f.name}: ファイルが見つかりません`);
      continue;
    }
    const r0 = await registerMakerDoc(user, target.id, { bytes, fileName: f.name, title: f.name.replace(/\.[a-z0-9]{2,5}$/i, "").slice(0, 160) || "資料", from: it.from });
    if (r0.ok) docsDone++;
    else docNotes.push(`${f.name}: ${r0.error ?? "登録できませんでした"}`);
  }
  const docMsg = docsDone || docNotes.length ? ` 商品資料・図面 ${docsDone} 件を案件の資料に登録しました${docNotes.length ? ` (登録できなかったもの: ${docNotes.join(" / ")})` : ""}。` : "";
  if (!quoteFilesOf(it).length) {
    // 資料だけの受信: 読み取りはしない
    if (!docsDone) fail(`${BACK}#${id}`, `資料を登録できませんでした: ${docNotes.join(" / ") || "ファイルがありません"}`);
    await mutate((d) => {
      const cur = inboxItem(d, id);
      if (!cur) return;
      const now = nowIso();
      cur.status = "assigned";
      cur.costingId = target.id;
      cur.doneAt = now;
      cur.doneBy = user.id;
      putInboxItem(d, cur, user.id, now);
    });
    revalidatePath("/quotes/costing");
    redirect(withMsg(`/quotes/costing/${target.id}#maker-docs`, docMsg.trim()));
  }
  for (const f of quoteFilesOf(it)) {
    const bytes = await readObject(f.key);
    if (!bytes) continue;
    const ext = f.contentType === "application/pdf" ? "pdf" : f.contentType === "image/png" ? "png" : f.contentType === "image/webp" ? "webp" : "jpg";
    const key = `costing/${target.id}/${newId("cf")}.${ext}`;
    await putObject(key, bytes);
    stored.push({ name: f.name.slice(0, 120), key });
    files.push({ name: f.name, mimeType: f.contentType, base64: bytes.toString("base64") });
  }
  if (!files.length) fail(BACK, "ファイルが見つかりません。");
  // 読み取り: 案件を探すときに読んだ結果があれば使い回す (AI の費用を 2 回かけない)
  const read = it.read && !it.read.error && it.read.data ? { data: it.read.data, ai: it.read.ai, error: "" } : await readWithAi(files, user.id);
  const r = await appendRead(target.id, read, stored, user.id);
  await mutate((d) => {
    const cur = inboxItem(d, id);
    if (!cur) return;
    const now = nowIso();
    cur.status = "assigned";
    cur.costingId = target.id;
    cur.doneAt = now;
    cur.doneBy = user.id;
    putInboxItem(d, cur, user.id, now);
    addAudit(d, { userId: user.id, action: "update", entity: "quote_costing", entityId: target.id, entityLabel: target.title, summary: `届いた見積書 (${cur.from} · ${cur.files.map((f) => f.name).join("・")}) を読み取り (${r.lines} 行)`, storeId: target.storeId });
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg(`/quotes/costing/${target.id}#sources`, `${read.data ? `${r.vendor} の見積を読み取りました (${r.lines} 行)。元の見積書と見比べて、要確認の行を確かめてください。` : `読み取れませんでした (${read.error})。原価の行を手で入力してください。`}${docMsg}`));
}

/**
 * ファイルごとの扱いを決める (見積書 = AI で読み取る / 商品資料・図面 = 案件の資料に登録する)。
 * 画面の部品 (InboxFileRoles) から直接呼ぶ。扱いを変えたら、前の AI の読み取りは使わない (読むファイルが変わるため)
 */
export async function setInboxFileRole(id: string, index: number, role: "quote" | "doc"): Promise<{ ok: boolean; error?: string }> {
  const user = await requireActionUser();
  const it = load(user, id);
  if (typeof it === "string") return { ok: false, error: it };
  if (it.status === "assigned") return { ok: false, error: "読み取り済みの見積書です。" };
  if (role !== "quote" && role !== "doc") return { ok: false, error: "扱いが正しくありません。" };
  let error = "";
  await mutate((db) => {
    const cur = inboxItem(db, id);
    const f = cur?.files[index];
    if (!cur || !f) {
      error = "ファイルが見つかりません。";
      return;
    }
    if ((f.role === "doc") === (role === "doc")) return;
    if (role === "doc") f.role = "doc";
    else delete f.role;
    delete cur.read;
    putInboxItem(db, cur, user.id, nowIso());
  });
  if (error) return { ok: false, error };
  revalidatePath("/quotes/costing");
  return { ok: true };
}

/** 対象外にする (見積書ではない・取り込まない)・戻す */
export async function setInboxIgnored(id: string, formData: FormData) {
  const user = await requireActionUser();
  const it = load(user, id);
  if (typeof it === "string") fail(BACK, it);
  const ignore = str(formData, "ignore") !== "0";
  await mutate((db) => {
    const cur = inboxItem(db, id);
    if (!cur) return;
    const now = nowIso();
    cur.status = ignore ? "ignored" : "new";
    cur.doneAt = ignore ? now : undefined;
    cur.doneBy = ignore ? user.id : undefined;
    cur.note = ignore ? str(formData, "note").slice(0, 200) || undefined : cur.note;
    putInboxItem(db, cur, user.id, now);
  });
  revalidatePath("/quotes/costing");
  redirect(withMsg(BACK, ignore ? "対象外にしました。" : "未対応に戻しました。"));
}
