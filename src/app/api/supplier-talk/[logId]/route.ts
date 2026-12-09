import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canUseSupplierTalk } from "@/lib/auth/permissions";
import { readObject } from "@/lib/storage";
import { talkValue } from "@/lib/supplier-talk";

export const dynamic = "force-dynamic";

const SAFE_INLINE = /^(image\/(jpeg|png|gif|webp)|application\/pdf)$/;

/** 仕入先様から LINE で届いた写真・ファイル (発注のトーク): /api/supplier-talk/<やりとりの記録の ID>?download=1。社員だけ */
export async function GET(req: Request, { params }: { params: Promise<{ logId: string }> }) {
  const { logId } = await params;
  const user = await getSessionUser();
  if (!user) return new NextResponse("ログインが必要です。", { status: 401 });
  if (!canUseSupplierTalk(user)) return new NextResponse("このファイルを表示する権限がありません。", { status: 403 });
  const db = await syncDb();
  const f = talkValue(db).files?.[logId];
  if (!f?.key) return new NextResponse("ファイルが見つかりません。", { status: 404 });
  const body = await readObject(f.key);
  if (!body) return new NextResponse("ファイルの本体が見つかりません。", { status: 404 });
  const download = new URL(req.url).searchParams.get("download") === "1";
  const type = f.contentType && SAFE_INLINE.test(f.contentType) ? f.contentType : "application/octet-stream";
  return new NextResponse(new Uint8Array(body), {
    headers: {
      "Cache-Control": "private, max-age=600",
      "X-Content-Type-Options": "nosniff",
      "Content-Type": type,
      "Content-Length": String(body.length),
      "Content-Disposition": `${download || type === "application/octet-stream" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(f.fileName)}`,
    },
  });
}
