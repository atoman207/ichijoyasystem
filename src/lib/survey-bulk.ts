import type { CapturedDocument, Database, Order, StoreId, User } from "@/lib/db/types";
import { canAccessStore } from "@/lib/auth/permissions";
import { chosenPostcardStore, findSurveyByPostcard, matchStaff, orderSurveyStaff, postcardStoreOf, surveyOrderOf, type PostcardStoreFrom } from "@/lib/survey-link";

const storeLabel = (db: Pick<Database, "stores">, id: string) => db.stores.find((s) => s.id === id)?.name ?? id;
import { kpiSettings } from "@/lib/kpi-settings";

/**
 * アンケートはがきをまとめて読み取る画面 (/kpi/surveys/bulk。お客様のご要望 2026-12-10「■9」) の一覧の 1 行。
 * 読み取ったはがき (取込書類 kind = survey_postcard・まだ登録していないもの) ごとに、
 * 案件 (受注番号 → はがき No. → 売上台帳の「ハガキ」欄)・店舗 (選んだ店舗 → 案件 → はがき No. の決まり)・担当 (手書きの名前 (略字も) > 確定した作業の担当 > 予定の担当者)・
 * 二重登録を、書類取込の確認の画面と同じ決まりで決め、そのまま登録できるか (ready) / 確かめが要るか (check) を出す
 */

export type PostcardStatus = "ready" | "check" | "duplicate" | "failed" | "blocked";

export interface PostcardRow {
  docId: string;
  fileName: string;
  uploadedAt: string;
  /** 元の写真・PDF (添付ファイル) */
  attachmentId?: string;
  photo: boolean;
  postcardNo?: string;
  orderNumber?: string;
  answeredOn?: string;
  /** ①〜④ の評価 (読めなかった設問は null) */
  scores: (number | null)[];
  orderId?: string;
  orderLabel?: string;
  /** 案件をどう決めたか */
  orderHow: "ref" | "order_number" | "postcard_no" | "ledger" | "none";
  /** はがきの店舗 (決まらなければ "" = 一覧で選んでもらう) */
  storeId: StoreId;
  /** 店舗をどこから決めたか (chosen = 人が選んだ / order = 案件 / number = はがき No. の決まり / upload = 取り込んだときに選んだ店舗) */
  storeFrom: PostcardStoreFrom;
  salesName?: string;
  craftsmanName?: string;
  salesUserId?: string;
  deliveryUserIds: string[];
  /** 担当をどこから決めたか (saved = 確定した作業の担当 / written = はがきの手書き / auto = 予定の担当者) */
  staffFrom: "saved" | "written" | "auto" | "none";
  clerkUserId?: string;
  confidence?: number;
  status: PostcardStatus;
  reasons: string[];
}

const SCORE_KEYS = ["phoneScore", "salesScore", "craftsmanScore", "finishScore"] as const;
const SCORE_LABEL = ["①", "②", "③", "④"];
const NAME_SPLIT = /[、,，・/／\n]+/;

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/**
 * はがきの担当 (書類取込の確認の画面・まとめての読み取りで共通): はがきの下の欄に書かれた名前 (略字・名字だけ・読みも。matchStaff) >
 * 確定した作業の担当 (施工完了・売上確定) > 予定の担当者。
 * ③ 職人の対応 = はがきの「工事担当」に書かれた個人 (複数ならその全員に同じ点)。「営業担当」の人は、工事担当にも書かれていなければ ③ に入れない
 * (お客様のご確認 2026-12-14「■13」。以前は確定した作業の担当が手書きより先で、手書きのときは営業担当も ③ に入れていた)。
 * 書かれた名前と作業の担当が違うときは differs で知らせ、登録の前に確かめてもらう
 */
