import type { AppSetting } from "@/lib/db/types";
import { CASH_IN_ACCOUNTS, CASH_OUT_ACCOUNTS, EXPENSE_ACCOUNTS } from "@/lib/constants";

/**
 * 現金出納帳の勘定科目・摘要のマスター (お客様のご要望 2026-12-01「■2 現金出納帳」:
 * 勘定科目を選ぶと、その科目の摘要が候補に出る。勘定科目・摘要は画面で登録・追加・変更できる)
 * ------------------------------------------------------------
 * settings の id = cash_accounts (表は増やさない)。入金の科目と出金の科目を分けて持つ。
 * - 既定の科目 (constants.ts の CASH_IN_ACCOUNTS・CASH_OUT_ACCOUNTS・EXPENSE_ACCOUNTS) は名前を変えない・消さない
 *   (自動の記帳と会計データの仕訳 = accounting.ts の cashAccounts が名前で見分けるため)。表示しない (hidden)・並び・摘要は変えられる
 * - 追加した科目は名前の変更・削除ができる。一度使った名前は known に残し、会計データでは科目名をそのまま勘定科目にする
 * - 記帳済みの行の科目は書き換えない (名前を変えても過去の行はそのまま)
 * import は型と定数だけ (画面・サーバー・テストで共通)
 */

export const CASH_ACCOUNTS_ID = "cash_accounts";

export type CashDirection = "in" | "out";

export interface CashAccountDef {
  /** 既定の科目 = 科目名 / 追加した科目 = "acc_…" */
  id: string;
  name: string;
  builtin?: boolean;
  /** 記帳の選択肢に出さない (いまは使わない科目。過去の行・会計データはそのまま) */
  hidden?: boolean;
  /** 摘要の候補 (上から順に出す) */
  descriptions: string[];
}

export interface CashAccountMaster {
  in: CashAccountDef[];
  out: CashAccountDef[];
  /** これまでに追加した科目の名前 (会計データの仕訳で科目名をそのまま使う。消した科目の過去の行のため) */
  known: { in: string[]; out: string[] };
}

export const ACCOUNT_NAME_MAX = 40;
export const DESCRIPTION_MAX = 60;
export const DESCRIPTIONS_PER_ACCOUNT = 50;
export const ACCOUNTS_PER_DIRECTION = 80;

/** 既定の摘要の候補 (はじめの例。画面で消せる) */
const DEFAULT_DESCRIPTIONS: Record<string, string[]> = {
  "売掛金回収 (現金入金)": ["請求書の集金", "店頭でのお支払い"],
  小口現金補充: ["本部から小口現金を補充"],
  銀行引出: ["銀行から引き出し"],
  銀行預入: ["売上金を銀行へ預け入れ"],
  小口現金返却: ["小口現金を本部へ返却"],
  "仕入 (現金払い)": ["材料の現金購入"],
  消耗品費: ["事務用品", "清掃用品", "作業用品"],
  "車両費 (ガソリン代)": ["ガソリン代", "洗車代"],
  旅費交通費: ["駐車料金", "高速道路料金"],
  通信費: ["切手代", "レターパック", "はがき代"],
  接待交際費: ["手土産代"],
  会議費: ["打合せの飲み物代"],
  荷造運賃: ["宅配便の送料"],
  支払手数料: ["振込手数料"],
  租税公課: ["収入印紙"],
  福利厚生費: ["お茶・コーヒー代"],
  新聞図書費: ["新聞代"],
};

/** 既定の科目の並び。入金は手入力でよく使う「小口現金補充」を先頭に (以前の画面の初期値と同じ) */
const BUILTIN_IN: readonly string[] = [CASH_IN_ACCOUNTS[1], CASH_IN_ACCOUNTS[2], CASH_IN_ACCOUNTS[0], CASH_IN_ACCOUNTS[3], CASH_IN_ACCOUNTS[4]];
const BUILTIN_OUT: readonly string[] = [...CASH_OUT_ACCOUNTS, ...EXPENSE_ACCOUNTS];

export const builtinNames = (d: CashDirection): readonly string[] => (d === "in" ? BUILTIN_IN : BUILTIN_OUT);

