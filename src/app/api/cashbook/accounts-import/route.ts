import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { canManageCashAccounts } from "@/lib/auth/permissions";
import { readXlsx } from "@/lib/xlsx";
import { decodeCsv, parseCsv } from "@/lib/csv";
import { readCashbookSheets } from "@/lib/cash-accounts-import";

/**
 * これまでの現金出納帳 (.xlsx・.csv) から、使っていた勘定科目と摘要を読み取って返す (お客様のご要望 2026-12-02)。
 * 読み取るだけで何も保存しない (画面が編集の欄に入れ、「保存する」で登録する)。ファイルも残さない。
 * 使えるのは勘定科目・摘要を変更できる人 (店長・本部スタッフ・管理者)
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 8 * 1024 * 1024;

const colIndex = (col: string) => [...col].reduce((a, ch) => a * 26 + (ch.charCodeAt(0) - 64), 0) - 1;

export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "ログインし直してください。" }, { status: 401 });
  if (!canManageCashAccounts(user)) return NextResponse.json({ error: "勘定科目・摘要の登録・変更は、店長・本部スタッフ・管理者が行います。" }, { status: 403 });
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "ファイルを受け取れませんでした。" }, { status: 400 });
  }
  // 1 つ (file) または複数 (files)。店舗別 CSV と勘定科目・摘要マスターをまとめて選べる
  const files = [...form.getAll("files"), ...form.getAll("file")].filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) return NextResponse.json({ error: "ファイルを選んでください。" }, { status: 400 });
  if (files.reduce((a, f) => a + f.size, 0) > MAX_BYTES * 4) return NextResponse.json({ error: "ファイルが大きすぎます。店舗ごとの CSV を分けて読み込んでください。" }, { status: 400 });
  const sheets: { name: string; rows: string[][] }[] = [];
  try {
    for (const file of files) {
      if (file.size > MAX_BYTES) return NextResponse.json({ error: `${file.name} が大きすぎます (1 ファイル 8 MB まで)。` }, { status: 400 });
      const name = file.name.toLowerCase();
      const buf = Buffer.from(await file.arrayBuffer());
      if (name.endsWith(".xlsx") || name.endsWith(".xlsm")) {
        for (const s of readXlsx(buf)) {
          const rows: string[][] = [];
          for (const [r, cells] of [...s.rows.entries()].sort((a, b) => a[0] - b[0])) {
            const row: string[] = [];
            for (const [col, v] of cells) {
              const i = colIndex(col);
              if (i >= 0 && i < 60) row[i] = v;
            }
            rows[r - 1] = Array.from(row, (v) => v ?? "");
          }
          sheets.push({ name: s.name, rows: Array.from(rows, (r) => r ?? []) });
        }
      } else if (name.endsWith(".csv") || name.endsWith(".txt")) {
        sheets.push({ name: file.name, rows: parseCsv(decodeCsv(new Uint8Array(buf)).text, { keepEmpty: true }) });
      } else {
        return NextResponse.json({ error: "読み込めるのは .xlsx と .csv です。Google スプレッドシートは「ファイル → ダウンロード → Microsoft Excel (.xlsx)」またはタブごとの CSV で保存してください。" }, { status: 400 });
      }
    }
  } catch {
    return NextResponse.json({ error: "ファイルを読み取れませんでした。.xlsx か .csv で保存し直してください。" }, { status: 400 });
  }
  const read = readCashbookSheets(sheets);
  if (!read.sheets.length) return NextResponse.json({ error: "「科目」と「摘要」の見出しのある表が見つかりませんでした。現金出納帳のシート・勘定科目・摘要マスターのあるファイルを選んでください。" }, { status: 400 });
  return NextResponse.json(read, { headers: { "Cache-Control": "no-store" } });
}
