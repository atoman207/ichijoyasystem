import type { AppSetting, InspectionAttempt, InspectionCall, InspectionCallStatus, InspectionPhone, InspectionResult, StoreId } from "@/lib/db/types";

/**
 * 点検電話の決まり (画面・サーバー・テストで共通。import は型だけ)
 * ------------------------------------------------------------
 * - 結果はテレアポ結果入力シートの選択肢: 電話がつながった / つながらなかった / 留守番電話にメッセージを残した / 点検につながった / 受注につながった / 特に対応なし
 * - 数え方もシートと同じ: 電話件数 = 電話 1 回ずつ、出た件数 = お客様と話せた電話 (つながった・点検・受注・特に対応なし)、
 *   点検・受注率 = 点検・受注 ÷ 出た件数、つながった率 = 出た件数 ÷ 電話件数
 * - 回 (点検のご案内の期間) は settings の inspection_campaigns
 */

export const INSPECTION_RESULTS: InspectionResult[] = ["connected", "no_answer", "voicemail", "inspection", "order", "none"];

export const INSPECTION_RESULT: Record<InspectionResult, { label: string; short: string; tone: "good" | "info" | "warn" | "neutral" | "accent" | "serious" }> = {
  connected: { label: "電話がつながった", short: "つながった", tone: "info" },
  no_answer: { label: "電話がつながらなかった", short: "つながらない", tone: "warn" },
  voicemail: { label: "留守番電話にメッセージを残した", short: "留守電", tone: "neutral" },
  inspection: { label: "点検につながった", short: "点検", tone: "good" },
  order: { label: "受注につながった", short: "受注", tone: "accent" },
  none: { label: "特に対応なし", short: "対応なし", tone: "neutral" },
};

export const INSPECTION_STATUS: Record<InspectionCallStatus, { label: string; tone: "warn" | "info" | "good" | "neutral" }> = {
  todo: { label: "未対応", tone: "warn" },
  retry: { label: "かけ直し", tone: "info" },
  done: { label: "済み", tone: "good" },
  excluded: { label: "対象外", tone: "neutral" },
};

/** お客様と話せた電話 (シートの「出た件数」) */
export const ANSWERED_RESULTS: InspectionResult[] = ["connected", "inspection", "order", "none"];
export const isAnswered = (r: InspectionResult) => ANSWERED_RESULTS.includes(r);
export const isInspectionResult = (v: string): v is InspectionResult => (INSPECTION_RESULTS as string[]).includes(v);

/** 結果から決まる状態 (つながらなかった = かけ直し。ほかは済み。まだかけていなければ未対応) */
export function statusOfResult(r: InspectionResult | undefined): InspectionCallStatus {
  if (!r) return "todo";
  return r === "no_answer" ? "retry" : "done";
}

/** 電話の記録から一覧の項目 (最後の結果・日時・状態) を作り直す。対象外はそのまま */
export function refreshCallState(c: Pick<InspectionCall, "attempts" | "status" | "lastResult" | "lastCalledAt" | "lastCalledBy">): void {
  const sorted = [...c.attempts].sort((a, b) => a.at.localeCompare(b.at));
  c.attempts = sorted;
  const last = sorted[sorted.length - 1];
  c.lastResult = last?.result;
  c.lastCalledAt = last?.at;
  c.lastCalledBy = last?.by;
  if (c.status !== "excluded") c.status = statusOfResult(last?.result);
}

/** 日本時間の日付 (YYYY-MM-DD) */
export function jstDay(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso.slice(0, 10);
  return new Date(t + 9 * 3600_000).toISOString().slice(0, 10);
}

/** 日本時間の時刻 (HH:MM) */
export function jstTime(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  return new Date(t + 9 * 3600_000).toISOString().slice(11, 16);
}

/* ------------------------------------------------------------------ */
/* 電話番号                                                              */
/* ------------------------------------------------------------------ */

export const phoneDigitsOf = (v?: string) => (v ?? "").normalize("NFKC").replace(/[^0-9]/g, "");
/** 携帯電話の番号 (070・080・090) */
export const isMobileNumber = (v: string) => /^0[789]0\d{8}$/.test(phoneDigitsOf(v));

