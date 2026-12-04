import "server-only";
import { randomBytes } from "node:crypto";
import { putObject, readObject, removeObjects } from "@/lib/storage";
import type { CardSlipRead } from "@/lib/ai/card-slip";

/**
 * カードの加盟店控えの写真の一時保存 (撮影 → AI の読み取り → 確認の画面 → 入金として記録)。storage.ts の imports/card-slips/<ID>/。
 * 記録したら写真は証憑 (card_slip) に写し、ここは消す。やめたときも消す
 */

const RE = /^[0-9a-f]{16}$/;
const dir = (id: string) => `imports/card-slips/${id}`;

export interface SlipDraft {
  id: string;
  by: string;
  at: string;
  invoiceId?: string;
  orderId?: string;
  returnTo?: string;
  fileName: string;
  mime: string;
  /** AI の読み取り (AI がない・失敗したときは空で、手で入れる) */
  read?: CardSlipRead;
  /** 読み取れなかった理由 */
  readError?: string;
}

export const isSlipId = (id: string | undefined): id is string => Boolean(id && RE.test(id));

export async function saveSlipDraft(d: Omit<SlipDraft, "id" | "at">, photo: Buffer): Promise<string> {
  const id = randomBytes(8).toString("hex");
  await putObject(`${dir(id)}/photo`, photo);
  await putObject(`${dir(id)}/meta.json`, Buffer.from(JSON.stringify({ ...d, id, at: new Date().toISOString() } satisfies SlipDraft)));
  return id;
}

export async function readSlipDraft(id: string | undefined): Promise<SlipDraft | null> {
  if (!isSlipId(id)) return null;
  const buf = await readObject(`${dir(id)}/meta.json`).catch(() => null);
  if (!buf) return null;
  try {
    const v = JSON.parse(buf.toString("utf8")) as SlipDraft;
    return v && v.id === id ? v : null;
  } catch {
    return null;
  }
}

export async function readSlipPhoto(id: string): Promise<Buffer | null> {
  if (!isSlipId(id)) return null;
  return readObject(`${dir(id)}/photo`).catch(() => null);
}

export async function removeSlipDraft(id: string): Promise<void> {
  if (!isSlipId(id)) return;
  await removeObjects([`${dir(id)}/photo`, `${dir(id)}/meta.json`]).catch(() => undefined);
}
