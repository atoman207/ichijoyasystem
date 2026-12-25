import "server-only";
import type { Database, Order, StoreId, SurveyResponse, User } from "@/lib/db/types";
import { newId, nowIso } from "@/lib/db/store";
import { normPostcardNo, tagComment } from "@/lib/survey";
import { applySurveyScoreRules, surveyScoreOf, surveyScoresReviewed, wouldUseAgainOf } from "@/lib/survey-score";
import { deliveryStaffOf, workStaffOf } from "@/lib/work-staff";
import { foldName } from "@/lib/survey-workbook/staff";
import { staffInitials } from "@/lib/schedule-sheet/initials";
import { toKatakana } from "@/lib/kana";
import { countMonthEnd, countMonthOf, defaultCountMonth, fiscalYearOfCountMonth, parseCountMonth } from "@/lib/survey-count";
import { kpiSettings } from "@/lib/kpi-settings";
import { surveyKpiDate } from "@/lib/kpi-core";
import { sameSurveyCard, surveyCardFieldsOf, surveyCardHasContent } from "@/lib/survey-dup";

/**
 * アンケートはがきを案件・担当者に紐づける
 * - 案件: はがきの No. と売上台帳 (受注) の「ハガキ」欄を照合する。英字の有無 (T698 / 698) の違いも見る
 * - 担当者: はがきの手書きの名前 (名字だけのことが多い) と社員の名前を照合する
 */

/**
 * はがき No. から店舗を推定 (お客様のご連絡 2026-12-15「■3」の決まり。西店の頭文字は 2026-12-16 のご連絡で M → N に訂正):
 * 14,000 番台 = 合志店 / 13,000 番台・頭が N = 西店 / 頭が H = 中央店 / 頭が T = 玉名店。
 * 本部はインセンティブの対象でないので、はがきの店舗にはしない。数字が 5 桁でない・ほかの英字は決めない
 */
export function storeFromPostcard(no: string | undefined): StoreId | undefined {
  const n = normPostcardNo(no);
  if (/^H\d/.test(n)) return "chuo";
  if (/^N\d/.test(n)) return "nishi";
  if (/^T\d/.test(n)) return "tamana";
  if (/^14\d{3}$/.test(n)) return "koshi";
  if (/^13\d{3}$/.test(n)) return "nishi";
  return undefined;
}

/** はがきの店舗に選べる店舗 (本部はインセンティブの対象でないので除く) */
export function isSurveyStore(db: Pick<Database, "stores">, id: string | undefined): id is StoreId {
  return Boolean(id) && db.stores.some((s) => s.id === id && s.kind !== "hq" && s.id !== "hq");
}

export type PostcardStoreFrom = "chosen" | "order" | "number" | "upload" | "none";

/**
 * はがきの店舗 (お客様のご連絡 2026-12-15「■3」・2026-12-23「■3」): 人が選んだ店舗 → はがき No. の決まり (storeFromPostcard) → 案件の店舗 → 取り込んだときに選んだ店舗。
 * どれも本部は使わない。決まらなければ storeId なし (一覧で店舗を選ぶまで登録しない)。
 * numberStore = はがき No. の決まりの店舗 (案件の店舗と違えば確かめてもらう)
 */
export function postcardStoreOf(db: Pick<Database, "stores">, opts: { chosen?: string; order?: Pick<Order, "storeId">; no?: string; uploadStore?: string }): { storeId?: StoreId; from: PostcardStoreFrom; numberStore?: StoreId } {
  const numberStore = storeFromPostcard(opts.no);
  const num = isSurveyStore(db, numberStore) ? numberStore : undefined;
  if (isSurveyStore(db, opts.chosen)) return { storeId: opts.chosen, from: "chosen", numberStore: num };
  if (num) return { storeId: num, from: "number", numberStore: num };
  if (opts.order && isSurveyStore(db, opts.order.storeId)) return { storeId: opts.order.storeId, from: "order", numberStore: num };
  if (isSurveyStore(db, opts.uploadStore)) return { storeId: opts.uploadStore, from: "upload" };
  return { from: "none" };
}

