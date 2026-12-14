"use server";

import { randomBytes } from "node:crypto";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, nowIso, syncDb } from "@/lib/db/store";
import type { AuditChange, Database, User } from "@/lib/db/types";
import { getSessionUser } from "@/lib/auth/session";
import { canCountStocktake, canManageStocktake } from "@/lib/auth/permissions";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import { pdfPageToPng } from "@/lib/maps/render";
import { AiError, aiEnabled } from "@/lib/ai/provider";
import { readStocktakePage } from "@/lib/ai/stocktake";
import { codePrefix, isStocktakeDate, nameKey, parsePrice, parseQty, readStocktake, readStocktakeItems, stocktakeId, storeLabel, writeStocktake, type ScanReadRow, type Stocktake, type StocktakeLine } from "@/lib/inventory/model";
import {
  addLine,
  applyScanRows,
  autoScanRows,
  backToCounting,
  confirmStocktake,
  deleteStocktake,
  forgetPriceKey,
  refreshPrevQty,
  rememberPriceKey,
  removeLine,
  saveCounts,
  saveItem,
  setManualPrice,
  startStocktake,
  StocktakeError,
  submitStocktake,
  unconfirmStocktake,
  type CountEntry,
  type ScanRowEdit,
} from "@/lib/inventory/ops";
import { headerProblem, normalizeScanRows, scanDir, scanReaderHooks, SCAN_ID_RE } from "@/lib/inventory/scan";
import { applyStocktakeImport, planStocktakeImport } from "@/lib/inventory/import";
import { IMPORT_KEY_RE, IMPORT_MAX, importFileKey, readImportFile } from "@/lib/inventory/import-file";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 棚卸 (/inventory) の操作。順序はほかの画面と同じ (ログイン → 権限 → mutate → 変更履歴 → 画面の再読込 → 結果の知らせ)。
 * 撮影・スキャンの読み取り (readStocktakeScanPage) だけは画面を移らずに { ok, message } を返す
 */

const ymd = (d: string) => d.replaceAll("-", "/");
const sheetHref = (date: string, storeId: string, tab?: string) => `/inventory/sheet?date=${date}&store=${encodeURIComponent(storeId)}${tab ? `&tab=${tab}` : ""}`;

function target(fd: FormData): { date: string; storeId: string } {
  const date = str(fd, "date");
  const storeId = str(fd, "store");
  if (!isStocktakeDate(date) || !storeId) redirect(withMsg("/inventory", "棚卸が見つかりません。一覧から開き直してください。"));
  return { date, storeId };
}

const back = (fd: FormData, date: string, storeId: string, tab?: string) => safeReturn(str(fd, "returnTo"), sheetHref(date, storeId, tab));

/** StocktakeError は画面にそのまま出し、ほか (redirect) は投げ直す */
function rethrow(err: unknown, path: string): never {
  if (err instanceof StocktakeError) fail(path, err.message);
  throw err;
}

const audit = (db: Database, user: User, st: Pick<Stocktake, "date" | "storeId">, action: "create" | "update" | "status" | "delete" | "import", summary: string, changes?: AuditChange[]) =>
  addAudit(db, { userId: user.id, action, entity: "stocktake", entityId: stocktakeId(st.date, st.storeId), entityLabel: `${ymd(st.date)} ${storeLabel(db.stores, st.storeId)} の棚卸`, summary, storeId: st.storeId, changes });

function refresh() {
  revalidatePath("/inventory");
  revalidatePath("/inventory/sheet");
}

/* ------------------------------------------------------------------ */
/* 開始・削除                                                           */
/* ------------------------------------------------------------------ */

export async function startStocktakeAction(fd: FormData) {
  const user = await requireActionUser();
  const date = str(fd, "date");
  const storeIds = [...new Set(fd.getAll("store").map(String).filter(Boolean))];
  const backTo = "/inventory";
  if (!canManageStocktake(user)) fail(backTo, "棚卸を始めるのは本部スタッフ・管理者です。");
  if (!isStocktakeDate(date)) fail(backTo, "棚卸日を選んでください。");
  if (!storeIds.length) fail(backTo, "店舗を選んでください。");
  const at = nowIso();
  const done: string[] = [];
  await mutate((db) => {
    for (const storeId of storeIds) {
      try {
        const st = startStocktake(db, { date, storeId, userId: user.id, at });
        const prevLines = st.lines.filter((l) => l.prevQty !== undefined).length;
        audit(db, user, st, "create", `棚卸を始めた (${st.lines.length} 行・前回数量のある行 ${prevLines})`);
        done.push(storeLabel(db.stores, storeId));
      } catch (e) {
        rethrow(e, backTo);
      }
    }
  });
  refresh();
  if (storeIds.length === 1) redirect(withMsg(sheetHref(date, storeIds[0]), `${done[0]} の ${ymd(date)} の棚卸を始めました。棚卸表を印刷して数を書き込んでください。`));
  redirect(withMsg(`/inventory?date=${date}`, `${done.join("・")} の ${ymd(date)} の棚卸を始めました。`));
}

