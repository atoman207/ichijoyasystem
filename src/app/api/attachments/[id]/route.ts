import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewAttachment } from "@/lib/attachments";
import { readObject } from "@/lib/storage";
import { rotationCount } from "@/lib/attachment-rotate";

export const dynamic = "force-dynamic";

/**
 * 添付ファイルの表示・ダウンロード: /api/attachments/<ID>?size=thumb (縮小画像) &download=1 (保存) &v=<画像の版> (向きを回すと変わる)
 * ログインと閲覧権限 (登録先の記録の店舗・ロール) を確かめてから、このサーバー (VPS) に保存したファイルを返す
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getSessionUser();
  if (!user) return new NextResponse("ログインが必要です。", { status: 401 });
  const db = await syncDb();
  const a = db.attachments.find((x) => x.id === id);
  if (!a) return new NextResponse("ファイルが見つかりません。", { status: 404 });
  if (!canViewAttachment(user, db, a)) return new NextResponse("このファイルを表示する権限がありません。", { status: 403 });

  const url = new URL(req.url);
  const thumb = url.searchParams.get("size") === "thumb" && a.thumbKey;
  const download = url.searchParams.get("download") === "1";
  const key = thumb ? a.thumbKey! : a.storageKey;
  // 写真の向きを回して保存すると保存先のキーが変わる (src/lib/attachment-rotate.ts)。キーを印 (ETag) にして、同じなら 304 で返す
  const etag = `"${createHash("sha1").update(key).digest("base64url").slice(0, 20)}"`;
  // ?v= (画像の版) が今の版と同じ URL は中身が変わらないので 10 分。版のない URL・古い版の URL は毎回確かめ直す
  // (ETag が同じなら 304 で本体を送らない。回したあとの古い向きを、一覧・印刷などに残さない)
  const v = url.searchParams.get("v");
  const cache = v !== null && v === String(rotationCount(a.storageKey)) ? "private, max-age=600" : "private, no-cache";
  if (req.headers.get("if-none-match") === etag) return new NextResponse(null, { status: 304, headers: { ETag: etag, "Cache-Control": cache } });
  const body = await readObject(key);
  if (!body) {
    console.error("[attachments] file missing on disk:", a.id, key);
    return new NextResponse("ファイルの本体が見つかりません。", { status: 404 });
  }
  const type = thumb ? "image/jpeg" : a.contentType;
  // 画像と PDF 以外はブラウザで開かず保存させる (HTML などを同じドメインで表示させない)
  const inline = !download && (type.startsWith("image/") || type === "application/pdf") && type !== "image/svg+xml";
  return new NextResponse(new Uint8Array(body), {
    headers: {
      // 権限の変更をすぐ反映できるよう、ブラウザでの保持は 10 分まで (版のない URL は毎回確かめ直す)
      "Cache-Control": cache,
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Content-Type": type,
      "Content-Length": String(body.length),
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.fileName)}`,
    },
  });
}
