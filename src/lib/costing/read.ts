import type { CostLine, CostSource } from "./calc";

/**
 * 協力業者様の見積の読み取り結果をそろえる (AI の答え → 原価の行。import なし。テストは npm run test:costing)
 * ------------------------------------------------------------
 * - 行の金額 = 書かれた金額 (なければ 数量 × 単価。どちらもなければ 0 円で要確認)。書かれた金額と 数量 × 単価 が違えば要確認
 * - 税込で書かれた見積は行を税抜に直す (÷ 1.1)。税抜の合計 = 書かれた税抜の合計 → 税込の合計 − 消費税 → 税込の合計 ÷ 1.1
 * - 明細の合計と見積書の合計を照らし合わせ、合わなければ注意 (AI の読み違いを見つける)
 * - 明細のない見積 (表紙だけ) は合計を 1 行にする
 */

export interface RawContractorQuote {
  vendor?: string;
  title?: string;
  /** 施主・お客様のお名前 (案件の候補に使う) */
  clientName?: string;
  /** 工事場所 (案件の候補に使う) */
  siteAddress?: string;
  date?: string | null;
  taxBasis?: string;
  lines?: { name?: string; spec?: string; maker?: string; partNo?: string; qty?: number | null; unit?: string; unitPrice?: number | null; amount?: number | null }[];
  subtotalExTax?: number | null;
  tax?: number | null;
  totalInclTax?: number | null;
  /** 見積書に「合計」と書かれた金額 (税抜・税込の区別が書かれていないとき) */
  writtenTotal?: number | null;
  warnings?: string[];
  /** 同じファイルに入っていたほかの見積書 (別々の業者の見積を 1 つの PDF にスキャンしたときなど)。見積書ごとに別の「読み取った見積」にする */
  others?: RawContractorQuote[];
}

/** 読み取りに入っている見積書をすべて (1 つ目 + others) */
export function quotesOf(raw: RawContractorQuote): RawContractorQuote[] {
  const { others, ...first } = raw;
  const rest = Array.isArray(others) ? others.filter((x) => x && typeof x === "object").map((x) => {
    const y = { ...x };
    delete y.others;
    return y;
  }) : [];
  return [first, ...rest];
}

const n = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const s = (v: unknown, max = 100) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const yen = (v: number) => `¥${Math.round(v).toLocaleString("ja-JP")}`;
/** 単位の書き方をそろえる (m2 → ㎡・m3 → ㎥) */
const unitOf = (v: unknown) => {
  const u = s(v, 10);
  return /^(m2|ｍ2|m²|平米)$/i.test(u) ? "㎡" : /^(m3|ｍ3|m³|立米)$/i.test(u) ? "㎥" : u;
};

