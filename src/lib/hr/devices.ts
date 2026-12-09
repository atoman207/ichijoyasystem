import "server-only";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { addAudit, newId, nowIso } from "@/lib/db/store";
import type { AppSetting, Database, StoreId, User } from "@/lib/db/types";
import { canManagePunchDevices } from "@/lib/auth/permissions";
import { LeaveError } from "./apply";

/**
 * 店舗の打刻端末 (お客様のご要望 2026-12-01「■5 勤怠管理の打刻方法」)
 * ------------------------------------------------------------
 * 合志店の事務所のタブレット・各店舗の店舗用携帯電話・デスクトップパソコンを「打刻端末」に登録し、その端末でだけ打刻できる。
 * 登録した端末では、ログインせずに打刻の画面 (/punch) から全社員が名前を選んで 出勤・退勤 を押す (所属店舗に関係なく、出勤と退勤で違う端末でもよい)。
 * - 登録: 本部・管理者 (全店舗) と店長 (自店舗。お客様のご連絡 2026-12-09) が 勤怠 → 設定 →「打刻端末」で登録番号 (8 桁・30 分・1 回だけ) を出し、端末で /punch を開いて入れる
 *   (その端末でログインしているときは「この端末を打刻端末にする」。店長のスマートフォンも登録できる)
 * - 端末には長い期間の Cookie (httpOnly) を置き、サーバーには端末ごとの印のハッシュだけを持つ (settings の id = attendance_devices)。
 *   なくした端末・使わない端末は「登録を外す」ですぐに打刻できなくなる。どの端末で打刻したかは打刻の記録に残る
 */

export const PUNCH_DEVICES_ID = "attendance_devices";
export const PUNCH_COOKIE = "ichijoya_punch";
/** ブラウザーの上限 (400 日)。打刻・画面の更新のたびに延ばす */
export const PUNCH_COOKIE_MAX_AGE = 400 * 24 * 60 * 60;
const CODE_MINUTES = 30;
const DENY = "打刻端末の登録・変更は、その店舗の店長・本部スタッフ・管理者が行います。";

export interface PunchDevice {
  id: string;
  name: string;
  storeId: StoreId;
  hash: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt?: string;
  userAgent?: string;
  revokedAt?: string;
  revokedBy?: string;
}

/** 登録番号 (まだ使っていないもの)。設定の画面に期限まで出すため番号のまま持つ (30 分・1 回だけ) */
export interface PunchCode {
  code: string;
  name: string;
  storeId: StoreId;
  createdBy: string;
  expiresAt: string;
}

