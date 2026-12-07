import type { Database, PaymentMethod, StoreId } from "@/lib/db/types";
import { nameKey, rowFingerprint } from "@/lib/statements/read";

/**
 * PayPay・カード (タイムズペイ) の取引と入金 (振込) の記録 (経理の第 2 段階)
 * ------------------------------------------------------------
 * 決済会社の取引の明細・入金の明細・PayPay のお知らせのメール・カードの加盟店控えから、決済 1 件 = CashlessTxn、
 * 銀行への入金 (振込) 1 回 = CashlessPayout を記録し、入金の記録 (payments) とひも付ける。表は増やさない (settings の行):
 * - cashless_txns:<取引の月 YYYY-MM> … 取引 (value.list)。取り込み直しても増えない (key = 取引番号、Excel で崩れた番号は 日時・金額・店舗 の印)
 * - cashless_payouts:<入金の月 YYYY-MM> … 入金 (振込)
 * - cashless_imports … 取込の記録 (新しい 200 件)
 * - cashless_slips:<撮影の月> … カードの加盟店控えから記録した入金 (承認番号・カードの下 4 桁。明細の取引とのひも付けに使う)
 * - cashless_slip_holds:<撮影の月> … 請求書の発行の前に撮影したカードの加盟店控え (請求書を発行したときに入金を記録する)
 * - cashless_settings … 決済会社の店舗・端末 → システムの店舗、手数料率
 * 取消・返金は元の取引から差し引き (effectiveAmount)、全額を取り消した取引は入金の記録が要らない。
 * import は型と statements/read.ts だけ (画面・サーバー・テストで共通)
 */

export type CashlessProvider = "paypay" | "card";
export const PROVIDER_LABEL: Record<CashlessProvider, string> = { paypay: "PayPay", card: "タイムズペイ (カード)" };
/** 支払方法 (入金の記録の method)。タイムズペイの電子マネー・QR は電子決済 */
export type CashlessMethod = Extract<PaymentMethod, "card" | "paypay">;
export const METHOD_LABEL: Record<CashlessMethod, string> = { card: "カード", paypay: "電子決済 (PayPay など)" };

export type TxnKind = "sale" | "refund" | "cancel";
export const TXN_KIND_LABEL: Record<TxnKind, string> = { sale: "売上", refund: "返金", cancel: "取消" };
export type TxnSource = "statement" | "mail" | "slip";
export const TXN_SOURCE_LABEL: Record<TxnSource, string> = { statement: "明細", mail: "メール", slip: "加盟店控え" };

export interface CashlessTxn {
  /** 決まった ID (最初の key から作る。取り込み直しても同じ) */
  id: string;
  provider: CashlessProvider;
  method: CashlessMethod;
  /** 同じ取引を見分ける印 (統合したときは複数) */
  keys: string[];
  /** 決済会社の取引番号 (Excel で指数の形に崩れた番号は入れない) */
  txnNo?: string;
  /** 承認番号 (カードの控え・明細にあれば) */
  approvalNo?: string;
  date: string;
  time?: string;
  /** 金額 (売上は正、返金・取消は負) */
  amount: number;
  kind: TxnKind;
  /** 明細に書かれた状態 (取引完了・売上・返金 など) */
  status?: string;
  /** 店舗の対応表のキー (決済会社 + 店舗名。src/lib/cashless/model.ts の storeKeyOf) */
  storeKey: string;
  storeName?: string;
  terminal?: string;
  brand?: string;
  cardLast4?: string;
  /** PayPay残高・一括・分割 など */
  payDetail?: string;
  /** 明細に書かれた手数料率 (%) */
  feeRate?: number;
  /** 明細に書かれた入金予定日 */
  payoutDate?: string;
  sources: TxnSource[];
  evidenceIds: string[];
  /** 取り込んだメール (同じメールを 2 回取り込まない) */
  mailKeys?: string[];
  /** 返金・取消の元の取引 */
  refOf?: string;
  /** 要確認 (メールで読めなかった項目など) */
  needsCheck?: string;
  /**
   * 自動で入金を記録・予約しない理由 (転送されたメール・決済の日時が読めなかったメール)。明細で確かめると消える
   */
  unsure?: string;
  /** ひも付けた入金の記録 */
  paymentId?: string;
  /**
   * auto = 入金の記録と自動でひも付け / manual = 手で選択 / record = 照合の画面で記録 / slip = 加盟店控え /
   * auto_record = その日の予定の案件に自動で記録 / hold = 予約した受注の請求書の発行のときに記録
   */
  linkedBy?: "auto" | "manual" | "record" | "slip" | "auto_record" | "hold";
  linkedAt?: string;
  /** 請求書の発行の前の受注の入金として予約 (請求書を発行したときに入金を記録する) */
  holdOrderId?: string;
  /** 予約した人・予約の仕方 (記録したあとも残す) */
  hold?: { orderId: string; by: "auto" | "manual"; userId: string; at: string; appliedAt?: string };
  /** 自動の記録・予約をもうしない (1 回自動で処理した・人が予約を外した。取り消した入金を自動で記録し直さないため) */
  autoDone?: string;
  /** 対応不要 (別の会社の取引・テストの決済など) */
  ignored?: { by: string; at: string; reason: string };
  /**
   * 以前の売上と人が決めた (CASHLESS_START より前の決済で、同じ額の請求書・受注の候補があっても別の売上。理由つき)。
   * 照合では請求書・受注の候補を出さず「以前の売上」にする
   */
  legacyBy?: { by: string; at: string; reason: string };
  /** 消し込んだ入金 (振込) */
  payoutId?: string;
  /**
   * 以前の売上 (CASHLESS_START より前で入金の記録のない取引) を入れた銀行への入金の消込 (payment_settlements の ID)。
   * 消込を取り消すと記録がなくなるので、印は消込の記録があるときだけ有効 (legacySettled)
   */
  legacySettleId?: string;
  createdAt: string;
}