export function normalizeContractorQuote(raw: RawContractorQuote, ids: { source: string; line: (i: number) => string }, meta: { files: CostSource["files"]; readAt: string; readBy: string; ai?: string }): { source: CostSource; lines: CostLine[] } {
  const warnings = (raw.warnings ?? []).map((w) => s(w, 300)).filter(Boolean).slice(0, 10);
  const included = raw.taxBasis === "included";
  const vendor = s(raw.vendor, 80) || "協力業者";
  const lines: CostLine[] = [];
  (raw.lines ?? []).forEach((l, i) => {
    const name = s(l.name);
    const qty = n(l.qty);
    const unitPrice = n(l.unitPrice);
    const written = n(l.amount);
    const calc = qty !== undefined && unitPrice !== undefined ? Math.round(qty * unitPrice) : undefined;
    if (!name && written === undefined && calc === undefined) return;
    let amount = written ?? calc ?? 0;
    let check = false;
    if (written === undefined && calc === undefined) {
      check = true;
      warnings.push(`「${name || `${i + 1} 行目`}」の金額が読み取れません。`);
    } else if (written !== undefined && calc !== undefined && Math.abs(written - calc) > Math.max(1, Math.abs(calc) * 0.001)) {
      check = true;
      warnings.push(`「${name}」: 数量 × 単価 (${yen(calc)}) と金額 (${yen(written)}) が違います。`);
    }
    if (included) amount = Math.round(amount / 1.1);
    lines.push({ id: ids.line(i), sourceId: ids.source, vendor, name: name || "(品名なし)", spec: s(l.spec, 200) || undefined, maker: s(l.maker, 60) || undefined, partNo: s(l.partNo, 60) || undefined, qty: qty !== undefined && qty > 0 ? qty : undefined, unit: unitOf(l.unit) || undefined, unitCost: unitPrice !== undefined ? (included ? Math.round(unitPrice / 1.1) : unitPrice) : undefined, amount, ...(check ? { check: true } : {}) });
  });
  const sub = n(raw.subtotalExTax);
  const tax = n(raw.tax);
  const total = n(raw.totalInclTax);
  let statedExTax = sub ?? (total !== undefined && tax !== undefined ? total - tax : total !== undefined && included ? Math.round(total / 1.1) : total !== undefined && raw.taxBasis === "excluded" && tax === undefined ? total : undefined);
  // 税抜・税込の区別が書かれていない「合計」: 明細の合計と同じなら、消費税の行のない税抜の合計として照らし合わせる
  const written = n(raw.writtenTotal);
  let writtenUsed = false;
  if (statedExTax === undefined && written !== undefined && tax === undefined && !included) {
    const sumNow = lines.reduce((a, l) => a + l.amount, 0);
    if (Math.abs(sumNow - written) <= Math.max(2, lines.length)) {
      statedExTax = written;
      writtenUsed = true;
    }
  }
  if (!lines.length && statedExTax !== undefined) {
    lines.push({ id: ids.line(0), sourceId: ids.source, vendor, name: s(raw.title, 100) || "工事一式", qty: 1, unit: "式", amount: statedExTax, check: true });
    warnings.push("明細が読み取れなかったため、合計を 1 行にしました。内訳書があれば一緒に読み取ってください。");
  }
  const sum = lines.reduce((a, l) => a + l.amount, 0);
  if (statedExTax !== undefined && lines.length && Math.abs(sum - statedExTax) > Math.max(2, lines.length)) {
    warnings.unshift(`明細の合計 ${yen(sum)} と見積書の合計 (税抜) ${yen(statedExTax)} が合いません (差 ${yen(sum - statedExTax)})。元の見積書と見比べて直してください。`);
  } else if (statedExTax === undefined && lines.length) {
    warnings.push("見積書の合計が読み取れなかったため、明細の合計を確かめられませんでした。");
  }
  if (included) warnings.push("税込で書かれた見積のため、金額を税抜 (÷ 1.1) に直しました。");
  if (writtenUsed) warnings.push(`見積書の合計 ${yen(written!)} に税抜・税込の区別が書かれていませんが、消費税の行がなく明細の合計と同じため、税抜の合計として扱いました (表紙などで確かめてください)。`);
  else if (raw.taxBasis !== "included" && raw.taxBasis !== "excluded") warnings.push("税抜か税込か分からなかったため、税抜として扱いました。");
  return {
    source: {
      id: ids.source,
      vendor,
      title: s(raw.title, 120) || undefined,
      date: /^\d{4}-\d{2}-\d{2}$/.test(s(raw.date ?? "")) ? s(raw.date ?? "") : undefined,
      files: meta.files,
      taxBasis: included ? "included" : raw.taxBasis === "excluded" ? "excluded" : "unknown",
      statedExTax,
      statedTax: tax,
      statedTotal: total,
      warnings: [...new Set(warnings)],
      readAt: meta.readAt,
      readBy: meta.readBy,
      ai: meta.ai,
    },
    lines,
  };
}

/** 読み取った見積の明細の合計と書かれた合計が合っているか (画面の印) */
export function sourceCheck(src: CostSource, lines: CostLine[]): { sum: number; diff?: number; ok: boolean } {
  const sum = lines.filter((l) => l.sourceId === src.id).reduce((a, l) => a + l.amount, 0);
  if (src.statedExTax === undefined) return { sum, ok: false };
  const diff = sum - src.statedExTax;
  return { sum, diff, ok: Math.abs(diff) <= 2 };
}

/**
 * 担当者の確かめが要る読み取り (第 1 段階 (2)「担当者が確認してから使う流れ」):
 * 明細の合計と見積書の合計が合わない・合計が読めなかった・要確認の行がある・税抜か税込かが見積書に書かれていない見積で、まだ確かめていないもの
 * (税込の見積を税抜として使うと原価が 1 割多くなるため、区別の書かれていない見積は人が確かめる)
 */
export function sourceNeedsConfirm(src: CostSource, lines: CostLine[]): boolean {
  if (src.confirmedAt) return false;
  return !sourceCheck(src, lines).ok || src.taxBasis === "unknown" || lines.some((l) => l.sourceId === src.id && l.check);
}

/** 見積書に反映する前に確かめが要る読み取り */
export function unconfirmedSources(state: { sources: CostSource[]; lines: CostLine[] }): CostSource[] {
  return state.sources.filter((x) => sourceNeedsConfirm(x, state.lines));
}
