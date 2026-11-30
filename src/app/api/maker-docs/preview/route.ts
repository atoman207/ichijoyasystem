import { getSessionUser } from "@/lib/auth/session";
import { FetchError, safeFetch, sniffDoc } from "@/lib/maker-docs/fetch";

export const dynamic = "force-dynamic";
export const maxDuration = 20;

/**
 * 商品資料の候補の画像の下見 (取り込む前に見る)。ログインした社員だけ・画像だけ (5 MB まで)・社内のアドレスには繋がない (fetch.ts)。
 * 社員のブラウザーから直接メーカーのサイトに繋がないように、このサーバーを通して見せる
 */
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const url = new URL(req.url).searchParams.get("url") ?? "";
  try {
    const f = await safeFetch(url, { maxBytes: 5 * 1024 * 1024, timeoutMs: 12_000 });
    const t = sniffDoc(f.bytes);
    if (!t || !t.type.startsWith("image/")) return new Response("画像ではありません。", { status: 415 });
    return new Response(new Uint8Array(f.bytes), { headers: { "Content-Type": t.type, "Cache-Control": "private, max-age=600", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" } });
  } catch (err) {
    return new Response(err instanceof FetchError ? err.message : "取得できませんでした。", { status: 502 });
  }
}