/**
 * このシステムでカード・PayPay の入金を記録し始めた日 (本番の開始 2026-12-01)。
 * これより前の売上は以前のシステム (コンパス) で売上・売掛金に計上してあり、入金の記録 (請求書) がない。
 * 決済の明細のその取引は「以前の売上」として照合の問題にせず、銀行への入金の消込のときに 売掛金 (以前の分) を減らす
 */
export const CASHLESS_START = "2026-12-01";

export interface CashlessPayout {
  id: string;
  provider: CashlessProvider;
  /** 銀行口座に入った日 (入金日・振込日) */
  date: string;
  /** 振込金額 (実際の銀行入金額) */
  deposit: number;
  /** 明細の売上金額 (手数料を引く前) */
  gross?: number;
  /** 明細の手数料 (PayPay のサービスの内訳は サービス利用料 + その消費税) */
  fee?: number;
  /** 手数料のうち消費税 (PayPay のサービスの内訳の「サービス利用料の税」。画面に出すだけ) */
  feeTax?: number;
  /** 明細の振込手数料 (自動振込利用料など) */
  transferFee?: number;
  periodFrom?: string;
  periodTo?: string;
  count?: number;
  storeKey?: string;
  source: "statement" | "mail" | "manual";
  key: string;
  evidenceIds: string[];
  mailKeys?: string[];
  needsCheck?: string;
  note?: string;
  /** まとめて消し込んだ記録 (src/lib/settlements.ts の SettlementBatch.id) */
  settleId?: string;
  settledAt?: string;
  createdBy: string;
  createdAt: string;
}

export interface CashlessImportFile {
  name: string;
  /** paypay_txn / card_txn / payout / unknown */
  kind: string;
  provider?: CashlessProvider;
  rows: number;
  added: number;
  same: number;
  merged: number;
  payouts: number;
  period?: { from: string; to: string };
  evidenceId?: string;
  problems: string[];
}

export interface CashlessImport {
  id: string;
  at: string;
  by: string;
  files: CashlessImportFile[];
  /** 取り込んだあとに自動でひも付けた取引 */
  linked: number;
  /** その日の予定の案件に自動で入金を記録した取引 */
  recorded?: number;
  /** 請求書のまだない受注の入金として自動で予約した取引 */
  held?: number;
  /** 予約した決済を請求書の入金として記録した */
  applied?: number;
}

export interface CashlessSlip {
  id: string;
  paymentId: string;
  invoiceId: string;
  storeId: StoreId;
  date: string;
  time?: string;
  amount: number;
  approvalNo?: string;
  cardLast4?: string;
  brand?: string;
  terminal?: string;
  evidenceId?: string;
  by: string;
  at: string;
}