/** 一覧・取込書類の画面で選んだはがきの店舗 (取込書類の extracted._store) */
export const chosenPostcardStore = (ex: Record<string, unknown> | undefined): string | undefined => (typeof ex?._store === "string" && ex._store ? ex._store : undefined);

const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) / 86400000;
const caseDate = (o: Order) => (o.salesDate ?? o.completedAt ?? o.contractDate).slice(0, 10);

/**
 * はがき No. から案件を探す。No. は年度や店舗をまたいで重複するため、店舗 (分かれば) と集計月 (消印の月。なければ今日) に近い案件 (集計月の末日より前・1 年以内) に絞る。
 * はがきに書かれた日付は使わない。候補が 1 件に決まらないときは見つからない扱い (担当者が受注番号を入力する)
 */
export function findOrderByPostcard(db: Pick<Database, "orders">, no: string | undefined, hint: { storeId?: StoreId; date?: string; countMonth?: string; strict?: boolean } = {}): Order | undefined {
  const n = normPostcardNo(no);
  if (!n) return undefined;
  const month = parseCountMonth(hint.countMonth);
  const date = (month ? countMonthEnd(month) : hint.date) ?? new Date().toISOString().slice(0, 10);
  const storeId = hint.storeId ?? storeFromPostcard(n);
  const pick = (list: Order[]): Order | undefined => {
    let c = list.filter((o) => o.status !== "cancelled");
    if (storeId && (hint.strict || c.some((o) => o.storeId === storeId))) c = c.filter((o) => o.storeId === storeId);
    c = c.filter((o) => caseDate(o) <= date && daysBetween(caseDate(o), date) <= 400);
    if (c.length <= 1) return c[0];
    c.sort((a, b) => caseDate(b).localeCompare(caseDate(a)));
    return daysBetween(caseDate(c[0]), caseDate(c[1])) > 60 ? c[0] : undefined;
  };
  const exact = pick(db.orders.filter((o) => o.postcardNo && normPostcardNo(o.postcardNo) === n));
  if (exact) return exact;
  if (!/\d/.test(splitPostcardNo(n).digits)) return undefined;
  return pick(db.orders.filter((o) => o.postcardNo && samePostcardNo(o.postcardNo, n)));
}

/** はがき No. を頭の英字 (店舗の頭文字) と残りに分ける */
export function splitPostcardNo(no: string | undefined | null): { letter: string; digits: string } {
  const n = normPostcardNo(no);
  const m = n.match(/^([A-Z]*)(.*)$/);
  return { letter: m?.[1] ?? "", digits: m?.[2] ?? "" };
}

/**
 * 同じはがき No. とみなすか: 書き方が同じ、または数字が同じで頭の英字が同じか片方にない。
 * 中央店の売上管理のスプレッドシートは頭の「H」を省いて入力していることがある (お客様のご連絡 2026-12-16)。
 * 英字が違う番号 (中央店の以前の「S」の番号と「H」の番号など) は別のはがき
 */
export function samePostcardNo(a: string | undefined | null, b: string | undefined | null): boolean {
  const x = splitPostcardNo(a), y = splitPostcardNo(b);
  if (!x.digits || !/\d/.test(x.digits) || x.digits !== y.digits) return false;
  return x.letter === y.letter || !x.letter || !y.letter;
}

/**
 * 西店のはがき No. 13336〜13351 は、今回、別のお客様に同じ番号が使われている (お客様のご連絡 2026-12-23)。
 * 同じ番号でも別のお客様のはがきとして登録・集計する。ほかの番号・ほかの店舗は、同じはがきの二重登録をこれまでどおり断る
 */
export function nishiSharedPostcard(no: string | undefined, storeId?: string | null): boolean {
  const digits = splitPostcardNo(no).digits;
  if (!/^\d+$/.test(digits)) return false;
  const n = Number(digits);
  if (n < 13336 || n > 13351) return false;
  if (storeId) return storeId === "nishi";
  return storeFromPostcard(no) === "nishi";
}

/** 同じ番号が別のお客様にも使われているはがきの案内 (登録は止めない) */
export function nishiSharedPostcardNote(no: string | undefined, storeId?: string | null): string | undefined {
  if (!nishiSharedPostcard(no, storeId)) return undefined;
  const shown = normPostcardNo(no) || String(no ?? "");
  return `西店のはがき No.${shown} は、別のお客様にも同じ番号が使われています。別のお客様のはがきなら、このまま登録して集計に入れます。案件は受注番号で決めてください (分からなければ、案件なしでも登録できます)。`;
}

