import type { Database, Material, Order, OrderTatamiMaterials, TatamiPartChoice } from "@/lib/db/types";
import { autoUsage, brandReady, costingLines, type PlannedUsage } from "./costing";
import { dokoTypeOf, productionNotes } from "./doko";
import { brandIndex } from "./tatami-auto";
import { materialUsableOn } from "./material-usable";
import {
  DOKO_SIZE_CHOICES,
  dokoCatalog,
  type DokoCatalog,
  dokoMaterialOf,
  dokoSelectionHint,
  dokoSelectionText,
  resolveDokoText,
  resolveHeriIn,
  sameChoice,
  type DokoSelection,
} from "./tatami-choice";

/**
 * 売上確定のときの畳の材料 (縁の品番・畳床) の欄と、決まっているかの確かめ (お客様のご要望 2026-12-06「■畳の材料原価の自動計算について」①②③)
 * ------------------------------------------------------------
 * 欄 = 見積の明細のうち、原価の自動計算で縁・畳床を使う明細 (costing.ts の autoUsage の行「明細:heri / :doko」)。
 * - 縁: 見積の明細の銘柄で決まっていれば、その縁を初期値にする (売上確定で登録する)。決まらなければ入力が必要。
 *   原価表にない品番も入力できる (本部・管理者に知らせて原価を設定する = cost-requests.ts)。縁を使わない明細は「縁なし」
 * - 畳床 (新調の明細): 種別 → サイズ → 厚み を選ぶ。種別は見積の明細から初期値。選択肢にない畳床は自由に書く (本部・管理者へ)
 * 売上確定 (売上確定・請求書発行の画面・受注の画面の施工完了) は、欄がすべて決まるまで断る。
 * 原価表に畳の材料が 1 つもない間 (自動計算を使っていない) は欄を出さず、断らない
 */

export type TatamiWork = "表替え" | "裏返し" | "新調" | "縁" | "畳";

export interface TatamiConfirmRow {
  /** 見積の明細の ID */
  key: string;
  label: string;
  qty: number;
  unit?: string;
  work: TatamiWork;
  heri?: {
    /** 画面の初期値 (品番の文字) */
    value: string;
    /** chosen = 売上確定で登録済み (原価表の縁) / typed = 原価表にない品番を登録済み / none = 縁なし / quote = 見積の明細の銘柄で決まる / missing = 未登録 */
    source: "chosen" | "typed" | "none" | "quote" | "missing";
    materialName?: string;
    /** 決まらない理由・仮の計算 (既定の縁など) */
    note?: string;
  };
  doko?: {
    selection: DokoSelection;
    /** 自由に書いた畳床 (「その他」) */
    text: string;
    other: boolean;
    /** chosen = 原価表の畳床を登録済み / typed = 原価表にない畳床を登録済み / quote = 見積の明細で畳床を選んである / missing = 未登録 */
    source: "chosen" | "typed" | "quote" | "missing";
    materialName?: string;
    note?: string;
  };
}

const lineKeyOf = (u: Pick<PlannedUsage, "lineKey">) => {
  const i = u.lineKey.lastIndexOf(":");
  return i < 0 ? u.lineKey : u.lineKey.slice(0, i);
};
const partOf = (u: Pick<PlannedUsage, "lineKey">) => u.lineKey.slice(u.lineKey.lastIndexOf(":") + 1);

/** 欄を出す受注か (新システムの見積から作った受注。移行した受注・取消は出さない) */
export function tatamiConfirmApplies(db: Pick<Database, "quotes">, o: Pick<Order, "source" | "quoteId" | "status" | "deleted">): boolean {
  if (o.source === "import" || o.status === "cancelled" || o.deleted || !o.quoteId) return false;
  return Boolean(db.quotes.find((q) => q.id === o.quoteId)?.items.length);
}

function workOf(text: string, parts: Set<string>): TatamiWork {
  if (parts.has("doko")) return "新調";
  if (!parts.has("omote") && parts.has("heri") && !/畳|表/.test(text)) return "縁";
  if (/裏返/.test(text)) return "裏返し";
  if (parts.has("omote")) return "表替え";
  return "畳";
}

