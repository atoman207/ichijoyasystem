import type { Database, Store, StoreId } from "@/lib/db/types";
import { fmtFax, isValidFax, normFax } from "./numbers";

/**
 * 店舗の FAX 番号 (お客様のご要望 2026-12-08「■8 FAX 受信時の運用」)
 * ------------------------------------------------------------
 * 受信 FAX がどの店舗あてかは、届いた番号 (FAX サービスの着信番号) をこの一覧に照らして決める。
 * 番号で決まらないときは 発注書・案件・お客様の店舗 → 書類に書かれた宛先 (AI の読み取り) の順で決め、
 * それでも決まらない FAX は本部の「振り分け待ち」にして、本部・管理者が店舗に振り分ける (src/lib/fax/inbound.ts)。
 * 送信のときの自社の番号 (送信元の店舗の番号) にも使う。番号は settings の id = fax_lines に持ち、
 * FAX 送受信 →「番号の台帳」で本部・管理者が変える (店舗の番号をコードに書かない)。import は型と numbers.ts だけ (テストで直接読む)
 */

export const FAX_LINES_ID = "fax_lines";

export interface FaxLine {
  storeId: StoreId;
  /** 数字だけ */
  number: string;
  /** 書かれた形 (0968-82-8808 のように市外局番の区切りを残す。表示用) */
  written?: string;
}

export function faxLines(db: Pick<Database, "settings" | "stores">): FaxLine[] {
  const v = (db.settings ?? []).find((s) => s.id === FAX_LINES_ID)?.value as { lines?: unknown } | undefined;
  const list = Array.isArray(v?.lines) ? (v!.lines as Record<string, unknown>[]) : [];
  const stores = new Set(db.stores.map((s) => s.id));
  const out: FaxLine[] = [];
  for (const x of list) {
    const storeId = String(x?.storeId ?? "");
    const number = normFax(String(x?.number ?? ""));
    const written = typeof x?.written === "string" && normFax(x.written) === number ? x.written : undefined;
    if (stores.has(storeId) && isValidFax(number) && !out.some((l) => l.number === number)) out.push({ storeId, number, ...(written ? { written } : {}) });
  }
  return out;
}

/** 届いた番号の店舗 (一覧にない番号は undefined) */
export function storeOfLine(db: Pick<Database, "settings" | "stores">, to: string | undefined): StoreId | undefined {
  const n = normFax(to);
  return n ? faxLines(db).find((l) => l.number === n)?.storeId : undefined;
}

/** 番号の表示 (書かれた区切りのまま) */
export function lineLabel(l: FaxLine): string {
  return fmtFax(l.written ?? l.number);
}

/** 店舗の FAX 番号 (送信元の表示。なければ undefined) */
export function lineOfStore(db: Pick<Database, "settings" | "stores">, storeId: StoreId): string | undefined {
  return faxLines(db).find((l) => l.storeId === storeId)?.number;
}

/** 自社の FAX 番号 (店舗の番号すべて + 会社の番号)。ここへは送信しない */
export function ownFaxNumbers(db: Pick<Database, "settings" | "stores">, companyNumber?: string): Set<string> {
  const set = new Set(faxLines(db).map((l) => l.number));
  const c = normFax(companyNumber);
  if (c) set.add(c);
  return set;
}

/** 店舗の呼び方 (名前・略称・店舗の名前から「店」を外したもの。本部は「本社」「本部」も) */
function storeWords(s: Pick<Store, "id" | "name" | "shortName" | "kind">): string[] {
  const words = new Set<string>();
  for (const w of [s.name, s.shortName]) {
    const t = (w ?? "").normalize("NFKC").replace(/\s+/g, "");
    if (!t) continue;
    words.add(t);
    for (const part of t.split(/[・/]/)) if (part.length >= 2) words.add(part);
    if (t.endsWith("店") && t.length >= 3) words.add(t.slice(0, -1));
  }
  if (s.kind === "hq") {
    words.add("本社");
    words.add("本部");
  }
  return [...words].filter((w) => w.length >= 2);
}

/**
 * 書類に書かれた宛先 (例: 「一畳屋 玉名店 御中」「本社 御中」) から店舗を決める。
 * 1 つの店舗の呼び方だけが含まれるときだけ (2 つ以上の店舗の名前が書かれていれば決めない)
 */
export function storeFromAddressee(stores: Pick<Store, "id" | "name" | "shortName" | "kind">[], text: string | undefined): StoreId | undefined {
  const t = (text ?? "").normalize("NFKC").replace(/\s+/g, "");
  if (!t) return undefined;
  const hits = stores.filter((s) => storeWords(s).some((w) => t.includes(w)));
  return hits.length === 1 ? hits[0].id : undefined;
}

/** 画面の入力 (1 行「店舗, FAX 番号」) を読む。店舗は ID・名前・略称で */
export function parseFaxLines(text: string, stores: Pick<Store, "id" | "name" | "shortName" | "kind">[]): { lines: FaxLine[]; errors: string[] } {
  const lines: FaxLine[] = [];
  const errors: string[] = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const row = raw.trim();
    if (!row || row.startsWith("#")) continue;
    const m = row.match(/^(.+?)[,，、\t]\s*(.+)$/);
    if (!m) {
      errors.push(`${i + 1} 行目: 「店舗, FAX 番号」の形で書いてください`);
      continue;
    }
    const name = m[1].trim();
    const store = stores.find((s) => s.id === name) ?? stores.find((s) => s.name === name || s.shortName === name) ?? (storeFromAddressee(stores, name) ? stores.find((s) => s.id === storeFromAddressee(stores, name)) : undefined);
    const number = normFax(m[2]);
    if (!store) errors.push(`${i + 1} 行目: 店舗「${name}」が見つかりません`);
    else if (!isValidFax(number)) errors.push(`${i + 1} 行目: FAX 番号「${m[2].trim()}」を確認してください (0 から始まる 10〜11 桁)`);
    else if (lines.some((l) => l.number === number)) errors.push(`${i + 1} 行目: ${fmtFax(number)} はほかの行と同じ番号です`);
    else lines.push({ storeId: store.id, number, written: fmtFax(m[2].trim()) });
  }
  return { lines, errors };
}

/** 一覧の文 (画面の入力欄の初期値) */
export function faxLinesText(db: Pick<Database, "settings" | "stores">): string {
  return faxLines(db)
    .map((l) => `${db.stores.find((s) => s.id === l.storeId)?.name ?? l.storeId}, ${lineLabel(l)}`)
    .join("\n");
}