/** 電話番号を並べる (同じ番号は 1 つ・9 桁未満は除く。固定 → 携帯の順はそのまま) */
export function uniquePhones(list: InspectionPhone[]): InspectionPhone[] {
  const seen = new Set<string>();
  const out: InspectionPhone[] = [];
  for (const p of list) {
    const d = phoneDigitsOf(p.number);
    if (d.length < 9 || seen.has(d)) continue;
    seen.add(d);
    out.push({ label: p.label || (isMobileNumber(d) ? "携帯" : "電話"), number: p.number.normalize("NFKC").trim() });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 回 (settings の inspection_campaigns)                                  */
/* ------------------------------------------------------------------ */

export const INSPECTION_CAMPAIGNS_ID = "inspection_campaigns";

export interface InspectionCampaign {
  id: string;
  /** 回の名前 (例: 2026年 春の点検) */
  name: string;
  /** 電話をかける期間 */
  callFrom?: string;
  callTo?: string;
  /** 対象の施工時期 (お客様の最新の売上日の範囲) */
  salesFrom: string;
  salesTo: string;
  /** 対象の店舗 */
  storeIds: StoreId[];
  note?: string;
  status: "open" | "closed";
  createdBy: string;
  createdAt: string;
  updatedBy?: string;
  updatedAt?: string;
}

const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

function cleanCampaign(raw: unknown): InspectionCampaign | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== "string" || !o.id || typeof o.name !== "string" || !isDate(o.salesFrom) || !isDate(o.salesTo)) return null;
  return {
    id: o.id,
    name: o.name.slice(0, 80),
    callFrom: isDate(o.callFrom) ? o.callFrom : undefined,
    callTo: isDate(o.callTo) ? o.callTo : undefined,
    salesFrom: o.salesFrom,
    salesTo: o.salesTo,
    storeIds: Array.isArray(o.storeIds) ? o.storeIds.filter((x): x is string => typeof x === "string") : [],
    note: typeof o.note === "string" && o.note.trim() ? o.note.slice(0, 1000) : undefined,
    status: o.status === "closed" ? "closed" : "open",
    createdBy: typeof o.createdBy === "string" ? o.createdBy : "",
    createdAt: typeof o.createdAt === "string" ? o.createdAt : "",
    updatedBy: typeof o.updatedBy === "string" ? o.updatedBy : undefined,
    updatedAt: typeof o.updatedAt === "string" ? o.updatedAt : undefined,
  };
}

/** 回の一覧 (新しい順 = 対象の施工時期の終わりが新しい順) */
export function readCampaigns(db: { settings?: AppSetting[] }): InspectionCampaign[] {
  const v = (db.settings ?? []).find((s) => s.id === INSPECTION_CAMPAIGNS_ID)?.value as { list?: unknown[] } | undefined;
  const list = (v?.list ?? []).map(cleanCampaign).filter((x): x is InspectionCampaign => Boolean(x));
  return list.sort((a, b) => (b.callFrom ?? b.createdAt).localeCompare(a.callFrom ?? a.createdAt) || b.createdAt.localeCompare(a.createdAt));
}

export function writeCampaigns(db: { settings: AppSetting[] }, list: InspectionCampaign[], userId: string, at: string): void {
  const row = db.settings.find((s) => s.id === INSPECTION_CAMPAIGNS_ID);
  const value = { ...((row?.value ?? {}) as Record<string, unknown>), list };
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: at });
  else db.settings.push({ id: INSPECTION_CAMPAIGNS_ID, value, updatedBy: userId, updatedAt: at });
}

/** 回の期間の文 (例: 2026/03/01〜06/30) */
export function periodText(from?: string, to?: string): string {
  const d = (v?: string) => (v ? v.replaceAll("-", "/") : "");
  if (!from && !to) return "";
  if (from && to && from.slice(0, 4) === to.slice(0, 4)) return `${d(from)}〜${d(to).slice(5)}`;
  return `${d(from)}〜${d(to)}`;
}

/** 既定で開く回: 電話の期間に今日を含む受付中の回 → 受付中の新しい回 → 新しい回。店舗を渡すとその店舗を含む回 */
export function defaultCampaign(list: InspectionCampaign[], today: string, storeId?: StoreId): InspectionCampaign | undefined {
  const mine = storeId ? list.filter((c) => !c.storeIds.length || c.storeIds.includes(storeId)) : list;
  const pool = mine.length ? mine : list;
  return (
    pool.find((c) => c.status === "open" && (!c.callFrom || c.callFrom <= today) && (!c.callTo || today <= c.callTo)) ??
    pool.find((c) => c.status === "open") ??
    pool[0]
  );
}

/* ------------------------------------------------------------------ */
/* 画面の案内 (トークマニュアル・点検ルール。settings の inspection_guide で書き換えられる)  */
/* ------------------------------------------------------------------ */

export const INSPECTION_GUIDE_ID = "inspection_guide";

export interface InspectionGuide {
  /** 留守番電話に残すメッセージ */
  voicemail: string;
  /** 話し方・心がけ */
  talk: string;
  /** 点検ルール (1 行 1 項目) */
  rules: string;
  /** お客様の気になる所 (メモにすぐ入れる言葉。1 行 1 つ) */
  concerns: string;
}