/** 選択 (受注の tatamiMaterials) の材料 */
const materialOf = (db: Pick<Database, "materials">, id: string | undefined): Material | undefined => (id ? db.materials.find((m) => m.id === id) : undefined);

/**
 * 売上確定の欄 (明細ごと)。date = 売上日 (まだなければ今日)。o.tatamiMaterials = 保存済みの選択 (画面で直した内容を確かめるときは差し替えた受注を渡す)
 */
export function tatamiConfirmRows(db: Database, o: Order, date: string): TatamiConfirmRow[] {
  if (!tatamiConfirmApplies(db, o) || !brandReady(db)) return [];
  const lines = costingLines(db, o, undefined).filter((l) => l.itemCategory === "tatami");
  if (!lines.length) return [];
  const plan = autoUsage(db, o, undefined, date, productionNotes(db, o.id), { ignoreNone: true });
  const byLine = new Map<string, PlannedUsage[]>();
  for (const u of plan.usages) (byLine.get(lineKeyOf(u)) ?? byLine.set(lineKeyOf(u), []).get(lineKeyOf(u))!).push(u);
  const saved = o.tatamiMaterials?.lines ?? {};
  const out: TatamiConfirmRow[] = [];
  for (const line of lines) {
    const us = byLine.get(line.key) ?? [];
    const choice = saved[line.key] ?? {};
    const heriU = us.find((u) => u.materialKind === "heri" && partOf(u) === "heri");
    // 畳床: 銘柄で計算した新調の明細 (「明細:doko」) と、材料構成の畳床で材料の決まっていない行 (材料構成で決まった畳床は聞かない)
    const dokoU = us.find((u) => u.materialKind === "doko" && (partOf(u) === "doko" || u.assumed || u.needsReview || Boolean(u.spec?.inferred) || Boolean(choice.doko) || Boolean(line.dokoMaterialId)));
    if (!heriU && !dokoU) continue;
    const parts = new Set(us.map(partOf));
    if (dokoU) parts.add("doko");
    const text = `${line.name ?? line.label} ${line.spec ?? ""}`;
    const row: TatamiConfirmRow = { key: line.key, label: line.label, qty: line.qty, unit: line.unit, work: workOf(text, parts) };
    if (heriU) {
      const c = choice.heri;
      const chosen = materialOf(db, c?.materialId);
      if (c?.none) row.heri = { value: "", source: "none" };
      else if (chosen) row.heri = { value: c?.text || chosen.name, source: "chosen", materialName: chosen.name };
      else if (c?.text) row.heri = { value: c.text, source: "typed", note: heriU.needsReview ? heriU.reviewNote : undefined, materialName: heriU.materialId ? materialOf(db, heriU.materialId)?.name : undefined };
      else if (heriU.materialId && !heriU.assumed) {
        const m = materialOf(db, heriU.materialId);
        row.heri = { value: m?.name ?? "", source: "quote", materialName: m?.name };
      } else row.heri = { value: "", source: "missing", note: heriU.assumed ? `明細に縁の品番がないため、既定の縁「${materialOf(db, heriU.materialId)?.name ?? ""}」で仮に計算しています` : heriU.reviewNote };
    }
    if (dokoU) {
      const c = choice.doko;
      const chosen = materialOf(db, c?.materialId);
      const hint = dokoSelectionHint(`${text} ${line.label}`);
      if (chosen) {
        row.doko = { selection: c?.doko ?? { type: dokoTypeOf(chosen), size: chosen.size, thickness: chosen.thickness ?? 0 }, text: c?.doko ? "" : (c?.text ?? ""), other: !c?.doko && Boolean(c?.text), source: "chosen", materialName: chosen.name };
      } else if (c?.text) {
        row.doko = { selection: c.doko ?? {}, text: c.doko ? "" : c.text, other: !c.doko, source: "typed", note: dokoU.needsReview ? dokoU.reviewNote : undefined };
      } else if (line.dokoMaterialId && materialOf(db, line.dokoMaterialId)) {
        const m = materialOf(db, line.dokoMaterialId)!;
        row.doko = { selection: { type: dokoTypeOf(m), size: m.size, thickness: m.thickness ?? 0 }, text: "", other: false, source: "quote", materialName: m.name };
      } else row.doko = { selection: hint, text: "", other: false, source: "missing", note: dokoU.materialId ? `明細から「${materialOf(db, dokoU.materialId)?.name ?? ""}」と仮に計算しています。種別・サイズ・厚みを選んでください` : undefined };
    }
    out.push(row);
  }
  return out;
}

