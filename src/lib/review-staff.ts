/**
 * Google 口コミの返信の文から担当者を決める (お客様のご要望 2026-12-11「■12 ③」: 担当者は返信の文に書いた名前だけで決める。
 * 投稿された店舗では決めない。名前がない・社員に当たらない・何人にも当たるときは「担当者未確定」)。
 * 例: 「一畳屋の大谷です。」「一畳屋 合志店 大谷でございます」「担当の大谷がお伺いしました」「(署名) 一畳屋 大谷」
 * 名前は社員の 氏名・名字・名前 (2 文字以上) を、名乗る形 (一畳屋の〜 / 〜です / 担当の〜 / 署名の行) の中でだけ探す (返信の中のほかの言葉と取り違えない)。
 * このファイルは import をしない (画面・サーバー・テストで共通)
 */

export interface ReviewStaffUser {
  id: string;
  name: string;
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

const fold = (s: string) => s.normalize("NFKC").replace(/[\s　]+/g, "");
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 名乗る形の前・後ろ */
const BEFORE = "(?:一畳屋|いちじょうや|イチジョウヤ)[^。！!？?\\n]{0,14}?(?:の|より|から|:|：)?";
const ROLE = "(?:担当|担当者|スタッフ|店長|代表|職人|係|施工担当|営業担当)(?:の|:|：)?";
const AFTER = "(?:です|でございます|でした|と申します|より|が担当|がお伺い|がお邪魔|が施工|が対応|がご対応|が作業|が承り|でございました)";

function variantsOf(u: ReviewStaffUser): { text: string; kind: "full" | "family" | "given" }[] {
  const raw = u.name.normalize("NFKC").trim();
  const parts = raw.split(/[\s　]+/).filter(Boolean);
  const out: { text: string; kind: "full" | "family" | "given" }[] = [{ text: fold(raw), kind: "full" }];
  if (parts.length >= 2) {
    out.push({ text: fold(parts[0]), kind: "family" });
    if (fold(parts[parts.length - 1]).length >= 2) out.push({ text: fold(parts[parts.length - 1]), kind: "given" });
  }
  return out.filter((v) => v.text.length >= 1);
}

/** 名前が名乗る形で書かれているか (whole = 空白を除いた文。raw = 空白を残した行。後読みの正規表現は使わない) */
function namedIn(raw: string[], whole: string, v: string): boolean {
  const n = esc(v);
  // 名前の前・後ろの区切り (漢字・カタカナが続くと別の言葉の一部。ひらがな (の・は) は区切りとみなす)
  const head = "(?:^|[^一-龥ァ-ヶー])";
  const tail = "(?![一-龥ァ-ヶー])";
  if (new RegExp(`${BEFORE}${n}${tail}`).test(whole)) return true;
  if (new RegExp(`${ROLE}${n}${tail}`).test(whole)) return true;
  if (new RegExp(`${head}${n}${AFTER}`, "m").test(whole)) return true;
  // 署名の行: 短い行の最後の語が名前 (「一畳屋 合志店 大谷」「大谷」だけの行)
  return raw.some((l) => {
    const words = l.split(/[\s\u3000]+/).filter(Boolean);
    return l.length <= 30 && words.length > 0 && words[words.length - 1].replace(/[。.、,!！]+$/, "") === v && (words.length === 1 || /一畳屋|店|担当/.test(l));
  });
}

/** 一畳屋の〜です の「〜」(社員に当たらない名前も拾う) */
function namedText(whole: string): string | undefined {
  const m = new RegExp(`(?:一畳屋|いちじょうや|イチジョウヤ)[^。！!？?\\n]{0,14}?(?:の|より|:|：)([一-龥ぁ-んァ-ヶー]{1,6}?)${AFTER}`).exec(whole) ?? new RegExp(`${ROLE}([一-龥ぁ-んァ-ヶー]{1,6}?)${AFTER}`).exec(whole);
  const name = m?.[1];
  if (!name || /^(スタッフ|一同|社員|店長|代表|担当|職人|皆|全員|当店|弊社|私|わたし|私ども|私共)$/.test(name)) return undefined;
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
  const hits = new Map<string, { user: ReviewStaffUser; kinds: Set<string>; text: string }>();
  for (const u of users) {
    for (const v of variantsOf(u)) {
      if (!namedIn(raw, whole, v.text)) continue;
      const cur = hits.get(u.id) ?? { user: u, kinds: new Set<string>(), text: v.text };
      cur.kinds.add(v.kind);
      if (v.kind === "full") cur.text = v.text;
      hits.set(u.id, cur);
    }
  }
  if (!hits.size) {
    const name = namedText(whole);
    return name ? { status: "unknown", name } : { status: "none" };
  }
  // 氏名で名乗った社員がいれば、その社員だけ (同じ名字のほかの社員を候補にしない)
  const full = [...hits.values()].filter((h) => h.kinds.has("full"));
  const pool = full.length ? full : [...hits.values()];
  // 同じ文字 (名字が同じ社員) の候補は、同じ名前を名乗っただけ = 決められない
  if (pool.length === 1) return { status: "found", userId: pool[0].user.id, name: pool[0].text };
  return { status: "ambiguous", name: pool[0].text, candidates: pool.map((h) => h.user.id) };
}
