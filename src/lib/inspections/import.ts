import type { Customer, Database, InspectionCall, InspectionPhone, StoreId } from "@/lib/db/types";
import { readXlsx } from "@/lib/xlsx";
import { decodeCsv, parseCsv } from "@/lib/csv";
import { customerPhoneDigits } from "@/lib/customer-contacts";
import { nameKey } from "@/lib/name-key";
import { isPlaceholderCustomer } from "@/lib/placeholder-match";
import { isMobileNumber, phoneDigitsOf, uniquePhones } from "./model";
import { isSoldOrder } from "./targets";

/**
 * 以前の点検リスト (Excel・CSV) の取込
 * ------------------------------------------------------------
 * 形は過去の点検リストと同じ: 得意先名・住所・郵便番号・最新売上年月日・初回売上年月日・ＴＥＬ－ＮＯ (電話1)・携帯電話 (電話2)、
 * あれば 店舗・担当・かけた日・反応・内容・備考。見出しの行は言葉で探す (上に表題の行があってもよい)。見出しのない電話の列は中身で決める。
 * お客様は 電話番号 → お名前 + 住所 で 1 人に決まるときだけ結び付ける (決まらなければ一覧の写しだけで電話できる)。
 * 以前のリストのかけた日・反応・内容・備考はメモに残す (電話の記録 (結果) にはしない)。何も書かない (書くのは actions/inspections.ts)
 */

export interface ImportRow {
  sheet: string;
  /** 表の行の番号 (1〜) */
  line: number;
  name: string;
  address?: string;
  postalCode?: string;
  lastSaleDate?: string;
  firstSaleDate?: string;
  phones: InspectionPhone[];
  storeText?: string;
  staffText?: string;
  calledText?: string;
  reaction?: string;
  content?: string;
  note?: string;
}

type Col = "name" | "address" | "postal" | "last" | "first" | "phone" | "mobile" | "store" | "staff" | "called" | "reaction" | "content" | "note";

const HEAD: [Col, RegExp][] = [
  ["name", /^(得意先名|得意先|お客様名|顧客名|氏名|お名前|名前)$/],
  ["address", /^(住所|ご住所)$/],
  ["postal", /^郵便番号/],
  ["last", /^(最新売上|最終売上|最終施工)/],
  ["first", /^初回売上/],
  ["called", /^(かけた日|電話日|架電日)/],
  ["mobile", /^(携帯|携帯電話|電話2|tel2)$/i],
  ["phone", /^(tel(no)?|電話|電話番号|電話1|tel1|固定電話)$/i],
  ["store", /^店舗/],
  ["staff", /^(担当|担当者)$/],
  ["reaction", /^反応/],
  ["content", /^内容/],
  ["note", /^(備考|メモ)/],
];

const norm = (v: string) => v.normalize("NFKC").replace(/[\s　]+/g, "").replace(/[－―‐ー-]/g, "").toLowerCase();