/** 読み取り済みで、まだアンケートとして登録していないはがき (「確定して保存」しただけで登録していないものを含む) */
export function surveyPostcardOpen(doc: { kind?: string; status?: string; linkedId?: string | null }): boolean {
  if (doc.kind !== "survey_postcard" || doc.linkedId) return false;
  return doc.status === "extracted" || doc.status === "failed" || doc.status === "confirmed";
}

/**
 * はがきに書いた受注番号 (お客様のご確認 2026-11-30「ハガキに受注番号さえ記載しておけば」) から受注を探す。
 * 手書きの揺れを許す: 「O-2026-0123」「O2026-123」「Ｏ－２０２６－０１２３」「2026-0123」(頭の O は 0 と読み違えることもある)。年と番号がそろわなければ探さない
 */
export function findOrderByNumber(db: Pick<Database, "orders">, raw: string | undefined | null): Order | undefined {
  const t = (raw ?? "").normalize("NFKC").toUpperCase().replace(/[\s　]/g, "");
  if (!t) return undefined;
  const exact = db.orders.find((o) => o.number.toUpperCase() === t);
  if (exact) return exact;
  const m = t.match(/^(?:[O0]|受注)?[-ー－―‐]?(20\d{2})[-ー－―‐]?(\d{1,5})$/);
  if (!m) return undefined;
  const want = `O-${m[1]}-${m[2].padStart(4, "0")}`;
  return db.orders.find((o) => o.number.toUpperCase() === want);
}

/** はがきの案件: 入力された受注番号 → はがきに書いた受注番号 → はがき No. → 売上台帳の「ハガキ」欄 (確認だけ。書き込まない。書類取込とまとめて読み取る画面で共通) */
export function surveyOrderOf(db: Pick<Database, "orders"> & Partial<Pick<Database, "surveys">>, extracted: Record<string, unknown>, orderRef?: string, storeHint?: string): { order?: Order; how: "ref" | "order_number" | "postcard_no" | "ledger" | "none"; refMissing?: boolean } {
  const ref = (orderRef ?? "").normalize("NFKC").trim().split(/\s+/)[0]?.toUpperCase() ?? "";
  const no = extracted.postcardNo as string | undefined;
  if (ref) {
    const o = findOrderByNumber(db, ref);
    return o ? { order: o, how: "ref" } : { how: "none", refMissing: true };
  }
  const byNumber = findOrderByNumber(db, extracted.orderNumber as string | undefined);
  if (byNumber) return { order: byNumber, how: "order_number" };
  const byNo = findOrderByNumber(db, no);
  if (byNo) return { order: byNo, how: "postcard_no" };
  // 売上台帳のはがき No. は店舗ごとの番号: 選んだ店舗・No. の英字 (H・N・T)・14,000 番台で店舗が決まれば、その店舗の案件だけ
  // (中央店の売上台帳は「H」を省いた番号のこともあるので、英字のない同じ数字の番号も同じはがきとみなす = samePostcardNo)
  // (以前は別の店舗の同じ番号の案件を拾い、中央店のはがきが西店の案件になった。13,000 番台は以前の合志店の番号もあるので、西店を先に探すだけ)
  const chosen = typeof extracted._store === "string" && extracted._store ? extracted._store : storeHint;
  const byRule = storeFromPostcard(no);
  const storeId = chosen || byRule;
  const strict = Boolean(chosen) || /^([HNT]\d|14\d{3}$)/.test(normPostcardNo(no));
  const countMonth = countMonthOf(extracted) ?? defaultCountMonth();
  // 西店の 13336〜13351 は同じ番号が別のお客様にも使われている。片方の受注にだけ番号が付いていることもあるので、はがき No. では案件にしない (受注番号があれば上で決まる)
  if (nishiSharedPostcard(no, storeId)) return { how: "none" };
  const ledger = findOrderByPostcard(db, no, { storeId, strict, countMonth });
  return ledger ? { order: ledger, how: "ledger" } : { how: "none" };
}

