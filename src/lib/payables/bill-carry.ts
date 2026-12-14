/**
 * 請求書の前回の繰越の内訳 (import なし。読み取った値だけで計算する。照合は carryover.ts)
 */

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined);

/** 繰越の内訳と宛名の項目 (書類の確認の画面の欄にはない。修正を保存しても残す) */
export const CARRY_FIELD_KEYS = ["previousBilled", "receivedAmount", "carryover", "currentAmount", "addressee"] as const;

/**
 * 読み取った項目に、繰越の内訳・宛名を補う。
 * 書類取込の確認の画面で修正を保存した請求書は、画面に欄のないこれらの項目が落ちていた (お客様のご連絡 2026-12-14「■1」: 繰越だけの請求書が
 * 当月の仕入として支払予定に入った) ため、AI が読み取ったままの値 (_ai) から戻す
 */
export function withCarryFields(ex: Record<string, unknown> | undefined): Record<string, unknown> {
  const x = ex ?? {};
  const ai = x._ai && typeof x._ai === "object" ? (x._ai as Record<string, unknown>) : undefined;
  if (!ai || !x._edited) return x;
  const add = Object.fromEntries(CARRY_FIELD_KEYS.filter((k) => !(k in x) && ai[k] !== undefined && ai[k] !== null).map((k) => [k, ai[k]]));
  return Object.keys(add).length ? { ...x, ...add } : x;
}

export interface BillCarry {
  /** 今回御請求額 (繰越 + 当月分) */
  total: number;
  /** 繰越金額 (前回までの未払い) */
  carryover: number;
  /** 当月分 (今回の御買上 + 消費税) */
  current: number;
  /** 当月分の消費税 (読めたとき) */
  currentTax?: number;
  previousBilled?: number;
  received?: number;
  /** 読み取った数字が合わない点 */
  warnings: string[];
}

/** 読み取った請求書の繰越の内訳 (繰越のない請求書は undefined) */
export function billCarry(ex: Record<string, unknown> | undefined): BillCarry | undefined {
  if (!ex) return undefined;
  const carry = num(ex.carryover);
  if (!carry || carry <= 0) return undefined;
  const amount = num(ex.amount);
  const sub = num(ex.subtotal);
  const tax = num(ex.taxAmount);
  const given = num(ex.currentAmount);
  const warnings: string[] = [];
  let current: number | undefined = given !== undefined && given >= 0 ? given : undefined;
  if (current === undefined && sub !== undefined && tax !== undefined) current = sub + tax;
  if (current === undefined && amount !== undefined && amount >= carry) current = amount - carry;
  if (current === undefined) return undefined;
  // 「請求金額」に当月分だけが入っていた (当月請求額と請求残高が別の欄の請求書)
  const total = carry + current;
  if (amount !== undefined && Math.abs(amount - total) > 1 && Math.abs(amount - current) > 1) warnings.push(`今回御請求額 ¥${amount.toLocaleString("ja-JP")} が、繰越 ¥${carry.toLocaleString("ja-JP")} + 当月分 ¥${current.toLocaleString("ja-JP")} と合いません。請求書の数字を確かめてください`);
  const prev = num(ex.previousBilled);
  const rec = num(ex.receivedAmount);
  if (prev !== undefined && Math.abs(prev - (rec ?? 0) - carry) > 1) warnings.push(`前回御請求額 ¥${prev.toLocaleString("ja-JP")} − 御入金額 ¥${(rec ?? 0).toLocaleString("ja-JP")} が繰越金額と合いません (調整・値引きがあるかもしれません)`);
  // 当月分の消費税: 当月分を税抜 + 消費税で決めたとき・当月分がその和のとき
  const currentTax = tax !== undefined && (given === undefined || (sub !== undefined && sub + tax === current)) ? tax : undefined;
  return { total, carryover: carry, current, ...(currentTax !== undefined ? { currentTax } : {}), ...(prev !== undefined ? { previousBilled: prev } : {}), ...(rec !== undefined ? { received: rec } : {}), warnings };
}

/** 明細から外す行 (繰越・前回請求・入金の行。当月の仕入ではない) */
export const isCarryLine = (name: string | undefined): boolean => /^(?:前回|前月|繰越|繰り越し|御入金|ご入金|入金|前回請求|前回御請求)/.test((name ?? "").normalize("NFKC").replace(/\s/g, ""));