/** まだ決まっていない欄 (売上確定を断る理由。空 = 確定できる) */
export function tatamiMissing(rows: TatamiConfirmRow[]): string[] {
  const out: string[] = [];
  for (const r of rows) {
    if (r.heri?.source === "missing") out.push(`${r.label} の縁の品番`);
    if (r.doko?.source === "missing") out.push(`${r.label} の畳床`);
  }
  return out;
}

export function tatamiMissingMessage(missing: string[]): string | undefined {
  if (!missing.length) return undefined;
  return `畳の材料を登録してください: ${missing.slice(0, 3).join("・")}${missing.length > 3 ? ` ほか ${missing.length - 3} 件` : ""} (売上確定・請求書発行の画面の「畳の材料 (縁の品番・畳床)」。原価表にないものは書いて登録すると、本部・管理者が原価を設定します)。`;
}

/** 受注の畳の材料がそろっているか (売上確定の前の確かめ。欄のない受注は ok) */
export function tatamiReadiness(db: Database, o: Order, date: string): { ok: boolean; missing: string[]; reason?: string; rows: TatamiConfirmRow[] } {
  const rows = tatamiConfirmRows(db, o, date);
  const missing = tatamiMissing(rows);
  return { ok: !missing.length, missing, reason: tatamiMissingMessage(missing), rows };
}

/* ---------------- 画面のフォーム → 選択 ---------------- */

/** 「縁なし」の値・「その他」の値 (画面の部品と同じ) */
export const DOKO_OTHER = "__other__";