/** 表の値 → 日付 (YYYY-MM-DD)。Excel の日付の数・2023/4/30・2023-04-30・R5.4.30 は読まない */
export function cellDate(v: string | undefined): string | undefined {
  const t = (v ?? "").normalize("NFKC").trim();
  if (!t) return undefined;
  if (/^\d{5}(\.\d+)?$/.test(t)) {
    const n = Number(t);
    if (n > 20000 && n < 80000) return new Date(Math.round((n - 25569) * 86400000)).toISOString().slice(0, 10);
    return undefined;
  }
  const m = /^(\d{4})[/.\-年](\d{1,2})[/.\-月](\d{1,2})/.exec(t);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const looksPhone = (v: string) => {
  const d = phoneDigitsOf(v);
  return d.length >= 9 && d.length <= 11 && d.startsWith("0") && !/[a-z]/i.test(v);
};

/** 1 つの表 (行 × 列の文字) から取込の行。見出しが見つからなければ null */
export function rowsFromTable(table: string[][], sheet: string): ImportRow[] | null {
  let head = -1;
  for (let i = 0; i < Math.min(table.length, 30); i++) {
    const cells = (table[i] ?? []).map((c) => norm(String(c ?? "")));
    if (cells.some((c) => HEAD[0][1].test(c)) && cells.some((c) => HEAD[1][1].test(c) || /^tel|電話/.test(c))) {
      head = i;
      break;
    }
  }
  if (head < 0) return null;
  const header = (table[head] ?? []).map((c) => norm(String(c ?? "")));
  const cols = new Map<Col, number>();
  const phoneCols: number[] = [];
  header.forEach((h, i) => {
    if (!h) return;
    const hit = HEAD.find(([, re]) => re.test(h));
    if (!hit) return;
    if (hit[0] === "phone" || hit[0] === "mobile") phoneCols.push(i);
    if (!cols.has(hit[0])) cols.set(hit[0], i);
  });
  // 見出しの空いた列: 半分以上が電話番号なら電話の列 (2024 年 6 月のリストなど)
  const body = table.slice(head + 1);
  const width = Math.max(header.length, ...body.slice(0, 300).map((r) => r.length));
  for (let i = 0; i < width; i++) {
    if (header[i] || phoneCols.includes(i)) continue;
    const vals = body.slice(0, 300).map((r) => String(r[i] ?? "").trim()).filter(Boolean);
    if (vals.length >= 3 && vals.filter(looksPhone).length * 2 >= vals.length) phoneCols.push(i);
    // 電話の列のすぐ右の、書いてある行の少ない列 (携帯の番号だけの列) も、すべて電話番号なら電話の列
    else if (vals.length > 0 && phoneCols.includes(i - 1) && vals.every(looksPhone)) phoneCols.push(i);
  }
  phoneCols.sort((a, b) => a - b);
  const get = (r: string[], c: Col) => {
    const i = cols.get(c);
    return i === undefined ? undefined : String(r[i] ?? "").trim() || undefined;
  };
  const out: ImportRow[] = [];
  body.forEach((r, k) => {
    const name = get(r, "name");
    if (!name) return;
    const phones: InspectionPhone[] = [];
    for (const i of phoneCols) {
      const v = String(r[i] ?? "").trim();
      if (!v || !looksPhone(v)) continue;
      phones.push({ label: isMobileNumber(v) ? "携帯" : "自宅", number: v });
    }
    out.push({
      sheet,
      line: head + k + 2,
      name: name.slice(0, 80),
      address: get(r, "address")?.slice(0, 200),
      postalCode: get(r, "postal")?.normalize("NFKC").replace(/[^0-9-]/g, "") || undefined,
      lastSaleDate: cellDate(get(r, "last")),
      firstSaleDate: cellDate(get(r, "first")),
      phones: uniquePhones(phones),
      storeText: get(r, "store"),
      staffText: get(r, "staff"),
      calledText: get(r, "called"),
      reaction: get(r, "reaction"),
      content: get(r, "content"),
      note: get(r, "note"),
    });
  });
  return out;
}

/** ファイル (.xlsx・.csv) → シートごとの取込の行。見出しのないシートは飛ばす */
export function readInspectionFile(fileName: string, bytes: Uint8Array): { sheets: { name: string; rows: ImportRow[] }[]; error?: string } {
  const lower = fileName.toLowerCase();
  try {
    if (lower.endsWith(".csv") || lower.endsWith(".txt")) {
      const rows = rowsFromTable(parseCsv(decodeCsv(bytes).text, { keepEmpty: true }), "CSV");
      return rows ? { sheets: [{ name: "CSV", rows }] } : { sheets: [], error: "見出しの行 (得意先名・住所・電話) が見つかりません。" };
    }
    if (!lower.endsWith(".xlsx")) return { sheets: [], error: "Excel (.xlsx) か CSV のファイルを選んでください。" };
    const sheets: { name: string; rows: ImportRow[] }[] = [];
    for (const s of readXlsx(Buffer.from(bytes))) {
      const max = Math.max(0, ...s.rows.keys());
      const table: string[][] = [];
      for (let r = 1; r <= max; r++) {
        const row = s.rows.get(r);
        const cells: string[] = [];
        if (row) for (const [col, v] of row) cells[colIndex(col)] = v;
        table.push(Array.from(cells, (v) => v ?? ""));
      }
      const rows = rowsFromTable(table, s.name);
      if (rows?.length) sheets.push({ name: s.name, rows });
    }
    return sheets.length ? { sheets } : { sheets: [], error: "見出しの行 (得意先名・住所・電話) のあるシートが見つかりません。" };
  } catch (e) {
    return { sheets: [], error: `ファイルを読めませんでした (${(e as Error).message})。` };
  }
}

function colIndex(col: string): number {
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/* ------------------------------------------------------------------ */

export interface PlannedImport {
  row: ImportRow;
  key: string;
  storeId: StoreId;
  customerId?: string;
  customerName?: string;
  /** お客様の決め方 (電話番号 / お名前と住所 / なし) */
  matchedBy?: "phone" | "name";
  note?: string;
}

export interface ImportPlan {
  rows: PlannedImport[];
  skipped: { noName: number; noPhone: number; duplicate: number; already: number };
  byStore: Record<string, number>;
  matched: number;
}

const addrKey = (v?: string) => (v ?? "").normalize("NFKC").replace(/[\s　]+/g, "").replace(/[‐－―ー−]/g, "-").replace(/^熊本県/, "");

function storeOfText(db: Pick<Database, "stores">, text?: string): StoreId | undefined {
  const t = (text ?? "").normalize("NFKC").replace(/\s+/g, "");
  if (!t) return undefined;
  const hits = db.stores.filter((s) => [s.name, s.shortName].filter(Boolean).some((n) => t.includes(String(n).replace(/店$/, "")) || String(n).includes(t)));
  return hits.length === 1 ? hits[0].id : undefined;
}

function noteOf(r: ImportRow): string | undefined {
  const parts = [
    r.calledText ? `かけた日 ${cellDate(r.calledText)?.replaceAll("-", "/") ?? r.calledText}` : "",
    r.reaction ? `反応 ${r.reaction}` : "",
    r.content ? `内容 ${r.content}` : "",
    r.note ? `備考 ${r.note}` : "",
    r.staffText ? `担当 ${r.staffText}` : "",
  ].filter(Boolean);
  return parts.length ? `以前のリスト: ${parts.join(" / ")}`.slice(0, 1000) : undefined;
}

/** 取込の案 (何も書かない)。storeId = 店舗の列も最新の売上もないときの店舗 */
export function planInspectionImport(
  db: Pick<Database, "customers" | "orders" | "stores" | "inspectionCalls">,
  campaignId: string,
  rows: ImportRow[],
  storeId: StoreId,
): ImportPlan {
  const skipped = { noName: 0, noPhone: 0, duplicate: 0, already: 0 };
  const live = db.customers.filter((c) => !isPlaceholderCustomer(c));
  const byPhone = new Map<string, Customer[]>();
  for (const c of live) {
    for (const d of customerPhoneDigits(c)) {
      const list = byPhone.get(d);
      if (list) list.push(c);
      else byPhone.set(d, [c]);
    }
  }
  const lastStore = new Map<string, { date: string; storeId: StoreId }>();
  for (const o of db.orders) {
    if (!isSoldOrder(o)) continue;
    const cur = lastStore.get(o.customerId);
    if (!cur || o.salesDate! > cur.date) lastStore.set(o.customerId, { date: o.salesDate!, storeId: o.storeId });
  }
  const existing = new Set((db.inspectionCalls ?? []).filter((c) => c.campaignId === campaignId).map((c) => c.key));
  const seen = new Set<string>();
  const out: PlannedImport[] = [];
  for (const r of rows) {
    if (!r.name.trim()) {
      skipped.noName++;
      continue;
    }
    if (!r.phones.length) {
      skipped.noPhone++;
      continue;
    }
    // お客様: 電話番号で 1 人 → お名前 (字体をそろえて) + 住所 (番地まで同じ) で 1 人
    let customer: Customer | undefined;
    let matchedBy: PlannedImport["matchedBy"];
    const phoneHits = new Map<string, Customer>();
    for (const p of r.phones) for (const c of byPhone.get(phoneDigitsOf(p.number)) ?? []) phoneHits.set(c.id, c);
    if (phoneHits.size === 1) {
      customer = [...phoneHits.values()][0];
      matchedBy = "phone";
    } else if (phoneHits.size === 0 && r.address) {
      const nk = nameKey(r.name);
      const ak = addrKey(r.address);
      const hits = live.filter((c) => nameKey(c.name) === nk && c.address && addrKey(c.address) === ak);
      if (hits.length === 1) {
        customer = hits[0];
        matchedBy = "name";
      }
    }
    const key = customer ? `${campaignId}:${customer.id}` : `${campaignId}:imp:${nameKey(r.name)}:${phoneDigitsOf(r.phones[0].number)}`;
    if (existing.has(key)) {
      skipped.already++;
      continue;
    }
    if (seen.has(key)) {
      skipped.duplicate++;
      continue;
    }
    seen.add(key);
    const store = storeOfText(db, r.storeText) ?? (customer ? (lastStore.get(customer.id)?.storeId ?? customer.storeId) : undefined) ?? storeId;
    out.push({ row: r, key, storeId: store, customerId: customer?.id, customerName: customer?.name, matchedBy, note: noteOf(r) });
  }
  const byStore: Record<string, number> = {};
  for (const p of out) byStore[p.storeId] = (byStore[p.storeId] ?? 0) + 1;
  return { rows: out, skipped, byStore, matched: out.filter((p) => p.customerId).length };
}

/** 案の行 → 電話の行 */
export function callFromImport(p: PlannedImport, campaignId: string, id: string, userId: string, at: string, fileName: string): InspectionCall {
  return {
    id,
    key: p.key,
    campaignId,
    customerId: p.customerId,
    storeId: p.storeId,
    name: p.row.name,
    address: p.row.address,
    postalCode: p.row.postalCode,
    phones: p.row.phones,
    lastSaleDate: p.row.lastSaleDate,
    firstSaleDate: p.row.firstSaleDate,
    status: "todo",
    attempts: [],
    note: p.note,
    source: "import",
    sourceRef: `${fileName.slice(0, 80)}#${p.row.sheet}!${p.row.line}`,
    createdBy: userId,
    createdAt: at,
    updatedBy: userId,
    updatedAt: at,
  };
}
