"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import type { AppSetting, Database, User } from "@/lib/db/types";
import { canManageSpecialShift, canUseSpecialShift } from "@/lib/auth/permissions";
import { SPECIAL_SHIFT_ID, specialShifts, type SpecialShift } from "@/lib/hr/special-shift";
import { attendanceEmployees, toMin } from "@/lib/hr/timecard";
import { addYearsKey, isDateKey, md } from "@/lib/hr/leave";
import { toDateKey } from "@/lib/format";
import { fail, requireActionUser, safeReturn, str, withMsg } from "./guards";

/**
 * 変則勤務 (イベントなど) の登録・変更・取りやめ (お客様のご要望 2026-12-01「■10」。計算は src/lib/hr/special-shift.ts・timecard.ts)
 * 対象日 (まとめて 5 日まで。日ごとに勤務時間・休憩) × 対象の社員 (複数) をまとめて登録する。同じ社員の同じ日は 1 件
 */

const BACK = "/attendance?tab=special";

function hm(raw: string, back: string, label: string, required: boolean): string {
  const v = raw.normalize("NFKC").trim().replace(/：/g, ":");
  if (!v) {
    if (required) fail(back, `${label}を入力してください。`);
    return "";
  }
  const m = /^(\d{1,2}):?(\d{2})$/.exec(v);
  const out = m ? `${m[1].padStart(2, "0")}:${m[2]}` : "";
  if (!out || toMin(out) > 29 * 60 + 59 || Number(m![2]) > 59) fail(back, `${label}は 8:00 の形で入力してください。`);
  return out;
}

interface DayInput {
  date: string;
  start: string;
  end: string;
  breaks: { start: string; end: string }[];
}

function readDay(formData: FormData, i: number, back: string): DayInput | null {
  const date = str(formData, `date_${i}`);
  if (!date) return null;
  if (!isDateKey(date)) fail(back, "対象日を正しく入力してください。");
  const start = hm(str(formData, `start_${i}`), back, `${md(date)} の始業`, true);
  const end = hm(str(formData, `end_${i}`), back, `${md(date)} の終業`, true);
  if (toMin(end) <= toMin(start)) fail(back, `${md(date)} の終業は始業より後にしてください。`);
  const breaks: DayInput["breaks"] = [];
  for (let j = 0; j < 3; j++) {
    const bs = hm(str(formData, `b${j}s_${i}`), back, `${md(date)} の休憩の始まり`, false);
    const be = hm(str(formData, `b${j}e_${i}`), back, `${md(date)} の休憩の終わり`, false);
    if (!bs && !be) continue;
    if (!bs || !be || toMin(be) <= toMin(bs)) fail(back, `${md(date)} の休憩は、始まりと終わりの両方を、終わりを後にして入力してください。`);
    breaks.push({ start: bs, end: be });
  }
  return { date, start, end, breaks };
}

function writeItems(db: Database, actor: User, f: (items: SpecialShift[]) => SpecialShift[]): void {
  let row: AppSetting | undefined = db.settings.find((s) => s.id === SPECIAL_SHIFT_ID);
  if (!row) {
    row = { id: SPECIAL_SHIFT_ID, value: {}, updatedBy: actor.id, updatedAt: nowIso() };
    db.settings.push(row);
  }
  row.value = { items: f(specialShifts(db)).sort((a, b) => a.date.localeCompare(b.date)) } as unknown as Record<string, unknown>;
  row.updatedBy = actor.id;
  row.updatedAt = nowIso();
}

function targetsOf(user: User, formData: FormData, back: string): User[] {
  const db = getDb();
  const ids = new Set(formData.getAll("userIds").map(String));
  const list = attendanceEmployees(db).filter((u) => ids.has(u.id));
  if (!list.length) fail(back, "対象の社員を選んでください。");
  const ng = list.find((u) => !canManageSpecialShift(user, u));
  if (ng) fail(back, `${ng.name} さんの勤務時間を変える権限がありません (店長は自店舗の社員)。`);
  return list;
}