/** 請求書の発行の前に撮影したカードの加盟店控え (請求書を発行したときに、カードの入金と控えの記録 CashlessSlip を作る) */
export interface CashlessSlipHold {
  id: string;
  orderId: string;
  storeId: StoreId;
  date: string;
  time?: string;
  amount: number;
  approvalNo?: string;
  cardLast4?: string;
  brand?: string;
  terminal?: string;
  merchant?: string;
  evidenceId: string;
  by: string;
  at: string;
  /** 請求書の発行のときに記録した入金 */
  paymentId?: string;
  invoiceId?: string;
  appliedAt?: string;
  /** 取り消した (撮り間違い・別の案件の控えなど) */
  cancelled?: { by: string; at: string; reason: string };
}

export interface CashlessSettings {
  /** 決済会社の店舗 (storeKey) → システムの店舗。"" = まだ決めていない */
  stores: Record<string, StoreId>;
  /** PayPay の手数料率 (%)。既定 1.98 */
  paypayRate: number;
  /** PayPay の手数料率は税抜 (計算した手数料に消費税 10% を足す)。既定 true (PayPay の決済システム利用料 1.98% + 消費税) */
  paypayTax: boolean;
  /** カードの手数料率 (%)。空 = 実際の差額 (売上 − 振込金額) を手数料にする */
  cardRate?: number;
  /** カードの手数料率は税抜。既定 false (カードの決済手数料は非課税) */
  cardTax: boolean;
}

/** 手数料の消費税 (手数料率が税抜のとき) */
export const FEE_TAX_RATE = 0.1;

export const CASHLESS_SETTINGS_ID = "cashless_settings";
export const CASHLESS_IMPORTS_ID = "cashless_imports";
export const TXN_PREFIX = "cashless_txns:";
export const PAYOUT_PREFIX = "cashless_payouts:";
export const SLIP_PREFIX = "cashless_slips:";
export const SLIP_HOLD_PREFIX = "cashless_slip_holds:";
export const DEFAULT_PAYPAY_RATE = 1.98;

type Settings = Pick<Database, "settings">;
type Row = Database["settings"][number];

const listOf = <T>(db: Settings, prefix: string): T[] => {
  const out: T[] = [];
  for (const s of db.settings ?? []) {
    if (!s.id.startsWith(prefix)) continue;
    const list = (s.value as { list?: unknown })?.list;
    if (Array.isArray(list)) out.push(...(list as T[]));
  }
  return out;
};

function rowFor(db: Settings, id: string, userId: string, now: string): { list: unknown[] } {
  let row: Row | undefined = db.settings.find((s) => s.id === id);
  if (!row) {
    row = { id, value: { list: [] }, updatedBy: userId, updatedAt: now };
    db.settings.push(row);
  }
  const v = row.value as { list?: unknown[] };
  if (!Array.isArray(v.list)) row.value = { ...(row.value as object), list: [] };
  row.updatedBy = userId;
  row.updatedAt = now;
  return row.value as { list: unknown[] };
}

/** 行の更新の印 (中身を変えたら呼ぶ) */
export function touchRow(db: Settings, id: string, userId: string, now: string) {
  const row = db.settings.find((s) => s.id === id);
  if (row) {
    row.updatedBy = userId;
    row.updatedAt = now;
  }
}

export const txnRowId = (t: Pick<CashlessTxn, "date">) => `${TXN_PREFIX}${t.date.slice(0, 7)}`;
export const payoutRowId = (p: Pick<CashlessPayout, "date">) => `${PAYOUT_PREFIX}${p.date.slice(0, 7)}`;

export function cashlessTxns(db: Settings): CashlessTxn[] {
  return listOf<CashlessTxn>(db, TXN_PREFIX).filter((t) => t && typeof t.id === "string" && typeof t.date === "string" && Array.isArray(t.keys));
}
export function cashlessPayouts(db: Settings): CashlessPayout[] {
  return listOf<CashlessPayout>(db, PAYOUT_PREFIX).filter((p) => p && typeof p.id === "string" && typeof p.date === "string");
}
export function cashlessSlips(db: Settings): CashlessSlip[] {
  return listOf<CashlessSlip>(db, SLIP_PREFIX).filter((s) => s && typeof s.paymentId === "string");
}
export function cashlessSlipHolds(db: Settings): CashlessSlipHold[] {
  return listOf<CashlessSlipHold>(db, SLIP_HOLD_PREFIX).filter((h) => h && typeof h.id === "string" && typeof h.orderId === "string");
}
export function cashlessImports(db: Settings): CashlessImport[] {
  return listOf<CashlessImport>(db, CASHLESS_IMPORTS_ID).filter((x) => x && Array.isArray(x.files));
}

