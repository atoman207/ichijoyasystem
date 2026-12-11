/**
 * 複数日の休暇の開始日を動かしたときの終了日 (日数を保つ)。休暇の日付の変更の画面と打刻端末で共通。
 * このファイルは import をしない (画面・サーバー・テストで共通)。
 * 元の開始日・終了日・新しい開始日 (YYYY-MM-DD)。1 日だけの休暇・日付の誤りは undefined
 */
export function shiftEndDate(oldStart: string, oldEnd: string | undefined, newStart: string): string | undefined {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!oldEnd || !re.test(oldStart) || !re.test(oldEnd) || !re.test(newStart) || oldEnd <= oldStart) return undefined;
  const day = (s: string) => Date.parse(`${s}T00:00:00Z`);
  const span = day(oldEnd) - day(oldStart);
  return new Date(day(newStart) + span).toISOString().slice(0, 10);
}