export async function saveSpecialShifts(formData: FormData): Promise<void> {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  if (!canUseSpecialShift(user)) fail(back, "変則勤務の登録は店長・本部スタッフ・管理者が行います。");
  const name = str(formData, "name").slice(0, 60);
  if (!name) fail(back, "名前を入力してください (例: 冬の感謝祭)。");
  const days = [0, 1, 2, 3, 4].map((i) => readDay(formData, i, back)).filter((d): d is DayInput => Boolean(d));
  if (!days.length) fail(back, "対象日を 1 日以上入力してください。");
  if (new Set(days.map((d) => d.date)).size !== days.length) fail(back, "同じ日が 2 回あります。");
  const today = toDateKey(new Date());
  if (days.some((d) => d.date > addYearsKey(today, 1))) fail(back, "対象日は 1 年先までにしてください。");
  const users = targetsOf(user, formData, back);
  const ids = new Set(users.map((u) => u.id));
  const note = str(formData, "note").slice(0, 200) || undefined;
  await mutate((db) => {
    const now = nowIso();
    writeItems(db, user, (items) => {
      // 同じ社員・同じ日の変則勤務は新しいもので置き換える
      const rest = items
        .map((it) => (days.some((d) => d.date === it.date) ? { ...it, userIds: it.userIds.filter((x) => !ids.has(x)) } : it))
        .filter((it) => it.userIds.length);
      return [...rest, ...days.map((d) => ({ id: newId("sp"), name, ...d, userIds: [...ids], note, createdBy: user.id, createdAt: now }))];
    });
    addAudit(db, { userId: user.id, action: "create", entity: "settings", entityId: SPECIAL_SHIFT_ID, entityLabel: `変則勤務 ${name}`, summary: `変則勤務を登録: ${days.map((d) => `${md(d.date)} ${d.start}〜${d.end}`).join("・")} (${users.map((u) => u.name).join("・")})` });
  });
  revalidatePath("/attendance");
  redirect(withMsg(back, `変則勤務「${name}」を登録しました (${days.map((d) => `${md(d.date)} ${d.start}〜${d.end}`).join("・")}・${users.length} 人)。この日は、この勤務時間で 遅刻・早退・残業 を計算します。`));
}

export async function updateSpecialShift(formData: FormData): Promise<void> {
  const user = await requireActionUser();
  const back = safeReturn(str(formData, "returnTo"), BACK);
  const id = str(formData, "id");
  const item = specialShifts(getDb()).find((x) => x.id === id);
  if (!item) fail(back, "変則勤務が見つかりません。");
  // 店長は自店舗の社員の分だけ変えられる (ほかの店舗の社員の分はそのまま残す)
  const emp = new Map(getDb().users.map((u) => [u.id, u]));
  const mine = item!.userIds.filter((x) => emp.get(x) && canManageSpecialShift(user, emp.get(x)!));
  const others = item!.userIds.filter((x) => !mine.includes(x));
  if (!mine.length) fail(back, "この変則勤務を変える権限がありません (店長は自店舗の社員)。");
  if (str(formData, "op") === "remove") {
    await mutate((db) => {
      writeItems(db, user, (items) => items.flatMap((it) => (it.id !== id ? [it] : others.length ? [{ ...it, userIds: others, updatedBy: user.id, updatedAt: nowIso() }] : [])));
      addAudit(db, { userId: user.id, action: "delete", entity: "settings", entityId: SPECIAL_SHIFT_ID, entityLabel: `変則勤務 ${item!.name}`, summary: `変則勤務を取りやめ: ${md(item!.date)} ${item!.start}〜${item!.end} (${mine.map((x) => emp.get(x)?.name ?? "").join("・")})` });
    });
    revalidatePath("/attendance");
    redirect(withMsg(back, `${md(item!.date)} の変則勤務を取りやめました (通常のシフトに戻ります)。`));
  }
  const name = str(formData, "name").slice(0, 60) || item!.name;
  const d = readDay(formData, 0, back);
  if (!d) fail(back, "対象日を入力してください。");
  const users = targetsOf(user, formData, back);
  const ids = new Set(users.map((u) => u.id));
  await mutate((db) => {
    const now = nowIso();
    writeItems(db, user, (items) => {
      const rest = items.flatMap((it) => {
        if (it.id === id) return others.length ? [{ ...it, userIds: others }] : [];
        const keep = it.date === d!.date ? it.userIds.filter((x) => !ids.has(x)) : it.userIds;
        return keep.length ? [{ ...it, userIds: keep }] : [];
      });
      return [...rest, { ...item!, id: others.length ? newId("sp") : item!.id, name, ...d!, userIds: [...ids], updatedBy: user.id, updatedAt: now }];
    });
    addAudit(db, { userId: user.id, action: "update", entity: "settings", entityId: SPECIAL_SHIFT_ID, entityLabel: `変則勤務 ${name}`, summary: `変則勤務を変更: ${md(item!.date)} ${item!.start}〜${item!.end} → ${md(d!.date)} ${d!.start}〜${d!.end} (${users.map((u) => u.name).join("・")})` });
  });
  revalidatePath("/attendance");
  redirect(withMsg(back, `変則勤務「${name}」を変更しました。`));
}