export function cashlessSettings(db: Settings): CashlessSettings {
  const v = (db.settings ?? []).find((s) => s.id === CASHLESS_SETTINGS_ID)?.value as Partial<CashlessSettings> | undefined;
  const rate = typeof v?.paypayRate === "number" && v.paypayRate >= 0 && v.paypayRate < 20 ? v.paypayRate : DEFAULT_PAYPAY_RATE;
  const card = typeof v?.cardRate === "number" && v.cardRate >= 0 && v.cardRate < 20 ? v.cardRate : undefined;
  return {
    stores: v?.stores && typeof v.stores === "object" ? { ...v.stores } : {},
    paypayRate: rate,
    paypayTax: typeof v?.paypayTax === "boolean" ? v.paypayTax : true,
    ...(card !== undefined ? { cardRate: card } : {}),
    cardTax: v?.cardTax === true,
  };
}

export function saveCashlessSettings(db: Settings, next: CashlessSettings, userId: string, now: string) {
  const row = db.settings.find((s) => s.id === CASHLESS_SETTINGS_ID);
  const value = { stores: next.stores, paypayRate: next.paypayRate, paypayTax: next.paypayTax, ...(next.cardRate !== undefined ? { cardRate: next.cardRate } : {}), cardTax: next.cardTax };
  if (row) Object.assign(row, { value, updatedBy: userId, updatedAt: now });
  else db.settings.push({ id: CASHLESS_SETTINGS_ID, value, updatedBy: userId, updatedAt: now });
}

export const feeRateOf = (set: CashlessSettings, provider: CashlessProvider): number | undefined => (provider === "paypay" ? set.paypayRate : set.cardRate);
/** 手数料率は税抜か (計算した手数料に消費税を足す) */
export const feeTaxOf = (set: CashlessSettings, provider: CashlessProvider): boolean => (provider === "paypay" ? set.paypayTax : set.cardTax);

/** 手数料率から計算した手数料 (税抜の率は消費税 10% を足す。率がなければ undefined)。画面とサーバーで共通 */
export function expectedFeeOf(rate: number | undefined, tax: boolean, gross: number): number | undefined {
  if (rate === undefined) return undefined;
  const fee = Math.round((gross * rate) / 100);
  // 消費税は 1 円未満を切り捨て (PayPay の入金の内訳の「サービス利用料の税」と同じ。2026-12-07 に 11/4・12/2 の入金で確かめた)
  return tax ? fee + Math.floor(fee * FEE_TAX_RATE) : fee;
}

/** 手数料率の書き方 (例: 1.98% + 消費税) */
export const feeRateLabel = (rate: number | undefined, tax: boolean): string => (rate === undefined ? "率の設定なし" : `${rate}%${tax ? " + 消費税" : ""}`);

/* ---------------- 店舗の対応 ---------------- */

/** 店舗の対応表のキー: 決済会社 + 店舗名 (名前の比べ方 nameKey)。店舗名がなければ店舗 ID・端末 */
export function storeKeyOf(provider: CashlessProvider, storeName?: string, fallback?: string): string {
  const k = nameKey(storeName) || nameKey(fallback) || "不明";
  return `${provider}:${k}`;
}

/** 取引の店舗 (対応表で決めた店舗。決めていなければ undefined) */
export const txnStore = (set: CashlessSettings, t: Pick<CashlessTxn, "storeKey">): StoreId | undefined => set.stores[t.storeKey] || undefined;

/**
 * 店舗の候補: 決済会社の店舗名に、システムの店舗の名前 (「中央店」など 2 文字以上) が 1 つだけ含まれていればその店舗。
 * 決まらなければ undefined (人が選ぶ)。会社の名前・空白・記号は外して比べる
 */
export function suggestStore(stores: { id: StoreId; name: string; shortName?: string; kind?: string }[], storeName: string | undefined, companyNames: string[] = []): StoreId | undefined {
  let key = nameKey(storeName);
  for (const c of companyNames) {
    const ck = nameKey(c);
    if (ck) key = key.split(ck).join("");
  }
  key = key.replace(/[0-9]+$/, "");
  if (!key) return undefined;
  const hits = stores.filter((s) => {
    const n = nameKey(s.name.split(/[・･]/)[0]);
    return n.length >= 2 && key.includes(n);
  });
  return hits.length === 1 ? hits[0].id : undefined;
}

