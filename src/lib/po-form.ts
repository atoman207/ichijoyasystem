import type { PoCurtainRow, PoFormKind, PoFormSheet, PoScan } from "@/lib/db/types";

/**
 * 発注書の様式 (お客様のご要望 2026-12-09「カーテン縫製・その他の発注書について」)
 * ------------------------------------------------------------
 * - standard = 通常の材料発注書 (今までの発注書。A4 縦)
 * - curtain  = カーテン縫製原票 (つぼみ内装へ。A4 横)。品番・現場名・発注店舗・担当者は自動、寸法・縫製の仕様は画面で入れる
 * - freehand = フリーハンド用の発注書 (網戸の新調など。A4 縦)。発注先・現場名・担当者を印字 → 手書き → 撮影・スキャンして取り込み → FAX
 * - tategu   = 建具注文表 (A4 横)。発注先・現場名・担当者を印字 → 手書き → 撮影・スキャンして取り込み → FAX
 * どの様式も明細 (案件・売上区分) と送信の記録は同じ発注書に残る。import は型だけ (画面・サーバー・テストで共通)
 */

export const PO_FORM_KINDS: PoFormKind[] = ["standard", "curtain", "freehand", "tategu"];

export const PO_FORM_LABEL: Record<PoFormKind, string> = {
  standard: "通常の材料発注書",
  curtain: "カーテン縫製原票",
  freehand: "フリーハンド用の発注書",
  tategu: "建具注文表",
};

export const PO_FORM_NOTE: Record<PoFormKind, string> = {
  standard: "明細の表の発注書 (A4 縦)",
  curtain: "つぼみ内装への縫製の発注 (A4 横)。寸法・縫製の仕様を画面で入れて、そのまま送れます",
  freehand: "網戸の新調など (A4 縦)。印刷して手書き → 撮影・スキャンして取り込み → FAX",
  tategu: "建具の注文 (A4 横)。印刷して手書き → 撮影・スキャンして取り込み → FAX",
};

/** 縫製原票の行の記号 (手書きの原票と同じ 16 行) */
export const CURTAIN_ROW_MARKS = ["イ", "ロ", "ハ", "ニ", "ホ", "ヘ", "ト", "チ", "リ", "ヌ", "ル", "ヲ", "ワ", "カ", "ヨ", "タ"];
export const MAX_CURTAIN_ROWS = CURTAIN_ROW_MARKS.length;
export const MAX_PO_SCANS = 10;

/** 手書きして取り込む様式 */
export function isHandwrittenForm(kind: PoFormKind | undefined): boolean {
  return kind === "freehand" || kind === "tategu";
}

export function formKindOf(sheet: Pick<PoFormSheet, "kind"> | undefined): PoFormKind {
  return sheet && PO_FORM_KINDS.includes(sheet.kind) ? sheet.kind : "standard";
}

const t = (v: unknown, max: number) => String(v ?? "").normalize("NFKC").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const tm = (v: unknown, max: number) => String(v ?? "").normalize("NFKC").replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max);

const ROW_FIELDS: (keyof PoCurtainRow)[] = ["item", "repeat", "w", "h", "sides", "cutW", "cutH", "tassel", "pleat", "shin", "hook", "permanent", "windows", "place"];

/** 縫製原票の 1 行を整える (何も書いていない行は undefined) */
export function cleanCurtainRow(x: unknown): PoCurtainRow | undefined {
  if (!x || typeof x !== "object") return undefined;
  const r = x as Record<string, unknown>;
  const row: PoCurtainRow = { item: t(r.item, 60) };
  for (const k of ROW_FIELDS) {
    if (k === "item") continue;
    const v = t(r[k], k === "place" ? 40 : k === "hook" ? 20 : 16);
    if (!v) continue;
    if (k === "sides") {
      if (v === "両" || v === "片") row.sides = v;
      continue;
    }
    if (k === "permanent") {
      if (v === "有" || v === "無") row.permanent = v;
      continue;
    }
    (row as unknown as Record<string, string>)[k] = v;
  }
  return ROW_FIELDS.some((k) => row[k]) ? row : undefined;
}

