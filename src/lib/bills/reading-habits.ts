import type { CapturedDocument, Database, PurchaseInvoice } from "@/lib/db/types";
import { mgmtPurchases } from "@/lib/payables/partial";
import { billFields, type SupplierBy } from "./inbox";

/**
 * 仕入先ごとの読み取りの癖 (経理の第 3 段階の仕上げ。ご提案 ■7「仕入先ごとに読み取りの癖を覚えて精度を上げる」)
 * ------------------------------------------------------------
 * 表は増やさず、その仕入先の請求書を仕入請求書に登録したときの「AI が読み取ったままの値」(取込書類の extracted._ai) と
 * 「担当者が登録した値」(仕入請求書) を毎回比べる。直した点が同じ仕入先で繰り返されていれば、次の読み取りで AI に伝え (habitPrompt)、
 * 画面にも「前回までに直した点」として出す (habitNotes)。値を勝手に書き換えない (決めるのは担当者)。
 * - 比べるのは新しい 5 通 (分けた請求書は分ける前の金額 = mgmtPurchases)。5 通のどれかで直していれば覚えている
 * - 請求金額: 繰越・ご入金を含めた額を読んだ (登録 = 税抜の合計 + 消費税) / 税抜の合計を読んだ (登録 = 読み × 1.1・1.08) / そのほか
 * - 請求日: 締め日 (月末・仕入先の締め日) で登録している / そのほか
 * - 請求書番号: 登録していない (お客様番号などを読んだ) / 形の違う番号を読んだ
 * AI に渡すのは直し方の種類と番号の形 (数字を 9 にした形) だけで、前の請求書の金額・日付は渡さない
 * import は型・inbox.ts・partial.ts だけ (画面・サーバー・テストで共通)
 */

export type HabitKind = "carryover" | "tax_excluded" | "amount" | "closing_date" | "date" | "no_number" | "number_shape";

export interface HabitExample {
  purchaseId: string;
  number: string;
  read: string;
  registered: string;
}

export interface ReadingHabit {
  kind: HabitKind;
  /** 比べた請求書のうち、この直しのあった数 */
  count: number;
  /** 比べた請求書の数 (読み取りの値のあるもの) */
  of: number;
  /** 画面に出す説明 */
  label: string;
  /** AI に渡す文 */
  prompt: string;
  examples: HabitExample[];
}

const LIMIT = 5;
/** 読み取る前に仕入先が分かっていて、癖を AI に伝えてよい照合の仕方 (ドメイン・名前だけの推定では伝えない) */
export const HABIT_TRUSTED_BY: ReadonlySet<SupplierBy> = new Set<SupplierBy>(["manual", "registration", "email", "bill_sender", "sender", "fax"]);

