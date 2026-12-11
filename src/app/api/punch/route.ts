import { NextResponse } from "next/server";
import { punchBoardResult, punchStamp, punchUndo } from "@/lib/hr/punch-ops";

export const dynamic = "force-dynamic";

/**
 * 店舗の打刻端末の画面 (/punch) の読み込み・打刻・取消し (ログインなし。登録した端末の Cookie を毎回確かめる = src/lib/hr/punch-ops.ts)。
 * 以前は画面から Server Action を呼んでいたが、新しい版を公開すると開いたままの画面から呼べなくなり、
 * 夜のあいだ開いたままのタブレットが朝に「通信できません」になった (お客様のご連絡 2026-12-11「■4」)。この場所は版が変わっても同じ。
 * GET = 全社員の今日の出退勤 + 版 (build)。POST { op: "in" | "out" | "undo", userId, kind } = 打刻・取消し。
 * POST はほかのサイトから送れないように、画面だけが付ける見出し x-punch: 1 を求める (付けるとブラウザーがほかのサイトからの送信を止める)
 */
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  return NextResponse.json(await punchBoardResult(), { headers: NO_STORE });
}

export async function POST(req: Request) {
  if (req.headers.get("x-punch") !== "1") return NextResponse.json({ ok: false, message: "この操作はできません。" }, { status: 400, headers: NO_STORE });
  let body: { op?: unknown; userId?: unknown; kind?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ ok: false, message: "送られた内容を読めません。画面を読み直してください。" }, { status: 400, headers: NO_STORE });
  }
  const userId = String(body.userId ?? "");
  const op = String(body.op ?? "");
  if (op === "in" || op === "out") return NextResponse.json(await punchStamp(userId, op), { headers: NO_STORE });
  const kind = String(body.kind ?? "");
  if (op === "undo" && (kind === "in" || kind === "out")) return NextResponse.json(await punchUndo(userId, kind), { headers: NO_STORE });
  return NextResponse.json({ ok: false, message: "出勤か退勤を選んでください。" }, { status: 400, headers: NO_STORE });
}
