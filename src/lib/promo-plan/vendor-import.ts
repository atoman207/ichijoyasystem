/**
 * これまでの業者の部数表のファイルをまとめて取り込む (開発担当の手直し task = promo-vendor-files。src/lib/data-fix/promo-vendor-1212.ts)。
 * 1. 業者 (ハイコムポスティング・西日本新聞総合オリコミ・すぱいす) がなければ登録し、ファイルの区域表 (発注エリア) を足す
 * 2. ファイル (すぱいすは月の列ごと) を年間チラシ計画の行に突き合わせ (vendor-match.ts)、決まった行に発注エリアごとの部数を入れる。
 *    業者に発注したファイルがある = 発注済み、配布日が過ぎていれば配布済み (町別反応率の実績)
 * 画面で発注エリアごとの部数を入れた行・ほかの業者の行は変えない。何度実行しても同じ
 * 読むのはファイルの中身だけ (サーバー専用の import をしない。バイト列の読み込みは vendor-read.ts)
 */
import type { Database } from "@/lib/db/types";
import { type PlanLine, type PromoVendor, type Stamp, type VendorArea, PROMO_VENDORS_ID, readAreas, planId, planYears, readPlan, readVendorAreas, readVendors, vendorAreasId, writeSetting } from "./model";
import { canonVendorArea, lineAreasFromFiles, mergeVendorAreas, newVendorOfKind, vendorOfKind } from "./vendor-apply";
import { VENDOR_FILE_LABEL, type VendorFileKind, type VendorFileRead, roundCopies, vendorFileHints } from "./vendor-files";
import { type ItemResult, type MatchItem, type MatchLine, matchVendorFiles } from "./vendor-match";

export interface VendorImportFile {
  /** フォルダーを含めた名前 (「2025年度/2026.4/【按分】R8.4月2.3日ポス合志店…xlsx」。フォルダーの年・月も配布日の手がかり) */
  name: string;
  read: VendorFileRead | undefined;
}

export interface VendorImportLine {
  fy: number;
  lineId: string;
  storeId: string;
  date: string;
  content: string;
  copies: number;
  vendorName: string;
  files: string[];
  /** areas = 部数を入れる / screen = 画面で入れた部数があるので変えない / vendor = ほかの業者の行 / same = 前回と同じ */
  status: "areas" | "screen" | "vendor" | "same";
  areas: number;
  free: number;
  scaledFrom?: number;
  ordered: boolean;
  distributed: boolean;
}

export interface VendorImportPlan {
  files: { name: string; kind?: VendorFileKind; total?: number; rounds?: string; warnings: string[]; results: { round: string; line?: string; how?: string; why?: string; reasons: string[] }[] }[];
  vendors: { kind: VendorFileKind; vendorId: string; name: string; isNew: boolean; added: number; updated: number; areas: number }[];
  lines: VendorImportLine[];
  /** 様式の分からないファイル */
  unknown: string[];
  counts: { files: number; matchedRounds: number; unmatchedRounds: number; lines: number; distributed: number };
  /** 書き込む内容 (applyVendorImport が使う。plans は行の変わった年度だけ) */
  write: { vendors: PromoVendor[]; vendorAreas: Map<string, VendorArea[]>; plans: Map<number, PlanLine[]> };
}

type ImportDb = Pick<Database, "settings" | "stores">;

const base = (p: string) => p.replace(/\\/g, "/").split("/").pop() ?? p;

/** 区域表を足す順 (ファイルの配布日 → 名前の日付 → 名前) */
function fileOrder(f: VendorImportFile): string {
  const d = f.read?.date;
  if (d) return `${d}|${f.name}`;
  const h = vendorFileHints(f.name, []).dates.find((x) => x.year);
  return `${h ? `${h.year}-${String(h.month).padStart(2, "0")}-${String(h.day ?? 1).padStart(2, "0")}` : "0000"}|${f.name}`;
}

