/**
 * スプレッドシートの移行の照合 (ご契約 2026-12-11「■5 データの移行と照合」の「照合結果報告書」)。
 * 元のスプレッドシート (取込に使った本文 = source/_internal/docs/119-data-fix/*.json) と、取り込んだあとのシステムのデータを
 * 表・資料ごとに突き合わせ、行数・セルの数・数値の合計・本文の文字数が一致するかを .xlsx (と JSON) にまとめる。何も書かない。
 *
 *   本番 (取込のあと): node scripts/ops/migration-reconcile.mjs --bodies <フォルダー> --mirror /srv/ichijoya/data/database/ichijoya-data.sqlite \
 *                        --materials /srv/ichijoya/data/database/ichijoya-materials.sqlite --out <報告書.xlsx>
 *   予行 (本番に書かない): node scripts/ops/migration-reconcile.mjs --bodies <フォルダー> --rehearse --materials <資料庫の写し> --out <報告書.xlsx>
 *     予行は一時フォルダーの JSON (サンプルの社員・店舗) に同じ手直し (data-fix) を書いてから照合する。資料庫は必ず写しを渡す
 *
 * 照合のしかた
 *  - 共有の表: 元のシートのデータの範囲 (見出しの次の行〜最後の行) の空でない行 = 取り込んだ行 + 取り込まない行 (注記・合計の行・見出しの繰り返し・止めた行のあと)。
 *    システムの行は元の行番号 (取込の印) で 1 行ずつ対応させ、列ごとに 入力のあるセルの数 と 数値・金額の合計 を 元のシート / 取込の計画 / システム で比べる
 *  - 社内資料・議事録: 資料庫の選んだ節 (タブ) の文字数 (空白を除く) と、登録した社内資料の本文 (出典の行を除く) の文字数・件数。本文は取込の計画と 1 件ずつ同じか
 *  - 棚卸・年間チラシ計画・事務改善シート・慶弔リスト: 取込の計画の件数・合計とシステムの件数・合計
 *  - 業者の部数表のファイル (vendor-NN.json): ファイルから決まる計画の行 (年度 × 店舗) の行数・部数と、システムの行 (元のファイルの印 areaFiles のある行) の行数・部数
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createJiti } from "jiti";

const args = process.argv.slice(2);
const opt = (k) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (k) => args.includes(`--${k}`);
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const bodies = opt("bodies") ? path.resolve(opt("bodies")) : undefined;
const mirror = opt("mirror") ? path.resolve(opt("mirror")) : undefined;
const rehearse = flag("rehearse");
const materials = opt("materials");
const out = opt("out") ? path.resolve(opt("out")) : undefined;
if (!bodies || !out || (!mirror && !rehearse)) {
  console.error("使い方: --bodies <フォルダー> (--mirror <ichijoya-data.sqlite> | --rehearse) [--materials <資料庫>] --out <報告書.xlsx>");
  process.exit(2);
}
if (rehearse && materials && path.resolve(materials).startsWith("/srv/ichijoya/")) {
  console.error("予行では資料庫の写しを --materials に渡してください (本番の資料庫は開きません)");
  process.exit(2);
}

/* ---------------- 一時フォルダーの JSON (アプリの関数を使うため。本番のデータベースには繋がない) ---------------- */
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ichijoya-reconcile-"));
fs.mkdirSync(path.join(work, "data"), { recursive: true });
Object.assign(process.env, {
  DATA_BACKEND: "json",
  DATA_FILE_NAME: "reconcile-db.json",
  FILE_STORAGE_DIR: path.join(work, "uploads"),
  DB_SNAPSHOT: "off",
  ICHIJOYA_DATA_DB: "off",
  ICHIJOYA_DATA_DB_PATH: path.join(work, "mirror.sqlite"),
  CHATBOT_DB_PATH: path.join(work, "chatbot.sqlite"),
  CHAT_DB_PATH: path.join(work, "chat.sqlite"),
  ROUTING_DB_PATH: path.join(work, "routing.sqlite"),
  PUSH_DB_PATH: path.join(work, "push.sqlite"),
  PUSH_VAPID_FILE: path.join(work, "push-vapid.json"),
  BACKUP_DIR: path.join(work, "backups"),
  DB_CACHE_DIR: path.join(work, "cache"),
  ICHIJOYA_MATERIALS_DB_PATH: materials ? path.resolve(materials) : path.join(work, "materials.sqlite"),
  SESSION_SECRET: "reconcile-only",
  APP_BASE_URL: "https://example.test",
  TZ: "Asia/Tokyo",
});
for (const k of Object.keys(process.env)) if (/^(SMTP_|RESEND_|SENDGRID_|LINE_|CHATWORK_|OPENAI_|ANTHROPIC_|GOOGLE_|NEXT_PUBLIC_SUPABASE_|SUPABASE_|AI_INTAKE_|FAX_|CRON_SECRET)/.test(k)) delete process.env[k];
process.chdir(work);
const stubs = path.join(root, "scripts/tests/ops-reports/stubs");
const jiti = createJiti(import.meta.url, {
  alias: {
    "next/navigation": path.join(stubs, "next-navigation.cjs"),
    "next/cache": path.join(stubs, "next-cache.cjs"),
    "@/lib/auth/session": path.join(stubs, "session.cjs"),
    "@": path.join(root, "src"),
    "server-only": path.join(root, "scripts/tests/maps/empty.cjs"),
  },
  moduleCache: true,
});
const imp = (p) => jiti.import(path.join(root, "src", p));