export function postcardStaff(db: Pick<Database, "users" | "schedule" | "quotes" | "inquiries">, ex: Record<string, unknown>, order: Order | undefined, storeId: StoreId): { salesUserId?: string; deliveryUserIds: string[]; from: PostcardRow["staffFrom"]; unmatched: string[]; differs: string[] } {
  const sales = matchStaff(db.users, text(ex.salesName), storeId);
  const craft = matchStaff(db.users, text(ex.craftsmanName), storeId);
  const o = order ? orderSurveyStaff(db, order) : undefined;
  const salesUserId = sales[0] ?? o?.salesUserId;
  const deliveryUserIds = craft.length ? craft : (o?.deliveryUserIds ?? []);
  const from: PostcardRow["staffFrom"] = sales.length || craft.length ? "written" : salesUserId || deliveryUserIds.length ? (o?.source === "saved" ? "saved" : "auto") : "none";
  // 社員に当てられなかった手書きの名前 (間違えて担当にしないよう、確かめてもらう)
  const unmatched: string[] = [];
  for (const raw of [text(ex.salesName), text(ex.craftsmanName)].join("、").split(NAME_SPLIT)) {
    const n = raw.trim();
    if (n && !matchStaff(db.users, n, storeId).length && !unmatched.includes(n)) unmatched.push(n);
  }
  const differs: string[] = [];
  if (o?.source === "saved") {
    const name = (ids: string[]) => ids.map((id) => db.users.find((u) => u.id === id)?.name ?? "-").join("・");
    if (sales.length && o.salesUserId && !sales.includes(o.salesUserId)) differs.push(`② 営業担当: はがきは「${name(sales)}」、受注の作業の担当は「${name([o.salesUserId])}」です`);
    // 書かれた人が作業の担当にいないとき (作業に行った人が多いだけのときは知らせない)
    if (craft.length && o.deliveryUserIds.length && craft.some((id) => !o.deliveryUserIds.includes(id))) differs.push(`③ 工事担当: はがきは「${name(craft)}」、受注の作業の担当は「${name(o.deliveryUserIds)}」です`);
  }
  return { salesUserId, deliveryUserIds, from, unmatched, differs };
}

export function postcardRow(db: Database, user: User, doc: CapturedDocument): PostcardRow {
  const ex = doc.extracted ?? {};
  const chosen = chosenPostcardStore(ex);
  const found = surveyOrderOf(db, ex, undefined, chosen);
  const order = found.order;
  const no = text(ex.postcardNo);
  const answeredOn = text(ex.answeredOn);
  // 店舗: 選んだ店舗 → 案件 → はがき No. の決まり → 取り込んだときの店舗。本部にはしない (お客様のご連絡 2026-12-15「■3」)
  const st = postcardStoreOf(db, { chosen, order, no, uploadStore: doc.storeId });
  const storeId = (st.storeId ?? "") as StoreId;
  const staff = postcardStaff(db, ex, order, st.storeId ?? doc.storeId);
  const original = db.attachments.find((a) => a.parentType === "document" && a.parentId === doc.id);
  const scores = SCORE_KEYS.map((k) => (typeof ex[k] === "number" ? (ex[k] as number) : null));
  const reasons: string[] = [];
  let status: PostcardStatus = "ready";
  const customer = order ? db.customers.find((c) => c.id === order.customerId) : undefined;
  if (doc.status === "failed") {
    status = "failed";
    reasons.push(`読み取れませんでした${typeof ex._error === "string" && ex._error ? ` (${ex._error})` : ""}。「確認・修正」で手入力するか、撮り直してください`);
  } else if ((order && !canAccessStore(user, order.storeId)) || (st.storeId && !canAccessStore(user, st.storeId))) {
    status = "blocked";
    reasons.push("この案件の店舗のアンケートを登録する権限がありません");
  } else {
    const dup = st.storeId ? findSurveyByPostcard(db, no, { storeId: st.storeId, date: answeredOn }) : undefined;
    if (dup) {
      status = "duplicate";
      reasons.push(`はがき No.${dup.postcardNo} (同じ店舗・1 年以内) はすでに登録されています`);
    } else {
      scores.forEach((s, i) => s === null && reasons.push(`${SCORE_LABEL[i]} の評価が読めていません (空欄なら 0 点で集計します)`));
      if (!st.storeId) reasons.push("はがきの店舗が決まりません。右の「店舗」で選んでください (本部はインセンティブの対象でないため、はがきの店舗にしません)");
      else if (st.from === "order" && st.numberStore && st.numberStore !== st.storeId) reasons.push(`はがき No. の決まりでは${storeLabel(db, st.numberStore)}ですが、案件は${storeLabel(db, st.storeId)}です。違うときは「店舗」で選び直してください`);
      if (!order) reasons.push(no || text(ex.orderNumber) ? "はがき No.・受注番号に当たる案件が見つかりません (店舗が決まっていれば、案件なしでも登録できます)" : "はがき No.・受注番号が読めていません");
      for (const n of staff.unmatched) reasons.push(`手書きの担当「${n}」を社員に当てられません`);
      for (const d of staff.differs) reasons.push(`${d}。はがきの記入を使います (違うときは「確認・修正」で直してください)`);
      if (!staff.salesUserId) reasons.push("② 営業担当が決まりません");
      if (!staff.deliveryUserIds.length) reasons.push("③ 工事担当が決まりません");
      if (!answeredOn) reasons.push("回答日が読めていません");
      if (typeof doc.confidence === "number" && doc.confidence < 0.6) reasons.push(`読み取りの確度が低めです (${Math.round(doc.confidence * 100)}%)`);
      const ai = Array.isArray(ex._aiWarnings) ? (ex._aiWarnings as unknown[]).filter((w): w is string => typeof w === "string" && w.trim() !== "") : [];
      for (const w of ai.slice(0, 3)) if (!reasons.includes(w)) reasons.push(w);
      if (reasons.length) status = "check";
    }
  }
  return {
    docId: doc.id,
    fileName: doc.fileName,
    uploadedAt: doc.uploadedAt,
    attachmentId: original?.id,
    photo: original?.kind === "photo",
    postcardNo: no,
    orderNumber: text(ex.orderNumber),
    answeredOn,
    scores,
    orderId: order?.id,
    orderLabel: order ? `${order.number} ${customer?.name ?? ""} 様 · ${order.title}` : undefined,
    orderHow: found.how,
    storeId,
    storeFrom: st.from,
    salesName: text(ex.salesName),
    craftsmanName: text(ex.craftsmanName),
    salesUserId: staff.salesUserId,
    deliveryUserIds: staff.deliveryUserIds,
    staffFrom: staff.from,
    clerkUserId: (st.storeId && kpiSettings(db).clerkByStore[st.storeId]) || undefined,
    confidence: doc.confidence,
    status,
    reasons,
  };
}

