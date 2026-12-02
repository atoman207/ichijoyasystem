import { ACCOUNT_NAME_MAX, DESCRIPTION_MAX, DESCRIPTIONS_PER_ACCOUNT, type CashAccountDef, type CashDirection } from "@/lib/cash-accounts";

/**
 * これまでの現金出納帳 (スプレッドシート・Excel・CSV) から、使っていた勘定科目と摘要を候補として引き継ぐ
 * (お客様のご要望 2026-12-02「これまで使用していた勘定科目・摘要を候補として引き継ぎたい」)
 * ------------------------------------------------------------
 * 読むのは「科目」と「摘要」の列だけ (金額・残高・日付は取り込まない。記帳はしない)。
 * - 見出しの行 = 「科目」(勘定科目) と「摘要」のある行。入金 / 出金 の金額の列があれば、どちらに金額があるかで入金・出金を分ける
 * - 科目の名前が今の科目と同じ (かっこ書き・空白の違いは同じとみなす) ならその科目の摘要に足し、なければ新しい科目にする
 * - 摘要は使った回数の多い順。1 回だけの摘要 (お客様のお名前など) は、候補が少ない科目だけに入れる
 * 画面では取り込んだ結果を編集の欄に入れるだけで、「保存する」を押すまで登録しない
 * import は型と定数だけ (画面・サーバー・テストで共通)
 */

export interface ImportedPair {
  /** 金額の列から分かった向き (分からなければ undefined) */
  direction?: CashDirection;
  account: string;
  description: string;
  count: number;
}

export interface ImportRead {
  pairs: ImportedPair[];
  /** 読んだシート (見出しの行が見つかったもの) と行数 */
  sheets: { name: string; rows: number }[];
  /** 見出しが見つからなかったシート */
  skipped: string[];
}