const clean = (v: FormDataEntryValue | null, max = 60) =>
  String(v ?? "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/**
 * フォームの値 → 受注の選択。tm.sent = 1 のときだけ読む (なければ undefined = 変えない)。
 * 欄: tm.<明細>.heri (品番)・tm.<明細>.heriNone (= 1 縁なし)・tm.<明細>.dokoType (種別のキー / __other__)・tm.<明細>.dokoSize・tm.<明細>.dokoThick (mm。空 = 標準)・tm.<明細>.dokoText (その他の文)。
 * 空の欄は未登録のまま (売上確定のときだけ断る。保存はできる)
 */
export function tatamiChoicesFromForm(fd: FormData, db: Database, rows: TatamiConfirmRow[], date: string, by: string, now: string): { value?: OrderTatamiMaterials; errors: string[] } {
  if (fd.get("tm.sent") !== "1") return { errors: [] };
  const errors: string[] = [];
  const index = brandIndex(db, date);
  const lines: OrderTatamiMaterials["lines"] = {};
  const sizes = new Set(DOKO_SIZE_CHOICES.map((c) => c.key));
  for (const r of rows) {
    const p = `tm.${r.key}`;
    const entry: { heri?: TatamiPartChoice; doko?: TatamiPartChoice } = {};
    if (r.heri) {
      if (fd.get(`${p}.heriNone`) === "1") entry.heri = { none: true };
      else {
        const text = clean(fd.get(`${p}.heri`));
        if (text) {
          const m = resolveHeriIn(index, text);
          entry.heri = m ? { materialId: m.id, ...(m.name !== text ? { text } : {}) } : { text };
        }
      }
    }
    if (r.doko) {
      const type = clean(fd.get(`${p}.dokoType`), 40);
      if (type === DOKO_OTHER) {
        const text = clean(fd.get(`${p}.dokoText`), 80);
        if (!text) errors.push(`${r.label}: 選択肢にない畳床は、種類・サイズ・厚みを書いてください。`);
        else {
          const m = resolveDokoText(db, text, date);
          entry.doko = m ? { materialId: m.id, text } : { text };
        }
      } else if (type) {
        const size = clean(fd.get(`${p}.dokoSize`), 20);
        const thickRaw = clean(fd.get(`${p}.dokoThick`), 10).replace(/mm$/i, "");
        // 原価表にある種別・サイズは厚みまで選ぶ (空 = まだ選んでいない)。原価表にない種別は厚みを書かなくてもよい (標準)
        const inTable = db.materials.some((m) => m.kind === "doko" && materialUsableOn(m, date) && dokoTypeOf(m) === type && m.size === size);
        if (size && !sizes.has(size)) errors.push(`${r.label}: 畳床のサイズを選び直してください。`);
        else if (thickRaw && !/^\d{1,3}$/.test(thickRaw)) errors.push(`${r.label}: 畳床の厚みは mm の数字で入れてください (例: 55)。`);
        else if (!size || (inTable && !thickRaw)) {
          // 選びかけ (サイズ・厚みがまだ): 登録しない (売上確定のときは「畳床」が未登録として断る)
        } else {
          const sel: DokoSelection = { type, size, thickness: thickRaw ? Number(thickRaw) : 0 };
          const m = dokoMaterialOf(db.materials, sel, date);
          entry.doko = m ? { materialId: m.id, doko: sel } : { text: dokoSelectionText(sel), doko: sel };
        }
      }
    }
    if (entry.heri || entry.doko) lines[r.key] = entry;
  }
  // 見積の明細でなくなった行の選択は持たない (欄の行だけ)
  return { value: { lines, by, at: now }, errors };
}

/** 選択が変わったか (変更履歴に残すか) */
export function tatamiChoicesChanged(a: OrderTatamiMaterials | undefined, b: OrderTatamiMaterials | undefined): boolean {
  const keys = new Set([...Object.keys(a?.lines ?? {}), ...Object.keys(b?.lines ?? {})]);
  for (const k of keys) {
    const x = a?.lines[k];
    const y = b?.lines[k];
    if (!sameChoice(x?.heri, y?.heri) || !sameChoice(x?.doko, y?.doko)) return true;
  }
  return false;
}

/** 選択の文 (変更履歴・経過メモ。「畳表替え 6帖: 縁 アラベスク / 畳床 建材床 (3型) 六一 55mm」) */
export function tatamiChoicesText(db: Pick<Database, "materials">, tm: OrderTatamiMaterials | undefined, rows: Pick<TatamiConfirmRow, "key" | "label">[]): string {
  const label = new Map(rows.map((r) => [r.key, r.label]));
  const part = (c: TatamiPartChoice | undefined, kind: "縁" | "畳床") => {
    if (!c) return "";
    if (c.none) return `${kind} なし`;
    const m = c.materialId ? db.materials.find((x) => x.id === c.materialId) : undefined;
    const sel = c.doko ? dokoSelectionText(c.doko) : "";
    return `${kind} ${m?.name ?? sel ?? ""}${!m ? `${sel ? "" : (c.text ?? "")} (原価未設定)` : ""}`.replace(/\s+/g, " ").trim();
  };
  return Object.entries(tm?.lines ?? {})
    .map(([k, v]) => `${label.get(k) ?? k}: ${[part(v.heri, "縁"), part(v.doko, "畳床")].filter(Boolean).join(" / ")}`)
    .join("、");
}

/* ---------------- 画面の選択肢 ---------------- */

export interface TatamiFieldOptions {
  /** 縁の照合の名前 (読み替えの言葉を含む) → 原価表の縁の名前 */
  heriKeys: { key: string; name: string }[];
  heriNames: string[];
  doko: DokoCatalog;
  sizes: { key: string; label: string }[];
}

export function tatamiFieldOptions(db: Database): TatamiFieldOptions {
  const index = brandIndex(db);
  const heriKeys = index.heri.map((a) => ({ key: a.key, name: a.material.name }));
  const heriNames = [...new Set(index.heri.map((a) => a.material.name))].sort((a, b) => a.localeCompare(b, "ja"));
  return { heriKeys, heriNames, doko: dokoCatalog(db), sizes: DOKO_SIZE_CHOICES };
}
