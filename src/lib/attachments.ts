import "server-only";
import type { Attachment, AttachmentCategory, AttachmentParent, Database, StoreId, User } from "@/lib/db/types";
import { ATTACHMENT_CATEGORY } from "@/lib/attachment-category";
import { canAccessStore, canDeleteAttachment, canEditCaseStore, canManageFinance, canViewExpense } from "@/lib/auth/permissions";
import { customerAccess, inquiryAccess, orderAccess, quoteAccess } from "@/lib/case-access";
import { newId, nowIso } from "@/lib/db/store";
import { putObject, removeObjects } from "@/lib/storage";
import { fmtDateTime } from "@/lib/format";
import { ROTATABLE_TYPES, originalKeys, rotationCount } from "@/lib/attachment-rotate";
import { usesFolders } from "@/lib/attachment-folders";

/**
 * 添付ファイル (資料・写真)
 * ------------------------------------------------------------
 * - 登録先: 顧客・問い合わせ・見積・受注 (案件)・経費・仕入請求書、書類取込の元画像
 * - 閲覧・登録の権限は登録先の記録に従う (他店舗の店舗スタッフは表示できない。URL を直接開いた場合も同じ)
 * - 写真はブラウザで縮小してから送る (Vercel の 1 回の送信は 4.5 MB まで)。PDF などは 4 MB まで
 */

export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const MAX_THUMB_BYTES = 512 * 1024;