/* ---------------- 取引の追加・統合 ---------------- */

export type NewTxn = Omit<CashlessTxn, "id" | "keys" | "sources" | "evidenceIds" | "createdAt"> & { key: string; source: TxnSource; evidenceId?: string; mailKey?: string };

export const txnIdOf = (key: string) => `ctx_${rowFingerprint([key])}`;

const sameMinute = (a?: string, b?: string) => !a || !b || a === b;

/**
 * 明細どうしの同じ決済 (同じ決済を、Excel で保存して取引番号の崩れた明細と、決済会社からそのまま保存した取引番号のある明細の両方で受け取った):
 * 片方だけに取引番号があり、同じ会社・種類・日・時刻 (両方にある)・金額・店舗 (と両方にあれば端末)。
 * 番号のない側の決済が番号のある決済とすでに組になっていれば (番号を入れた・番号のない印を足した) 使わない (1 対 1)
 */
function sameStatementDeal(t: CashlessTxn, n: NewTxn): boolean {
  if (!t.sources.includes("statement") || n.source !== "statement") return false;
  if (Boolean(t.txnNo) === Boolean(n.txnNo)) return false;
  if (t.provider !== n.provider || t.kind !== n.kind || t.date !== n.date || t.amount !== n.amount || t.storeKey !== n.storeKey) return false;
  if (!t.time || !n.time || t.time !== n.time) return false;
  if (t.terminal && n.terminal && t.terminal !== n.terminal) return false;
  // 番号のない明細 (Excel) の印 (paypay:fp: など) をもう持っている決済は、ほかの Excel の行と組にしない
  if (!n.txnNo && t.keys.some((k) => k.includes(":fp:"))) return false;
  return true;
}

/** 統合してよい (同じ決済をメールと明細の両方で受け取った): 同じ会社・日・金額・時刻 (両方あれば)・取引番号 (両方あれば) */
function sameDeal(a: Pick<CashlessTxn, "provider" | "date" | "time" | "amount" | "txnNo" | "kind">, b: Pick<CashlessTxn, "provider" | "date" | "time" | "amount" | "txnNo" | "kind">): boolean {
  if (a.provider !== b.provider || a.kind !== b.kind) return false;
  if (a.txnNo && b.txnNo) return a.txnNo === b.txnNo;
  return a.date === b.date && a.amount === b.amount && sameMinute(a.time, b.time);
}

const FILL: (keyof CashlessTxn)[] = ["txnNo", "approvalNo", "time", "status", "storeName", "terminal", "brand", "cardLast4", "payDetail", "feeRate", "payoutDate"];

function fillFrom(t: CashlessTxn, n: NewTxn): boolean {
  let changed = false;
  const rec = t as unknown as Record<string, unknown>;
  for (const k of FILL) {
    const v = (n as unknown as Record<string, unknown>)[k];
    if (v !== undefined && v !== "" && (rec[k] === undefined || rec[k] === "")) {
      rec[k] = v;
      changed = true;
    }
  }
  // 明細の店舗名は、メールで読んだ店舗名より確か
  if (n.source === "statement" && n.storeKey && t.storeKey !== n.storeKey && !t.sources.includes("statement")) {
    t.storeKey = n.storeKey;
    if (n.storeName) t.storeName = n.storeName;
    changed = true;
  }
  if (t.needsCheck && n.source === "statement") {
    delete t.needsCheck;
    changed = true;
  }
  if (t.unsure && n.source === "statement") {
    delete t.unsure;
    changed = true;
  }
  return changed;
}

/**
 * 取引を足す (mutate の中で呼ぶ)。同じ key の取引があれば足さない (足りない項目だけ入れる)。
 * メールで受け取った決済と明細の決済 (同じ会社・日・金額・時刻) は 1 件にまとめる。返金・取消の元の取引もここで決め直す
 */