/**
 * 受注の担当をはがきの ② 営業担当・③ 工事担当に (お客様のご確認 2026-11-30「担当者名を書かなくても自動で紐付け」)。
 * 作業の担当 (施工完了・売上確定で確定した実績。まだなら予定の担当者から) の 見積 = 営業担当、引取・納品・施工 = 工事担当。どれもなければ受注の施工担当
 */
export function orderSurveyStaff(db: Pick<Database, "schedule" | "quotes" | "inquiries">, order: Order): { salesUserId?: string; salesUserIds: string[]; deliveryUserIds: string[]; source: "saved" | "auto" } {
  const ws = workStaffOf(db, order);
  const delivery = deliveryStaffOf(ws);
  const salesUserIds = [...ws.survey];
  return { salesUserId: salesUserIds[0], salesUserIds, deliveryUserIds: delivery.length ? delivery : [...(order.workerIds ?? [])], source: ws.source };
}

/**
 * 登録するはがきの担当の空の欄だけを受注の担当で埋める (選んだ担当は変えない)。はがきの記入 > 確定した作業の担当 > 予定の担当者 の順は survey-bulk.ts の postcardStaff
 */
export function fillSurveyStaff(
  db: Pick<Database, "schedule" | "quotes" | "inquiries">,
  order: Order | undefined,
  picked: { salesUserId?: string; salesUserIds?: string[]; deliveryUserIds: string[] },
): { salesUserId?: string; salesUserIds: string[]; deliveryUserIds: string[] } {
  const pickedSales = [...new Set((picked.salesUserIds?.length ? picked.salesUserIds : picked.salesUserId ? [picked.salesUserId] : []).filter(Boolean))];
  if (!order) return { salesUserId: pickedSales[0], salesUserIds: pickedSales, deliveryUserIds: picked.deliveryUserIds };
  const o = orderSurveyStaff(db, order);
  const salesUserIds = pickedSales.length ? pickedSales : o.salesUserIds;
  return { salesUserId: salesUserIds[0], salesUserIds, deliveryUserIds: picked.deliveryUserIds.length ? picked.deliveryUserIds : o.deliveryUserIds };
}

/** 同じ店舗・同じ年度 (または 300 日以内) の、同じはがき No. のアンケート */
export function findSurveysByPostcard(db: Pick<Database, "surveys">, no: string | undefined, opts: { exceptId?: string; storeId?: StoreId; date?: string; countMonth?: string; fiscalStartMonth?: number } = {}): SurveyResponse[] {
  const n = normPostcardNo(no);
  if (!n) return [];
  const month = parseCountMonth(opts.countMonth);
  const start = opts.fiscalStartMonth ?? 12;
  const date = (month ? `${month}-01` : opts.date) ?? new Date().toISOString().slice(0, 10);
  const fy = month ? fiscalYearOfCountMonth(month, start) : undefined;
  return db.surveys.filter(
    (s) =>
      s.id !== opts.exceptId &&
      s.postcardNo &&
      (normPostcardNo(s.postcardNo) === n || (Boolean(opts.storeId) && samePostcardNo(s.postcardNo, n))) &&
      (!opts.storeId || s.storeId === opts.storeId) &&
      (fy !== undefined ? fiscalYearOfCountMonth(surveyKpiDate(s).slice(0, 7), start) === fy : daysBetween((s.answeredOn ?? s.receivedAt).slice(0, 10), date) <= 300),
  );
}

/**
 * 登録済みの同じはがき。記入内容が同じものだけを返す (二重取り込み)。
 * 番号が同じでも内容が違うものは返さない (別のはがきとして確認のうえ登録できる。お客様のご要望 2026-12-23「■7」)
 */
export function findSurveyByPostcard(db: Pick<Database, "surveys">, no: string | undefined, opts: { exceptId?: string; storeId?: StoreId; date?: string; countMonth?: string; fiscalStartMonth?: number; content?: SurveyResponse | Record<string, unknown> } = {}): SurveyResponse | undefined {
  const hits = findSurveysByPostcard(db, no, opts);
  if (!opts.content) {
    // 西店の同じ番号は、記入内容を見ないと二重と決めない (お客様のご連絡 2026-12-23)
    if (nishiSharedPostcard(no, opts.storeId)) return undefined;
    return hits[0];
  }
  const want = surveyCardFieldsOf(opts.content as Record<string, unknown>);
  return hits.find((s) => isSameImportedCard(s, want, no, opts.storeId));
}

