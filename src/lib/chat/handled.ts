/**
 * メンションの「対応済み」(import なし。inbox.ts・操作・テストが使う)
 * ------------------------------------------------------------
 * お客様のご要望 2026-11-30「■2 店舗宛てのメンション」: 店舗あて (@合志店 など) のメンションは、店舗のメンバーのうち
 * 1 人が対応を完了した時点で、ほかのメンバーの要対応 (未対応のメンション) からも消す。対応の記録 (誰が・いつ) は残す。
 * - 自分が「対応済み」にしたメンションは、自分の要対応から消える (名前で直接のメンション・@全員も)
 * - 店舗あてのメンションは、その店舗のメンバー (所属の店舗・店長として受け持つ店舗) のだれかが「対応済み」にすると、
 *   同じ店舗のメンバー全員の要対応から消える
 * - 名前で直接メンションされた人 (@名前) は、本人が対応するか読むまで残す (店舗のだれかが対応しても消さない)
 * - @全員は、ほかの人が対応しても消さない (お知らせは一人ひとりが読む)
 */

export interface HandledMark {
  userId: string;
  at: string;
  /** 対応した人が受け持つ店舗のうち、メンションの宛先の店舗 (この店舗のメンバーのメンションを消す) */
  stores: string[];
}

export interface MentionTarget {
  userIds: string[];
  all: boolean;
  storeIds: string[];
}

/** 社員の店舗: 所属の店舗 + 店長として受け持つ店舗 (設定 → 店舗 の店長) */
export function storesOfUser(user: { id: string; storeId?: string }, stores: { id: string; managerUserId?: string }[]): string[] {
  const out = new Set<string>();
  if (user.storeId) out.add(user.storeId);
  for (const s of stores) if (s.managerUserId === user.id) out.add(s.id);
  return [...out];
}

/** 対応した人が「対応済み」にしたときに消す店舗 (メンションの宛先の店舗のうち、対応した人の店舗) */
export function coveredStores(target: MentionTarget, handlerStores: string[]): string[] {
  return target.storeIds.filter((s) => handlerStores.includes(s));
}

/** 店舗あてのメンションで自分に届いたか (名前で直接ではなく、自分の店舗あて) */
export function viaStore(target: MentionTarget, me: { id: string; stores: string[] }): string[] {
  if (target.userIds.includes(me.id)) return [];
  return target.storeIds.filter((s) => me.stores.includes(s));
}

/** このメンションは自分にとって対応済みか (対応した記録を返す。まだなら undefined) */
export function mentionHandled(target: MentionTarget, me: { id: string; stores: string[] }, marks: HandledMark[]): HandledMark | undefined {
  const own = marks.find((m) => m.userId === me.id);
  if (own) return own;
  const mine = viaStore(target, me);
  if (!mine.length) return undefined;
  return marks.filter((m) => m.stores.some((s) => mine.includes(s))).sort((a, b) => a.at.localeCompare(b.at))[0];
}