export function upsertTxns(db: Settings, incoming: NewTxn[], userId: string, now: string): { added: CashlessTxn[]; same: number; merged: number } {
  const all = cashlessTxns(db);
  const byKey = new Map<string, CashlessTxn>();
  for (const t of all) for (const k of t.keys) byKey.set(k, t);
  const added: CashlessTxn[] = [];
  let same = 0;
  let merged = 0;
  for (const n of incoming) {
    const hit = byKey.get(n.key);
    if (hit) {
      same += 1;
      let changed = fillFrom(hit, n);
      if (n.evidenceId && !hit.evidenceIds.includes(n.evidenceId)) {
        hit.evidenceIds.push(n.evidenceId);
        changed = true;
      }
      if (!hit.sources.includes(n.source)) {
        hit.sources.push(n.source);
        changed = true;
      }
      if (n.mailKey && !(hit.mailKeys ?? []).includes(n.mailKey)) {
        (hit.mailKeys ??= []).push(n.mailKey);
        changed = true;
      }
      if (changed) touchRow(db, txnRowId(hit), userId, now);
      continue;
    }
    // メールと明細の同じ決済・取引番号のある明細と Excel で番号の崩れた明細の同じ決済
    const other =
      n.source === "statement"
        ? (all.find((t) => !t.sources.includes("statement") && sameDeal(t, n)) ?? all.find((t) => sameStatementDeal(t, n)))
        : all.find((t) => t.sources.includes("statement") && sameDeal(t, n) && !(t.mailKeys ?? []).length);
    if (other) {
      merged += 1;
      other.keys.push(n.key);
      byKey.set(n.key, other);
      fillFrom(other, n);
      if (n.evidenceId && !other.evidenceIds.includes(n.evidenceId)) other.evidenceIds.push(n.evidenceId);
      if (!other.sources.includes(n.source)) other.sources.push(n.source);
      if (n.mailKey) (other.mailKeys ??= []).push(n.mailKey);
      touchRow(db, txnRowId(other), userId, now);
      continue;
    }
    const { key, source, evidenceId, mailKey, ...rest } = n;
    const t: CashlessTxn = { ...rest, id: txnIdOf(key), keys: [key], sources: [source], evidenceIds: evidenceId ? [evidenceId] : [], ...(mailKey ? { mailKeys: [mailKey] } : {}), createdAt: now };
    for (const k of Object.keys(t) as (keyof CashlessTxn)[]) if (t[k] === undefined || t[k] === "") delete (t as unknown as Record<string, unknown>)[k];
    rowFor(db, txnRowId(t), userId, now).list.push(t);
    all.push(t);
    byKey.set(key, t);
    added.push(t);
  }
  resolveRefunds(db, userId, now);
  return { added, same, merged };
}

/**
 * 返金・取消の元の取引を決める: 同じ取引番号の売上 → なければ同じ会社・同じ店舗・同じ金額で、その日までの (120 日以内の) いちばん新しい売上
 * (すでにほかの返金で全額を取り消した売上は除く)
 */
export function resolveRefunds(db: Settings, userId: string, now: string) {
  const all = cashlessTxns(db);
  const sales = all.filter((t) => t.kind === "sale");
  const used = new Map<string, number>();
  for (const r of all) if (r.kind !== "sale" && r.refOf) used.set(r.refOf, (used.get(r.refOf) ?? 0) + r.amount);
  const left = (s: CashlessTxn) => s.amount + (used.get(s.id) ?? 0);
  for (const r of all) {
    if (r.kind === "sale" || (r.refOf && sales.some((s) => s.id === r.refOf))) continue;
    const want = -r.amount;
    const byNo = r.txnNo ? sales.find((s) => s.provider === r.provider && s.txnNo === r.txnNo) : undefined;
    const days = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000;
    const near =
      byNo ??
      sales
        .filter((s) => s.provider === r.provider && s.storeKey === r.storeKey && left(s) >= want && want > 0 && s.amount === want && days(s.date, r.date) >= 0 && days(s.date, r.date) <= 120)
        .sort((a, b) => b.date.localeCompare(a.date) || (b.time ?? "").localeCompare(a.time ?? ""))[0];
    if (!near) continue;
    r.refOf = near.id;
    used.set(near.id, (used.get(near.id) ?? 0) + r.amount);
    touchRow(db, txnRowId(r), userId, now);
  }
}

/** 返金・取消を差し引いた売上の額 (0 以下 = 全額を取り消した) */
export function effectiveAmounts(txns: CashlessTxn[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of txns) if (t.kind === "sale") out.set(t.id, t.amount);
  for (const t of txns) if (t.kind !== "sale" && t.refOf && out.has(t.refOf)) out.set(t.refOf, out.get(t.refOf)! + t.amount);
  return out;
}

/* ---------------- 入金 (振込) ---------------- */