export async function deleteStocktakeAction(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId);
  if (!canManageStocktake(user)) fail(backTo, "棚卸を消すのは本部スタッフ・管理者です。");
  if (str(fd, "confirm") !== "1") fail(backTo, "「この棚卸を消す」の確認にチェックを入れてください。");
  let keys: string[] = [];
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      keys = deleteStocktake(db, st);
      audit(db, user, st, "delete", `棚卸を消した (${st.lines.length} 行・記入済み ${st.lines.filter((l) => l.qty !== undefined).length} 行)`);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  await removeObjects(keys).catch(() => undefined);
  refresh();
  redirect(withMsg("/inventory", `${ymd(date)} の棚卸を消しました。`));
}

export async function refreshPrevAction(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "check");
  if (!canManageStocktake(user)) fail(backTo, "前回数量を読み直すのは本部スタッフ・管理者です。");
  let n = 0;
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      n = refreshPrevQty(db, st, user.id, nowIso());
      if (n) audit(db, user, st, "update", `前回数量を読み直した (${n} 行)`);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(backTo, n ? `前回数量を ${n} 行読み直しました。` : "前回数量は変わりませんでした。"));
}

/* ------------------------------------------------------------------ */
/* 記入                                                                  */
/* ------------------------------------------------------------------ */

const qtyField = (raw: string): number | null | "bad" => {
  const t = raw.trim();
  if (!t) return null;
  const n = parseQty(t);
  return n === undefined ? "bad" : n;
};

export async function saveStocktakeCounts(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "entry");
  if (!canCountStocktake(user, storeId)) fail(backTo, "この店舗の棚卸を記入する権限がありません。");
  const entries: CountEntry[] = [];
  const bad: string[] = [];
  for (const id of new Set(fd.getAll("line").map(String))) {
    if (!fd.has(`q:${id}`)) continue;
    const q = qtyField(str(fd, `q:${id}`));
    if (q === "bad") {
      bad.push(str(fd, `c:${id}`) || id);
      continue;
    }
    const oq = fd.has(`oq:${id}`) ? qtyField(str(fd, `oq:${id}`)) : undefined;
    entries.push({ lineId: id, qty: q, note: fd.has(`n:${id}`) ? str(fd, `n:${id}`).slice(0, 200) : undefined, origQty: oq === "bad" ? undefined : oq, origNote: fd.has(`on:${id}`) ? str(fd, `on:${id}`) : undefined });
  }
  if (bad.length) fail(backTo, `数量は数字で入れてください (${bad.slice(0, 5).join("・")}${bad.length > 5 ? " ほか" : ""})。小数は「0.5」、半分は「1/2」でも入れられます。`);
  let result = { changed: 0, conflicts: [] as string[] };
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      const before = new Map(st.lines.map((l) => [l.id, { qty: l.qty, note: l.note }]));
      const r = saveCounts(st, entries, { userId: user.id, at: nowIso(), manage: canManageStocktake(user) });
      result = { changed: r.changed, conflicts: r.conflicts.map((l) => `${l.code} ${l.name}`) };
      if (!r.changed) return;
      writeStocktake(db, st, user.id, nowIso());
      const changes: AuditChange[] = st.lines
        .filter((l) => {
          const b = before.get(l.id);
          return b && (b.qty !== l.qty || b.note !== l.note);
        })
        .slice(0, 60)
        .map((l) => ({ field: `${l.code} ${l.name}`, before: before.get(l.id), after: { qty: l.qty, note: l.note } }));
      audit(db, user, st, "update", `数量・備考を記入 (${r.changed} 行)`, changes);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  const msg = result.changed ? `${result.changed} 行を保存しました。` : "変わった行はありません。";
  if (result.conflicts.length) fail(backTo, `${msg} ほかの人が先に直した行があるため、次の行は保存していません (開き直して確かめてください): ${result.conflicts.slice(0, 8).join("・")}${result.conflicts.length > 8 ? " ほか" : ""}`);
  redirect(withMsg(backTo, msg));
}

