import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canViewEvidence } from "@/lib/auth/permissions";
import { findEvidence } from "@/lib/evidence/evidence";
import { readEvidenceFile } from "@/lib/evidence/store";
import { quoteFileResponse } from "@/lib/costing/file-response";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * 証憑のファイル (src/lib/evidence)。証憑を見られる人だけ (canViewEvidence)。n = ファイルの番号 (0 から)。
 * 写真・PDF はそのまま (PDF は ?p= でページの画像)、HTML・メールなどは文字として返す (画面の中でスクリプトを動かさない)
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string; n: string }> }) {
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const { id, n } = await params;
  const db = await syncDb();
  const d = findEvidence(db, id);
  if (!d || !canViewEvidence(user, d.storeId)) return new Response("見つかりません。", { status: 404 });
  const got = await readEvidenceFile(d, Math.floor(Number(n)));
  if (!got) return new Response("ファイルが見つかりません。", { status: 404 });
  const t = got.file.type;
  if (t === "application/pdf" || /^image\/(jpeg|png|webp|gif)$/.test(t)) return quoteFileResponse(req, got.bytes, got.file.name, t);
  const asText = /^text\/|^message\/|json$/.test(t);
  return new Response(new Uint8Array(got.bytes), {
    headers: {
      "Content-Type": asText ? "text/plain; charset=utf-8" : t,
      "Content-Disposition": `${asText ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(got.file.name)}`,
      "Content-Security-Policy": "sandbox; default-src 'none'",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