const norm = (s: unknown) => String(s ?? "").normalize("NFKC").replace(/[\s　]+/g, " ").trim();
const ACCOUNT_HEAD = /科目/;
const DESC_HEAD = /摘要/;
const DESC_HEAD_LOOSE = /内容|備考|適用/;
const IN_HEAD = /入金|収入|受入|預り/;
const OUT_HEAD = /出金|支出|支払/;
/** 科目の欄にあっても科目ではない言葉 (繰越・合計の行) */
const NOT_ACCOUNT = /繰越|合計|小計|^計$|残高|^科目$|勘定科目/;
const amountOf = (s: unknown) => {
  const n = Number(norm(s).replace(/[,¥円\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

/** 1 つのシート (行 × 列の文字) から 科目・摘要 の組を数える。見出しがなければ null */
export function readCashbookSheet(rows: string[][]): ImportedPair[] | null {
  let head = -1;
  let colAccount = -1;
  let colDesc = -1;
  let colIn = -1;
  let colOut = -1;
  for (let i = 0; i < Math.min(rows.length, 30) && head < 0; i++) {
    const cells = rows[i].map(norm);
    const a = cells.findIndex((c) => ACCOUNT_HEAD.test(c) && c.length <= 12);
    if (a < 0) continue;
    let d = cells.findIndex((c, j) => j !== a && DESC_HEAD.test(c) && c.length <= 12);
    if (d < 0) d = cells.findIndex((c, j) => j !== a && DESC_HEAD_LOOSE.test(c) && c.length <= 12);
    if (d < 0) continue;
    head = i;
    colAccount = a;
    colDesc = d;
    colIn = cells.findIndex((c, j) => j !== a && j !== d && IN_HEAD.test(c) && c.length <= 12);
    colOut = cells.findIndex((c, j) => j !== a && j !== d && OUT_HEAD.test(c) && c.length <= 12);
  }
  if (head < 0) return null;
  const counts = new Map<string, ImportedPair>();
  for (let i = head + 1; i < rows.length; i++) {
    const r = rows[i];
    const account = norm(r[colAccount]).slice(0, ACCOUNT_NAME_MAX);
    if (!account || NOT_ACCOUNT.test(account) || /^[\d,.\-]+$/.test(account)) continue;
    const description = norm(r[colDesc]).slice(0, DESCRIPTION_MAX);
    if (/繰越/.test(description)) continue;
    const inAmt = colIn >= 0 ? amountOf(r[colIn]) : 0;
    const outAmt = colOut >= 0 ? amountOf(r[colOut]) : 0;
    const direction: CashDirection | undefined = inAmt > 0 && !(outAmt > 0) ? "in" : outAmt > 0 && !(inAmt > 0) ? "out" : undefined;
    const key = `${direction ?? ""}\u0000${account}\u0000${description}`;
    const hit = counts.get(key);
    if (hit) hit.count += 1;
    else counts.set(key, { direction, account, description, count: 1 });
  }
  return [...counts.values()];
}

/** 何枚かのシートをまとめて読む (月ごとのシート・店舗ごとのシートの出納帳) */
export function readCashbookSheets(sheets: { name: string; rows: string[][] }[]): ImportRead {
  const total = new Map<string, ImportedPair>();
  const read: ImportRead["sheets"] = [];
  const skipped: string[] = [];
  for (const s of sheets) {
    const pairs = readCashbookSheet(s.rows);
    if (!pairs) {
      skipped.push(s.name);
      continue;
    }
    read.push({ name: s.name, rows: pairs.reduce((a, p) => a + p.count, 0) });
    for (const p of pairs) {
      const key = `${p.direction ?? ""}\u0000${p.account}\u0000${p.description}`;
      const hit = total.get(key);
      if (hit) hit.count += p.count;
      else total.set(key, { ...p });
    }
  }
  return { pairs: [...total.values()], sheets: read, skipped };
}

/** 科目の名前の比べ方: かっこ書き・空白・「費」の前後の違いを除いた形 */
const baseName = (s: string) => norm(s).replace(/[((][^))]*[))]/g, "").replace(/\s+/g, "");

/** これまでの出納帳でよく使う書き方 → 既定の科目 (向きごと) */
const ALIASES: Record<CashDirection, Record<string, string>> = {
  in: { 売掛金: "売掛金回収 (現金入金)", 売掛金回収: "売掛金回収 (現金入金)", 売掛回収: "売掛金回収 (現金入金)", 普通預金: "銀行引出", 預金: "銀行引出", 預金引出: "銀行引出", 小口現金: "小口現金補充" },
  out: { 普通預金: "銀行預入", 預金: "銀行預入", 預金預入: "銀行預入", 仕入: "仕入 (現金払い)", 仕入高: "仕入 (現金払い)", 車両費: "車両費 (ガソリン代)", 小口現金: "小口現金返却" },
};

type Lists = Record<CashDirection, CashAccountDef[]>;

export interface ImportMerge {
  lists: Lists;
  /** 新しく足した科目 */
  addedAccounts: { direction: CashDirection; name: string }[];
  /** 摘要を足した科目 → 足した数 */
  addedDescriptions: { direction: CashDirection; name: string; count: number }[];
  /** 入金・出金が金額から分からず、出金の科目として扱った科目 */
  guessed: string[];
}

/** 候補が少ない科目には 1 回だけの摘要も入れる (この数まで) */
const FILL_TO = 10;

/**
 * 読み取った 科目・摘要 を、いまの科目の一覧に足す (保存はしない。画面の編集の欄に入れる)。
 * いまある科目・摘要・並びは変えず、ない科目は末尾に、ない摘要は科目の摘要の末尾に足す
 */
export function mergeImported(current: Lists, pairs: ImportedPair[], newId: () => string = () => `new_${Math.random().toString(36).slice(2, 10)}`): ImportMerge {
  const lists: Lists = { in: current.in.map((a) => ({ ...a, descriptions: [...a.descriptions] })), out: current.out.map((a) => ({ ...a, descriptions: [...a.descriptions] })) };
  const addedAccounts: ImportMerge["addedAccounts"] = [];
  const added = new Map<CashAccountDef, { direction: CashDirection; count: number }>();
  const guessed = new Set<string>();
  const find = (d: CashDirection, name: string) => {
    const alias = ALIASES[d][baseName(name)];
    return lists[d].find((a) => a.name === name) ?? (alias ? lists[d].find((a) => a.name === alias) : undefined) ?? lists[d].find((a) => baseName(a.name) === baseName(name));
  };
  // 科目ごとにまとめる (向きが分からない行は、名前が今の科目にあればその向き、なければ出金)
  const groups = new Map<string, { direction: CashDirection; account: string; descs: Map<string, number> }>();
  for (const p of pairs) {
    let d = p.direction;
    if (!d) {
      d = find("out", p.account) ? "out" : find("in", p.account) ? "in" : "out";
      if (!find(d, p.account)) guessed.add(p.account);
    }
    const key = `${d}\u0000${baseName(p.account)}`;
    const g = groups.get(key) ?? groups.set(key, { direction: d, account: p.account, descs: new Map() }).get(key)!;
    if (p.description) g.descs.set(p.description, (g.descs.get(p.description) ?? 0) + p.count);
  }
  for (const g of groups.values()) {
    let def = find(g.direction, g.account);
    if (!def) {
      def = { id: newId(), name: g.account, descriptions: [] };
      lists[g.direction].push(def);
      addedAccounts.push({ direction: g.direction, name: g.account });
    }
    const ranked = [...g.descs.entries()].sort((a, b) => b[1] - a[1]);
    let n = 0;
    for (const [desc, count] of ranked) {
      if (def.descriptions.length >= DESCRIPTIONS_PER_ACCOUNT) break;
      if (def.descriptions.includes(desc)) continue;
      if (count < 2 && def.descriptions.length >= FILL_TO) continue;
      def.descriptions.push(desc);
      n += 1;
    }
    if (n) added.set(def, { direction: g.direction, count: n });
  }
  return {
    lists,
    addedAccounts,
    addedDescriptions: [...added.entries()].map(([def, v]) => ({ direction: v.direction, name: def.name, count: v.count })),
    guessed: [...guessed].filter((name) => addedAccounts.some((a) => a.name === name)),
  };
}