const store = await imp("lib/db/store.ts");
const RS = await imp("lib/shared-tables/read-sheet.ts");
const ST = await imp("lib/shared-tables/import-stage.ts");
const COLS = await imp("lib/shared-tables/columns.ts");
const MDB = await imp("lib/registry/materials-db.ts");
const PROMOTE = await imp("lib/registry/promote.ts");
const INV = await imp("lib/inventory/import.ts");
const OFFICE = await imp("lib/office.ts");
const PROMO_FILES = await imp("lib/promo-plan/import-files.ts");
const PROMO_WB = await imp("lib/promo-plan/workbook.ts");
const PROMO_KPI = await imp("lib/ops-reports/promo-products.ts");
const VREAD = await imp("lib/promo-plan/vendor-read.ts");
const VIMP = await imp("lib/promo-plan/vendor-import.ts");
const PMODEL = await imp("lib/promo-plan/model.ts");
const XW = await imp("lib/xlsx-write.ts");

const readBody = (name) => {
  const f = path.join(bodies, name);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
};
const B = {
  shared: readBody("shared-tables.json"),
  knowledge: readBody("knowledge.json"),
  stocktake: readBody("stocktake.json"),
  promo: readBody("promo-plan.json"),
  office: readBody("office.json"),
};
// 業者の部数表のファイル (分けた本文。読むときに 1 つずつ)
const vendorBodies = fs.readdirSync(bodies).filter((n) => /^vendor-\d+\.json$/.test(n)).sort();
const vendorRun = readBody("vendor-run.json");