const builtinDef = (name: string): CashAccountDef => ({ id: name, name, builtin: true, descriptions: [...(DEFAULT_DESCRIPTIONS[name] ?? [])] });

export function defaultCashAccounts(): CashAccountMaster {
  return { in: BUILTIN_IN.map(builtinDef), out: BUILTIN_OUT.map(builtinDef), known: { in: [], out: [] } };
}

const clip = (s: unknown, n: number) => String(s ?? "").normalize("NFC").replace(/[\s　]+/g, " ").trim().slice(0, n);

function cleanDescriptions(list: unknown): string[] {
  const out: string[] = [];
  for (const raw of Array.isArray(list) ? list : typeof list === "string" ? list.split(/\r?\n/) : []) {
    const d = clip(raw, DESCRIPTION_MAX);
    if (d && !out.includes(d)) out.push(d);
    if (out.length >= DESCRIPTIONS_PER_ACCOUNT) break;
  }
  return out;
}

/**
 * 保存されている値・画面から送られた値をそろえる。既定の科目は必ず入れ (足りなければ末尾に)、名前は既定のまま。
 * 追加した科目は名前が空なら外す。同じ向きの中で同じ名前は 1 つ目だけ (エラーは errors に)
 */
export function cleanCashAccounts(input: unknown, opts: { newId?: () => string; prev?: CashAccountMaster } = {}): { master: CashAccountMaster; errors: string[] } {
  const v = input && typeof input === "object" ? (input as Partial<Record<CashDirection | "known", unknown>>) : {};
  const errors: string[] = [];
  const prevKnown = opts.prev?.known ?? { in: [], out: [] };
  const known = { in: [...prevKnown.in], out: [...prevKnown.out] };
  const dir = (d: CashDirection): CashAccountDef[] => {
    const builtins = builtinNames(d);
    const rows: CashAccountDef[] = [];
    const seen = new Set<string>();
    const list = Array.isArray(v[d]) ? (v[d] as unknown[]) : [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const r = raw as Partial<CashAccountDef>;
      const id = clip(r.id, 60);
      const isBuiltin = builtins.includes(id);
      const name = isBuiltin ? id : clip(r.name, ACCOUNT_NAME_MAX);
      if (!name) continue;
      if (seen.has(name)) {
        errors.push(`${d === "in" ? "入金" : "出金"}の科目「${name}」が 2 つあります。`);
        continue;
      }
      // 追加した科目に既定の科目と同じ名前は付けない (会計データで見分けられなくなる)
      if (!isBuiltin && builtins.includes(name)) {
        errors.push(`「${name}」は既定の科目の名前です。別の名前にしてください。`);
        continue;
      }
      seen.add(name);
      const def: CashAccountDef = { id: isBuiltin ? id : /^acc_[\w-]{4,40}$/.test(id) ? id : (opts.newId?.() ?? `acc_${Math.random().toString(36).slice(2, 12)}`), name, descriptions: cleanDescriptions(r.descriptions) };
      if (isBuiltin) def.builtin = true;
      else if (!known[d].includes(name)) known[d].push(name);
      if (r.hidden) def.hidden = true;
      rows.push(def);
    }
    // 消された・届かなかった既定の科目は末尾に戻す (前の状態があればその摘要・表示)
    for (const name of builtins) {
      if (seen.has(name)) continue;
      const prev = opts.prev?.[d].find((x) => x.id === name);
      rows.push(prev ? { ...prev, builtin: true, name } : builtinDef(name));
      seen.add(name);
    }
    if (rows.length > ACCOUNTS_PER_DIRECTION) errors.push(`${d === "in" ? "入金" : "出金"}の科目は ${ACCOUNTS_PER_DIRECTION} 個までです。`);
    return rows;
  };
  const master: CashAccountMaster = { in: dir("in"), out: dir("out"), known };
  return { master, errors };
}

