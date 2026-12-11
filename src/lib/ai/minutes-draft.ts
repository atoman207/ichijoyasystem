import "server-only";
import { AiError, aiEnabled, generateJson } from "@/lib/ai/provider";
import { withAiContext } from "@/lib/ai/usage";
import { MINUTES_DRAFT_SCHEMA, cleanMinutesDraft, type MinutesDraft } from "@/lib/minutes";

/**
 * 議事録の下書き (メモ・録音の文字起こし → 会議名・日付・参加者・議題・決定事項・宿題・本文)。
 * AI の呼び出しの種類 = minutes_draft (品質・費用の画面)。AI の設定がないときは値を作らず、メモをそのまま本文にする
 */
export async function draftMinutes(input: { notes: string; userId: string; today: string; staffNames: string[] }): Promise<{ draft: MinutesDraft; ai: boolean; note?: string }> {
  const notes = input.notes.trim().slice(0, 30000);
  const plain: MinutesDraft = { name: "", date: "", attendees: "", agenda: "", decisions: "", tasks: [], text: notes };
  if (!aiEnabled()) return { draft: plain, ai: false, note: "AI の設定がないため、メモをそのまま本文に入れました。決定事項・宿題は手で分けてください。" };
  const system = [
    "あなたは畳・襖・リフォームの会社 (一畳屋) の会議の記録を整える担当です。",
    "会議のメモや録音の文字起こしから、議事録の下書きを作ります。",
    "- 書かれていないことを足さない。数字・日付・名前はメモのとおり。分からない項目は空にする",
    "- 決定事項は「決まったこと」だけを 1 行 1 つ。検討中・意見は決定事項に入れない",
    "- 宿題は「誰が・いつまでに・何をするか」。担当・期限が分からなければ空",
    "- 本文は話し合った内容の要点を、議題ごとに見出し「【…】」と箇条書き「・」で。話し言葉の繰り返し・言いよどみは省く",
    `- 今日は ${input.today}。「来週」「月末」などは書かれた言葉のまま期限に入れてよい`,
    input.staffNames.length ? `- 社員の名前の候補: ${input.staffNames.join("、")} (聞き違いはこの名前に直す)` : "",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    const r = await withAiContext({ kind: "minutes_draft", userId: input.userId }, () =>
      generateJson<unknown>({
        system,
        parts: [{ type: "text", text: `会議のメモ:\n${notes}` }],
        schema: MINUTES_DRAFT_SCHEMA as unknown as Record<string, unknown>,
        schemaName: "ichijoya_minutes",
        maxTokens: 8000,
      }),
    );
    const draft = cleanMinutesDraft(r.data);
    if (!draft.text && !draft.decisions && !draft.tasks.length) return { draft: plain, ai: false, note: "AI が下書きを作れなかったため、メモをそのまま本文に入れました。" };
    return { draft, ai: true };
  } catch (err) {
    const msg = err instanceof AiError ? err.message : "AI で下書きを作れませんでした。";
    console.warn("[minutes] draft failed:", err instanceof AiError ? `${err.code} ${err.detail ?? ""}` : (err as Error).message);
    return { draft: plain, ai: false, note: `${msg} メモをそのまま本文に入れました。` };
  }
}