const TYPES: Record<string, { type: string; photo: boolean }> = {
  jpg: { type: "image/jpeg", photo: true },
  jpeg: { type: "image/jpeg", photo: true },
  png: { type: "image/png", photo: true },
  webp: { type: "image/webp", photo: true },
  gif: { type: "image/gif", photo: true },
  // HEIC はブラウザによって表示できないため、ファイルとして扱う (iPhone は通常 JPEG に変換して送る)
  heic: { type: "image/heic", photo: false },
  heif: { type: "image/heif", photo: false },
  pdf: { type: "application/pdf", photo: false },
  xlsx: { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", photo: false },
  xls: { type: "application/vnd.ms-excel", photo: false },
  docx: { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", photo: false },
  doc: { type: "application/msword", photo: false },
  pptx: { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", photo: false },
  ppt: { type: "application/vnd.ms-powerpoint", photo: false },
  csv: { type: "text/csv", photo: false },
  txt: { type: "text/plain", photo: false },
};

/** 受け付けるファイル (input の accept) */
export const ATTACHMENT_ACCEPT = "image/*," + Object.keys(TYPES).filter((e) => !TYPES[e].photo).map((e) => `.${e}`).join(",");

/** ファイル名と申告された種類から、保存できる種類かを判定する (拡張子を優先。スマートフォンは種類が空のことがある) */
export function detectType(fileName: string, given: string): { ext: string; contentType: string; photo: boolean } | null {
  const ext = (fileName.split(".").pop() ?? "").toLowerCase();
  const byExt = TYPES[ext];
  if (byExt) return { ext, contentType: byExt.type, photo: byExt.photo };
  const byType = Object.entries(TYPES).find(([, v]) => v.type === given);
  return byType ? { ext: byType[0], contentType: byType[1].type, photo: byType[1].photo } : null;
}

export interface ParentInfo {
  type: AttachmentParent;
  id: string;
  storeId: StoreId;
  customerId?: string;
  /** 一覧・変更履歴に出す名前 (例: 受注 R-2026-0012) */
  label: string;
  href: string;
  /** 変更履歴の entity */
  entity: string;
}

export const PARENT_LABEL: Record<AttachmentParent, string> = {
  customer: "顧客",
  inquiry: "問い合わせ",
  quote: "見積",
  order: "受注・施工",
  expense: "経費",
  purchase: "仕入請求書",
  document: "取込書類",
};

export function resolveParent(db: Database, type: string, id: string): ParentInfo | null {
  switch (type) {
    case "customer": {
      const c = db.customers.find((x) => x.id === id);
      return c ? { type, id, storeId: c.storeId, customerId: c.id, label: `顧客 ${c.code} ${c.name}`, href: `/customers/${c.id}`, entity: "customer" } : null;
    }
    case "inquiry": {
      const x = db.inquiries.find((i) => i.id === id);
      return x ? { type, id, storeId: x.storeId, customerId: x.customerId, label: `問い合わせ ${x.number}`, href: `/inquiries/${x.id}`, entity: "inquiry" } : null;
    }
    case "quote": {
      const q = db.quotes.find((i) => i.id === id);
      return q ? { type, id, storeId: q.storeId, customerId: q.customerId, label: `見積 ${q.number}`, href: `/quotes/${q.id}`, entity: "quote" } : null;
    }
    case "order": {
      const o = db.orders.find((i) => i.id === id);
      return o ? { type, id, storeId: o.storeId, customerId: o.customerId, label: `受注 ${o.number}`, href: `/orders/${o.id}`, entity: "order" } : null;
    }
    case "expense": {
      const e = db.expenses.find((i) => i.id === id);
      return e ? { type, id, storeId: e.storeId, label: `経費 ${e.number}`, href: `/expenses/${e.id}`, entity: "expense" } : null;
    }
    case "purchase": {
      const p = db.purchases.find((i) => i.id === id);
      return p ? { type, id, storeId: p.storeId, label: `仕入請求書 ${p.number}`, href: `/purchases/${p.id}`, entity: "purchase" } : null;
    }
    case "document": {
      const d = db.documents.find((i) => i.id === id);
      return d ? { type, id, storeId: d.storeId, label: `取込書類 ${d.fileName}`, href: `/capture?doc=${d.id}`, entity: "document" } : null;
    }
    default:
      return null;
  }
}

/** 登録先を閲覧できるか (= その添付ファイルを表示できるか) */
export function canViewParent(user: User, db: Database, p: ParentInfo): boolean {
  if (p.type === "expense") {
    const e = db.expenses.find((x) => x.id === p.id);
    return Boolean(e && canViewExpense(user, e));
  }
  if (p.type === "purchase") return canManageFinance(user);
  if (canAccessStore(user, p.storeId)) return true;
  // ほかの店舗の記録 (閲覧の範囲の設定・進行中の案件・閲覧の申請の承認) の写真・資料は、その記録を見られる人が閲覧できる (src/lib/case-access.ts)
  return viewableParent(user, db, p);
}

function viewableParent(user: User, db: Database, p: ParentInfo): boolean {
  switch (p.type) {
    case "customer": {
      const c = db.customers.find((x) => x.id === p.id);
      return Boolean(c && customerAccess(db, user, c) !== "none");
    }
    case "inquiry": {
      const i = db.inquiries.find((x) => x.id === p.id);
      return Boolean(i && inquiryAccess(db, user, i) !== "none");
    }
    case "quote": {
      const q = db.quotes.find((x) => x.id === p.id);
      return Boolean(q && quoteAccess(db, user, q) !== "none");
    }
    case "order": {
      const o = db.orders.find((x) => x.id === p.id);
      return Boolean(o && orderAccess(db, user, o) !== "none");
    }
    default:
      return false;
  }
}

/**
 * 登録先に添付ファイルを追加できるか (書類取込の元画像は取込のときだけ)。
 * 顧客・問い合わせ・見積・受注は変更できる店舗 (canEditCaseStore: 店長は全店舗)。それ以外の人には、ほかの店舗の案件は閲覧だけ
 */
export function canAddToParent(user: User, db: Database, p: ParentInfo): boolean {
  if (p.type === "document") return false;
  if (p.type === "expense" || p.type === "purchase") return canViewParent(user, db, p);
  return canEditCaseStore(user, p.storeId);
}

/**
 * 添付ファイルを削除できるか: 登録した本人・管理者・その店舗の店長 (permissions.ts の canDeleteAttachment)。
 * 店長はほかの店舗でも、変更できる記録 (顧客・問い合わせ・見積・受注 = canEditCaseStore) の写真・資料を削除できる
 */
export function canRemoveAttachment(user: User, db: Database, a: Attachment, p = resolveParent(db, a.parentType, a.parentId)): boolean {
  if (!canViewAttachment(user, db, a)) return false;
  if (canDeleteAttachment(user, { uploadedBy: a.uploadedBy, storeId: p?.storeId ?? a.storeId })) return true;
  return user.role === "store_manager" && Boolean(p && p.type !== "expense" && p.type !== "purchase" && canAddToParent(user, db, p));
}

/** 添付ファイルのファイル名・メモを変更できるか: 削除できる人と、登録先に写真・資料を足せる人 (お客様のご要望 2026-11-30) */
export function canEditAttachmentInfo(user: User, db: Database, a: Attachment, p = resolveParent(db, a.parentType, a.parentId)): boolean {
  if (!canViewAttachment(user, db, a)) return false;
  return canRemoveAttachment(user, db, a, p) || Boolean(p && canAddToParent(user, db, p));
}

/**
 * 写真の向きを回して保存できるか (お客様のご要望 2026-12-11「■9」): JPEG・PNG・WebP の写真で、ファイル名を変更できる人。
 * 書類取込 (取込書類) の写真は、その書類を見られる人 (確認の画面で読み取りを直す人) も。
 * 経費・仕入請求書の写真 (領収書・請求書 = 証憑) は受け取ったままにするため回さない
 */
export function canRotateAttachment(user: User, db: Database, a: Attachment, p = resolveParent(db, a.parentType, a.parentId)): boolean {
  if (a.kind !== "photo" || !ROTATABLE_TYPES.has(a.contentType)) return false;
  if (a.parentType === "expense" || a.parentType === "purchase") return false;
  if (canEditAttachmentInfo(user, db, a, p)) return true;
  return a.parentType === "document" && canViewAttachment(user, db, a);
}

/** 添付ファイルを表示できるか。登録先が消えている場合は店舗で判定する */
export function canViewAttachment(user: User, db: Database, a: Attachment): boolean {
  const p = resolveParent(db, a.parentType, a.parentId);
  return p ? canViewParent(user, db, p) : canAccessStore(user, a.storeId);
}

export function attachmentsOf(db: Database, type: AttachmentParent, id: string): Attachment[] {
  return db.attachments.filter((a) => a.parentType === type && a.parentId === id).sort((a, b) => (b.takenAt ?? b.uploadedAt).localeCompare(a.takenAt ?? a.uploadedAt));
}

/** 画面に渡す形 (クライアントコンポーネント用) */
export interface AttachmentView {
  id: string;
  kind: "photo" | "file";
  fileName: string;
  contentType: string;
  size: number;
  caption?: string;
  /** 撮影日時・登録日時 (日本時間の表示用) */
  takenLabel?: string;
  uploadedLabel: string;
  uploaderName: string;
  parentLabel: string;
  parentHref: string;
  canDelete: boolean;
  /** ファイル名・メモを変更できる */
  canEdit: boolean;
  /** 資料の種類 (現場図面・採寸図など) */
  category?: AttachmentCategory;
  categoryLabel?: string;
  /** 書き込みをした写真 (元の写真がある) */
  derived?: boolean;
  parentType: AttachmentParent;
  parentId: string;
  /** 書き込みをして新しい写真として保存できる (登録先に写真を足せる人。写真だけ) */
  canAnnotate: boolean;
  /** 向きを回して保存できる (JPEG・PNG・WebP の写真で、名前を変更できる人。お客様のご要望 2026-12-11「■9」) */
  canRotate: boolean;
  /** 画像の版 (向きを回して保存するたびに変わる。URL の ?v= に付けて、前の向きの画像をブラウザに残さない) */
  rev: number;
  /** フォルダの名前 (空 = 未分類。お客様のご要望 2026-12-13「■6」) */
  folder?: string;
  /** フォルダへ移せる (顧客・問い合わせ・見積・受注の写真・資料で、名前を変更できる人) */
  canMove: boolean;
}

export function toView(db: Database, user: User, a: Attachment): AttachmentView {
  const p = resolveParent(db, a.parentType, a.parentId);
  return {
    id: a.id,
    kind: a.kind,
    fileName: a.fileName,
    contentType: a.contentType,
    size: a.size,
    caption: a.caption,
    takenLabel: a.takenAt ? fmtDateTime(a.takenAt) : undefined,
    uploadedLabel: fmtDateTime(a.uploadedAt),
    uploaderName: db.users.find((u) => u.id === a.uploadedBy)?.name ?? "-",
    parentLabel: p?.label ?? PARENT_LABEL[a.parentType],
    parentHref: p?.href ?? "#",
    // 店舗は登録先の現在の店舗で判定する (問い合わせ・案件を他店舗へ回した場合も正しく判定するため)
    canDelete: canRemoveAttachment(user, db, a, p),
    canEdit: canEditAttachmentInfo(user, db, a, p),
    ...(a.category ? { category: a.category, categoryLabel: ATTACHMENT_CATEGORY[a.category]?.short } : {}),
    ...(a.derivedFrom ? { derived: true } : {}),
    parentType: a.parentType,
    parentId: a.parentId,
    canAnnotate: a.kind === "photo" && Boolean(p && canAddToParent(user, db, p)),
    canRotate: canRotateAttachment(user, db, a, p),
    rev: rotationCount(a.storageKey),
    ...(a.folder ? { folder: a.folder } : {}),
    canMove: usesFolders(a.parentType) && canEditAttachmentInfo(user, db, a, p),
  };
}

export interface IncomingFile {
  name: string;
  type: string;
  bytes: Buffer;
}

/**
 * ファイルをストレージに保存し、台帳に入れる行を返す (台帳への追加は呼び出し側の mutate で行う)。
 * 台帳の保存に失敗したときは discardStored() でファイルを消す
 */
export async function storeFile(opts: {
  user: User;
  parent: ParentInfo;
  file: IncomingFile;
  thumb?: IncomingFile;
  width?: number;
  height?: number;
  takenAt?: string;
  caption?: string;
  /** 資料の種類 (現場図面・採寸図など。src/lib/attachment-category.ts) */
  category?: AttachmentCategory;
  /** 書き込みをした写真の元の写真 */
  derivedFrom?: string;
  /** フォルダの名前 (整えた名前。src/lib/attachment-folder-name.ts) */
  folder?: string;
}): Promise<Attachment> {
  const { parent, file } = opts;
  const t = detectType(file.name, file.type);
  if (!t) throw new UserError(`「${file.name}」は登録できない種類のファイルです (写真・PDF・Excel・Word・PowerPoint・CSV・テキスト)。`);
  if (file.bytes.length === 0) throw new UserError(`「${file.name}」が空のファイルです。`);
  if (file.bytes.length > MAX_ATTACHMENT_BYTES) throw new UserError(`「${file.name}」は ${(file.bytes.length / 1048576).toFixed(1)} MB です。1 ファイル 4 MB までにしてください (写真は自動で縮小されます)。`);
  const id = newId("att");
  const month = nowIso().slice(0, 7);
  const key = `${parent.type}/${month}/${id}.${t.ext}`;
  const useThumb = t.photo && opts.thumb && opts.thumb.bytes.length > 0 && opts.thumb.bytes.length <= MAX_THUMB_BYTES;
  const thumbKey = useThumb ? `${parent.type}/${month}/${id}_thumb.jpg` : undefined;
  await putObject(key, file.bytes);
  if (thumbKey) {
    try {
      await putObject(thumbKey, opts.thumb!.bytes);
    } catch (err) {
      await removeObjects([key]).catch(() => undefined);
      throw err;
    }
  }
  const takenAt = opts.takenAt && !Number.isNaN(Date.parse(opts.takenAt)) ? new Date(opts.takenAt).toISOString() : undefined;
  return {
    id,
    parentType: parent.type,
    parentId: parent.id,
    customerId: parent.customerId,
    storeId: parent.storeId,
    kind: t.photo ? "photo" : "file",
    fileName: file.name.slice(0, 200),
    contentType: t.contentType,
    size: file.bytes.length,
    storageKey: key,
    thumbKey,
    width: opts.width && opts.width > 0 ? Math.round(opts.width) : undefined,
    height: opts.height && opts.height > 0 ? Math.round(opts.height) : undefined,
    caption: opts.caption?.trim().slice(0, 200) || undefined,
    ...(opts.category ? { category: opts.category } : {}),
    ...(opts.derivedFrom ? { derivedFrom: opts.derivedFrom } : {}),
    ...(opts.folder ? { folder: opts.folder } : {}),
    takenAt,
    uploadedBy: opts.user.id,
    uploadedAt: nowIso(),
  };
}

export async function discardStored(a: Pick<Attachment, "storageKey" | "thumbKey"> & { id?: string }): Promise<void> {
  // 向きを回した写真は、登録したときのファイルも残してあるので一緒に消す (src/lib/attachment-rotate.ts の originalKeys)
  const originals = a.id ? originalKeys({ id: a.id, storageKey: a.storageKey }) : [];
  await removeObjects([a.storageKey, a.thumbKey ?? "", ...originals]).catch((err) => console.warn("[attachments] cleanup failed:", (err as Error).message));
}

/** 書類取込の元画像を、登録した見積・経費・仕入請求書の添付に付け替える (mutate の中で呼ぶ) */
export function relinkDocumentAttachments(db: Database, documentId: string, to: { type: AttachmentParent; id: string; customerId?: string; storeId: StoreId }) {
  for (const a of db.attachments) {
    if (a.parentType === "document" && a.parentId === documentId) {
      a.parentType = to.type;
      a.parentId = to.id;
      a.customerId = to.customerId ?? a.customerId;
      a.storeId = to.storeId;
    }
  }
}

/** 利用者に見せるエラー (それ以外のエラーは「保存に失敗しました」として扱う) */
export class UserError extends Error {}