export type NewPayout = Omit<CashlessPayout, "id" | "evidenceIds" | "createdAt" | "createdBy"> & { evidenceId?: string; mailKey?: string };

export const payoutIdOf = (key: string) => `cpo_${rowFingerprint([key])}`;

/** 入金 (振込) を足す。同じ key があれば、まだ消し込んでいなければ金額を入れ直す (消し込んだあとで違えば要確認) */
export function upsertPayouts(db: Settings, incoming: NewPayout[], userId: string, now: string): { added: CashlessPayout[]; same: number; updated: number } {
  const all = cashlessPayouts(db);
  const added: CashlessPayout[] = [];
  let same = 0;
  let updated = 0;
  for (const n of incoming) {
    const { evidenceId, mailKey, ...rest } = n;
    // 同じ入金: 同じ key、またはメールと明細で同じ会社・同じ日・同じ振込金額
    const hit = all.find((p) => p.key === n.key) ?? all.find((p) => p.provider === n.provider && p.date === n.date && p.deposit === n.deposit && p.source !== n.source && p.source !== "manual");
    if (hit) {
      same += 1;
      let changed = false;
      if (evidenceId && !hit.evidenceIds.includes(evidenceId)) {
        hit.evidenceIds.push(evidenceId);
        changed = true;
      }
      if (mailKey && !(hit.mailKeys ?? []).includes(mailKey)) {
        (hit.mailKeys ??= []).push(mailKey);
        changed = true;
      }
      const diff = hit.deposit !== n.deposit || (n.gross !== undefined && hit.gross !== n.gross) || (n.fee !== undefined && hit.fee !== n.fee);
      if (diff && hit.key === n.key) {
        if (hit.settleId) hit.needsCheck = `消し込んだあとに届いた明細の金額が違います (振込金額 ${n.deposit.toLocaleString("ja-JP")} 円)`;
        else Object.assign(hit, { deposit: n.deposit, gross: n.gross ?? hit.gross, fee: n.fee ?? hit.fee, feeTax: n.feeTax ?? hit.feeTax, transferFee: n.transferFee ?? hit.transferFee, count: n.count ?? hit.count, periodFrom: n.periodFrom ?? hit.periodFrom, periodTo: n.periodTo ?? hit.periodTo });
        for (const k of Object.keys(hit) as (keyof CashlessPayout)[]) if (hit[k] === undefined) delete (hit as unknown as Record<string, unknown>)[k];
        updated += 1;
        changed = true;
      } else {
        for (const k of ["gross", "fee", "feeTax", "transferFee", "periodFrom", "periodTo", "count"] as const) {
          if (hit[k] === undefined && n[k] !== undefined) {
            (hit as unknown as Record<string, unknown>)[k] = n[k];
            changed = true;
          }
        }
        if (hit.needsCheck && n.source === "statement" && !diff) {
          delete hit.needsCheck;
          changed = true;
        }
      }
      if (changed) touchRow(db, payoutRowId(hit), userId, now);
      continue;
    }
    const p: CashlessPayout = { ...rest, id: payoutIdOf(n.key), evidenceIds: evidenceId ? [evidenceId] : [], ...(mailKey ? { mailKeys: [mailKey] } : {}), createdBy: userId, createdAt: now };
    for (const k of Object.keys(p) as (keyof CashlessPayout)[]) if (p[k] === undefined || p[k] === "") delete (p as unknown as Record<string, unknown>)[k];
    rowFor(db, payoutRowId(p), userId, now).list.push(p);
    all.push(p);
    added.push(p);
  }
  return { added, same, updated };
}

/**
 * 入金 (振込) と、その入金の取引の明細を組にする (PayPay の入金データのダウンロード = 入金 1 回の「サービスの内訳」と、その入金に入った取引の明細のファイル):
 * まだ消し込んでいない入金のうち、売上額 (gross) があり、入金日の決まった取引がまだないものごとに、
 * 明細のファイル (証憑) ごとの取引 (入金日の決まっていない・その入金日より前の取引) の 売上の合計 (返金・取消を差し引く) と 売上の件数 (入金に取引回数があれば) が
 * 入金と同じものが 1 組だけなら、その取引に入金日 (payoutDate) を入れ、入金に取引の期間を入れる (消込の画面の初めの選択・期間)。
 * 決まらなければ何もしない (消込の画面で取引を選ぶ)。組にした入金の数を返す
 */