const yenText = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;
const lastDay = (ymd: string) => {
  const [y, m] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const normNo = (s: string) => s.normalize("NFKC").replace(/[\s　]/g, "").toUpperCase();
/** 請求書番号の形 (数字を 9 に。記号・英字はそのまま) */
export const numberShape = (s: string) => normNo(s).replace(/[0-9]/g, "9");

interface Pair {
  /** AI が読み取ったままの値 (取込書類の extracted._ai。担当者が取込書類の画面で直す前) */
  read: Pick<CapturedDocument, "extracted">;
  p: PurchaseInvoice;
}

/** AI が読み取ったままの値 (AI で読み取っていない取込書類は undefined) */
function aiRead(doc: CapturedDocument): Pick<CapturedDocument, "extracted"> | undefined {
  const a = doc.extracted?._ai;
  return a && typeof a === "object" && !Array.isArray(a) ? { extracted: a as Record<string, unknown> } : undefined;
}

/** その仕入先の、AI が読み取って登録した請求書 (新しい順・最大 LIMIT 通) */
function pairsOf(db: Pick<Database, "documents" | "purchases" | "settings">, supplierId: string): Pair[] {
  const purchases = new Map(mgmtPurchases(db).filter((p) => p.supplierId === supplierId && p.status !== "rejected").map((p) => [p.id, p]));
  const out: Pair[] = [];
  for (const doc of db.documents) {
    if (doc.kind !== "supplier_invoice" || doc.linkedType !== "purchase" || !doc.linkedId) continue;
    const p = purchases.get(doc.linkedId);
    if (!p || p.documentId !== doc.id) continue;
    const read = aiRead(doc);
    if (!read) continue;
    const f = billFields(read);
    if (f.amount === undefined && !f.invoiceDate && !f.invoiceNo) continue;
    out.push({ read, p });
  }
  return out.sort((a, b) => b.p.createdAt.localeCompare(a.p.createdAt)).slice(0, LIMIT);
}

/** 仕入先の読み取りの癖 (直しのなかった項目は出さない) */
export function readingHabits(db: Pick<Database, "documents" | "purchases" | "settings" | "suppliers">, supplierId: string | undefined): ReadingHabit[] {
  if (!supplierId) return [];
  const sup = db.suppliers.find((s) => s.id === supplierId);
  const pairs = pairsOf(db, supplierId);
  if (!pairs.length) return [];
  const found = new Map<HabitKind, { count: number; examples: HabitExample[]; shape?: string; closing?: string }>();
  const hit = (kind: HabitKind, pair: Pair, read: string, registered: string, extra?: { shape?: string; closing?: string }) => {
    const h = found.get(kind) ?? { count: 0, examples: [] };
    h.count += 1;
    if (h.examples.length < 3) h.examples.push({ purchaseId: pair.p.id, number: pair.p.number, read, registered });
    if (extra?.shape && !h.shape) h.shape = extra.shape;
    if (extra?.closing && !h.closing) h.closing = extra.closing;
    found.set(kind, h);
  };
  let ofAmount = 0;
  let ofDate = 0;
  let ofNo = 0;
  for (const pair of pairs) {
    const f = billFields(pair.read);
    const x = pair.read.extracted ?? {};
    const subtotal = typeof x.subtotal === "number" && Number.isFinite(x.subtotal) ? x.subtotal : undefined;
    // 請求金額
    if (f.amount !== undefined) {
      ofAmount += 1;
      const a = f.amount;
      const r = pair.p.amount;
      if (!near(a, r)) {
        const sumMatches = subtotal !== undefined && f.taxAmount !== undefined && near(subtotal + f.taxAmount, r);
        if (sumMatches && near(a, subtotal!) && f.taxAmount! > 0) hit("tax_excluded", pair, yenText(a), yenText(r));
        else if (a > 0 && (near(Math.floor(a * 1.1), r, 2) || near(Math.floor(a * 1.08), r, 2))) hit("tax_excluded", pair, yenText(a), yenText(r));
        else if (sumMatches && a > r) hit("carryover", pair, yenText(a), yenText(r));
        else hit("amount", pair, yenText(a), yenText(r));
      }
    }
    // 請求日
    if (f.invoiceDate) {
      ofDate += 1;
      const rd = pair.p.invoiceDate;
      if (f.invoiceDate !== rd && /^\d{4}-\d{2}-\d{2}$/.test(rd)) {
        const day = Number(rd.slice(8));
        const monthEnd = day === lastDay(rd);
        const closing = sup && sup.closingDay > 0 && sup.closingDay < 31 && day === sup.closingDay;
        if (monthEnd || closing) hit("closing_date", pair, f.invoiceDate, rd, { closing: monthEnd ? "月末" : `毎月 ${day} 日` });
        else hit("date", pair, f.invoiceDate, rd);
      }
    }
    // 請求書番号
    const rn = pair.p.supplierInvoiceNo?.trim();
    if (f.invoiceNo || rn) {
      ofNo += 1;
      if (f.invoiceNo && !rn) hit("no_number", pair, f.invoiceNo, "(登録なし)");
      else if (rn && (!f.invoiceNo || normNo(f.invoiceNo) !== normNo(rn))) hit("number_shape", pair, f.invoiceNo ?? "(読み取りなし)", rn, { shape: numberShape(rn) });
    }
  }
  const of: Record<HabitKind, number> = { carryover: ofAmount, tax_excluded: ofAmount, amount: ofAmount, closing_date: ofDate, date: ofDate, no_number: ofNo, number_shape: ofNo };
  const text: Record<HabitKind, (h: { shape?: string; closing?: string }) => { label: string; prompt: string }> = {
    carryover: () => ({
      label: "請求金額: 前回の繰越・ご入金を含めた額を読んでいたため、今回のお買上げの額 (税抜の合計 + 消費税) に直しました",
      prompt: "請求金額 (amount) には、前回の繰越・ご入金を含めた「今回ご請求額」ではなく、今回のお買上げの額 (税抜の合計 + 消費税) を入れてください。税抜の合計 (subtotal) と消費税 (taxAmount) も今回のお買上げの分を入れてください。",
    }),
    tax_excluded: () => ({
      label: "請求金額: 税抜の合計を読んでいたため、消費税を含めた額に直しました",
      prompt: "請求金額 (amount) は消費税を含む合計です。税抜の合計を amount に入れないでください (税抜の合計は subtotal)。",
    }),
    amount: () => ({
      label: "請求金額を直しました",
      prompt: "請求金額 (amount) を読み違えたことがあります。合計の欄 (消費税を含む今回のお買上げの額) をよく確かめてください。",
    }),
    closing_date: (h) => ({
      label: `請求日: 締め日 (${h.closing ?? "月末"}) の日付で登録しています`,
      prompt: `請求日 (invoiceDate) は、発行日ではなく締め日 (${h.closing ?? "月末"}) の日付で登録しています。「○月○日締め」「締切日」などの締めの日付が書かれていれば、その日付を入れてください (書かれていなければ発行日のまま)。`,
    }),
    date: () => ({
      label: "請求日を直しました",
      prompt: "請求日 (invoiceDate) を読み違えたことがあります。請求日・発行日の欄をよく確かめてください。",
    }),
    no_number: () => ({
      label: "請求書番号: お客様番号などを読んでいたため、登録していません",
      prompt: "請求書番号と書かれた番号がなければ、請求書番号 (invoiceNumber) は空文字にしてください。お客様番号・得意先コード・伝票番号を請求書番号にしないでください。",
    }),
    number_shape: (h) => ({
      label: `請求書番号: 「${h.shape ?? ""}」の形 (9 = 数字) の番号で登録しています`,
      prompt: `請求書番号 (invoiceNumber) は「${h.shape ?? ""}」の形 (9 は数字) の番号です。同じ形の番号を入れてください (お客様番号・得意先コードと取り違えないでください)。`,
    }),
  };
  const order: HabitKind[] = ["carryover", "tax_excluded", "amount", "closing_date", "date", "no_number", "number_shape"];
  return order
    .filter((k) => found.has(k))
    .map((kind) => {
      const h = found.get(kind)!;
      return { kind, count: h.count, of: of[kind], ...text[kind](h), examples: h.examples };
    });
}

/** AI に渡す文 (癖がなければ undefined) */
export function habitPrompt(habits: ReadingHabit[]): string | undefined {
  if (!habits.length) return undefined;
  return ["■ この請求元のこれまでの請求書で、担当者が読み取りを直した点です。今回も同じ書き方のことが多いので、気をつけて読み取ってください:", ...habits.map((h) => `- ${h.prompt}`)].join("\n");
}

/** 今回の読み取りが前回までの直しと同じ形かの目安 (画面の注意に添える。値は変えない) */
export function habitChecks(habits: ReadingHabit[], d: Pick<CapturedDocument, "extracted">): string[] {
  const f = billFields(d);
  const x = d.extracted ?? {};
  const subtotal = typeof x.subtotal === "number" && Number.isFinite(x.subtotal) ? x.subtotal : undefined;
  const out: string[] = [];
  for (const h of habits) {
    if (h.kind === "carryover" && f.amount !== undefined && subtotal !== undefined && f.taxAmount !== undefined && !near(subtotal + f.taxAmount, f.amount)) {
      out.push(`読み取った請求金額 ${yenText(f.amount)} は、税抜の合計 + 消費税 (${yenText(subtotal + f.taxAmount)}) と違います。前回までと同じなら、登録する金額は ${yenText(subtotal + f.taxAmount)} です。`);
    }
    if (h.kind === "tax_excluded" && f.amount !== undefined && subtotal !== undefined && near(f.amount, subtotal) && (f.taxAmount ?? 0) > 0) {
      out.push(`読み取った請求金額 ${yenText(f.amount)} が税抜の合計と同じです。消費税を含めた額を確かめてください。`);
    }
    if (h.kind === "closing_date" && f.invoiceDate) {
      const day = Number(f.invoiceDate.slice(8));
      if (day !== lastDay(f.invoiceDate) && !/毎月/.test(h.label)) out.push(`読み取った請求日 ${f.invoiceDate} は月末ではありません。締め日の日付か確かめてください。`);
    }
    if (h.kind === "number_shape" && f.invoiceNo) {
      const shape = h.label.match(/「([^」]*)」/)?.[1];
      if (shape && numberShape(f.invoiceNo) !== shape) out.push(`読み取った請求書番号「${f.invoiceNo}」は、いつもの形「${shape}」と違います。`);
    }
    if (h.kind === "no_number" && f.invoiceNo) out.push(`読み取った請求書番号「${f.invoiceNo}」は、前回まで登録していない種類の番号かもしれません。`);
  }
  return out;
}