export function planVendorImport(db: ImportDb, input: VendorImportFile[], opts: { by: string; at: string; today: string; assign?: Record<string, string> }): VendorImportPlan {
  const stamp: Stamp = { by: opts.by, at: opts.at };
  // 名前の順 (渡す順・預けた順に左右されない結果にする)
  const files = [...input].sort((a, b) => a.name.localeCompare(b.name));
  // 1. 業者と区域表
  const vendors = readVendors(db).map((v) => ({ ...v }));
  const kinds = [...new Set(files.map((f) => f.read?.kind).filter((k): k is VendorFileKind => Boolean(k)))];
  const vendorOf = new Map<VendorFileKind, PromoVendor>();
  const vendorRows: VendorImportPlan["vendors"] = [];
  const vendorAreas = new Map<string, VendorArea[]>();
  const responseAreas = readAreas(db);
  for (const kind of kinds) {
    let v = vendorOfKind(vendors, kind);
    const isNew = !v;
    if (!v) {
      v = newVendorOfKind(kind);
      vendors.push(v);
    }
    vendorOf.set(kind, v);
    const start = readVendorAreas(db, v.id);
    let areas = start;
    // 区域表を登録するのは今の様式のファイル (fromMaster) だけ。配布日の古い順に足し、新しいファイルの名前・世帯数を残す
    // (以前の様式のハイコムのファイルは番号の振り方が今と違うことがあるので登録しない = 部数は名前で「区域表にないエリア」)
    const mine = files.filter((f) => f.read?.kind === kind && f.read.fromMaster).sort((a, b) => fileOrder(a).localeCompare(fileOrder(b)));
    for (const f of mine) areas = mergeVendorAreas(areas, v.id, f.read!.areas, { updateExisting: true, responseAreas }).areas;
    const startById = new Map(start.map((a) => [a.id, JSON.stringify(canonVendorArea(a))]));
    const added = areas.filter((a) => !startById.has(a.id)).length;
    const updated = areas.filter((a) => startById.has(a.id) && startById.get(a.id) !== JSON.stringify(a)).length;
    vendorAreas.set(v.id, areas);
    vendorRows.push({ kind, vendorId: v.id, name: v.name, isNew, added, updated, areas: areas.length });
  }
  // 2. 計画の行との突き合わせ
  const storeShort = new Map(db.stores.map((s) => [s.id, s.shortName || s.name.replace(/店$/, "")]));
  const shortNames = [...new Set([...storeShort.values()].filter(Boolean))];
  const plans = new Map<number, PlanLine[]>();
  const lines: MatchLine[] = [];
  for (const fy of planYears(db)) {
    const ls = readPlan(db, fy).lines;
    plans.set(fy, ls.map((l) => ({ ...l })));
    for (const l of ls) lines.push({ ...l, fy });
  }
  const items: (MatchItem & { file: VendorImportFile; label: string })[] = [];
  const fileRows: VendorImportPlan["files"] = [];
  const unknown: string[] = [];
  for (const f of files) {
    if (!f.read) {
      unknown.push(f.name);
      continue;
    }
    const hints = vendorFileHints(f.name, shortNames);
    const rounds = f.read.rounds?.length ? f.read.rounds : [{ label: "", copies: f.read.copies, total: f.read.total ?? 0 }];
    for (const r of rounds) items.push({ key: `${f.name}#${r.label}`, path: f.name, hints, medium: VENDOR_FILE_LABEL[f.read.kind].medium, total: r.total, ...("month" in r && r.month ? { month: r.month } : {}), file: f, label: r.label });
    fileRows.push({ name: f.name, kind: f.read.kind, total: f.read.total, rounds: f.read.rounds && f.read.rounds.length > 1 ? f.read.rounds.map((r) => `${r.label} ${r.total}`).join("・") : undefined, warnings: f.read.warnings, results: [] });
  }
  const results: ItemResult[] = matchVendorFiles(items, lines, storeShort);
  // 人が決めた組み合わせ (assign: ファイル#回 → 行の ID か skip)
  for (const r of results) {
    const a = opts.assign?.[r.item.key] ?? opts.assign?.[r.item.path];
    if (!a) continue;
    if (a === "skip") Object.assign(r, { lineId: undefined, how: undefined, why: "指定で使わない" });
    else if (lines.some((l) => l.id === a)) Object.assign(r, { lineId: a, how: "single", why: undefined, reasons: ["指定の行"] });
  }
  const lineById = new Map(lines.map((l) => [l.id, l]));
  for (const r of results) {
    const row = fileRows.find((x) => x.name === r.item.path);
    const it = items.find((x) => x.key === r.item.key)!;
    const l = r.lineId ? lineById.get(r.lineId) : undefined;
    row?.results.push({ round: it.label, ...(l ? { line: `${l.fy}年度 ${l.storeId} ${l.date} ${l.content} ${l.copies}部` } : {}), ...(r.how ? { how: r.how } : {}), ...(r.why ? { why: r.why } : {}), reasons: r.reasons });
  }
  // 3. 行ごとに部数を入れる
  const parts = new Map<string, (typeof items)[number][]>();
  for (const r of results) if (r.lineId) parts.set(r.lineId, [...(parts.get(r.lineId) ?? []), items.find((x) => x.key === r.item.key)!]);
  const out: VendorImportLine[] = [];
  for (const [lineId, its] of parts) {
    const l = lineById.get(lineId)!;
    const fy = l.fy;
    const arr = plans.get(fy)!;
    const i = arr.findIndex((x) => x.id === lineId);
    const cur = arr[i];
    const kind = its[0].file.read!.kind;
    const vendor = vendorOf.get(kind)!;
    const names = [...new Set(its.map((x) => base(x.file.name) + (x.label ? ` (${x.label})` : "")))];
    const row: VendorImportLine = { fy, lineId, storeId: cur.storeId, date: cur.date, content: cur.content, copies: cur.copies, vendorName: vendor.name, files: names, status: "areas", areas: 0, free: 0, ordered: Boolean(cur.ordered), distributed: Boolean(cur.distributed) };
    if (cur.vendorId && cur.vendorId !== vendor.id && !cur.areaFiles) row.status = "vendor";
    else if (cur.areas.length && !cur.areaFiles) row.status = "screen";
    if (row.status !== "areas") {
      out.push(row);
      continue;
    }
    const got = lineAreasFromFiles(
      its.map((x) => ({ copies: roundCopies(x.file.read!, x.month)?.copies ?? x.file.read!.copies, areas: x.file.read!.areas })),
      vendorAreas.get(vendor.id) ?? [],
      cur.copies || undefined,
    );
    const same = cur.areaFiles && JSON.stringify(cur.areas) === JSON.stringify(got.areas) && JSON.stringify(cur.areaFiles.names) === JSON.stringify(names) && cur.vendorId === vendor.id && cur.ordered && (cur.distributed || cur.date > opts.today);
    const next: PlanLine = {
      ...cur,
      vendorId: vendor.id,
      areas: got.areas,
      areaFiles: same ? cur.areaFiles : { names, ...(got.scaledFrom !== undefined ? { scaledFrom: got.scaledFrom } : {}), by: stamp.by, at: stamp.at },
      ordered: cur.ordered ?? stamp,
      ...(cur.distributed ? { distributed: cur.distributed } : cur.date <= opts.today ? { distributed: stamp } : {}),
    };
    arr[i] = next;
    Object.assign(row, { status: same ? "same" : "areas", areas: got.areas.filter((a) => a.vendorAreaId).length, free: got.areas.filter((a) => !a.vendorAreaId).length, ...(got.scaledFrom !== undefined ? { scaledFrom: got.scaledFrom } : {}), ordered: true, distributed: Boolean(next.distributed) });
    out.push(row);
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || a.storeId.localeCompare(b.storeId));
  // 書くのは行の変わった年度だけ (ほかの年度の計画の設定を読み直した形で書き直さない)
  const touched = new Set(out.filter((x) => x.status === "areas").map((x) => x.fy));
  for (const fy of [...plans.keys()]) if (!touched.has(fy)) plans.delete(fy);
  return {
    files: fileRows,
    vendors: vendorRows,
    lines: out,
    unknown,
    counts: { files: files.length, matchedRounds: results.filter((r) => r.lineId).length, unmatchedRounds: results.filter((r) => !r.lineId).length, lines: out.filter((x) => x.status === "areas" || x.status === "same").length, distributed: out.filter((x) => x.distributed).length },
    write: { vendors, vendorAreas, plans },
  };
}

