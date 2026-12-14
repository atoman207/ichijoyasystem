import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { getDb, syncDb } from "@/lib/db/store";
import { canExportAccounting } from "@/lib/auth/permissions";
import { toCsv } from "@/lib/csv";
import { epsonSettings } from "@/lib/accounting-epson";
import { epsonCodeSheet, mergeEpsonMaster, readEpsonMasterPdfLayout, readEpsonMasterTables } from "@/lib/accounting-epson-master";
import { epsonSystemNames } from "@/lib/accounting-epson-system";
import { readStatementFile } from "@/lib/statements/read";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * エプソンの科目コード・部門コードの対応表を作る手助け (本部スタッフ・管理者)
 *   GET  = 記入用の一覧 (CSV: 区分, システムの名前, コード, エプソンの名前)。税理士事務所に記入をお願いする用
 *   POST = 科目マスター・部門マスター (エプソンの書き出し・Excel・CSV・科目マスターの PDF・記入した一覧) を読み、今の対応表に足した文を返す。何も保存しない
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function pdfLayout(bytes: Buffer): Promise<string> {
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "epson-master-"));
    const file = path.join(dir, "in.pdf");
    fs.writeFileSync(file, bytes);
    execFile("pdftotext", ["-layout", "-enc", "UTF-8", file, "-"], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve(err ? "" : String(stdout));
    });
  });
}

const MAX_BYTES = 8 * 1024 * 1024;

export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "ログインし直してください。" }, { status: 401 });
  if (!canExportAccounting(user)) return NextResponse.json({ error: "会計の設定は本部スタッフ・管理者が行います。" }, { status: 403 });
  await syncDb();
  const db = getDb();
  const rows = epsonCodeSheet(epsonSettings(db), epsonSystemNames(db));
  return new NextResponse("﻿" + toCsv(rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent("エプソンの科目コード_記入用.csv")}`,
      "Cache-Control": "no-store",
    },
  });
}

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "ログインし直してください。" }, { status: 401 });
  if (!canExportAccounting(user)) return NextResponse.json({ error: "会計の設定は本部スタッフ・管理者が行います。" }, { status: 403 });
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "ファイルを受け取れませんでした。" }, { status: 400 });
  }
  const files = form.getAll("files").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) return NextResponse.json({ error: "ファイルを選んでください。" }, { status: 400 });
  const tables: string[][][] = [];
  const pdfAccounts: { code: string; name: string }[] = [];
  for (const f of files) {
    if (f.size > MAX_BYTES) return NextResponse.json({ error: `${f.name} が大きすぎます (1 ファイル 8 MB まで)。` }, { status: 400 });
    const bytes = Buffer.from(await f.arrayBuffer());
    if (/\.pdf$/i.test(f.name) || (bytes.length > 4 && bytes.subarray(0, 4).toString() === "%PDF")) {
      const text = await pdfLayout(bytes);
      if (!text) return NextResponse.json({ error: `${f.name} の文字を読み取れませんでした。Excel (.xlsx) か CSV でもう一度お試しください。` }, { status: 400 });
      pdfAccounts.push(...readEpsonMasterPdfLayout(text).accounts);
      continue;
    }
    if (!/\.(csv|txt|tsv|xlsx|xlsm)$/i.test(f.name)) return NextResponse.json({ error: `${f.name} は読み込めません。Excel (.xlsx)・CSV・科目マスターの PDF を選んでください。` }, { status: 400 });
    const read = readStatementFile(f.name, bytes);
    if (!read.length) return NextResponse.json({ error: `${f.name} を読み取れませんでした。Excel (.xlsx) か CSV で保存し直してください。` }, { status: 400 });
    for (const t of read) tables.push(t.rows);
  }
  const master = readEpsonMasterTables(tables);
  for (const a of pdfAccounts) {
    if (!master.accounts.some((x) => x.code === a.code && x.name === a.name)) master.accounts.push(a);
  }
  if (!master.accounts.length && !master.departments.length) {
    return NextResponse.json({ error: "ファイルの中に、コードと名前の並んだ表が見つかりませんでした。「科目コード」「科目名」の見出しのある一覧を選んでください。" }, { status: 400 });
  }
  await syncDb();
  const db = getDb();
  const current = {
    accountsText: String(form.get("accountsText") ?? epsonSettings(db).accountsText).slice(0, 20_000),
    departmentsText: String(form.get("departmentsText") ?? epsonSettings(db).departmentsText).slice(0, 5_000),
  };
  return NextResponse.json(mergeEpsonMaster(current, master, epsonSystemNames(db)));
}