export async function addStocktakeLine(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "entry");
  if (!canCountStocktake(user, storeId)) fail(backTo, "この店舗の棚卸を記入する権限がありません。");
  const q = qtyField(str(fd, "qty"));
  if (q === "bad") fail(backTo, "数量は数字で入れてください。");
  const priceRaw = str(fd, "price");
  const price = priceRaw === "" ? undefined : parsePrice(priceRaw);
  if (priceRaw !== "" && price === undefined) fail(backTo, "単価は数字で入れてください (税抜・円)。");
  const manage = canManageStocktake(user);
  let code = "";
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      const l = addLine(db, st, { category: str(fd, "category"), name: str(fd, "name"), unit: str(fd, "unit"), qty: q ?? undefined, note: str(fd, "note"), price, supplier: str(fd, "supplier"), oneOff: str(fd, "oneOff") === "1", allowSame: price !== undefined || (manage && str(fd, "allowSame") === "1") }, { userId: user.id, at: nowIso(), manage });
      code = l.code;
      writeStocktake(db, st, user.id, nowIso());
      audit(db, user, st, "update", `行を追加: ${l.code} ${l.category} ${l.name}${l.qty !== undefined ? ` ${l.qty}` : ""}`, [{ field: `${l.code} ${l.name}`, before: null, after: { category: l.category, qty: l.qty, price: l.writtenPrice, supplier: l.supplier, note: l.note, oneOff: l.oneOff } }]);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(backTo, `${code} に行を足しました。`));
}

export async function removeStocktakeLine(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "entry");
  if (!canCountStocktake(user, storeId)) fail(backTo, "この店舗の棚卸を記入する権限がありません。");
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      const l = removeLine(st, str(fd, "lineId"), canManageStocktake(user));
      writeStocktake(db, st, user.id, nowIso());
      audit(db, user, st, "update", `足した行を外した: ${l.code} ${l.name}`, [{ field: `${l.code} ${l.name}`, before: { qty: l.qty, note: l.note }, after: null }]);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(backTo, "行を外しました。"));
}

export async function submitStocktakeAction(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId);
  if (!canCountStocktake(user, storeId)) fail(backTo, "この店舗の棚卸を記入する権限がありません。");
  let missing = 0;
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      missing = st.lines.filter((l) => l.qty === undefined).length;
      submitStocktake(st, user.id, nowIso());
      writeStocktake(db, st, user.id, nowIso());
      audit(db, user, st, "status", `記入を終えた (記入中 → 確認中${missing ? `・未記入 ${missing} 行` : ""})`, [{ field: "status", before: "counting", after: "reviewing" }]);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(backTo, `記入を終えました。本部で単価と数量を確かめて確定します。${missing ? ` (数量の入っていない行が ${missing} 行あります)` : ""}`));
}

export async function backToCountingAction(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId);
  if (!canManageStocktake(user)) fail(backTo, "記入に戻すのは本部スタッフ・管理者です。");
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      backToCounting(st);
      writeStocktake(db, st, user.id, nowIso());
      audit(db, user, st, "status", "記入に戻した (確認中 → 記入中)", [{ field: "status", before: "reviewing", after: "counting" }]);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(backTo, "記入中に戻しました。店舗で数量を直せます。"));
}

/* ------------------------------------------------------------------ */
/* 撮影・スキャン                                                         */
/* ------------------------------------------------------------------ */

export interface ScanReadResult {
  ok: boolean;
  message: string;
  rows?: number;
  /** そのまま棚卸表に入れた行 */
  applied?: number;
}

/** 変更履歴に残す行の値 */
const lineValue = (l: StocktakeLine) => ({ qty: l.qty, note: l.note, ...(l.writtenPrice !== undefined ? { price: l.writtenPrice } : {}), ...(l.struck ? { struck: true } : {}) });
const beforeOf = (st: Stocktake) => new Map(st.lines.map((l) => [l.id, lineValue(l)]));
const lineChanges = (lines: StocktakeLine[], before: ReturnType<typeof beforeOf>): AuditChange[] => lines.slice(0, 60).map((l) => ({ field: `${l.code} ${l.name}`, before: before.get(l.id) ?? null, after: lineValue(l) }));

/** PDF のページの幅 (細かい手書きの数字も読めるように。大きすぎるときだけ縮める) */
const PAGE_WIDTHS = [2000, 1600, 1200];
const IMAGE_MAX = 3.9 * 1024 * 1024;
const MIME: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

