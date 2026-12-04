import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canManageFinance, canRecordCardSlip } from "@/lib/auth/permissions";
import { readSlipDraft, readSlipPhoto } from "@/lib/cashless/slip-store";

export const dynamic = "force-dynamic";

/** 撮影したカードの加盟店控えの写真 (確認の画面。撮影した本人・その店舗の社員・本部・管理者) */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await getSessionUser();
  if (!user) return new Response("ログインしてください。", { status: 401 });
  const { id } = await params;
  const draft = await readSlipDraft(id);
  if (!draft) return new Response("見つかりません。", { status: 404 });
  const db = await syncDb();
  const inv = db.invoices.find((i) => i.id === draft.invoiceId);
  const ok = draft.by === user.id || canManageFinance(user) || (inv ? canRecordCardSlip(user, inv.storeId) : false);
  if (!ok) return new Response("見つかりません。", { status: 404 });
  const bytes = await readSlipPhoto(id);
  if (!bytes) return new Response("見つかりません。", { status: 404 });
  const type = /^image\/(jpeg|png|webp|gif)$/.test(draft.mime) ? draft.mime : "image/jpeg";
  return new Response(new Uint8Array(bytes), { headers: { "Content-Type": type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}
