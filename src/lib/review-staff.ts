/**
 * Google 口コミの返信の文から担当者を決める (お客様のご要望 2026-12-11「■12 ③」: 担当者は返信の文に書いた名前だけで決める。
 * 投稿された店舗では決めない。名前がない・社員に当たらない・何人にも当たるときは「担当者未確定」)。
 * 例: 「一畳屋の田中です。」「一畳屋 合志店 田中でございます」「担当の田中がお伺いしました」「(署名) 一畳屋 田中」
 * 名前は社員の 氏名・名字・名前 (名前は 2 文字以上) を、名乗る形の中でだけ探す (返信の中のほかの言葉と取り違えない):
 * - 名乗り (強い): 「一畳屋 (店の名前) の◯◯です。」・「合志店の◯◯です」「担当の◯◯です」・行の始めか句読点のあとの「◯◯です / でございます / と申します」・
 *   署名の行 (「一畳屋 合志店 ◯◯」「◯◯」だけの行)
 * - 触れただけ (弱い): 「担当の◯◯が」「職人の◯◯も」「◯◯がお伺い」「一畳屋の◯◯と△△が」
 * 名乗った社員が 1 人ならその社員 (ほかの社員に触れていても)。名乗った社員がいなければ、触れた社員が 1 人のときだけ。
 * 「一畳屋」のすぐ後ろが名前・店の名前でない文 (「一畳屋をご利用いただいた田中さま」「一畳屋の畳は森の香り」) からは決めない。
 * 旧字体 (髙・﨑・邊 など) は新字体にそろえて比べる。読み (カナ) が登録されていれば、ひらがな・カタカナで書いた名乗りも当てる。
 * このファイルは import をしない (画面・サーバー・テストで共通)
 */

export interface ReviewStaffUser {
  id: string;
  name: string;
  /** 読み (カナ。「オオタニ ケンイチ」) */
  kana?: string;
}

export type ReviewStaffStatus = "found" | "none" | "ambiguous" | "unknown";

export interface ReviewStaffResult {
  status: ReviewStaffStatus;
  /** found のときの社員 */
  userId?: string;
  /** 返信の文で名乗った名前 (社員に当たらないときも) */
  name?: string;
  /** ambiguous のときの候補 */
  candidates?: string[];
}

export const REVIEW_STAFF_LABEL: Record<ReviewStaffStatus, string> = {
  found: "返信の名前から決定",
  none: "返信に名前なし",
  ambiguous: "返信の名前が何人にも当たる",
  unknown: "返信の名前が社員に当たらない",
};

/** 旧字体・異体字 → 新字体 (名前の書き方のゆれ) */
const OLD_FORMS: Record<string, string> = { 髙: "高", 﨑: "崎", 嵜: "崎", 邊: "辺", 邉: "辺", 澤: "沢", 齋: "斉", 齊: "斉", 斎: "斉", 濵: "浜", 濱: "浜", 德: "徳", 廣: "広", 嶋: "島", 嶌: "島", 冨: "富", 國: "国", 櫻: "桜", 籠: "篭", 槇: "槙", 瀨: "瀬", 惠: "恵", 眞: "真", 曻: "昇" };
const OLD_RE = new RegExp(`[${Object.keys(OLD_FORMS).join("")}]`, "g");
const fold = (s: string) => s.normalize("NFKC").replace(/[\s　]+/g, "").replace(OLD_RE, (c) => OLD_FORMS[c] ?? c);
/** ひらがな → カタカナ (読みで比べる) */
const kata = (s: string) => s.replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
/** カタカナ → ひらがな */
const hira = (s: string) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SHOP = "(?:一畳屋|いちじょうや|イチジョウヤ)";
/** 一畳屋 の後ろの店の名前 (「合志店」「本部」) */
const BRANCH = "(?:[一-龥ァ-ヶー]{1,6}?店|本部|本社|ショールーム)?";
const LINK = "(?:の|より|から|:|：)?";
/** 名乗りの終わり (強い) */
const SELF = "(?:です|でございます|と申します|でした|でございました)";
/** 名前のあとの言葉 (弱い。だれかに触れた) */
const MENTION = "(?:が担当|がお伺い|がお邪魔|が施工|が対応|がご対応|が作業|が承り|より|と|・|、|,|も|が)";
const ROLE = "(?:担当|担当者|スタッフ|店長|代表|職人|係|施工担当|営業担当)(?:の|:|：)?";
/** 名前の前・後ろの区切り (漢字・カタカナが続くと別の言葉の一部。ひらがなは区切りとみなす) */
const HEAD = "(?:^|[^一-龥ァ-ヶー])";
const TAIL = "(?![一-龥ァ-ヶー])";
/** 名乗りの前の区切り (行の始め・句読点・空白。「まるで森です」のような文の途中は名乗りとみなさない) */
const SEP = "(?:^|[。．.！!？?、,，」』)）])";
/** 店の名前だけの名乗り (「合志店の田中です」) */
const STORE = "[一-龥ァ-ヶー]{1,6}店(?:の|:|：)?";

type Strength = "strong" | "weak";

interface Variant {
  /** 比べる文字 (旧字体をそろえた) */
  text: string;
  /** 社員の登録の書き方 (画面に出す名前) */
  label: string;
  kind: "full" | "family" | "given";
  /** 読み (カタカナ) で比べる */
  kana?: boolean;
}

