import type { Database, StoreId } from "@/lib/db/types";

/**
 * 請求書の明細の品名 → 勘定科目 (請求書の受信箱の振り分け。src/lib/bills/allocate.ts。import は型だけ)
 * ------------------------------------------------------------
 * - 対応表は settings の id = `bill_account_words` (1 行「言葉 = 科目」。上の行が先。管理者・本部が受信箱の設定で直す)。保存していなければ既定の表
 * - 送料・手数料・値引きの行は、その請求書のほかの明細 (同じ店舗・現場の前の行) と同じ店舗・科目にする (`followsNeighbor`)
 * - 人が受信箱で明細ごとに選んだ店舗・科目は、仕入先 × 品名で覚える (settings の id = `bill_line_memory`。次からその品名は同じ店舗・科目)
 */

export const ACCOUNT_WORDS_ID = "bill_account_words";
export const LINE_MEMORY_ID = "bill_line_memory";

export interface AccountWord {
  word: string;
  account: string;
}

/** 既定の対応表 (買掛一覧の科目。品名にこの言葉があればその科目) */
export const DEFAULT_ACCOUNT_WORDS: AccountWord[] = [
  { word: "畳表", account: "畳材料" },
  { word: "化学表", account: "畳材料" },
  { word: "い草", account: "畳材料" },
  { word: "イ草", account: "畳材料" },
  { word: "畳床", account: "畳材料" },
  { word: "畳縁", account: "畳材料" },
  { word: "ヘリ", account: "畳材料" },
  { word: "へり", account: "畳材料" },
  { word: "襖紙", account: "襖材料" },
  { word: "ふすま紙", account: "襖材料" },
  { word: "障子紙", account: "襖材料" },
  { word: "引手", account: "襖材料" },
  { word: "襖", account: "襖材料" },
  { word: "障子", account: "襖材料" },
  { word: "網戸", account: "襖材料" },
  { word: "カーテン", account: "カーテン材料" },
  { word: "レール", account: "カーテン材料" },
  { word: "ブラインド", account: "カーテン材料" },
  { word: "ロールスクリーン", account: "カーテン材料" },
  { word: "クロス", account: "リフォーム材料" },
  { word: "壁紙", account: "リフォーム材料" },
  { word: "フローリング", account: "リフォーム材料" },
  { word: "合板", account: "リフォーム材料" },
  { word: "ベニヤ", account: "リフォーム材料" },
  { word: "チラシ", account: "広告宣伝費" },
  { word: "折込", account: "広告宣伝費" },
  { word: "ポスティング", account: "広告宣伝費" },
  { word: "広告", account: "広告宣伝費" },
  { word: "テープ", account: "消耗品費" },
  { word: "手袋", account: "消耗品費" },
  { word: "軍手", account: "消耗品費" },
  { word: "電池", account: "消耗品費" },
  { word: "ゴミ袋", account: "消耗品費" },
  { word: "洗剤", account: "消耗品費" },
];

/** 送料・手数料・値引きなど、それだけでは店舗・科目の決まらない行 (同じ請求書のほかの明細に合わせる) */
const NEIGHBOR_RE = /送料|運賃|配送|宅急便|宅配|佐川|ヤマト|西濃|福山通運|梱包|荷造|手数料|値引|割引|調整|端数|代引/;
export const followsNeighbor = (name: string): boolean => NEIGHBOR_RE.test(name.normalize("NFKC"));

const norm = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[\s　]/g, "");

/** 文 → 対応表 (1 行「言葉 = 科目」。科目は使える科目だけ。誤りの行は errors) */
export function parseAccountWords(text: string, accounts: readonly string[]): { words: AccountWord[]; errors: string[] } {
  const words: AccountWord[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = line.match(/^(.+?)\s*[=＝→]\s*(.+)$/);
    if (!m) return void errors.push(`${i + 1} 行目: 「言葉 = 科目」の形で書いてください (${line.slice(0, 30)})`);
    const word = m[1].trim().slice(0, 40);
    const account = m[2].trim().normalize("NFKC");
    const hit = accounts.find((a) => a.normalize("NFKC") === account);
    if (!hit) return void errors.push(`${i + 1} 行目: 科目「${account}」は使えません`);
    words.push({ word, account: hit });
  });
  return { words: words.slice(0, 300), errors };
}

export const accountWordsText = (words: AccountWord[]): string => words.map((w) => `${w.word} = ${w.account}`).join("\n");

export function readAccountWords(db: Pick<Database, "settings">): AccountWord[] {
  const v = db.settings.find((s) => s.id === ACCOUNT_WORDS_ID)?.value as { words?: AccountWord[] } | undefined;
  return Array.isArray(v?.words) ? v!.words.filter((w) => w && typeof w.word === "string" && typeof w.account === "string") : DEFAULT_ACCOUNT_WORDS;
}

/** 品名の科目 (一番長く当たった言葉。allowed があればその中の科目だけ) */
export function accountOfWords(words: AccountWord[], name: string, allowed?: string[]): { account: string; word: string } | undefined {
  const n = norm(name);
  let best: AccountWord | undefined;
  for (const w of words) {
    const k = norm(w.word);
    if (!k || !n.includes(k)) continue;
    if (allowed && allowed.length && !allowed.includes(w.account)) continue;
    if (!best || k.length > norm(best.word).length) best = w;
  }
  return best ? { account: best.account, word: best.word } : undefined;
}

/* ---------------- 明細ごとに人が選んだ店舗・科目の覚え ---------------- */

export interface LineMemoryEntry {
  storeId: StoreId;
  account: string;
  by: string;
  at: string;
}

export const lineMemoryKey = (supplierId: string, name: string) => `${supplierId}|${name.normalize("NFKC").toLowerCase().replace(/[\s　()（）・\-‐ー]/g, "").slice(0, 40)}`;

export function readLineMemory(db: Pick<Database, "settings">): Record<string, LineMemoryEntry> {
  const v = db.settings.find((s) => s.id === LINE_MEMORY_ID)?.value as { items?: Record<string, LineMemoryEntry> } | undefined;
  return v?.items && typeof v.items === "object" ? v.items : {};
}

/** 覚える (mutate の中で呼ぶ。新しい 3,000 件まで) */
export function rememberLines(db: Pick<Database, "settings">, supplierId: string, rows: { name: string; storeId: StoreId; account: string }[], by: string, now: string): void {
  if (!rows.length) return;
  const items = { ...readLineMemory(db) };
  for (const r of rows) if (r.name.trim()) items[lineMemoryKey(supplierId, r.name)] = { storeId: r.storeId, account: r.account, by, at: now };
  const kept = Object.entries(items).sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, 3000);
  const value = { items: Object.fromEntries(kept) };
  const row = db.settings.find((s) => s.id === LINE_MEMORY_ID);
  if (row) Object.assign(row, { value, updatedBy: by, updatedAt: now });
  else db.settings.push({ id: LINE_MEMORY_ID, value, updatedBy: by, updatedAt: now });
}