/** 同じ番号で、記入内容の違う登録済みのはがき */
export function findSharedNoSurveys(db: Pick<Database, "surveys">, no: string | undefined, content: SurveyResponse | Record<string, unknown>, opts: { exceptId?: string; storeId?: StoreId; date?: string; countMonth?: string; fiscalStartMonth?: number } = {}): SurveyResponse[] {
  const want = surveyCardFieldsOf(content as Record<string, unknown>);
  return findSurveysByPostcard(db, no, opts).filter((s) => !isSameImportedCard(s, want, no, opts.storeId));
}

/** 記入内容が同じ、または点数が残っていない以前の登録 (西店の同じ番号は内容があるときだけ二重) */
function isSameImportedCard(existing: SurveyResponse, want: ReturnType<typeof surveyCardFieldsOf>, no: string | undefined, storeId?: StoreId): boolean {
  if (sameSurveyCard(existing, want)) return true;
  if (!surveyCardHasContent(surveyCardFieldsOf(existing)) && !nishiSharedPostcard(no, storeId ?? existing.storeId)) return true;
  return false;
}

const clean = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "").replace(/(様|さん|君|くん)$/, "");
const KANA_NAME = /^[ァ-ヺー]+$/u;
/** カタカナ 1 文字の略字と形の似た漢字・記号 (手書きの「ハ」を「八」と読むことがある) */
const LOOKALIKE_KANA: Record<string, string> = { "八": "ハ", "力": "カ", "工": "エ", "口": "ロ", "夕": "タ", "卜": "ト", "二": "ニ" };

/**
 * 手書きの名前 (「、」区切りで複数可) から社員の ID を探す (お客様のご要望 2026-12-10「■9」: 略字も認識する)。
 * 上から順に、当たる社員が 1 人に決まる段で決める (同じ段に 2 人以上いるときは担当店舗の社員が 1 人ならその人、決まらなければ空 = 間違えて担当にしない):
 *  1. 氏名  2. 名字  3. 名前  4. 氏名の書き始め (2 文字以上)  5. 読み (カタカナ・ひらがなで書いた名前。アカウントの読み)
 *  6. 1 文字の略字 (予定表と同じ: 名字の 1 文字目 → 名前の 1 文字目 → 名字・名前の 2 文字目以降。「社」= 社長。src/lib/schedule-sheet/initials.ts)
 * 旧字体 (髙・﨑・澤 など) と肩書き (店長・社長・さん) はそろえてから比べる (src/lib/survey-workbook/staff.ts の foldName)
 */