/** 預けたスキャンの 1 ページを AI で読み取る (読み取った行は確認の画面で確かめてから反映する) */
export async function readStocktakeScanPage(date: string, storeId: string, scanId: string, page: number): Promise<ScanReadResult> {
  const user = await getSessionUser();
  if (!user) return { ok: false, message: "ログインし直してください。" };
  await syncDb();
  if (!isStocktakeDate(date) || !SCAN_ID_RE.test(scanId) || !Number.isInteger(page) || page < 1) return { ok: false, message: "読み取るページが見つかりません。" };
  if (!canCountStocktake(user, storeId)) return { ok: false, message: "この店舗の棚卸を記入する権限がありません。" };
  const db = getDb();
  const st = readStocktake(db, date, storeId);
  const scan = st?.scans.find((s) => s.id === scanId);
  const pg = scan?.pages.find((p) => p.page === page);
  if (!st || !scan || !pg) return { ok: false, message: "読み取るページが見つかりません。" };
  if (st.status === "confirmed") return { ok: false, message: "確定した棚卸です。" };
  const src = await readObject(scan.sourceKey);
  if (!src) return { ok: false, message: "預けたファイルが見つかりません。もう一度選んでください。" };
  let imageKey = scan.sourceKey;
  let mediaType = MIME[scan.ext] ?? "image/jpeg";
  let bytes = src;
  if (scan.ext === "pdf") {
    imageKey = `${scanDir(date, storeId, scanId)}/p${page}.png`;
    const cached = await readObject(imageKey);
    if (cached) bytes = cached;
    else {
      try {
        for (const w of PAGE_WIDTHS) {
          bytes = await pdfPageToPng(src, page, w);
          if (bytes.length <= IMAGE_MAX) break;
        }
        await putObject(imageKey, bytes);
      } catch (err) {
        console.warn("[inventory] render failed:", (err as Error).message);
        return save({ status: "failed", error: `${page} ページ目を画像にできませんでした。` });
      }
    }
    mediaType = "image/png";
  }
  const reader = scanReaderHooks.reader;
  if (!reader && !aiEnabled()) return save({ status: "noai", error: "AI の読み取りが設定されていないため、読み取っていません。画像を見ながら「記入」のタブで数量を入れてください。" });
  const prefix = codePrefix(storeId, db.stores);
  const codes = st.lines.map((l) => ({ code: l.code, name: l.name }));
  try {
    const read = reader ? await reader({ mediaType, base64: bytes.toString("base64"), codes }) : await readStocktakePage({ userId: user.id, mediaType, base64: bytes.toString("base64"), storeName: storeLabel(db.stores, storeId), date, codes });
    const store = storeLabel(db.stores, storeId);
    const pageIssue = headerProblem(read.header, { store, date, otherStores: db.stores.filter((s) => s.id !== storeId).map((s) => storeLabel(db.stores, s.id)) });
    const rows = normalizeScanRows(st, prefix, read.rows, pageIssue);
    return save({ status: "read", rows, header: { store: read.header.store ?? undefined, date: read.header.date ?? undefined, page: read.header.page ?? undefined }, provider: read.provider });
  } catch (err) {
    const msg = err instanceof AiError ? err.message : "読み取りの途中で止まりました。もう一度読み取ってください。";
    if (!(err instanceof AiError)) console.warn("[inventory] read failed:", (err as Error).message);
    return save({ status: "failed", error: msg });
  }

  async function save(patch: { status: "read" | "failed" | "noai"; rows?: ScanReadRow[]; header?: { store?: string; date?: string; page?: string }; provider?: string; error?: string }): Promise<ScanReadResult> {
    let autoCount = 0;
    await mutate((d) => {
      const cur = readStocktake(d, date, storeId);
      const sc = cur?.scans.find((s) => s.id === scanId);
      const p = sc?.pages.find((x) => x.page === page);
      if (!cur || !sc || !p) return;
      p.status = patch.status;
      p.imageKey = imageKey;
      p.rows = patch.rows ?? p.rows ?? [];
      p.readAt = nowIso();
      if (patch.header) p.header = patch.header;
      if (patch.provider) p.provider = patch.provider;
      if (patch.error) p.error = patch.error;
      else delete p.error;
      // はっきり読めた行はそのまま棚卸表に入れる (要確認の行・手書きで足した行・ほかの数量が入っている行は人が確かめて反映する)
      if (patch.status === "read") {
        delete p.applied;
        delete p.auto;
        const before = beforeOf(cur);
        const ids = cur.status === "counting" || (cur.status === "reviewing" && canManageStocktake(user!)) ? autoScanRows(cur, p, codePrefix(storeId, d.stores)) : [];
        if (ids.length) {
          const r = applyScanRows(d, cur, scanId, page, ids, new Map(), { userId: user!.id, at: nowIso(), manage: canManageStocktake(user!), auto: true });
          autoCount = r.applied.length;
          audit(d, user!, cur, "update", `読み取った数量を棚卸表に反映 (${sc.fileName}${sc.pages.length > 1 ? ` ${page} ページ目` : ""}・${autoCount} 行)`, lineChanges(r.applied.map((a) => a.line), before));
        }
      }
      writeStocktake(d, cur, user!.id, nowIso());
      audit(d, user!, cur, "update", `棚卸表を読み取り: ${sc.fileName}${sc.pages.length > 1 ? ` ${page} ページ目` : ""} (${patch.status === "read" ? `${patch.rows?.length ?? 0} 行` : patch.error})`);
    });
    revalidatePath("/inventory/sheet");
    if (patch.status === "read") {
      const total = patch.rows?.length ?? 0;
      const rest = total - autoCount;
      return { ok: true, rows: total, applied: autoCount, message: `${total} 行を読み取り、${autoCount} 行を棚卸表に入れました${rest ? ` (確かめる行 ${rest} 行)` : ""}。` };
    }
    return { ok: patch.status === "noai", message: patch.error ?? "読み取れませんでした。" };
  }
}