/** 書き込む (変わった設定の行だけ)。変わった設定の ID を返す */
export function applyVendorImport(db: ImportDb, p: VendorImportPlan, by: string, at: string): string[] {
  const changed: string[] = [];
  const put = (id: string, value: Record<string, unknown>) => {
    const old = db.settings.find((s) => s.id === id)?.value;
    if (old && JSON.stringify(old) === JSON.stringify(value)) return;
    if (!old && Object.values(value).every((v) => Array.isArray(v) && !v.length)) return; // 空のままの設定は作らない
    writeSetting(db, id, value, by, at);
    changed.push(id);
  };
  put(PROMO_VENDORS_ID, { vendors: p.write.vendors });
  for (const [vid, areas] of p.write.vendorAreas) put(vendorAreasId(vid), { areas });
  for (const [fy, lines] of p.write.plans) {
    const cur = readPlan(db, fy);
    put(planId(fy), { budget: cur.budget, lines });
  }
  return changed;
}

/** 確認の文 */
export function vendorImportSummary(p: VendorImportPlan): string {
  const v = p.vendors.map((x) => `${x.name}${x.isNew ? " (新しく登録)" : ""} 区域表 ${x.areas} エリア (新しく ${x.added}・更新 ${x.updated})`).join(" / ");
  const c = p.counts;
  return `${v || "業者のファイルなし"} / 計画の行 ${c.lines} 件に発注エリアごとの部数 (配布済み ${c.distributed} 件) / 突き合わせ: 決まった ${c.matchedRounds} 回・決まらない ${c.unmatchedRounds} 回${p.unknown.length ? ` / 様式の分からないファイル ${p.unknown.length} 件` : ""}`;
}