export function matchStaff(users: User[], names: string | undefined, storeId?: StoreId): string[] {
  const out: string[] = [];
  const active = users.filter((u) => u.active && u.id !== "system" && !u.id.startsWith("u_review"));
  const parts = active.map((u) => {
    const [sur = "", ...giv] = u.name.normalize("NFKC").trim().split(/[\s　]+/);
    const [kSur = "", ...kGiv] = toKatakana(u.kana ?? "").trim().split(/[\s　]+/);
    return { u, full: foldName(u.name), sur: foldName(sur), giv: foldName(giv.join("")), kFull: kSur + kGiv.join(""), kSur, kGiv: kGiv.join("") };
  });
  const pickOne = (list: typeof parts): User | undefined => {
    if (list.length === 1) return list[0].u;
    const here = list.filter((p) => p.u.storeId === storeId);
    return here.length === 1 ? here[0].u : undefined;
  };
  let initials: ReturnType<typeof staffInitials> | undefined;
  for (const raw of (names ?? "").split(/[、,，・/／\n]+/)) {
    const cleaned = clean(raw);
    // 「社長」「社」だけ = 肩書きに社長のある社員 (foldName は肩書きを外すので先に見る)
    if (cleaned === "社長" || cleaned === "社") {
      initials ??= staffInitials(active);
      const id = initials("社長", storeId).userId;
      if (id && !out.includes(id)) out.push(id);
      continue;
    }
    const name = foldName(cleaned);
    if (name.length < 1) continue;
    const kana = toKatakana(name);
    const tiers: (typeof parts)[] = [
      parts.filter((p) => p.full === name),
      parts.filter((p) => p.sur === name),
      parts.filter((p) => p.giv && p.giv === name),
      name.length >= 2 ? parts.filter((p) => p.full.startsWith(name)) : [],
      KANA_NAME.test(kana) && kana.length >= 2 ? parts.filter((p) => p.kFull === kana || p.kSur === kana || (p.kGiv && p.kGiv === kana)) : [],
    ];
    let pick: User | undefined;
    for (const t of tiers) {
      if (!t.length) continue;
      pick = pickOne(t);
      break;
    }
    // 1 文字の略字 (「緒」「マ」「ハ」「社」など)。名前で当たらなかったときだけ
    // (お客様のご要望 2026-12-15「■3」: 「ハ」= 橋本・「マ」= 松沢 のようなカタカナ 1 文字。ひらがな「ま」・漢字に見える「八」もカタカナとして読む)
    const initialKey = (ch: string) => (/^[ぁ-ゖ]$/.test(ch) ? toKatakana(ch) : ch);
    const initialOf = (ch: string): string | undefined => {
      initials ??= staffInitials(active);
      const k = initialKey(ch);
      // 店舗で 1 人に決まらなければ、全社で 1 人のときその人 (ほかの店舗の応援も工事担当に書く)
      return initials(k, storeId).userId ?? initials(k).userId ?? (LOOKALIKE_KANA[k] ? (initials(LOOKALIKE_KANA[k], storeId).userId ?? initials(LOOKALIKE_KANA[k]).userId) : undefined);
    };
    const chars = [...name];
    if (!pick && !tiers.some((t) => t.length) && chars.length === 1) {
      const id = initialOf(name);
      pick = id ? active.find((u) => u.id === id) : undefined;
    }
    // 区切らずに続けて書いた略字 (「上マ」= 上原・松沢、「上マ高」= 3 人)。どの文字も 1 人に決まるときだけ
    if (!pick && !tiers.some((t) => t.length) && chars.length >= 2 && chars.length <= 5) {
      const ids = chars.map(initialOf);
      if (ids.every(Boolean) && new Set(ids).size === ids.length) {
        for (const id of ids as string[]) if (!out.includes(id)) out.push(id);
        continue;
      }
    }
    // 2 文字 = 1 人の「名字の頭 + 名前の頭」(「高ま」)。続けて書いた略字で決まらないとき
    if (!pick && !tiers.some((t) => t.length) && chars.length === 2) {
      const a = foldName(chars[0]) || chars[0];
      const bKey = initialKey(chars[1]);
      const hits = parts.filter((p) => {
        const surOk = p.sur.startsWith(a) || p.kSur.startsWith(initialKey(chars[0]));
        const givOk = (p.giv && (p.giv.startsWith(foldName(chars[1]) || chars[1]) || toKatakana(p.giv).startsWith(bKey))) || (p.kGiv && p.kGiv.startsWith(bKey));
        return Boolean(surOk && givOk);
      });
      pick = pickOne(hits);
    }
    if (pick && !out.includes(pick.id)) out.push(pick.id);
  }
  return out;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : []);

/** 「価格、評判、その他 (○○)」の形 (一覧・旧集計表と同じ書き方) */
function joinAnswers(items: string[], other?: string): string | undefined {
  const base = items.filter((x) => x !== "その他");
  if (other) base.push(`その他 (${other})`);
  else if (items.includes("その他")) base.push("その他");
  return base.length ? base.join("、") : undefined;
}