/** 読み取った行を棚卸に反映する (確認の画面で選んだ行・直した値) */
export async function applyStocktakeScan(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "scan");
  if (!canCountStocktake(user, storeId)) fail(backTo, "この店舗の棚卸を記入する権限がありません。");
  const scanId = str(fd, "scan");
  const page = Number(str(fd, "page"));
  const picked = [...new Set(fd.getAll("pick").map(String))];
  if (!picked.length) fail(backTo, "反映する行を選んでください。");
  const edits = new Map<string, ScanRowEdit>();
  for (const id of picked) {
    const e: ScanRowEdit = {};
    if (fd.has(`q:${id}`)) {
      const q = qtyField(str(fd, `q:${id}`));
      if (q === "bad") fail(backTo, "数量は数字で入れてください。");
      if (q !== null) e.qty = q;
    }
    if (fd.has(`n:${id}`)) e.note = str(fd, `n:${id}`).slice(0, 200);
    if (fd.has(`code:${id}`) && str(fd, `code:${id}`)) e.code = str(fd, `code:${id}`);
    if (fd.has(`name:${id}`) && str(fd, `name:${id}`)) e.name = str(fd, `name:${id}`);
    if (fd.has(`cat:${id}`) && str(fd, `cat:${id}`)) e.category = str(fd, `cat:${id}`);
    if (fd.has(`sup:${id}`)) e.supplier = str(fd, `sup:${id}`).slice(0, 40);
    if (fd.has(`p:${id}`) && str(fd, `p:${id}`)) {
      const price = parsePrice(str(fd, `p:${id}`));
      if (price === undefined) fail(backTo, "単価は数字で入れてください (税抜・円)。");
      e.price = price;
    }
    edits.set(id, e);
  }
  let res: { applied: number; added: number; skipped: string[] } = { applied: 0, added: 0, skipped: [] };
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      const before = beforeOf(st);
      const r = applyScanRows(db, st, scanId, page, picked, edits, { userId: user.id, at: nowIso(), manage: canManageStocktake(user) });
      res = { applied: r.applied.length, added: r.applied.filter((a) => a.added).length, skipped: r.skipped.map((s) => `${s.row.code ?? s.row.name ?? s.row.id}: ${s.reason}`) };
      if (!r.applied.length) return;
      writeStocktake(db, st, user.id, nowIso());
      audit(
        db,
        user,
        st,
        "update",
        `撮影・スキャンの読み取りを反映 (${r.applied.length} 行${res.added ? `・行を追加 ${res.added}` : ""})`,
        lineChanges(r.applied.map((a) => a.line), before),
      );
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  const msg = `${res.applied} 行を反映しました${res.added ? ` (表にない品目 ${res.added} 行を追加)` : ""}。`;
  if (res.skipped.length) fail(backTo, `${msg} 反映していない行: ${res.skipped.slice(0, 6).join("・")}${res.skipped.length > 6 ? " ほか" : ""}`);
  redirect(withMsg(backTo, msg));
}

