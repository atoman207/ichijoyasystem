/**
 * 資料・写真のファイル名の変更 (お客様のご要望 2026-11-30「取り込み後にファイル名の変更や削除ができるように」)
 * import なし (画面の部品・サーバー・テストで共通)
 */

/** ファイル名の長さの上限 (拡張子を含む) */
export const ATTACHMENT_NAME_MAX = 120;
/** メモの長さの上限 (登録のときと同じ) */
export const ATTACHMENT_CAPTION_MAX = 200;

/** 同じ種類として扱う拡張子 (jpg と jpeg など) */
const SAME_EXT: Record<string, string> = { jpeg: "jpg", heif: "heic", htm: "html" };
const normExt = (e: string) => SAME_EXT[e] ?? e;

/** ファイル名の拡張子 (小文字。なければ空) */
export function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
  return m ? m[1].toLowerCase() : "";
}

/** 拡張子を除いた名前 (画面の入力欄の初期値) */
export function stemOf(name: string): string {
  const e = extOf(name);
  return e ? name.trim().slice(0, -(e.length + 1)) : name.trim();
}

/**
 * 入力された名前を保存する名前にする。拡張子は元のファイルのまま (書かなければ足す・違う拡張子なら後ろに足す。
 * ファイルの中身の種類は変わらないため、拡張子を変えると開けなくなる)。
 * 使えない文字 (/ \ : * ? " < > | と制御文字) は外し、空白はまとめる。空なら null
 */
export function cleanAttachmentName(input: string, original: string): string | null {
  const ext = extOf(original);
  const typed = input
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "")
    .replace(/ +/g, " ")
    .trim();
  let name = typed.replace(/^\.+/, "").trim();
  if (!name) return null;
  // 拡張子だけ (".jpg") は名前がない
  if (ext && name !== typed && normExt(name.toLowerCase()) === normExt(ext)) return null;
  if (ext) {
    const given = extOf(name);
    if (given && normExt(given) === normExt(ext)) name = name.slice(0, -(given.length + 1)).trim();
    if (!name) return null;
    const room = ATTACHMENT_NAME_MAX - ext.length - 1;
    return `${name.slice(0, room).trim()}.${ext}`;
  }
  return name.slice(0, ATTACHMENT_NAME_MAX).trim();
}

/** メモ (空 = なし) */
export function cleanAttachmentCaption(input: string): string | undefined {
  const s = input.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, ATTACHMENT_CAPTION_MAX);
  return s || undefined;
}

/** ドロップ・選択したファイルが input の accept に合うか ("image/*,.pdf,…"。空 = すべて) */
export function matchesAccept(file: { name: string; type: string }, accept: string): boolean {
  const list = accept
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) return true;
  const type = (file.type || "").toLowerCase();
  const ext = extOf(file.name);
  return list.some((a) => {
    if (a.startsWith(".")) return ext !== "" && normExt(a.slice(1)) === normExt(ext);
    if (a.endsWith("/*")) return type.startsWith(a.slice(0, -1)) || (a === "image/*" && /^(jpe?g|png|webp|gif|heic|heif|bmp)$/.test(ext));
    return type === a;
  });
}
