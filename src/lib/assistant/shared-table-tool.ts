import "server-only";
import type { Database, User } from "@/lib/db/types";
import type { ToolDef } from "@/lib/ai/provider";
import type { SharedFilter, SharedTable } from "@/lib/db/types-shared";
import { canViewSharedTable } from "@/lib/auth/permissions";
import { liveRowsOf } from "@/lib/shared-tables/ops";
import { choiceKey, TYPE_LABEL } from "@/lib/shared-tables/columns";
import { totalOf } from "@/lib/shared-tables/query";
import { tableRows, visibleTables } from "@/lib/shared-tables/view";

/**
 * AI アシスタントの道具 shared_tables (共有の表の読み取り専用の検索・集計)
 * ------------------------------------------------------------
 * 表の一覧 (見られる表だけ) / 1 つの表の行の検索 (言葉・列の値) と数値の列の合計・平均・件数。
 * 見られる表・お客様の名前は画面と同じ (permissions.ts の canViewSharedTable・view.ts)。書き込みはしない
 */

export interface SharedTableToolResult {
  text: string;
  summary: string;
  sources: { label: string; href: string; kind: string }[];
}

export const sharedTablesTool: ToolDef = {
  name: "shared_tables",
  description:
    "共有の表 (メニュー「共有の表」。車両のオイル交換・車検、設備、SNS のネタ・KPI、イベントなど、スプレッドシートの代わりに社内で管理している一覧) を読む。table を省くと見られる表の一覧と列。table (表の名前か ID) を指定すると行を返し、search (言葉。空白で区切るとすべてを含む行) と where (列の名前 → 値。その値を含む行) で絞り、数値・金額の列は合計・平均・件数も返す。数字は返した値だけを使う (AI が計算しない)",
  parameters: {
    type: "object",
    properties: {
      table: { type: "string", description: "表の名前か ID (省略 = 表の一覧)" },
      search: { type: "string", description: "行を探す言葉" },
      where: { type: "object", additionalProperties: { type: "string" }, description: "列の名前 → 値 (その値を含む行。例 { \"店名\": \"合志\" })" },
      limit: { type: "integer", description: "返す行の数 (1〜100、既定 30)" },
    },
    required: [],
  },
};

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max).trim() : "");

function findTable(db: Database, user: User, key: string): SharedTable | undefined {
  const list = visibleTables(db, user);
  const k = choiceKey(key);
  return list.find((t) => t.id === key) ?? list.find((t) => choiceKey(t.name) === k) ?? list.find((t) => choiceKey(t.name).includes(k) || k.includes(choiceKey(t.name)));
}

export function runSharedTablesTool(db: Database, user: User, a: Record<string, unknown>): SharedTableToolResult {
  const key = str(a.table, 80);
  if (!key) {
    const tables = visibleTables(db, user);
    if (!tables.length) return { text: "見られる共有の表はありません。", summary: "表なし", sources: [] };
    const L = ["# 共有の表 (見られる表)"];
    for (const t of tables) {
      L.push(`- ${t.name} (ID ${t.id}・${liveRowsOf(db, t.id).length} 行) [開く](/tables/${t.id})${t.description ? ` — ${t.description.slice(0, 80)}` : ""}`);
      L.push(`  列: ${t.columns.map((c) => `${c.name} (${TYPE_LABEL[c.type]})`).join("・")}`);
    }
    return { text: L.join("\n"), summary: `表 ${tables.length} 件`, sources: tables.slice(0, 10).map((t) => ({ label: t.name, href: `/tables/${t.id}`, kind: "共有の表" })) };
  }
  const t = findTable(db, user, key);
  if (!t || !canViewSharedTable(user, t)) return { text: `「${key}」という共有の表は見つからないか、見る権限がありません。table を省くと見られる表の一覧が分かります。`, summary: "表なし", sources: [] };
  const filters: SharedFilter[] = [];
  const unknown: string[] = [];
  if (a.where && typeof a.where === "object" && !Array.isArray(a.where)) {
    for (const [name, value] of Object.entries(a.where as Record<string, unknown>).slice(0, 10)) {
      const col = t.columns.find((c) => c.id === name || choiceKey(c.name) === choiceKey(name));
      if (!col) unknown.push(name);
      else filters.push({ col: col.id, op: "contains", value: String(value ?? "").slice(0, 100) });
    }
  }
  const search = str(a.search, 100);
  const { rows } = tableRows(db, user, t, { sort: [], filters, search: search || undefined });
  const limit = Math.max(1, Math.min(100, Number(a.limit) || 30));
  const cols = t.columns.filter((c) => c.type !== "file");
  const L = [`# ${t.name} (${rows.length} 行${search || filters.length ? `・条件: ${[search && `言葉「${search}」`, ...filters.map((f) => `${t.columns.find((c) => c.id === f.col)?.name} に「${f.value}」`)].filter(Boolean).join("・")}` : ""})`];
  if (unknown.length) L.push(`注意: 表にない列 ${unknown.join("・")} は条件にしていません。列: ${t.columns.map((c) => c.name).join("・")}`);
  const nums = cols.filter((c) => c.type === "number" || c.type === "money");
  if (nums.length && rows.length) L.push(`集計: ${nums.map((c) => `${c.name} 合計 ${totalOf(c, rows, "sum")}・平均 ${totalOf(c, rows, "avg")}・件数 ${totalOf(c, rows, "count")}`).join(" / ")}`);
  L.push(`| 行 | ${cols.map((c) => c.name).join(" | ")} |`);
  L.push(`|---|${cols.map(() => "---").join("|")}|`);
  for (const r of rows.slice(0, limit)) L.push(`| [${r.seq}](/tables/${t.id}/rows/${r.id}) | ${cols.map((c) => (r.text[c.id] ?? "").replace(/\|/g, "／").replace(/\n/g, " ").slice(0, 60)).join(" | ")} |`);
  if (rows.length > limit) L.push(`(ほか ${rows.length - limit} 行。表の画面で絞り込めます)`);
  return { text: L.join("\n"), summary: `${t.name} ${rows.length} 行`, sources: [{ label: t.name, href: `/tables/${t.id}`, kind: "共有の表" }, ...rows.slice(0, 5).map((r) => ({ label: `${t.name} ${r.seq} 行目`, href: `/tables/${t.id}/rows/${r.id}`, kind: "共有の表" }))] };
}