/** settings から読む (なければ既定) */
export function cashAccountsOf(settings: Pick<AppSetting, "id" | "value">[] | undefined): CashAccountMaster {
  const v = (settings ?? []).find((s) => s.id === CASH_ACCOUNTS_ID)?.value;
  if (!v || typeof v !== "object") return defaultCashAccounts();
  const known = (v as { known?: Partial<CashAccountMaster["known"]> }).known;
  const prev: CashAccountMaster = { in: [], out: [], known: { in: Array.isArray(known?.in) ? known.in.map(String) : [], out: Array.isArray(known?.out) ? known.out.map(String) : [] } };
  return cleanCashAccounts(v, { prev }).master;
}

/** 記帳の選択肢 (表示する科目。current = 修正する行の今の科目 = 表示しない・消した科目でも選べるように) */
export function accountChoices(master: CashAccountMaster, d: CashDirection, current?: string): CashAccountDef[] {
  const list = master[d].filter((a) => !a.hidden);
  if (current && !list.some((a) => a.name === current)) {
    const found = master[d].find((a) => a.name === current);
    list.unshift(found ? { ...found, hidden: false } : { id: current, name: current, descriptions: [] });
  }
  return list;
}

/** 手入力の記帳で選べる科目か (修正の行は今の科目もよい) */
export function isSelectableAccount(master: CashAccountMaster, d: CashDirection, account: string, current?: string): boolean {
  if (!account) return false;
  if (current && account === current) return true;
  return master[d].some((a) => a.name === account && !a.hidden);
}

/** 追加した科目 (いま・以前) か。会計データの仕訳で科目名をそのまま勘定科目にする */
export function isCustomAccount(master: CashAccountMaster, d: CashDirection, account: string): boolean {
  if (builtinNames(d).includes(account)) return false;
  return master.known[d].includes(account) || master[d].some((a) => !a.builtin && a.name === account);
}

/**
 * 科目ごとの最近の摘要 (この店舗の手入力の行。マスターにないもの。新しい順に max 件)。
 * 画面の候補に「最近」として出す
 */
export function recentDescriptions(
  entries: { storeId: string; direction: CashDirection; account: string; description: string; source: string; date: string; createdAt: string }[],
  storeId: string,
  d: CashDirection,
  master: CashAccountMaster,
  max = 5,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const inMaster = new Map(master[d].map((a) => [a.name, new Set(a.descriptions)]));
  const rows = entries
    .filter((e) => e.storeId === storeId && e.direction === d && e.source === "manual" && e.description?.trim())
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  for (const e of rows) {
    const desc = e.description.trim();
    if (inMaster.get(e.account)?.has(desc)) continue;
    const list = (out[e.account] ??= []);
    if (list.length < max && !list.includes(desc)) list.push(desc);
  }
  return out;
}

/** 変更の要約 (変更履歴) */
export function describeMasterChange(before: CashAccountMaster, after: CashAccountMaster): string[] {
  const lines: string[] = [];
  for (const d of ["in", "out"] as const) {
    const label = d === "in" ? "入金" : "出金";
    const b = new Map(before[d].map((a) => [a.id, a]));
    const a = new Map(after[d].map((x) => [x.id, x]));
    for (const x of after[d]) {
      const prev = b.get(x.id);
      if (!prev) lines.push(`${label}の科目「${x.name}」を追加`);
      else {
        if (prev.name !== x.name) lines.push(`${label}の科目「${prev.name}」→「${x.name}」`);
        if (Boolean(prev.hidden) !== Boolean(x.hidden)) lines.push(`${label}の科目「${x.name}」を${x.hidden ? "表示しない" : "表示する"}`);
        if (prev.descriptions.join("\n") !== x.descriptions.join("\n")) lines.push(`${label}の科目「${x.name}」の摘要 (${prev.descriptions.length} → ${x.descriptions.length} 件)`);
      }
    }
    for (const x of before[d]) if (!a.has(x.id)) lines.push(`${label}の科目「${x.name}」を削除`);
    const order = (list: CashAccountDef[], other: Map<string, CashAccountDef>) => list.filter((x) => other.has(x.id)).map((x) => x.id).join("|");
    if (order(before[d], a) !== order(after[d], b)) lines.push(`${label}の科目の並び`);
  }
  return lines;
}
