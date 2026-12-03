import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canExportAccounting } from "@/lib/auth/permissions";
import { accountantFiles } from "@/lib/accountant/files";
import { readObject } from "@/lib/storage";

/** 税理士へ渡す添付の資料 (給与台帳・銀行の明細など) を開く: /api/finance/files?month=YYYY-MM&id=<ID>。本部スタッフ・管理者だけ */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user || !canExportAccounting(user)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const p = new URL(req.url).searchParams;
  const db = await syncDb();
  const f = accountantFiles(db.settings, p.get("month") ?? "").find((x) => x.id === p.get("id"));
  if (!f) return NextResponse.json({ error: "not found" }, { status: 404 });
  const body = await readObject(f.key);
  if (!body) return NextResponse.json({ error: "ファイルが見つかりません。" }, { status: 404 });
  return new NextResponse(new Uint8Array(body), { headers: { "Content-Type": "application/octet-stream", "X-Content-Type-Options": "nosniff", "Content-Disposition": `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(f.name)}`, "Cache-Control": "private, no-store" } });
}