export function cleanScans(list: unknown): PoScan[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object")
    .map((x) => ({ key: String(x.key ?? ""), name: t(x.name, 120) || "手書きの発注書", contentType: String(x.contentType ?? ""), size: Number(x.size) || 0, pages: Math.max(1, Math.floor(Number(x.pages) || 1)), at: String(x.at ?? ""), by: String(x.by ?? "") }))
    .filter((x) => /^purchase-orders\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(x.key) && (x.contentType === "application/pdf" || x.contentType === "image/jpeg" || x.contentType === "image/png"))
    .slice(0, MAX_PO_SCANS);
}

/** 保存する様式 (通常の発注書で何もなければ undefined = 今までの発注書と同じ) */
export function cleanFormSheet(raw: unknown): PoFormSheet | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const kind = PO_FORM_KINDS.includes(r.kind as PoFormKind) ? (r.kind as PoFormKind) : "standard";
  const scans = cleanScans(r.scans);
  const out: PoFormSheet = { kind };
  if (kind === "curtain") {
    const c = (r.curtain ?? {}) as Record<string, unknown>;
    const rows = (Array.isArray(c.rows) ? c.rows : []).map(cleanCurtainRow).filter((x): x is PoCurtainRow => Boolean(x)).slice(0, MAX_CURTAIN_ROWS);
    out.curtain = { rows, ...(t(c.tassels, 20) ? { tassels: t(c.tassels, 20) } : {}), ...(t(c.railM, 20) ? { railM: t(c.railM, 20) } : {}), ...(tm(c.remarks, 400) ? { remarks: tm(c.remarks, 400) } : {}) };
    const fabric = (Array.isArray(r.fabricPoIds) ? r.fabricPoIds : []).map((x) => String(x)).filter((x) => /^po_[A-Za-z0-9_-]+$/.test(x));
    if (fabric.length) out.fabricPoIds = [...new Set(fabric)].slice(0, 10);
  }
  if (isHandwrittenForm(kind)) {
    if (t(r.subject, 80)) out.subject = t(r.subject, 80);
    if (tm(r.body, 600)) out.body = tm(r.body, 600);
  }
  if (scans.length) out.scans = scans;
  if (kind === "standard" && !scans.length) return undefined;
  return out;
}

/**
 * 縫製原票の行の初期値: 明細の生地 (品番、なければ品名) を 1 行ずつ。保存した行があればそのまま
 */
export function curtainRowsFor(saved: PoCurtainRow[] | undefined, lines: { name: string; code?: string }[]): PoCurtainRow[] {
  if (saved?.length) return saved;
  return lines.filter((l) => (l.code || l.name).trim()).slice(0, MAX_CURTAIN_ROWS).map((l) => ({ item: (l.code || l.name).trim() }));
}

/** 縫製原票で送る前に確かめること (寸法のない行) */
export function curtainProblems(sheet: PoFormSheet | undefined): string[] {
  if (formKindOf(sheet) !== "curtain") return [];
  const rows = sheet?.curtain?.rows ?? [];
  if (!rows.length) return ["縫製原票の行 (品名・出来上り寸法) を 1 行以上入れてください。"];
  const out: string[] = [];
  rows.forEach((r, i) => {
    const mark = CURTAIN_ROW_MARKS[i] ?? String(i + 1);
    if (!r.item) out.push(`${mark} の行の品名 (品番) を入れてください。`);
    if (!r.w || !r.h) out.push(`${mark} の行の出来上り寸法 (巾・丈) を入れてください。`);
  });
  return out;
}

/** 手書きの様式を送る前に確かめること (取り込みがない) */
export function scanProblem(sheet: PoFormSheet | undefined): string | undefined {
  const kind = formKindOf(sheet);
  if (!isHandwrittenForm(kind)) return undefined;
  return sheet?.scans?.length ? undefined : `${PO_FORM_LABEL[kind]}は、印刷して手書きしたものを撮影・スキャンして取り込んでから送ってください。`;
}

/** 前回その仕入先に送った発注書の様式 (新しい発注書の初期値) */
export function lastFormFor(pos: { supplierId: string; status: string; createdAt: string; formSheet?: Pick<PoFormSheet, "kind"> }[], supplierId: string | undefined): PoFormKind {
  if (!supplierId) return "standard";
  const last = pos.filter((p) => p.supplierId === supplierId && p.status !== "cancelled" && p.status !== "draft").sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return formKindOf(last?.formSheet);
}