export function pairPayoutTxns(db: Settings, userId: string, now: string): number {
  const all = cashlessTxns(db);
  // 消込の記録 (src/lib/settlements.ts の SETTLEMENTS_ID。このファイルは型と statements/read.ts だけを import するため id を書く)
  const settled = new Set(((db.settings ?? []).find((x) => x.id === "payment_settlements")?.value as { list?: { id: string }[] } | undefined)?.list?.map((b) => b.id) ?? []);
  let paired = 0;
  for (const p of cashlessPayouts(db)) {
    if (p.gross === undefined || (p.settleId && settled.has(p.settleId))) continue;
    if (all.some((t) => t.provider === p.provider && t.payoutDate === p.date)) continue;
    // 明細のファイル (証憑) ごとの取引。同じ取引の組 (同じファイルを 2 回保存したなど) は 1 つに数える
    const groups = new Map<string, CashlessTxn[]>();
    for (const t of all) {
      if (t.provider !== p.provider || !t.sources.includes("statement") || t.payoutDate || t.ignored || t.date >= p.date) continue;
      for (const e of t.evidenceIds) groups.set(e, [...(groups.get(e) ?? []), t]);
    }
    const fits = new Map<string, CashlessTxn[]>();
    for (const list of groups.values()) {
      const sales = list.filter((t) => t.kind === "sale");
      const net = list.reduce((a, t) => a + t.amount, 0);
      if (!sales.length || net !== p.gross || (p.count !== undefined && sales.length !== p.count)) continue;
      fits.set(list.map((t) => t.id).sort().join("+"), list);
    }
    if (fits.size !== 1) continue;
    const list = [...fits.values()][0];
    for (const t of list) {
      t.payoutDate = p.date;
      touchRow(db, txnRowId(t), userId, now);
    }
    const dates = list.map((t) => t.date).sort();
    if (!p.periodFrom && !p.periodTo) Object.assign(p, { periodFrom: dates[0], periodTo: dates[dates.length - 1] });
    touchRow(db, payoutRowId(p), userId, now);
    paired += 1;
  }
  return paired;
}

export function removePayout(db: Settings, id: string, userId: string, now: string): CashlessPayout | undefined {
  for (const s of db.settings) {
    if (!s.id.startsWith(PAYOUT_PREFIX)) continue;
    const v = s.value as { list?: CashlessPayout[] };
    const i = v.list?.findIndex((p) => p.id === id) ?? -1;
    if (i >= 0 && v.list) {
      const [p] = v.list.splice(i, 1);
      s.updatedBy = userId;
      s.updatedAt = now;
      return p;
    }
  }
  return undefined;
}

export function recordImport(db: Settings, imp: CashlessImport, userId: string, now: string) {
  const v = rowFor(db, CASHLESS_IMPORTS_ID, userId, now) as { list: CashlessImport[] };
  v.list.unshift(imp);
  if (v.list.length > 200) v.list.length = 200;
}

export function addSlip(db: Settings, slip: CashlessSlip, userId: string, now: string) {
  rowFor(db, `${SLIP_PREFIX}${slip.at.slice(0, 7)}`, userId, now).list.push(slip);
}

export function addSlipHold(db: Settings, hold: CashlessSlipHold, userId: string, now: string) {
  rowFor(db, `${SLIP_HOLD_PREFIX}${hold.at.slice(0, 7)}`, userId, now).list.push(hold);
}
export const touchSlipHold = (db: Settings, h: CashlessSlipHold, userId: string, now: string) => touchRow(db, `${SLIP_HOLD_PREFIX}${h.at.slice(0, 7)}`, userId, now);

/** 自動で入金を記録・予約してはいけない取引 (転送されたメール・日時の読めなかったメール。以前の取引は要確認の文から) */
export function isUnsureTxn(t: Pick<CashlessTxn, "unsure" | "needsCheck" | "sources">): boolean {
  if (t.unsure) return true;
  return !t.sources.includes("statement") && /差出人が PayPay|日時が読めなかった/.test(t.needsCheck ?? "");
}

/** 取引 1 件を書き換えたら呼ぶ (行の更新の印) */
export const touchTxn = (db: Settings, t: CashlessTxn, userId: string, now: string) => touchRow(db, txnRowId(t), userId, now);
export const touchPayout = (db: Settings, p: CashlessPayout, userId: string, now: string) => touchRow(db, payoutRowId(p), userId, now);
