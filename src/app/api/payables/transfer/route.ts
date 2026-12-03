import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { addAudit, mutate, nowIso, syncDb } from "@/lib/db/store";
import { canPay } from "@/lib/auth/permissions";
import { TRANSFER_PREFIX, transferBatches, transferFile } from "@/lib/payables/transfer";
import { yen } from "@/lib/format";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 総合振込のファイル (全銀協の形式): /api/payables/transfer?id=<振込>。本部スタッフ・管理者。出力は変更履歴と振込の記録に残す */
export async function GET(req: Request) {
  if (req.headers.get("next-router-prefetch") || req.headers.get("rsc")) return new NextResponse(null, { status: 204 });
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!canPay(user)) return NextResponse.json({ error: "総合振込のファイルは本部スタッフ・管理者が出力します。" }, { status: 403 });
  const id = new URL(req.url).searchParams.get("id") ?? "";
  const db = await syncDb();
  const batch = transferBatches(db.settings).find((b) => b.id === id);
  if (!batch) return NextResponse.json({ error: "総合振込が見つかりません。" }, { status: 404 });
  const f = transferFile(db, batch);
  if (!f.bytes || !f.fileName) {
    // 画面に戻して理由を出す
    return new NextResponse(null, { status: 303, headers: { Location: `/payables?tab=transfer&month=${batch.month}&err=${encodeURIComponent(f.error ?? "ファイルを作成できませんでした。")}` } });
  }
  await mutate((d) => {
    const row = d.settings.find((s) => s.id === `${TRANSFER_PREFIX}${id}`);
    const b = row && transferBatches([row])[0];
    if (!row || !b) return;
    const now = nowIso();
    Object.assign(row, { value: { ...b, outputs: [...b.outputs, { by: user.id, at: now }].slice(-50) }, updatedBy: user.id, updatedAt: now });
    addAudit(d, { userId: user.id, action: "export", entity: "accounting", entityId: id, entityLabel: `総合振込 ${b.no}`, summary: `総合振込のファイルを出力 (${b.no} / 振込指定日 ${b.date} / ${b.count} 件 ${yen(b.total)}${b.outputs.length ? ` / ${b.outputs.length + 1} 回目` : ""})`, storeId: "hq" });
  });
  return new NextResponse(Buffer.from(f.bytes), { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${f.fileName}"`, "Cache-Control": "no-store" } });
}