function variantsOf(u: ReviewStaffUser): Variant[] {
  const raw = u.name.normalize("NFKC").trim();
  const parts = raw.split(/[\s　]+/).filter(Boolean);
  const out: Variant[] = [{ text: fold(raw), label: parts.join(""), kind: "full" }];
  if (parts.length >= 2) {
    out.push({ text: fold(parts[0]), label: parts[0], kind: "family" });
    const given = parts[parts.length - 1];
    if (fold(given).length >= 2) out.push({ text: fold(given), label: given, kind: "given" });
  }
  const kana = kata(String(u.kana ?? "").normalize("NFKC").trim());
  const kparts = kana.split(/[\s　]+/).filter(Boolean);
  if (kparts.length >= 2) {
    // 読みは カタカナ・ひらがな の両方の書き方で探す
    for (const f of [(x: string) => x, hira]) {
      out.push({ text: f(fold(kana)), label: parts.join(""), kind: "full", kana: true });
      if (fold(kparts[0]).length >= 2) out.push({ text: f(fold(kparts[0])), label: parts[0] ?? kparts[0], kind: "family", kana: true });
    }
  }
  return out.filter((v) => v.text.length >= 1);
}

/**
 * 名前が名乗る形で書かれているか。強い (名乗り) / 弱い (触れただけ) / なし。
 * whole = 空白を外した文 (「田中 健一」も氏名で当たる)、spaced = 空白を区切り (、) にした文 (「ありがとうございました 田中です」)
 */
function namedIn(rawLines: string[], whole: string, spaced: string, v: Variant): Strength | undefined {
  const n = esc(v.text);
  // 読みの名前は名乗りの形だけ (ひらがな・カタカナの言葉はほかの言葉と取り違えやすい)
  if (new RegExp(`${SHOP}${BRANCH}${LINK}${n}(?:${SELF}|[。．.！!]|$)`, "m").test(whole)) return "strong";
  if (new RegExp(`(?:${ROLE}|${STORE})${n}${SELF}`, "m").test(whole)) return "strong";
  if (new RegExp(`${SEP}${n}${SELF}`, "m").test(whole) || new RegExp(`${SEP}${n}${SELF}`, "m").test(spaced)) return "strong";
  // 署名の行: 短い行の最後の語が名前 (「一畳屋 合志店 田中」「田中」だけの行)
  const sig = rawLines.some((l) => {
    const words = l.split(/[\s　]+/).filter(Boolean);
    const last = (words[words.length - 1] ?? "").replace(/[。.、,!！]+$/, "");
    return l.length <= 30 && words.length > 0 && fold(last) === v.text && (words.length === 1 || /一畳屋|いちじょうや|イチジョウヤ|店|担当/.test(l));
  });
  if (sig) return "strong";
  if (v.kana) return undefined;
  if (new RegExp(`${SHOP}${BRANCH}${LINK}${n}${MENTION}`).test(whole)) return "weak";
  if (new RegExp(`${ROLE}${n}${TAIL}`).test(whole)) return "weak";
  if (new RegExp(`${HEAD}${n}(?:が担当|がお伺い|がお邪魔|が施工|が対応|がご対応|が作業|が承り|より)`, "m").test(whole)) return "weak";
  return undefined;
}

/** 一畳屋の〜です の「〜」(社員に当たらない名前も拾う) */
function namedText(whole: string): string | undefined {
  const m = new RegExp(`${SHOP}${BRANCH}(?:の|より|:|：)([一-龥ぁ-んァ-ヶー]{1,6}?)${SELF}`).exec(whole) ?? new RegExp(`${ROLE}([一-龥ぁ-んァ-ヶー]{1,6}?)${SELF}`).exec(whole);
  const name = m?.[1];
  if (!name || /^(スタッフ|一同|社員|店長|代表|担当|職人|皆|全員|当店|弊社|私|わたし|私ども|私共|スタッフ一同)$/.test(name)) return undefined;
  return name;
}

/**
 * 返信の文 → 担当者。users = 名前で探す社員 (有効な社員。呼ぶ側で決める)。
 * 氏名で当たればその人、名字・名前だけで何人にも当たるときは ambiguous、違う社員が 2 人以上名乗っていれば ambiguous
 */
export function staffFromReply(reply: string | undefined | null, users: ReviewStaffUser[]): ReviewStaffResult {
  const text = String(reply ?? "").normalize("NFKC");
  if (!text.trim()) return { status: "none" };
  const raw = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const whole = raw.map(fold).join("\n");
  const spaced = raw.map((l) => fold(l.replace(/[\s　]+/g, "、"))).join("\n");
  const hits = new Map<string, { user: ReviewStaffUser; kinds: Set<string>; text: string; strong: boolean }>();
  for (const u of users) {
    for (const v of variantsOf(u)) {
      const s = namedIn(raw, whole, spaced, v);
      if (!s) continue;
      const cur = hits.get(u.id) ?? { user: u, kinds: new Set<string>(), text: v.label, strong: false };
      cur.kinds.add(v.kind);
      if (s === "strong") cur.strong = true;
      if (v.kind === "full") cur.text = v.label;
      hits.set(u.id, cur);
    }
  }
  if (!hits.size) {
    const name = namedText(whole);
    return name ? { status: "unknown", name } : { status: "none" };
  }
  // 名乗った社員がいれば、その社員の中から (ほかの社員に触れただけの文では決め直さない)
  const all = [...hits.values()];
  const strong = all.filter((h) => h.strong);
  const base = strong.length ? strong : all;
  // 氏名で名乗った社員がいれば、その社員だけ (同じ名字のほかの社員を候補にしない)
  const full = base.filter((h) => h.kinds.has("full"));
  const pool = full.length ? full : base;
  if (pool.length === 1) return { status: "found", userId: pool[0].user.id, name: pool[0].text };
  return { status: "ambiguous", name: pool[0].text, candidates: pool.map((h) => h.user.id) };
}
