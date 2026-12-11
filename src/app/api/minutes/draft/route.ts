import { NextResponse } from "next/server";
import { getSessionUser } from "@/lib/auth/session";
import { syncDb } from "@/lib/db/store";
import { canCreateMinutes } from "@/lib/auth/permissions";
import { AiError, transcribeAudio, voiceEnabled } from "@/lib/ai/provider";
import { withAiContext } from "@/lib/ai/usage";
import { draftMinutes } from "@/lib/ai/minutes-draft";
import { TRANSCRIBE_HINT, fixTranscript } from "@/lib/speech-text";
import { takeVoiceQuota } from "@/lib/voice-usage";
import { toDateKey } from "@/lib/format";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** 録音の大きさの上限 (nginx の 1 回の送信の上限 10 MB に収める) */
const MAX_BYTES = 9.5 * 1024 * 1024;
const TYPES = /^audio\/(webm|ogg|mp4|mpeg|mp3|wav|x-wav|wave|m4a|x-m4a|aac|flac|x-flac)\b/;
const EXTS = /\.(webm|ogg|oga|mp4|m4a|mp3|mpeg|mpga|wav|aac|flac)$/i;

/**
 * 議事録の下書き: POST (multipart) notes=<メモ> file=<録音 (任意)>。録音は文字にしてメモの後ろに足す (録音の本体は保存しない)。
 * 応答: { draft (会議名・日付・参加者・議題・決定事項・宿題・本文), ai (AI で作ったか), transcript?, note? }。
 * 議事録を作れる社員 (店長・本部・管理者) だけ。AI の設定がないときはメモをそのまま本文に返す
 */
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "ログインが必要です。" }, { status: 401 });
  if (!canCreateMinutes(user)) return NextResponse.json({ error: "議事録を作れるのは店長・本部スタッフ・管理者です。" }, { status: 403 });
  const form = await req.formData().catch(() => null);
  let notes = String(form?.get("notes") ?? "").trim();
  const file = form?.get("file");
  let transcript: string | undefined;
  const db = await syncDb();
  const staffNames = db.users.filter((u) => u.active).map((u) => u.name.replace(/\s+/g, ""));
  if (file instanceof File && file.size > 0) {
    if (!voiceEnabled()) return NextResponse.json({ error: "録音の文字起こしは、AI の音声の設定 (設定 → 外部連携・AI) が済むと使えます。メモを貼り付けて下書きを作ってください。" }, { status: 503 });
    if (file.size > MAX_BYTES) return NextResponse.json({ error: `録音のファイルが大きすぎます (${(file.size / 1048576).toFixed(1)} MB)。9.5 MB 以下にしてください。` }, { status: 413 });
    const type = (file.type || "").toLowerCase();
    if (!TYPES.test(type) && !EXTS.test(file.name)) return NextResponse.json({ error: "この形式の録音は使えません (MP3・WAV・M4A・WebM・OGG)。" }, { status: 415 });
    if (!takeVoiceQuota("stt", user.id)) return NextResponse.json({ error: "文字起こしの回数が 1 時間の上限に達しました。しばらくしてからお試しください。" }, { status: 429 });
    try {
      const r = await withAiContext({ kind: "minutes_draft", userId: user.id }, () => transcribeAudio(file, file.name || "meeting.webm", `${TRANSCRIBE_HINT}、${staffNames.join("、")}、会議、議事録、決定事項、宿題、全体会議、店長会議`, { timeoutMs: 110_000 }));
      transcript = fixTranscript(r.text);
    } catch (err) {
      const message = err instanceof AiError ? err.message : "録音を文字にできませんでした。";
      return NextResponse.json({ error: message }, { status: 502 });
    }
    notes = [notes, transcript].filter(Boolean).join("\n");
  }
  if (notes.length < 4) return NextResponse.json({ error: "メモを貼り付けるか、録音のファイルを選んでください。" }, { status: 400 });
  const r = await draftMinutes({ notes, userId: user.id, today: toDateKey(new Date()), staffNames });
  return NextResponse.json({ draft: r.draft, ai: r.ai, ...(transcript ? { transcript } : {}), ...(r.note ? { note: r.note } : {}) }, { headers: { "Cache-Control": "private, no-store" } });
}