/** 社内のトークマニュアル・点検ルール (点検関連のスプレッドシート) の内容。事務への FAX はこの画面での記録に置き換えた */
export const DEFAULT_INSPECTION_GUIDE: InspectionGuide = {
  voicemail: [
    "〇年前にお世話になった畳屋の一畳屋です。",
    "定期点検のご連絡です。襖・障子・網戸の動きが悪い所、畳の段差等気になる所がありましたら、ご連絡ください。",
    "15分以内の調整が、無料サービスとなっております。前回したところ以外でも大丈夫です。御用の際はお気軽にご連絡ください。",
    "畳・ふすま・網戸のセール期間中です。今後とも一畳屋を、宜しくお願い致します。",
  ].join("\n"),
  talk: [
    "お客様の信頼を得るための点検の電話です。",
    "「何を言うか？」より「どんな話し方？」が大切です。",
    "予定表を確認して、お客様と点検の日程を決めます (この画面の「点検の予定を入れる」で予定表に登録)。",
    "カビは基本的にお客様に対処していただきます。ご希望があり、お客様でできなかったときは伺います。",
  ].join("\n"),
  rules: [
    "1 日にかける電話の目標件数を決めて、予定表に電話の時間を入れる",
    "つながらないお客様への 2 周目は店長の判断で",
    "点検が決まったら住所まで確認 (復唱) する",
    "点検・見積・受注になったら、その場で結果を選び、点検の予定・問い合わせを登録する",
    "不確定な内容 (TEL 待ち) は「かけ直し」にしておく",
    "点検に行く際に用意するもの: 見積道具・配布パンフ・領収書・おつり (後付けランナー・ローラーなどは多めに)",
    "2 枚程度までのローラー交換は現場で",
  ].join("\n"),
  concerns: [
    "網戸の動きが悪い",
    "網戸が外れた・付けられない",
    "網戸を見てほしい",
    "網戸の隙間が気になる",
    "カーテンの動きが悪い",
    "カーテンレール・フックが外れている",
    "畳がへこんでいる",
    "畳の上を歩くとギシギシ音がする",
    "畳の隙間・段差が気になる",
    "畳のシミを見てほしい",
    "裏返しできるか見てほしい",
    "障子の紙が剥がれている",
    "障子の動きが悪い",
    "襖の動きが悪い",
    "襖の取手が外れた",
    "建具の戸車・動きが悪い",
    "気になる所はないが、見に来てほしい",
  ].join("\n"),
};

export function readInspectionGuide(db: { settings?: AppSetting[] }): InspectionGuide & { custom: boolean } {
  const v = ((db.settings ?? []).find((s) => s.id === INSPECTION_GUIDE_ID)?.value ?? {}) as Partial<Record<keyof InspectionGuide, unknown>>;
  const pick = (k: keyof InspectionGuide) => (typeof v[k] === "string" && (v[k] as string).trim() ? (v[k] as string).slice(0, 4000) : DEFAULT_INSPECTION_GUIDE[k]);
  const custom = (Object.keys(DEFAULT_INSPECTION_GUIDE) as (keyof InspectionGuide)[]).some((k) => typeof v[k] === "string" && (v[k] as string).trim());
  return { voicemail: pick("voicemail"), talk: pick("talk"), rules: pick("rules"), concerns: pick("concerns"), custom };
}

export const guideLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

/* ------------------------------------------------------------------ */
/* 一覧の絞り込み                                                          */
/* ------------------------------------------------------------------ */

export type CallFilter = "todo" | "retry" | "done" | "booked" | "excluded" | "all";

export const CALL_FILTER: Record<CallFilter, string> = {
  todo: "未対応",
  retry: "かけ直し",
  done: "済み",
  booked: "点検・受注",
  excluded: "対象外",
  all: "すべて",
};

export function matchesFilter(c: Pick<InspectionCall, "status" | "attempts" | "eventId" | "inquiryId" | "orderId">, f: CallFilter): boolean {
  switch (f) {
    case "todo":
      return c.status === "todo";
    case "retry":
      return c.status === "retry";
    case "done":
      return c.status === "done";
    case "booked":
      return c.status !== "excluded" && (Boolean(c.eventId || c.inquiryId || c.orderId) || c.attempts.some((a) => a.result === "inspection" || a.result === "order"));
    case "excluded":
      return c.status === "excluded";
    default:
      return true;
  }
}

/** 一覧の並び: かけ直し・未対応を先に、同じ状態は最新売上日の古い順 (前回の施工から長いお客様が先) → 名前 */
export function compareCalls(a: InspectionCall, b: InspectionCall): number {
  const rank = (c: InspectionCall) => ({ retry: 0, todo: 1, done: 2, excluded: 3 })[c.status];
  return rank(a) - rank(b) || (a.lastSaleDate ?? "").localeCompare(b.lastSaleDate ?? "") || a.name.localeCompare(b.name, "ja");
}

/** 電話 1 回の記録の文 (変更履歴・一覧) */
export function attemptText(a: Pick<InspectionAttempt, "at" | "result" | "note">): string {
  return `${jstDay(a.at).replaceAll("-", "/")} ${jstTime(a.at)} ${INSPECTION_RESULT[a.result].label}${a.note ? ` (${a.note})` : ""}`;
}
