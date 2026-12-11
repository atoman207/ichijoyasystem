import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewSharedTable } from "@/lib/auth/permissions";
import { readObject } from "@/lib/storage";
import { isFileList } from "@/lib/shared-tables/columns";
import { tableOf } from "@/lib/shared-tables/ops";

export const dynamic = "force-dynamic";

/** 共有の表の写真・ファイル: /api/tables/files/<行の ID>/<ファイルの ID>?thumb=1 (縮小画像) &download=1 (保存)。表を見られる人だけ (削除した行のファイルも、行を元に戻せるよう表を見られる人なら開ける) */
export async function GET(req: Request, { params }: { params: Promise<{ rowId: string; fileId: string }> }) {
  const { rowId, fileId } = await params;
  const user = await getSessionUser();
  if (!user) return new NextResponse("ログインが必要です。", { status: 401 });
  const db = await syncDb();
  const row = (db.sharedRows ?? []).find((r) => r.id === rowId);
  const t = row ? tableOf(db, row.tableId) : undefined;
  if (!row || !t) return new NextResponse("ファイルが見つかりません。", { status: 404 });
  if (!canViewSharedTable(user, t)) return new NextResponse("このファイルを表示する権限がありません。", { status: 403 });
  // 今のセルと、変更の記録に残っている (消した) ファイル
  const all = [...Object.values(row.cells), ...(row.history ?? []).flatMap((h) => [h.before, h.after])].flatMap((v) => (isFileList(v) ? v : []));
  const f = all.find((x) => x.id === fileId);
  if (!f) return new NextResponse("ファイルが見つかりません。", { status: 404 });
  const url = new URL(req.url);
  const thumb = url.searchParams.get("thumb") === "1" && f.thumbKey;
  const download = url.searchParams.get("download") === "1";
  const body = await readObject(thumb ? f.thumbKey! : f.key);
  if (!body) return new NextResponse("ファイルの本体が見つかりません。", { status: 404 });
  const inlineOk = f.contentType.startsWith("image/") ? f.contentType !== "image/svg+xml" : f.contentType === "application/pdf";
  const type = thumb ? "image/jpeg" : inlineOk ? f.contentType : "application/octet-stream";
  return new NextResponse(new Uint8Array(body), {
    headers: {
      "Cache-Control": "private, max-age=600",
      "X-Content-Type-Options": "nosniff",
      "Content-Type": type,
      "Content-Length": String(body.length),
      "Content-Disposition": `${download || !inlineOk ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(f.fileName)}`,
    },
  });
}