interface DevicesValue {
  devices: PunchDevice[];
  codes: PunchCode[];
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const str = (v: unknown) => (typeof v === "string" ? v : "");

function read(db: Pick<Database, "settings">): DevicesValue {
  const v = (db.settings ?? []).find((s) => s.id === PUNCH_DEVICES_ID)?.value as Partial<DevicesValue> | undefined;
  const devices = (Array.isArray(v?.devices) ? v!.devices : []).filter((d): d is PunchDevice => Boolean(d && str(d.id) && str(d.hash) && str(d.name)));
  const codes = (Array.isArray(v?.codes) ? v!.codes : []).filter((c): c is PunchCode => Boolean(c && /^\d{8}$/.test(str(c.code)) && str(c.expiresAt)));
  return { devices, codes };
}

function write(db: Database, actorId: string, f: (v: DevicesValue) => DevicesValue): void {
  let row: AppSetting | undefined = db.settings.find((s) => s.id === PUNCH_DEVICES_ID);
  if (!row) {
    row = { id: PUNCH_DEVICES_ID, value: {}, updatedBy: actorId, updatedAt: nowIso() };
    db.settings.push(row);
  }
  row.value = f(read(db)) as unknown as Record<string, unknown>;
  row.updatedBy = actorId;
  row.updatedAt = nowIso();
}

/** 登録した端末 (使っているもの → 外したもの) */
export function punchDevices(db: Pick<Database, "settings">): PunchDevice[] {
  return read(db).devices.sort((a, b) => Number(Boolean(a.revokedAt)) - Number(Boolean(b.revokedAt)) || a.createdAt.localeCompare(b.createdAt));
}

export const activePunchDevices = (db: Pick<Database, "settings">) => punchDevices(db).filter((d) => !d.revokedAt);

/** まだ使っていない登録番号 (期限の前だけ。設定の画面に出す) */
export const activePunchCodes = (db: Pick<Database, "settings">, now = new Date()): PunchCode[] => read(db).codes.filter((c) => c.expiresAt > now.toISOString());

/** この人が登録・変更できる店舗 (設定の画面の「置いてある店舗」) */
export const punchDeviceStores = <S extends { id: StoreId }>(stores: S[], actor: User): S[] => stores.filter((s) => canManagePunchDevices(actor, s.id));

/** 登録番号を出す (8 桁・30 分・1 回だけ) */
export function issuePunchCode(db: Database, actor: User, input: { name: string; storeId: StoreId }, now = new Date()): { code: string; expiresAt: string } {
  const name = input.name.trim().slice(0, 40);
  if (!name) throw new LeaveError("端末の名前を入力してください (例: 合志店 事務所のタブレット)。");
  if (!db.stores.some((s) => s.id === input.storeId)) throw new LeaveError("店舗を選んでください。");
  if (!canManagePunchDevices(actor, input.storeId)) throw new LeaveError(DENY);
  const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
  const expiresAt = new Date(now.getTime() + CODE_MINUTES * 60_000).toISOString();
  write(db, actor.id, (v) => ({ ...v, codes: [...v.codes.filter((c) => c.expiresAt > now.toISOString()), { code, name, storeId: input.storeId, createdBy: actor.id, expiresAt }].slice(-20) }));
  addAudit(db, { userId: actor.id, action: "create", entity: "settings", entityId: PUNCH_DEVICES_ID, entityLabel: `打刻端末 ${name}`, summary: `打刻端末の登録番号を発行 (${name}・${CODE_MINUTES} 分)` });
  return { code, expiresAt };
}

function addDevice(db: Database, actorId: string, input: { name: string; storeId: StoreId; userAgent?: string }, now: Date): { device: PunchDevice; token: string } {
  const token = randomBytes(32).toString("base64url");
  const device: PunchDevice = { id: newId("pd"), name: input.name, storeId: input.storeId, hash: sha(`token:${token}`), createdBy: actorId, createdAt: now.toISOString(), userAgent: input.userAgent?.slice(0, 160) };
  write(db, actorId, (v) => ({ ...v, devices: [...v.devices, device] }));
  addAudit(db, { userId: actorId, action: "create", entity: "settings", entityId: PUNCH_DEVICES_ID, entityLabel: `打刻端末 ${device.name}`, summary: `打刻端末を登録 (${device.name})`, storeId: device.storeId });
  return { device, token: `${device.id}.${token}` };
}

/** 登録番号で端末を登録する (番号は 1 回だけ) */
export function registerByCode(db: Database, code: string, userAgent: string | undefined, now = new Date()): { device: PunchDevice; token: string } {
  const digits = code.normalize("NFKC").replace(/\D/g, "");
  const v = read(db);
  const hit = v.codes.find((c) => c.code === digits && c.expiresAt > now.toISOString());
  if (digits.length !== 8 || !hit) throw new LeaveError("登録番号が違うか、期限 (30 分) を過ぎています。店長・本部・管理者に新しい登録番号を出してもらってください。");
  write(db, hit.createdBy, (x) => ({ ...x, codes: x.codes.filter((c) => c.code !== hit.code) }));
  return addDevice(db, hit.createdBy, { name: hit.name, storeId: hit.storeId, userAgent }, now);
}

/** ログインしている店長 (自店舗)・本部・管理者が、今の端末を登録する */
export function registerThisDevice(db: Database, actor: User, input: { name: string; storeId: StoreId; userAgent?: string }, now = new Date()): { device: PunchDevice; token: string } {
  const name = input.name.trim().slice(0, 40);
  if (!name) throw new LeaveError("端末の名前を入力してください。");
  if (!db.stores.some((s) => s.id === input.storeId)) throw new LeaveError("店舗を選んでください。");
  if (!canManagePunchDevices(actor, input.storeId)) throw new LeaveError(DENY);
  return addDevice(db, actor.id, { name, storeId: input.storeId, userAgent: input.userAgent }, now);
}

export function renamePunchDevice(db: Database, actor: User, id: string, input: { name: string; storeId: StoreId }): PunchDevice {
  const d = read(db).devices.find((x) => x.id === id);
  if (!d) throw new LeaveError("打刻端末が見つかりません。");
  const name = input.name.trim().slice(0, 40);
  if (!name) throw new LeaveError("端末の名前を入力してください。");
  if (!db.stores.some((s) => s.id === input.storeId)) throw new LeaveError("店舗を選んでください。");
  if (!canManagePunchDevices(actor, d.storeId) || !canManagePunchDevices(actor, input.storeId)) throw new LeaveError(DENY);
  write(db, actor.id, (v) => ({ ...v, devices: v.devices.map((x) => (x.id === id ? { ...x, name, storeId: input.storeId } : x)) }));
  addAudit(db, { userId: actor.id, action: "update", entity: "settings", entityId: PUNCH_DEVICES_ID, entityLabel: `打刻端末 ${name}`, summary: `打刻端末の名前・店舗を変更 (${d.name} → ${name})`, storeId: input.storeId });
  return { ...d, name, storeId: input.storeId };
}

/** 登録を外す (すぐに打刻できなくなる。記録は残す) */
export function revokePunchDevice(db: Database, actor: User, id: string, now = new Date()): PunchDevice {
  const d = read(db).devices.find((x) => x.id === id);
  if (!d || d.revokedAt) throw new LeaveError("打刻端末が見つからないか、すでに登録を外しています。");
  if (!canManagePunchDevices(actor, d.storeId)) throw new LeaveError(DENY);
  write(db, actor.id, (v) => ({ ...v, devices: v.devices.map((x) => (x.id === id ? { ...x, revokedAt: now.toISOString(), revokedBy: actor.id } : x)) }));
  addAudit(db, { userId: actor.id, action: "delete", entity: "settings", entityId: PUNCH_DEVICES_ID, entityLabel: `打刻端末 ${d.name}`, summary: `打刻端末の登録を外しました (${d.name})`, storeId: d.storeId });
  return d;
}

/** Cookie の値から、登録されている打刻端末 (外した端末・偽の値は undefined) */
export function deviceOfToken(db: Pick<Database, "settings">, cookie: string | undefined): PunchDevice | undefined {
  const m = /^([\w-]{4,60})\.([\w-]{20,80})$/.exec(cookie ?? "");
  if (!m) return undefined;
  const d = read(db).devices.find((x) => x.id === m[1] && !x.revokedAt);
  if (!d) return undefined;
  const a = Buffer.from(sha(`token:${m[2]}`));
  const b = Buffer.from(d.hash);
  return a.length === b.length && timingSafeEqual(a, b) ? d : undefined;
}

/** 使った日時 (1 時間に 1 回だけ書く) */
export function touchPunchDevice(db: Database, id: string, now = new Date()): void {
  const d = read(db).devices.find((x) => x.id === id);
  if (!d || (d.lastUsedAt && now.getTime() - Date.parse(d.lastUsedAt) < 60 * 60_000)) return;
  write(db, d.createdBy, (v) => ({ ...v, devices: v.devices.map((x) => (x.id === id ? { ...x, lastUsedAt: now.toISOString() } : x)) }));
}
