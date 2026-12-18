import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { canExportAccounting, canSeeAllStores, canViewPayables, canViewReceivables } from "@/lib/auth/permissions";
import { MONTH_DOCS, buildBundle, isMonthDoc, monthDocBook, monthDocCsvSheets, monthDocSheets, sheetCtx } from "@/lib/accountant/bundle";
import { ACCOUNTANT_EXPORTS_ID, accountantExports } from "@/lib/accountant/files";
import { recordSlipExport } from "@/lib/transfer-slips";
import { toCsv } from "@/lib/csv";
import { encodeShiftJis } from "@/lib/sjis";
import { writeXlsx } from "@/lib/xlsx-write";
import type { StoreId } from "@/lib/db/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 月次の資料のダウンロード: /api/finance/month?doc=<資料>&month=YYYY-MM[&store=koshi][&format=csv[&encoding=sjis]]
 * doc=bundle は一式 (ZIP。本部スタッフ・管理者)。書き出しは変更履歴に残す
 */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new NextResponse(null, { status: 204 });
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const p = new URL(req.url).searchParams;
  const month = p.get("month") ?? "";
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return NextResponse.json({ error: "month (YYYY-MM) is required" }, { status: 400 });
  const doc = p.get("doc");
  const bundle = doc === "bundle";
  if (!bundle && !isMonthDoc(doc)) return NextResponse.json({ error: "unknown doc" }, { status: 400 });
  const payable = doc === "ap_monthly" || doc === "ap_all" || doc === "pay_plan" || doc === "transfer_detail" || doc === "ad_split";
  if (bundle || doc === "transfer_slips" || doc === "card_purchases" ? !canExportAccounting(user) : payable ? !canViewPayables(user) : !canViewReceivables(user)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const db = await syncDb();
  const storeParam = p.get("store");
  const store = !bundle && canSeeAllStores(user) && storeParam && db.stores.some((s) => s.id === storeParam) ? (storeParam as StoreId) : undefined;
  const name = bundle ? `税理士提出資料一式_${month}` : `${MONTH_DOCS[doc as keyof typeof MONTH_DOCS]}_${month}${store ? `_${store}` : ""}`;
  let body: Uint8Array;
  let type: string;
  let ext: string;
  let count = 1;
  try {
    if (bundle) {
      const b = await buildBundle(db, user, month);
      body = b.zip;
      count = b.files.length;
      type = "application/zip";
      ext = "zip";
    } else {
      const ctx = sheetCtx(user, month, store);
      if (p.get("format") === "csv") {
        const sheets = monthDocCsvSheets(db, ctx, doc as keyof typeof MONTH_DOCS);
        const text = toCsv(sheets.flatMap((s, i) => [...(i ? [[]] : []), ...s.rows.map((r) => r.map((c) => (c && typeof c === "object" ? c.v : c) ?? ""))]));
        const sjis = p.get("encoding") === "sjis";
        body = sjis ? encodeShiftJis(text.replace(/^﻿/, "")) : new TextEncoder().encode(text);
        type = `text/csv; charset=${sjis ? "shift_jis" : "utf-8"}`;
        ext = "csv";
      } else {
        body = writeXlsx(monthDocSheets(db, ctx, doc as keyof typeof MONTH_DOCS), monthDocBook(doc as keyof typeof MONTH_DOCS));
        type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
        ext = "xlsx";
      }
    }
  } catch (err) {
    console.error("[finance] month doc failed:", err);
    return NextResponse.json({ error: "資料を作成できませんでした。" }, { status: 500 });
  }
  await mutate((d) => {
    addAudit(d, { userId: user.id, action: "export", entity: "accounting", entityId: String(doc), entityLabel: name, summary: `${bundle ? "税理士への提出資料一式" : MONTH_DOCS[doc as keyof typeof MONTH_DOCS]}を書き出し (${month}${store ? ` / ${store}` : ""}${bundle ? ` / ${count} ファイル` : ""})` });
    if (bundle) {
      const now = nowIso();
      // 出力のあとに変わった振替伝票を知らせるため、出力したときの内容を残す (src/lib/transfer-slips.ts)
      recordSlipExport(d, month, user.id, now);
      const value = { list: [{ month, by: user.id, at: now, files: count }, ...accountantExports(d.settings)].slice(0, 60) };
      const row = d.settings.find((s) => s.id === ACCOUNTANT_EXPORTS_ID);
      if (row) Object.assign(row, { value, updatedBy: user.id, updatedAt: now });
      else d.settings.push({ id: ACCOUNTANT_EXPORTS_ID, value, updatedBy: user.id, updatedAt: now });
    }
  });
  const file = `${name}.${ext}`;
  return new NextResponse(Buffer.from(body), { headers: { "Content-Type": type, "Content-Disposition": `attachment; filename="${file.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file)}`, "Cache-Control": "no-store" } });
}