/** 読み取ったファイルを外す (間違えて送ったとき。反映した数量はそのまま) */
export async function deleteStocktakeScan(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "scan");
  if (!canCountStocktake(user, storeId)) fail(backTo, "この店舗の棚卸を記入する権限がありません。");
  const scanId = str(fd, "scan");
  let keys: string[] = [];
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      const sc = st?.scans.find((s) => s.id === scanId);
      if (!st || !sc) throw new StocktakeError("読み取ったファイルが見つかりません。");
      if (st.status === "confirmed") throw new StocktakeError("確定した棚卸は変更できません。");
      st.scans = st.scans.filter((s) => s.id !== scanId);
      keys = [sc.sourceKey, ...sc.pages.map((p) => p.imageKey ?? "")].filter((k, i, a) => k && a.indexOf(k) === i);
      writeStocktake(db, st, user.id, nowIso());
      audit(db, user, st, "update", `読み取ったファイルを外した: ${sc.fileName}`);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  await removeObjects(keys).catch(() => undefined);
  refresh();
  redirect(withMsg(backTo, "ファイルを外しました (反映した数量はそのままです)。"));
}

/* ------------------------------------------------------------------ */
/* 単価・確定                                                            */
/* ------------------------------------------------------------------ */

export async function setStocktakePrice(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "prices");
  if (!canManageStocktake(user)) fail(backTo, "単価を直すのは本部スタッフ・管理者です。");
  const raw = str(fd, "price");
  const price = raw === "" || str(fd, "auto") === "1" ? undefined : parsePrice(raw);
  if (raw !== "" && str(fd, "auto") !== "1" && price === undefined) fail(backTo, "単価は数字で入れてください (税抜・円)。");
  let label = "";
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      const lineId = str(fd, "lineId");
      const beforePrice = st.lines.find((l) => l.id === lineId)?.manualPrice;
      const l = setManualPrice(st, lineId, price, user.id);
      label = `${l.code} ${l.name}`;
      writeStocktake(db, st, user.id, nowIso());
      audit(db, user, st, "update", price === undefined ? `単価を自動に戻した: ${label}` : `単価を手で入力: ${label} ${price} 円`, [{ field: `${label} の単価`, before: beforePrice ?? "自動", after: price ?? "自動" }]);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(backTo, price === undefined ? `${label} の単価を自動に戻しました。` : `${label} の単価を ${price.toLocaleString("ja-JP")} 円にしました。`));
}

export async function rememberStocktakePrice(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "prices");
  if (!canManageStocktake(user)) fail(backTo, "仕入の明細を覚えさせるのは本部スタッフ・管理者です。");
  const key = str(fd, "key");
  const perRaw = str(fd, "per");
  const per = perRaw === "" ? undefined : parseQty(perRaw);
  if (perRaw !== "" && !per) fail(backTo, "「いくつ分」は 0 より大きい数字で入れてください (例 1反が 10 なら 10)。");
  let label = "";
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      if (st.status === "confirmed") throw new StocktakeError("確定した棚卸は変更できません。");
      const lineId = str(fd, "lineId");
      const item = rememberPriceKey(db, st, lineId, key, user.id, nowIso(), { supplierId: str(fd, "supplierId") || undefined, per });
      label = item.name;
      writeStocktake(db, st, user.id, nowIso());
      addAudit(db, { userId: user.id, action: "update", entity: "stocktake_item", entityId: item.id, entityLabel: item.name, summary: `仕入の明細の名前を覚えた: 「${key}」${per && per !== 1 ? ` (1 単位 = ${per})` : ""}`, storeId: item.storeId, changes: [{ field: "priceKeys", before: item.priceKeys.filter((k) => nameKey(k) !== nameKey(key)), after: item.priceKeys }] });
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(backTo, `「${label}」に仕入の明細「${key}」を覚えました。次の請求書からも自動で単価が入ります。`));
}

