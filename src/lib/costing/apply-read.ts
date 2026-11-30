import "server-only";
import { mutate, newId, nowIso } from "@/lib/db/store";
import { withAiContext } from "@/lib/ai/usage";
import { AiError } from "@/lib/ai/provider";
import { readContractorQuote, type ContractorFile } from "@/lib/ai/contractor-quote";
import { itemFromLines, type CostSource } from "./calc";
import { normalizeContractorQuote, quotesOf, type RawContractorQuote } from "./read";
import { costingConfig, putSheet, sheetOf } from "./store";
import { sheetView, type CostingSheetView } from "./view";

/**
 * 協力業者様の見積書を AI で読み取り、原価・粗利の計算に足す (画面の「AI で読み取る」と「届いた見積書」の取り込みで共通)
 */

export async function readWithAi(files: ContractorFile[], userId: string): Promise<{ data?: RawContractorQuote; ai?: string; error: string }> {
  try {
    const r = await withAiContext({ kind: "contractor_quote", userId }, () => readContractorQuote(files));
    return { data: r.data, ai: r.ai, error: "" };
  } catch (err) {
    console.warn("[costing] read failed:", err);
    return { error: err instanceof AiError ? err.message : "AI の読み取りに失敗しました。" };
  }
}

/** 読み取った結果 (読めなかったときは注意だけの見積) を計算に足す。1 つのファイルに別々の業者の見積書があれば見積書ごとに分けて足す。足したら版を残す */
export async function appendRead(sheetId: string, read: { data?: RawContractorQuote; ai?: string; error: string }, files: CostSource["files"], userId: string): Promise<{ view?: CostingSheetView; lines: number; vendor: string }> {
  const now = nowIso();
  const raws = quotesOf(read.data ?? { vendor: "", warnings: [`読み取れませんでした: ${read.error} 原価の行を手で入力してください。`] });
  const norms = raws.map((raw) => {
    const n = normalizeContractorQuote(raw, { source: newId("cs"), line: () => newId("cl") }, { files, readAt: now, readBy: userId, ai: read.ai });
    if (raws.length > 1) n.source.warnings.unshift(`1 つのファイルに ${raws.length} 通の見積書が入っていたため、見積書ごとに分けました。`);
    return n;
  });
  const lines = norms.reduce((a, x) => a + x.lines.length, 0);
  const vendor = [...new Set(norms.map((x) => x.source.vendor))].join("・");
  let view: CostingSheetView | undefined;
  await mutate((d) => {
    const s = sheetOf(d, sheetId);
    if (!s) return;
    const cfg = costingConfig(d);
    for (const norm of norms) {
      s.state.sources.push(norm.source);
      s.state.lines.push(...norm.lines);
      for (const l of norm.lines) s.state.items.push(itemFromLines(newId("ci"), [l], cfg));
    }
    putSheet(d, s, userId, now, `${vendor} の見積を読み取り (${norms.length > 1 ? `${norms.length} 通・` : ""}${lines} 行)`);
    view = sheetView(d, s);
  });
  return { view, lines, vendor };
}