/* ---------------- システムの側のデータ ---------------- */
const db = store.getDb();
const parse = (v, d) => {
  if (v === null || v === undefined || v === "") return d;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return d;
  }
};
let target;
let source;
if (mirror) {
  const { DatabaseSync } = await import("node:sqlite");
  const m = new DatabaseSync(path.resolve(mirror), { readOnly: true });
  const all = (sql) => m.prepare(sql).all();
  // 取込の計画 (社員・店舗の列の読み取り) は本番と同じ社員・店舗で
  db.users = all("select id, name, kana, email, role, store_id, active from users").map((u) => ({ id: u.id, name: u.name, kana: u.kana ?? undefined, email: u.email, role: u.role, storeId: u.store_id ?? undefined, active: Boolean(u.active) }));
  db.stores = all("select id, code, name, short_name, kind from stores").map((s) => ({ id: s.id, code: s.code, name: s.name, shortName: s.short_name ?? undefined, kind: s.kind ?? undefined }));
  target = {
    sharedTables: all("select id, name, columns, deleted_at from shared_tables").map((t) => ({ id: t.id, name: t.name, columns: parse(t.columns, []), deletedAt: t.deleted_at ?? undefined })),
    sharedRows: all("select id, table_id, cells, import_ref, deleted_at from shared_rows").map((r) => ({ id: r.id, tableId: r.table_id, cells: parse(r.cells, {}), importRef: parse(r.import_ref, undefined), deletedAt: r.deleted_at ?? undefined })),
    knowledge: all("select id, title, body, source_ref, active, meeting, edited_at from knowledge").map((k) => ({ id: k.id, title: k.title, body: k.body ?? "", sourceRef: k.source_ref ?? undefined, active: k.active === null ? true : Boolean(k.active), meeting: parse(k.meeting, undefined), editedAt: k.edited_at ?? undefined })),
    settings: all("select id, value from settings").map((s) => ({ id: s.id, value: parse(s.value, null) })),
    officeImprovements: all("select id, source, source_ref from office_improvements").map((r) => ({ id: r.id, source: r.source, sourceRef: r.source_ref })),
    condolences: all("select id, source, source_ref from condolences").map((r) => ({ id: r.id, source: r.source, sourceRef: r.source_ref })),
  };
  m.close();
  source = `本番のデータベース (VPS の写し ${path.basename(mirror)})`;
} else {
  // 予行: 一時フォルダーの JSON に同じ手直しを書く (担当者はサンプルの管理者に置き換える)
  const admin = db.users.find((u) => u.active && u.role === "admin");
  const call = async (mod, fn, task, body) => {
    const M = await imp(mod);
    const res = await M[fn](new URL(`http://reconcile.local/api/cron/data-fix?task=${task}&apply=1`), new Request("http://reconcile.local/", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
    const j = await res.json();
    console.log(`予行 ${task}: HTTP ${res.status} ${j.applied ? "書いた" : "書いていない"}${j.problems?.length ? ` 問題: ${j.problems.slice(0, 3).join(" / ")}` : ""}${j.error ? ` ${j.error}` : ""}`);
  };
  if (B.stocktake) await call("lib/data-fix/stocktake.ts", "stocktakeImportFix", "stocktake-import", B.stocktake);
  if (B.knowledge) await call("lib/data-fix/knowledge-1211.ts", "knowledgePromoteFix", "knowledge-promote", { ...B.knowledge, owner: admin.id });
  if (B.promo) await call("lib/data-fix/promo-plan.ts", "promoPlanWorkbookFix", "promo-plan-workbook", B.promo);
  if (B.shared) await call("lib/data-fix/shared-tables-1211.ts", "sharedTableImportFix", "shared-table-import", { ...B.shared, owner: admin.id });
  if (B.office) await call("lib/data-fix/office-1212.ts", "officeImportFix", "office-import", { ...B.office, owner: admin.id });
  if (vendorBodies.length && vendorRun) {
    const VF = await imp("lib/data-fix/promo-vendor-1212.ts");
    for (const n of vendorBodies) {
      const res = await VF.promoVendorFilesFix(new URL("http://reconcile.local/api/cron/data-fix?task=promo-vendor-files&stage=reconcile"), new Request("http://reconcile.local/", { method: "POST", body: fs.readFileSync(path.join(bodies, n)), headers: { "content-type": "application/json" } }));
      const j = await res.json();
      console.log(`予行 promo-vendor-files 預ける ${n}: HTTP ${res.status} ${j.staged ?? ""}${j.problems?.length ? ` 問題: ${j.problems.slice(0, 3).join(" / ")}` : ""}`);
    }
    await call("lib/data-fix/promo-vendor-1212.ts", "promoVendorFilesFix", "promo-vendor-files&stage=reconcile&run=1", { ...vendorRun, owner: admin.id });
  }
  const d = store.getDb();
  target = { sharedTables: d.sharedTables ?? [], sharedRows: d.sharedRows ?? [], knowledge: d.knowledge ?? [], settings: d.settings ?? [], officeImprovements: d.officeImprovements ?? [], condolences: d.condolences ?? [] };
  source = "予行 (一時フォルダーの JSON に同じ取込を書いたもの。本番ではありません)";
}

/* ---------------- 共通 ---------------- */
const blankCell = (v) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);
const rawNumber = (s) => {
  const t = String(s ?? "")
    .normalize("NFKC")
    .replace(/[¥￥,円\s]/g, "")
    .replace(/^▲|^△/, "-");
  if (!t || !/^-?\d+(\.\d+)?$/.test(t)) return undefined;
  return Number(t);
};
const r2 = (n) => Math.round(n * 100) / 100;
const chars = (s) => String(s ?? "").replace(/\s+/g, "").length;
const sha = (s) => crypto.createHash("sha1").update(String(s)).digest("hex");
const results = { shared: [], sharedColumns: [], knowledge: [], other: [], notes: [] };
const verdict = (ok) => (ok ? "一致" : "差あり");

/* ---------------- 1. 共有の表 ---------------- */
if (B.shared) {
  const year = new Date().getFullYear();
  const grids = new Map(B.shared.files.map((f) => [f.name, RS.gridsFromFile(f.name, Buffer.from(f.base64, "base64"))]));
  for (const t of B.shared.tables) {
    const table = target.sharedTables.find((x) => x.name === t.name && !x.deletedAt);
    const rows = table ? target.sharedRows.filter((r) => r.tableId === table.id && !r.deletedAt) : [];
    let colOffset = 0;
    for (const s of t.sheets) {
      const gs = grids.get(t.file) ?? [];
      const settings = ST.cleanSettings(s.settings, year);
      const { grid, plan } = ST.buildPlan(db, gs, s.sheet, settings);
      const first = plan.headerRow + (plan.headerRows === 2 ? 1 : 0) + 1;
      const last = settings.lastRow ?? grid.rows.length;
      const nonEmpty = [];
      for (let n = first; n <= Math.min(last, grid.rows.length); n++) if ((grid.rows[n - 1] ?? []).some((c) => String(c ?? "").trim())) nonEmpty.push(n);
      const planRows = new Set(plan.rows.map((r) => r.row));
      const afterStop = plan.stoppedAt ? nonEmpty.filter((n) => n >= plan.stoppedAt.row).length : 0;
      const rejectedRows = new Set(plan.rejectedRows.map((r) => r.row));
      const sysRows = rows.filter((r) => (r.importRef?.sheet ?? "") === plan.sheet || (!r.importRef?.sheet && t.sheets.length === 1));
      const sysByRow = new Map(sysRows.map((r) => [r.importRef?.row, r]));
      const missing = [...planRows].filter((n) => !sysByRow.has(n));
      const extra = sysRows.filter((r) => !planRows.has(r.importRef?.row));
      const excluded = nonEmpty.filter((n) => !planRows.has(n));
      const reasons = [];
      if (plan.skipped.notes) reasons.push(`※ の注記 ${plan.skipped.notes} 行`);
      if (plan.skipped.totals) reasons.push(`合計の行 ${plan.skipped.totals} 行`);
      if (plan.skipped.headers) reasons.push(`見出しの繰り返し ${plan.skipped.headers} 行`);
      if (rejectedRows.size) reasons.push(`必ず入れる列が空 ${rejectedRows.size} 行`);
      if (afterStop) reasons.push(`${plan.stoppedAt.row} 行目から別の表 (${plan.stoppedAt.reason}) ${afterStop} 行`);
      const explained = plan.skipped.notes + plan.skipped.totals + plan.skipped.headers + rejectedRows.size + afterStop;
      // 列ごと
      const used = plan.columns.filter((c) => !c.skip);
      const tableCols = table?.columns ?? [];
      let colOk = true;
      used.forEach((c, i) => {
        const col = tableCols[colOffset + i] ?? tableCols.find((x) => x.name === c.name);
        const numeric = c.type === "number" || c.type === "money";
        let rawFilled = 0;
        let rawSum = 0;
        let planFilled = 0;
        let planSum = 0;
        let sysFilled = 0;
        let sysSum = 0;
        for (const pr of plan.rows) {
          const raw = c.sources.map((j) => String(grid.rows[pr.row - 1]?.[j] ?? "").trim()).filter(Boolean).join(" ");
          if (raw) rawFilled++;
          if (numeric) rawSum += rawNumber(raw) ?? 0;
          const pv = pr.cells[c.key];
          if (!blankCell(pv)) planFilled++;
          if (numeric && typeof pv === "number") planSum += pv;
          const sr = sysByRow.get(pr.row);
          const sv = sr && col ? sr.cells?.[col.id] : undefined;
          if (!blankCell(sv)) sysFilled++;
          if (numeric && typeof sv === "number") sysSum += sv;
        }
        const ok = planFilled === sysFilled && (!numeric || r2(planSum) === r2(sysSum));
        if (!ok) colOk = false;
        const notes = [];
        if (c.fillDown && planFilled > rawFilled) notes.push(`空欄は上の行と同じ (${planFilled - rawFilled} セルを上の行の値で埋めた)`);
        if (c.rejected) notes.push(`読めなかった値 ${c.rejected} セルは空欄で取り込み、元の値は行の変更履歴に残した`);
        if (numeric && r2(rawSum) !== r2(planSum) && !c.rejected) notes.push(`元のシートの数字の書き方 (円未満・文字つき) の違い ${r2(planSum - rawSum).toLocaleString("ja-JP")}`);
        if (!numeric && rawFilled > planFilled && !c.rejected && !c.fillDown) notes.push(`読み取りで空欄になった値 ${rawFilled - planFilled} セル`);
        results.sharedColumns.push({
          table: t.name,
          sheet: plan.sheet,
          column: `${c.letters} ${col?.name ?? c.name}`,
          type: COLS.TYPE_LABEL?.[c.type] ?? c.type,
          rawFilled,
          planFilled,
          sysFilled,
          rawSum: numeric ? r2(rawSum) : null,
          planSum: numeric ? r2(planSum) : null,
          sysSum: numeric ? r2(sysSum) : null,
          verdict: verdict(ok),
          note: notes.join(" / "),
        });
      });
      colOffset += used.length;
      const blankImported = plan.rows.filter((r) => !nonEmpty.includes(r.row)).map((r) => r.row);
      const rowsOk = sysRows.length === plan.rows.length && !missing.length && !extra.length && excluded.length === explained && !blankImported.length && nonEmpty.length === plan.rows.length + excluded.length;
      results.shared.push({
        table: t.name,
        file: t.file,
        sheet: plan.sheet,
        range: `${first}〜${Math.min(last, grid.rows.length)} 行目`,
        srcRows: nonEmpty.length,
        excluded: excluded.length,
        excludedWhy: reasons.join(" / ") || "—",
        planRows: plan.rows.length,
        sysRows: sysRows.length,
        columns: used.length,
        verdict: verdict(rowsOk && colOk && Boolean(table)),
        note: [!table ? "システムに表がありません (取込の前)" : "", missing.length ? `システムにない行: ${missing.slice(0, 10).join("・")}` : "", extra.length ? `元のシートにない行 ${extra.length} 行 (取込のあとに画面で足した行)` : "", excluded.length !== explained ? `理由の分からない取り込まない行 ${excluded.length - explained} 行` : "", blankImported.length ? `元のシートで空の行を取り込んだ: ${blankImported.slice(0, 10).join("・")} 行目` : ""].filter(Boolean).join(" / "),
      });
    }
  }
}

/* ---------------- 2. 社内資料・議事録 ---------------- */
if (B.knowledge) {
  const mdb = MDB.openMaterials(process.env.ICHIJOYA_MATERIALS_DB_PATH);
  if (!mdb) results.notes.push("資料庫 (--materials) が開けないため、社内資料・議事録は照合していません");
  else {
    const live = target.knowledge.filter((k) => k.active !== false);
    for (const d of B.knowledge.docs) {
      const { doc, candidates } = PROMOTE.resolveMaterialDoc(mdb, d.doc);
      if (!doc) {
        results.knowledge.push({ doc: d.doc, kind: d.minutes ? "議事録" : "社内資料", sections: 0, srcChars: 0, planEntries: 0, sysEntries: 0, sameBody: 0, sysChars: 0, verdict: "差あり", note: `資料庫に見つかりません (候補 ${candidates.length})` });
        continue;
      }
      const chunks = MDB.getChunks(mdb, doc.id);
      const sel = { sections: d.sections, exclude: d.exclude, category: d.category, visibility: d.visibility, widen: d.widen, minutes: d.minutes };
      const { picked, unmatched } = PROMOTE.selectChunks(doc, chunks, sel);
      const drafts = PROMOTE.knowledgeDrafts(doc, chunks, sel);
      const prefix = `material:${doc.id}#`;
      const sys = live.filter((k) => (k.sourceRef ?? "").startsWith(prefix));
      const byRef = new Map(sys.map((k) => [k.sourceRef, k]));
      const sameBody = drafts.filter((x) => byRef.get(x.sourceRef) && sha(byRef.get(x.sourceRef).body) === sha(x.body)).length;
      const edited = sys.filter((k) => k.editedAt).length;
      const strip = (body) =>
        String(body)
          .split("\n")
          .filter((l) => !/^出典: クライアント資料/.test(l) && !/^…\(続きはデータ台帳の資料庫にあります\)$/.test(l))
          .join("\n");
      const srcChars = picked.reduce((a, c) => a + chars(c.body), 0);
      const planChars = drafts.reduce((a, x) => a + chars(strip(x.body)), 0);
      const sysChars = sys.reduce((a, k) => a + chars(strip(k.body)), 0);
      const sections = new Set(picked.map((c) => c.section)).size;
      const missingRefs = drafts.filter((x) => !byRef.has(x.sourceRef)).length;
      const charsOk = d.minutes ? sysChars === planChars || edited > 0 : srcChars === planChars && (sysChars === planChars || edited > 0);
      const ok = !missingRefs && sys.length === drafts.length && sameBody + edited >= drafts.length && charsOk;
      const notes = [];
      if (unmatched.length) notes.push(`見つからなかった節: ${unmatched.join("・")}`);
      if (edited) notes.push(`取込のあとに画面で直した資料 ${edited} 件 (直す前の内容は版の履歴)`);
      if (d.minutes) notes.push(`会議ごとに分けて登録 (${new Set(drafts.map((x) => x.meeting?.key ?? x.sourceRef)).size} 回の会議。見出し・日付・決定事項を整えるため、文字数は元と少し違います)`);
      else if (srcChars !== planChars) notes.push(`元の節と登録する本文の文字数が違います (${(planChars - srcChars).toLocaleString("ja-JP")} 文字)`);
      const parts = drafts.filter((x) => / \(\d+\/\d+\)$/.test(x.title)).length;
      if (parts && !d.minutes) notes.push(`長い節は 8,000 文字ごとに分けて登録 (${parts} 件。マニュアルの画面ではつないで読めます)`);
      if (missingRefs) notes.push(`システムにない資料 ${missingRefs} 件 (取込の前)`);
      results.knowledge.push({ doc: doc.name.replace(/\.[^.]+$/, ""), kind: d.minutes ? "議事録" : "社内資料", sections, srcChars, planEntries: drafts.length, sysEntries: sys.length, sameBody, sysChars, verdict: verdict(ok), note: notes.join(" / ") });
    }
  }
}

/* ---------------- 3. 棚卸・年間チラシ計画・事務 (参考) ---------------- */
const setting = (id) => target.settings.find((s) => s.id === id)?.value;
if (B.stocktake) {
  const buf = Buffer.from(B.stocktake.file, "base64");
  const plan = INV.planStocktakeImport(db, buf, { fileName: B.stocktake.fileName ?? "棚卸表.xlsx", userId: "system", at: new Date().toISOString() });
  for (const s of plan.stores) {
    const st = setting(`stocktake:${plan.date}:${s.storeId}`);
    const lines = st?.lines ?? [];
    const amount = lines.reduce((a, l) => a + Math.round((l.qty ?? 0) * (l.unitPrice ?? 0) * 100) / 100, 0);
    const ok = Boolean(st) && lines.length === s.lines && r2(amount) === r2(s.amount);
    results.other.push({ area: "棚卸", item: `${plan.date} ${s.label}`, srcCount: s.lines, sysCount: lines.length, srcSum: r2(s.amount), sysSum: r2(amount), verdict: verdict(ok), note: st ? "" : "システムにありません (取込の前)" });
  }
  for (const c of plan.cover) if (r2(c.computed) !== r2(c.sheet)) results.notes.push(`棚卸: 元のシートの「表紙」の ${c.label} は ${r2(c.sheet).toLocaleString("ja-JP")} 円、明細の合計は ${r2(c.computed).toLocaleString("ja-JP")} 円 (システムは明細の合計)`);
}
if (B.promo) {
  const sheets = B.promo.files.flatMap((f) => PROMO_FILES.sheetsFromFile(f.name, Buffer.from(f.base64, "base64")));
  const p = PROMO_WB.planPromoWorkbook(db, sheets, PROMO_KPI.promoKpiSettings(db).fyStartMonth);
  for (const plan of [p.plan, p.prior].filter(Boolean)) {
    const sys = setting(`promo_plan:${plan.fy}`);
    // 取込の行 (ID が内容から決まる) だけ。画面で足した行は数えない
    const srcIds = new Set(plan.lines.map((l) => l.id));
    const imported = (sys?.lines ?? []).filter((l) => srcIds.has(l.id));
    const byStore = new Map();
    for (const l of plan.lines) byStore.set(l.storeId, (byStore.get(l.storeId) ?? { src: 0, srcCopies: 0, sys: 0, sysCopies: 0 }));
    for (const l of plan.lines) {
      const e = byStore.get(l.storeId);
      e.src++;
      e.srcCopies += l.copies;
    }
    for (const l of imported) {
      const e = byStore.get(l.storeId) ?? { src: 0, srcCopies: 0, sys: 0, sysCopies: 0 };
      e.sys++;
      e.sysCopies += l.copies;
      byStore.set(l.storeId, e);
    }
    for (const [sid, e] of byStore) {
      const name = db.stores.find((s) => s.id === sid)?.name ?? sid;
      results.other.push({ area: "年間チラシ計画", item: `${plan.fy}年度 ${name} (行数・部数)`, srcCount: e.src, sysCount: e.sys, srcSum: e.srcCopies, sysSum: e.sysCopies, verdict: verdict(e.src === e.sys && e.srcCopies === e.sysCopies), note: sys ? "" : "システムにありません (取込の前)" });
    }
  }
  const hist = setting("promo_reaction_history");
  const srcAreas = p.areas ?? [];
  const sum = (areas, k) => areas.reduce((a, x) => a + Object.values(x.actual ?? {}).reduce((b, v) => b + (v?.[k] ?? 0), 0), 0);
  const sysAreas = Object.values(hist?.areas ?? {});
  const srcCopies = srcAreas.reduce((a, x) => a + Object.values(x.actual ?? {}).reduce((b, v) => b + (v?.copies ?? 0), 0), 0);
  const srcCustomers = srcAreas.reduce((a, x) => a + Object.values(x.actual ?? {}).reduce((b, v) => b + (v?.customers ?? 0), 0), 0);
  results.other.push({ area: "町別反応率", item: "エリアの数・配布部数の合計 (取り込んだ年)", srcCount: srcAreas.length, sysCount: sysAreas.length, srcSum: srcCopies, sysSum: sum(sysAreas, "copies"), verdict: verdict(srcAreas.length === sysAreas.length && srcCopies === sum(sysAreas, "copies")), note: hist ? "" : "システムにありません (取込の前)" });
  results.other.push({ area: "町別反応率", item: "件数の合計 (取り込んだ年)", srcCount: null, sysCount: null, srcSum: srcCustomers, sysSum: sum(sysAreas, "customers"), verdict: verdict(srcCustomers === sum(sysAreas, "customers")), note: "" });
}
if (vendorBodies.length) {
  // ファイルから決まる行と部数: システムの計画の行から、ファイルで入れた部数 (areaFiles のある行) を外した形で突き合わせ直す
  const files = [];
  const seen = new Set();
  for (const n of vendorBodies) {
    for (const f of JSON.parse(fs.readFileSync(path.join(bodies, n), "utf8")).files ?? []) {
      const buf = Buffer.from(f.base64, "base64");
      const key = `${sha(buf.toString("base64"))}|${String(f.name).split("/").pop().normalize("NFKC")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      files.push({ name: f.name, read: VREAD.readVendorBytes(buf) });
    }
  }
  const bare = target.settings.map((x) => {
    if (!/^promo_plan:\d{4}$/.test(x.id) || !x.value?.lines) return x;
    return { ...x, value: { ...x.value, lines: x.value.lines.map((l) => (l.areaFiles ? { ...l, areas: [], areaFiles: undefined, vendorId: undefined } : l)) } };
  });
  const fresh = { settings: bare.filter((x) => x.id !== PMODEL.PROMO_VENDORS_ID && !String(x.id).startsWith("promo_vendor_areas:")), stores: db.stores };
  const vp = VIMP.planVendorImport(fresh, files, { by: "reconcile", at: new Date().toISOString(), today: new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" }) });
  const sysLines = new Map();
  for (const x of target.settings) if (/^promo_plan:\d{4}$/.test(x.id)) for (const l of x.value?.lines ?? []) sysLines.set(l.id, l);
  const groups = new Map();
  const sum = (areas) => (areas ?? []).reduce((a, x) => a + (x.copies ?? 0), 0);
  for (const l of vp.lines.filter((x) => x.status === "areas")) {
    const k = `${l.fy}|${l.storeId}`;
    const e = groups.get(k) ?? { fy: l.fy, storeId: l.storeId, src: 0, srcCopies: 0, sys: 0, sysCopies: 0, diff: [] };
    const exp = vp.write.plans.get(l.fy)?.find((x) => x.id === l.lineId);
    e.src++;
    e.srcCopies += sum(exp?.areas);
    const s2 = sysLines.get(l.lineId);
    if (s2?.areaFiles && JSON.stringify(s2.areaFiles.names) === JSON.stringify(exp?.areaFiles?.names)) {
      e.sys++;
      e.sysCopies += sum(s2.areas);
      if (sum(s2.areas) !== sum(exp?.areas)) e.diff.push(`${l.date} ${l.content}`);
    } else e.diff.push(`${l.date} ${l.content} (${s2 ? "ファイルの部数が入っていません" : "行がありません"})`);
    groups.set(k, e);
  }
  for (const e of [...groups.values()].sort((a, b) => a.fy - b.fy || String(a.storeId).localeCompare(String(b.storeId)))) {
    const name = db.stores.find((x) => x.id === e.storeId)?.name ?? e.storeId;
    results.other.push({ area: "年間チラシ計画 (業者の部数表)", item: `${e.fy}年度 ${name} (部数表のある行・部数)`, srcCount: e.src, sysCount: e.sys, srcSum: e.srcCopies, sysSum: e.sysCopies, verdict: verdict(!e.diff.length), note: e.diff.slice(0, 5).join(" / ") });
  }
  const un = vp.files.flatMap((f) => f.results.filter((r) => !r.line).map((r) => `${f.name}${r.round ? ` (${r.round})` : ""}: ${r.why ?? "決まらない"}`));
  results.notes.push(`業者の部数表: ${files.length} ファイル (同じ中身・同じ名前を除く)。計画の行に決まった ${vp.counts.matchedRounds} 回・決まらない ${vp.counts.unmatchedRounds} 回 (同じ回の別のファイル・下書き・取りやめ・前の年度の計画の回など)。様式の分からないファイル ${vp.unknown.length} 件`);
  for (const t of un.filter((x) => !/同じ回の別のファイル|取りやめ/.test(x)).slice(0, 40)) results.notes.push(`業者の部数表 (行の決まらないファイル): ${t}`);
}
if (B.office) {
  for (const f of B.office.files) {
    const tables = OFFICE.readUploadTables(Buffer.from(f.base64, "base64"));
    const plan = f.kind === "kaizen" ? OFFICE.planImprovementImport({ officeImprovements: [], users: db.users }, tables) : OFFICE.planCondolenceImport({ condolences: [] }, tables);
    const rows = (f.kind === "kaizen" ? target.officeImprovements : target.condolences).filter((r) => r.source === "import" && String(r.sourceRef ?? "").startsWith(f.name));
    results.other.push({ area: f.kind === "kaizen" ? "事務改善シート" : "慶弔リスト", item: `${f.name} の行`, srcCount: plan.counts.create + plan.counts.duplicate + plan.counts.error, sysCount: rows.length, srcSum: null, sysSum: null, verdict: verdict(rows.length === plan.counts.create + plan.counts.duplicate && !plan.counts.error), note: plan.counts.error ? `取り込めない行 ${plan.counts.error}` : rows.length ? "" : "システムにありません (取込の前)" });
  }
}

/* ---------------- 報告書 ---------------- */
const H = (v) => ({ v, bold: true, border: true, fill: "DCE6F1", wrap: true, valign: "center" });
const C = (v, extra = {}) => ({ v, border: true, wrap: true, valign: "top", ...extra });
const N = (v) => ({ v: v === null || v === undefined ? "" : v, border: true, num: typeof v === "number", align: "right" });
const V = (v) => ({ v, border: true, bold: true, align: "center", color: v === "一致" ? "1E7B34" : "C00000" });
const today = new Date().toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "long", day: "numeric" });
const count = (arr) => ({ all: arr.length, ok: arr.filter((r) => r.verdict === "一致").length });
const cs = count(results.shared);
const ck = count(results.knowledge);
const co = count(results.other);
const summaryRows = [
  [{ v: "スプレッドシートの移行 照合結果報告書", bold: true, size: 16 }],
  [`${today}　株式会社一畳屋 様`],
  [`照合したデータ: ${source}`],
  [],
  [H("区分"), H("照合した単位"), H("一致"), H("差あり"), H("照合の内容")],
  [C("B. 共有の表"), N(cs.all), N(cs.ok), N(cs.all - cs.ok), C("元のシートのデータの範囲の空でない行 = 取り込んだ行 + 取り込まない行 (理由つき)。システムの行は元の行番号で 1 行ずつ対応。列ごとに入力のあるセルの数と数値・金額の合計")],
  [C("C. 社内資料・議事録"), N(ck.all), N(ck.ok), N(ck.all - ck.ok), C("選んだ節 (タブ) の本文の文字数と、登録した社内資料の件数・本文 (取込の計画と 1 件ずつ同じか)")],
  [C("参考: 業務画面への取込"), N(co.all), N(co.ok), N(co.all - co.ok), C("棚卸・年間チラシ計画・町別反応率・事務改善シート・慶弔リストの件数と合計")],
  [],
  [{ v: "照合で分かったこと", bold: true }],
  ...(results.notes.length ? results.notes.map((n) => [n]) : [["特記事項はありません"]]),
];
const sharedSheet = [
  [H("表"), H("元のファイル"), H("シート"), H("データの範囲"), H("元の行 (空でない行)"), H("取り込まない行"), H("取り込まない理由"), H("取り込んだ行"), H("システムの行"), H("列"), H("結果"), H("備考")],
  ...results.shared.map((r) => [C(r.table), C(r.file), C(r.sheet), C(r.range), N(r.srcRows), N(r.excluded), C(r.excludedWhy), N(r.planRows), N(r.sysRows), N(r.columns), V(r.verdict), C(r.note)]),
];
const colSheet = [
  [H("表"), H("シート"), H("列"), H("種類"), H("入力のあるセル (元のシート)"), H("入力のあるセル (取込)"), H("入力のあるセル (システム)"), H("合計 (元のシート)"), H("合計 (取込)"), H("合計 (システム)"), H("結果"), H("備考")],
  ...results.sharedColumns.map((r) => [C(r.table), C(r.sheet), C(r.column), C(r.type), N(r.rawFilled), N(r.planFilled), N(r.sysFilled), N(r.rawSum), N(r.planSum), N(r.sysSum), V(r.verdict), C(r.note)]),
];
const knSheet = [
  [H("資料"), H("登録先"), H("節 (タブ)"), H("元の文字数 (空白を除く)"), H("登録する件数"), H("システムの件数"), H("本文が同じ件数"), H("システムの文字数 (出典の行を除く)"), H("結果"), H("備考")],
  ...results.knowledge.map((r) => [C(r.doc), C(r.kind), N(r.sections), N(r.srcChars), N(r.planEntries), N(r.sysEntries), N(r.sameBody), N(r.sysChars), V(r.verdict), C(r.note)]),
];
const otherSheet = [
  [H("区分"), H("項目"), H("件数 (元)"), H("件数 (システム)"), H("合計 (元)"), H("合計 (システム)"), H("結果"), H("備考")],
  ...results.other.map((r) => [C(r.area), C(r.item), N(r.srcCount), N(r.sysCount), N(r.srcSum), N(r.sysSum), V(r.verdict), C(r.note)]),
];
const page = { paper: 9, orientation: "landscape", fitToWidth: true };
const buf = XW.writeXlsx(
  [
    { name: "まとめ", rows: summaryRows, widths: [26, 14, 10, 10, 90], page: { paper: 9, orientation: "landscape", fitToPage: true } },
    { name: "共有の表", rows: sharedSheet, widths: [26, 18, 20, 14, 10, 10, 34, 10, 10, 6, 8, 40], page },
    { name: "共有の表 (列ごと)", rows: colSheet, widths: [24, 18, 26, 10, 12, 12, 12, 14, 14, 14, 8, 50], page },
    { name: "社内資料・議事録", rows: knSheet, widths: [28, 10, 8, 14, 10, 10, 10, 16, 8, 60], page },
    { name: "業務画面 (参考)", rows: otherSheet, widths: [16, 40, 10, 10, 14, 14, 8, 40], page },
  ],
  { font: "游ゴシック" },
);
fs.mkdirSync(path.dirname(path.resolve(root, out)), { recursive: true });
const outPath = path.isAbsolute(out) ? out : path.resolve(root, out);
fs.writeFileSync(outPath, buf);
fs.writeFileSync(outPath.replace(/\.xlsx$/, ".json"), JSON.stringify({ source, at: new Date().toISOString(), ...results }, null, 1));
console.log(`共有の表 ${cs.ok}/${cs.all} 一致・列 ${results.sharedColumns.filter((r) => r.verdict === "一致").length}/${results.sharedColumns.length}・社内資料 ${ck.ok}/${ck.all}・参考 ${co.ok}/${co.all} → ${outPath}`);
fs.rmSync(work, { recursive: true, force: true });
process.exit(0);