export function surveyFromExtracted(
  db: Pick<Database, "surveys"> & Partial<Pick<Database, "settings">>,
  opts: { extracted: Record<string, unknown>; order?: Order; storeId: StoreId; clerkUserId?: string; salesUserId?: string; salesUserIds?: string[]; deliveryUserIds: string[]; documentId?: string; userId: string; source?: SurveyResponse["source"]; ocrScores?: boolean; countMonth?: string; allowSharedNo?: boolean; allowSameCard?: boolean },
): { survey: SurveyResponse } | { error: string } {
  const ex = opts.extracted;
  const postcardNo = normPostcardNo(text(ex.postcardNo)) || undefined;
  const countMonth = parseCountMonth(opts.countMonth) ?? countMonthOf(ex) ?? parseCountMonth(ex.countMonth);
  const start = db.settings ? kpiSettings({ settings: db.settings }).fiscalStartMonth : 12;
  const fromCapture = (opts.source ?? "capture") !== "manual";
  const look = { storeId: opts.storeId, countMonth: fromCapture ? (countMonth ?? defaultCountMonth()) : countMonth, date: text(ex.answeredOn), fiscalStartMonth: start };
  const fromRead = (opts.source ?? "capture") !== "manual" && opts.ocrScores !== false;
  const previewScores = fromRead
    ? applySurveyScoreRules(ex, { flip: !surveyScoresReviewed(ex) }).scores
    : { phoneScore: surveyScoreOf(ex.phoneScore), salesScore: surveyScoreOf(ex.salesScore), craftsmanScore: surveyScoreOf(ex.craftsmanScore), finishScore: surveyScoreOf(ex.finishScore) };
  const content = { ...ex, ...previewScores };
  const dup = findSurveyByPostcard(db, postcardNo, { ...look, content });
  // 西店の同じ番号のはがきは、記入内容まで同じでも別のお客様のことがある。2 枚を見比べたときだけ登録する
  if (dup && !(opts.allowSameCard && nishiSharedPostcard(postcardNo, opts.storeId))) return { error: `はがき No.${postcardNo} (同じ店舗・同じ年度) のアンケートは、記入内容も同じためすでに登録されています。二重に集計しないよう、登録しませんでした (登録済みのアンケートを開いて修正してください)。` };
  const shared = findSharedNoSurveys(db, postcardNo, content, look);
  if (shared.length && !opts.allowSharedNo && ex._sameNoOk !== true) return { error: `はがき No.${postcardNo} は、同じ番号で記入内容の違うアンケートがすでに登録されています。2 枚の画像を見比べ、別のはがきなら「別のはがきとして登録する」にチェックしてから登録してください。` };
  const priorityList = list(ex.priorityList);
  const mediaList = list(ex.mediaList);
  const delivery = [...new Set(opts.deliveryUserIds)];
  const salesUserIds = [...new Set((opts.salesUserIds?.length ? opts.salesUserIds : opts.salesUserId ? [opts.salesUserId] : []).filter(Boolean))];
  const comment = text(ex.comment);
  const auto = tagComment(comment);
  const tags = list(ex.commentTags);
  const now = nowIso();
  const scores = previewScores;
  return {
    survey: {
      id: newId("sv"),
      receivedAt: now,
      postcardNo,
      storeId: opts.storeId,
      orderId: opts.order?.id,
      customerId: opts.order?.customerId,
      phoneScore: scores.phoneScore,
      salesName: text(ex.salesName),
      salesUserId: salesUserIds[0],
      salesUserIds,
      salesScore: scores.salesScore,
      craftsmanName: text(ex.craftsmanName),
      craftsmanUserId: delivery[0],
      craftsmanScore: scores.craftsmanScore,
      finishScore: scores.finishScore,
      priorities: joinAnswers(priorityList, text(ex.priorityOther)),
      media: joinAnswers(mediaList, text(ex.mediaOther)),
      wouldUseAgain: wouldUseAgainOf(ex.wouldUseAgain),
      // 写真の取込でははがきの日付を使わない。手入力の回答日は残す
      answeredOn: fromCapture ? undefined : text(ex.answeredOn),
      countMonth: fromCapture ? (countMonth ?? defaultCountMonth()) : countMonth,
      clerkUserId: opts.clerkUserId,
      deliveryUserIds: delivery,
      priorityList,
      mediaList,
      comment,
      commentTags: comment ? (tags.length ? tags : auto.tags) : [],
      commentTone: comment ? ((["praise", "request", "complaint", "neutral"] as const).find((t) => t === ex.commentTone) ?? auto.tone) : undefined,
      documentId: opts.documentId,
      source: opts.source ?? "capture",
      createdBy: opts.userId,
      createdAt: now,
      updatedAt: now,
    },
  };
}