/**
 * 一覧の中の同じはがき (同じ店舗・同じ はがき No.) を要確認にする。
 * 同じはがきを 2 回撮った・何枚か並べた写真を 2 回読み取ったときに、二重に登録しないように (どちらかを外してもらう)
 */
export function markListDuplicates(rows: PostcardRow[]): PostcardRow[] {
  const key = (r: PostcardRow) => (r.postcardNo ? `${r.storeId}|${r.postcardNo.normalize("NFKC").replace(/\s+/g, "").toUpperCase()}` : "");
  const count = new Map<string, number>();
  for (const r of rows) if ((r.status === "ready" || r.status === "check") && key(r)) count.set(key(r), (count.get(key(r)) ?? 0) + 1);
  return rows.map((r) => {
    const n = key(r) && (r.status === "ready" || r.status === "check") ? (count.get(key(r)) ?? 0) : 0;
    if (n < 2) return r;
    return { ...r, status: "check", reasons: [`この一覧に同じはがき No.${r.postcardNo} が ${n} 枚あります (同じはがきを 2 回読み取った可能性があります)。写真を見比べて、重なっている分を「選んだはがきを外す」で外してください`, ...r.reasons] };
  });
}

/** 読み取り済みでまだ登録していないはがき (見られる店舗だけ・新しい順) */
export function pendingPostcards(db: Database, user: User, opts: { days?: number; now?: Date } = {}): CapturedDocument[] {
  const since = new Date((opts.now ?? new Date()).getTime() - (opts.days ?? 90) * 86_400_000).toISOString();
  return db.documents
    .filter((d) => d.kind === "survey_postcard" && (d.status === "extracted" || d.status === "failed") && !d.linkedId && d.uploadedAt >= since && canAccessStore(user, d.storeId))
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
}

/** AI に渡す担当者の名前の候補 (略字・名字だけでも社員に当てられるよう、書かれたとおりに読んでもらう) */
export function staffNameHint(users: User[]): string {
  const names = users.filter((u) => u.active && u.id !== "system" && !u.id.startsWith("u_review")).map((u) => u.name.trim()).filter(Boolean);
  return [
    "■ 下部の営業担当・工事担当の名前は、書かれた文字のとおりに書いてください。1 文字の略字 (名字や名前の 1 文字)・名字だけ・名前だけ・カタカナの書き方もそのまま書き、別の名前に直さないでください。",
    "■ カタカナ 1 文字の略字がよく使われます (例:「ハ」「マ」)。「ハ」を漢字の「八」、「カ」を「力」、「エ」を「工」、「ロ」を「口」と読まず、カタカナとして書いてください。",
    "■ 2 人の略字が続けて書かれているとき (例:「上マ」) は、1 人ずつ「・」で区切って書いてください (例:「上・マ」)。",
    "■ はがき No. の先頭の英字 (H・M・N・T) は数字の 1・0 と読み違えないでください。",
    names.length ? `崩した字で読みにくいときだけ、次の社員の名前 (またはその 1 文字) と照らし合わせてください: ${names.join("、")}` : "",
    "■ はがき No. の欄や余白に「O-2026-0123」「2026-123」のような受注番号が書き足されていれば orderNumber に書いてください。",
  ]
    .filter(Boolean)
    .join("\n");
}