export async function forgetStocktakePrice(fd: FormData) {
  const user = await requireActionUser();
  const backTo = safeReturn(str(fd, "returnTo"), "/inventory?tab=items");
  if (!canManageStocktake(user)) fail(backTo, "品目を直すのは本部スタッフ・管理者です。");
  const key = str(fd, "key");
  await mutate((db) => {
    try {
      const before = readStocktakeItems(db).find((x) => x.id === str(fd, "itemId"))?.priceKeys ?? [];
      const item = forgetPriceKey(db, str(fd, "itemId"), key, user.id, nowIso());
      addAudit(db, { userId: user.id, action: "update", entity: "stocktake_item", entityId: item.id, entityLabel: item.name, summary: `仕入の明細の覚えを外した: 「${key}」`, storeId: item.storeId, changes: [{ field: "priceKeys", before, after: item.priceKeys }] });
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  revalidatePath("/inventory");
  redirect(withMsg(backTo, `「${key}」の覚えを外しました。`));
}

export async function confirmStocktakeAction(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "check");
  if (!canManageStocktake(user)) fail(backTo, "確定するのは本部スタッフ・管理者です。");
  let added = 0;
  let zeroed = 0;
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      const was = st.status;
      const r = confirmStocktake(db, st, { userId: user.id, at: nowIso(), blankAsZero: str(fd, "blankAsZero") === "1" });
      added = r.added.length;
      zeroed = r.zeroed;
      writeStocktake(db, st, user.id, nowIso());
      const total = st.lines.reduce((s, l) => s + (l.qty ?? 0) * (l.unitPrice ?? 0), 0);
      audit(db, user, st, "status", `棚卸を確定 (${st.lines.length} 行・合計 ${Math.round(total).toLocaleString("ja-JP")} 円${zeroed ? `・未記入 ${zeroed} 行を 0` : ""}${added ? `・品目マスターに ${added} 件追加` : ""})`, [{ field: "status", before: was, after: "confirmed" }]);
      for (const it of r.added) addAudit(db, { userId: user.id, action: "create", entity: "stocktake_item", entityId: it.id, entityLabel: it.name, summary: `棚卸の品目を追加 (${ymd(date)} の棚卸で手書き・画面で足した品目)`, storeId: it.storeId });
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(sheetHref(date, storeId), `棚卸を確定しました。${added ? `手で足した品目 ${added} 件を品目マスターに足しました (次の棚卸表から印刷に出ます)。` : ""}`));
}

export async function unconfirmStocktakeAction(fd: FormData) {
  const user = await requireActionUser();
  const { date, storeId } = target(fd);
  const backTo = back(fd, date, storeId, "check");
  if (!canManageStocktake(user)) fail(backTo, "確定を取り消すのは本部スタッフ・管理者です。");
  const reason = str(fd, "reason").slice(0, 200);
  if (!reason) fail(backTo, "取り消す理由を入れてください。");
  await mutate((db) => {
    try {
      const st = readStocktake(db, date, storeId);
      if (!st) throw new StocktakeError("この棚卸は見つかりません。");
      unconfirmStocktake(db, st);
      writeStocktake(db, st, user.id, nowIso());
      audit(db, user, st, "status", `確定を取り消した (理由: ${reason})`, [{ field: "status", before: "confirmed", after: "reviewing" }]);
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  refresh();
  redirect(withMsg(backTo, "確定を取り消しました (確認中)。単価は自動の計算に戻っています。"));
}

/* ------------------------------------------------------------------ */
/* 品目マスター                                                          */
/* ------------------------------------------------------------------ */

const ITEM_FIELDS = ["storeId", "category", "name", "unit", "aliases", "materialId", "supplierId", "order", "active", "note"] as const;

export async function saveStocktakeItem(fd: FormData) {
  const user = await requireActionUser();
  const backTo = safeReturn(str(fd, "returnTo"), "/inventory?tab=items");
  if (!canManageStocktake(user)) fail(backTo, "品目を直すのは本部スタッフ・管理者です。");
  const id = str(fd, "id") || undefined;
  const orderRaw = str(fd, "order");
  const order = orderRaw === "" ? undefined : Number(orderRaw.normalize("NFKC"));
  if (order !== undefined && !Number.isFinite(order)) fail(backTo, "並びは数字で入れてください。");
  const input = {
    storeId: str(fd, "storeId"),
    category: str(fd, "category"),
    name: str(fd, "name"),
    unit: str(fd, "unit"),
    aliases: str(fd, "aliases").split(/\r?\n/),
    materialId: str(fd, "materialId") || undefined,
    supplierId: str(fd, "supplierId") || undefined,
    order,
    active: fd.has("activeSent") ? str(fd, "active") === "1" : undefined,
    note: str(fd, "note"),
  };
  let name = "";
  await mutate((db) => {
    try {
      const r = saveItem(db, id, input, user.id, nowIso());
      name = r.item.name;
      const changes: AuditChange[] = r.before
        ? ITEM_FIELDS.filter((f) => JSON.stringify(r.before![f]) !== JSON.stringify(r.item[f])).map((f) => ({ field: f, before: r.before![f], after: r.item[f] }))
        : [{ field: "name", before: null, after: r.item.name }];
      addAudit(db, { userId: user.id, action: r.before ? "update" : "create", entity: "stocktake_item", entityId: r.item.id, entityLabel: r.item.name, summary: r.before ? "棚卸の品目を変更" : "棚卸の品目を追加", storeId: r.item.storeId, changes });
    } catch (e) {
      rethrow(e, backTo);
    }
  });
  revalidatePath("/inventory");
  redirect(withMsg(backTo, `「${name}」を保存しました。`));
}

/* ------------------------------------------------------------------ */
/* 以前の棚卸表 (Excel) の取込                                           */
/* ------------------------------------------------------------------ */

/** 棚卸表の Excel を預けて、取り込む内容の確認の画面へ */
export async function uploadStocktakeImport(fd: FormData) {
  const user = await requireActionUser();
  const backTo = "/inventory?tab=import";
  if (!canManageStocktake(user)) fail(backTo, "以前の棚卸表を取り込むのは本部スタッフ・管理者です。");
  const f = fd.get("file");
  if (!f || typeof f === "string" || f.size === 0) fail(backTo, "棚卸表のファイル (Excel) を選んでください。");
  if (f.size > IMPORT_MAX) fail(backTo, `ファイルが大きすぎます (${(f.size / 1048576).toFixed(1)} MB。4 MB まで)。`);
  if (!/\.xlsx$/i.test(f.name)) fail(backTo, "Excel 形式 (.xlsx) のファイルを選んでください。");
  const key = `st${randomBytes(8).toString("hex")}`;
  await putObject(importFileKey(key, "xlsx"), Buffer.from(await f.arrayBuffer()));
  await putObject(importFileKey(key, "json"), Buffer.from(JSON.stringify({ name: f.name.slice(0, 120), userId: user.id, at: nowIso() })));
  redirect(`/inventory?tab=import&file=${key}`);
}

export async function applyStocktakeImportAction(fd: FormData) {
  const user = await requireActionUser();
  const key = str(fd, "file");
  const backTo = `/inventory?tab=import${IMPORT_KEY_RE.test(key) ? `&file=${key}` : ""}`;
  if (!canManageStocktake(user)) fail(backTo, "以前の棚卸表を取り込むのは本部スタッフ・管理者です。");
  const file = await readImportFile(key);
  if (!file) fail("/inventory?tab=import", "預けたファイルが見つかりません。もう一度選んでください。");
  const date = str(fd, "date") || undefined;
  if (date && !isStocktakeDate(date)) fail(backTo, "棚卸日を YYYY-MM-DD の形で入れてください。");
  let summary = "";
  await mutate((db) => {
    const at = nowIso();
    const plan = planStocktakeImport(db, file.buf, { fileName: file.name, date, userId: user.id, at });
    if (plan.problems.length) fail(backTo, `取り込めません: ${plan.problems.slice(0, 3).join(" / ")}`);
    const r = applyStocktakeImport(db, plan, user.id, at);
    summary = `品目 ${r.items} 件 (新しく ${r.newItems} 件)・棚卸 ${r.stocktakes} 店舗${r.unchanged ? ` (変わらない ${r.unchanged} 店舗)` : ""}`;
    addAudit(db, { userId: user.id, action: "import", entity: "stocktake", entityId: `stocktake:${plan.date}`, entityLabel: `${ymd(plan.date!)} の棚卸 (以前の棚卸表)`, summary: `以前の棚卸表を取り込み: ${file.name} (${summary}・合計 ${Math.round(plan.total).toLocaleString("ja-JP")} 円)`, changes: plan.stores.map((s) => ({ field: s.label, before: null, after: { lines: s.lines, amount: s.amount, skip: s.skip } })) });
  });
  await removeObjects([importFileKey(key, "xlsx"), importFileKey(key, "json")]).catch(() => undefined);
  revalidatePath("/inventory");
  redirect(withMsg("/inventory", `以前の棚卸表を取り込みました (${summary})。`));
}

/** 確認の画面を閉じる (預けたファイルを消す) */
export async function cancelStocktakeImport(fd: FormData) {
  const user = await requireActionUser();
  const key = str(fd, "file");
  if (canManageStocktake(user) && IMPORT_KEY_RE.test(key)) await removeObjects([importFileKey(key, "xlsx"), importFileKey(key, "json")]).catch(() => undefined);
  redirect("/inventory?tab=import");
}
