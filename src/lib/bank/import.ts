import "server-only";
import { createHash } from "node:crypto";
import type { Database, StoreId } from "@/lib/db/types";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import { addEvidence, evidenceDocs } from "@/lib/evidence/evidence";
import { putEvidenceFiles } from "@/lib/evidence/store";
import { lineFingerprints, parseBankFile, routePart, type ParsedStatement, type RouteAccount } from "./parse";
import { bankDocumentKind, readBankDocument } from "./pdf";
import {
  accountLabel,
  BANK_ACCOUNT_TYPE_LABEL,
  BANK_ACCOUNTS_ID,
  BANK_IMPORTS_ID,
  bankAccounts,
  bankImports,
  bankLines,
  balanceBreaks,
  linesRow,
  saveSettingRow,
  type BankAccount,
  type BankAccountType,
  type BankImport,
  type BankLine,
} from "./lines";

/**
 * 銀行の口座の登録と入出金明細の取込 (画面の「口座」「明細の取込」と、開発担当の /api/cron/data-fix?task=bank-setup で共通)
 * ------------------------------------------------------------
 * - 口座: cleanBankAccountInput (入力の確かめ) → saveBankAccountTo (mutate の中。同じ口座の二重の登録を断る・変更履歴)
 * - 明細: readBankFiles (読み取りと口座の振り分け。書く前に。PDF・写真の AI の読み取りもここ) →
 *   planBankImport (取込済みの明細を除く。書かない = 確認にも使う) → importBankStatements (証憑の保存 → 明細の書き込み・取込の記録・変更履歴)
 * 取込は明細の行を足すだけで、入金・支払の記録や照合は作らない (照合は画面で人が選ぶ)
 */

const yen = (n: number) => `¥${n.toLocaleString("ja-JP")}`;

/* ---------------- 口座 ---------------- */

export interface BankAccountInput {
  id?: string;
  bank?: string;
  branch?: string;
  type?: string;
  last4?: string;
  nickname?: string;
  bankCode?: string;
  branchCode?: string;
  storeId?: string;
  note?: string;
  /** 変更のときだけ (新しい口座はいつも使う) */
  active?: boolean;
}

export type BankAccountFields = Omit<BankAccount, "id" | "createdBy" | "createdAt" | "storeId"> & { storeId?: string };

const digitsOf = (v: string | undefined) => (v ?? "").normalize("NFKC").replace(/\D/g, "");
const textOf = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** 口座の入力を確かめる (画面の口座の欄と同じ決まり。口座番号は下 4 桁だけ) */
export function cleanBankAccountInput(input: BankAccountInput): { fields: BankAccountFields } | { error: string } {
  const bank = textOf(input.bank, 40);
  if (!bank) return { error: "銀行の名前を入れてください。" };
  const last4 = digitsOf(input.last4);
  if (last4 && last4.length !== 4) return { error: "口座番号は下 4 桁だけを入れてください (全部の番号は入れません)。" };
  const bankCode = digitsOf(input.bankCode);
  if (bankCode && bankCode.length !== 4) return { error: "銀行コードは 4 桁です。" };
  const branchCode = digitsOf(input.branchCode);
  if (branchCode && branchCode.length !== 3) return { error: "支店コードは 3 桁です。" };
  const typeRaw = textOf(input.type, 20);
  const type: BankAccountType = typeRaw in BANK_ACCOUNT_TYPE_LABEL ? (typeRaw as BankAccountType) : "ordinary";
  return {
    fields: {
      bank,
      branch: textOf(input.branch, 40) || undefined,
      type,
      last4: last4 || undefined,
      nickname: textOf(input.nickname, 40) || undefined,
      bankCode: bankCode || undefined,
      branchCode: branchCode || undefined,
      storeId: textOf(input.storeId, 40) || undefined,
      note: textOf(input.note, 200) || undefined,
      active: input.id ? input.active !== false : true,
    },
  };
}

/** 同じ口座 (銀行・支店・種類・下 4 桁が同じ。下 4 桁のない口座は二重の登録を断れない) */
export const sameBankAccount = (a: Pick<BankAccount, "bank" | "branch" | "type" | "last4">, f: Pick<BankAccount, "bank" | "branch" | "type" | "last4">) =>
  a.bank === f.bank && (a.branch ?? "") === (f.branch ?? "") && a.type === f.type && Boolean(a.last4) && a.last4 === f.last4;

/**
 * 口座の登録・変更を書く (mutate の中)。id があれば変更。店舗は登録のある店舗だけ (ほかは会社全体)。
 * 同じ口座がもう登録してあれば error
 */
export function saveBankAccountTo(db: Database, id: string | undefined, fields: BankAccountFields, userId: string): { account: BankAccount; label: string } | { error: string } {
  const list = bankAccounts(db.settings);
  const storeId = fields.storeId && db.stores.some((s) => s.id === fields.storeId) ? (fields.storeId as StoreId) : undefined;
  const f = { ...fields, storeId };
  const same = list.find((a) => a.id !== id && sameBankAccount(a, f));
  if (same) return { error: `同じ口座 (${accountLabel(same)}) がもう登録してあります。` };
  let next: BankAccount[];
  let before: BankAccount | undefined;
  if (id) {
    before = list.find((a) => a.id === id);
    if (!before) return { error: "口座が見つかりません。" };
    next = list.map((a) => (a.id === id ? { ...a, ...f } : a));
  } else next = [...list, { id: newId("bka"), ...f, createdBy: userId, createdAt: nowIso() }];
  const clean = JSON.parse(JSON.stringify(next)) as BankAccount[];
  saveSettingRow(db, BANK_ACCOUNTS_ID, { list: clean }, userId, nowIso());
  const after = clean.find((a) => (id ? a.id === id : !list.some((x) => x.id === a.id)))!;
  const label = accountLabel(after);
  addAudit(db, { userId, action: id ? "update" : "create", entity: "accounting", entityId: after.id, entityLabel: `口座 ${label}`, summary: id ? `銀行の口座を変更 (${label}${after.active ? "" : " · 使わない"})` : `銀行の口座を登録 (${label})`, storeId: "hq", ...(before ? { changes: [{ field: "口座", before: accountLabel(before), after: label }] } : {}) });
  return { account: after, label };
}

/* ---------------- 明細のファイルの読み取り ---------------- */

/** 取り込めるファイルの名前 */
export const BANK_FILE_RE = /\.(csv|txt|tsv|xlsx|xls|dat|zen|fb|pdf|jpe?g|png|webp|heic|heif)$/i;
/** PDF・写真 (摘要の書き方が CSV と違うため、同じ明細をゆるい印でも見分ける) */
const DOC_FILE = /\.(pdf|jpe?g|png|webp|heic|heif)$/i;

export interface BankFileInput {
  name: string;
  bytes: Buffer;
}

export interface ReadBankFile {
  file: BankFileInput;
  parts: ParsedStatement[];
  /** part ごとの取り込む口座 (取り込まない part は undefined) */
  targets: (string | undefined)[];
  errors: string[];
  sha: string;
  /** PDF・写真 */
  doc: boolean;
  /** AI で読み取った (確かめ済み) */
  ai: boolean;
}

/** ファイルの形 (確認の画面・開発担当の報告に出す) */
export function bankFileKindLabel(r: Pick<ReadBankFile, "parts" | "doc" | "ai">): string {
  if (r.doc) return r.ai ? "PDF・写真 (AI の読み取り)" : "PDF (文字)";
  const p = r.parts[0];
  if (p?.format === "zengin") return "全銀協の形式";
  if (p?.reader === "record_csv") return "インターネットバンキングの CSV (区分つき)";
  return "表 (CSV・Excel)";
}

/**
 * ファイルを読んで、ファイルの中の口座ごとに取り込む口座を決める (書く前に。PDF・写真の AI の読み取りもここで済ませる)。
 * chosen = 画面で選んだ口座 (口座の情報のないファイルはこの口座)。なければファイルの口座の情報だけで決める
 */
export async function readBankFiles(files: BankFileInput[], opts: { chosen?: RouteAccount; accounts: RouteAccount[]; today: string; userId?: string; noAi?: boolean }): Promise<ReadBankFile[]> {
  const out: ReadBankFile[] = [];
  for (const f of files) {
    let parts: ParsedStatement[];
    let doc = false;
    let ai = false;
    let checked = false;
    try {
      if (bankDocumentKind(f.name, f.bytes)) {
        const r = await readBankDocument(f.name, f.bytes, { refDate: opts.today, ...(opts.userId ? { userId: opts.userId } : {}), ...(opts.noAi ? { noAi: true } : {}) });
        parts = r.parts;
        doc = true;
        ai = r.via === "ai";
        checked = Boolean(r.checked);
      } else parts = parseBankFile(f.name, new Uint8Array(f.bytes), { refDate: opts.today });
    } catch {
      parts = [{ format: "table", lines: [], errors: ["ファイルを読めませんでした。銀行の画面で保存し直したファイルを選んでください"], warnings: [] }];
    }
    const errors = parts.flatMap((p) => p.errors);
    if (checked && errors.length) errors.push("写真・PDF を撮り直す (明るく・まっすぐ・1 ページずつ) か、銀行の画面で CSV を保存して取り込んでください");
    // 口座の振り分け: 口座の情報がない・選んだ口座に合う → 選んだ口座 / ほかの登録した口座に合う → その口座 / ない → 取り込まない
    const targets = parts.map((p) => {
      if (!p.lines.length) return undefined;
      const r = routePart(p.account, opts.chosen, opts.accounts);
      if ("error" in r) {
        errors.push(`${parts.length > 1 && p.part ? `${p.part}: ` : ""}${r.error}`);
        return undefined;
      }
      return r.accountId;
    });
    out.push({ file: f, parts, targets, errors, sha: createHash("sha256").update(f.bytes).digest("hex"), doc, ai });
  }
  return out;
}

/* ---------------- 取込済みの明細を除く (確認と書き込みで共通) ---------------- */

/** 同じ明細の印 (ゆるい): 日付・入出金・金額・残高。PDF・写真から読んだ明細は摘要の書き方が CSV と違うことがあるため */
const looseKey = (l: { date: string; dir: string; amount: number; balance?: number }) => (l.balance === undefined ? undefined : [l.date, l.dir, l.amount, l.balance].join("|"));

/** これから足す明細の行 (id・importId は書くときに付ける) */
export type NewBankLine = Omit<BankLine, "id" | "importId">;

export interface PlannedBankAccount {
  accountId: string;
  parts: ParsedStatement[];
  /** ファイルの中のこの口座の明細の行の数 */
  lines: number;
  fresh: NewBankLine[];
  duplicates: number;
  warnings: string[];
  from?: string;
  to?: string;
}

export interface PlannedBankFile {
  read: ReadBankFile;
  error?: string;
  accounts: PlannedBankAccount[];
  /** 新しい明細がなく、元のファイルも証憑に保存済み (bank-setup では何もしない) */
  unchanged: boolean;
}

/**
 * ファイルごと・口座ごとに、新しい明細と取込済みの明細を分ける (書かない)。ファイルの順に、前のファイルで足す明細も取込済みとみなす。
 * live = 取り込める口座 (使う口座。bank-setup の確認ではこれから登録する口座も)。knownSha = 証憑に保存済みのファイル
 */
export function planBankImport(settings: Database["settings"], live: Map<string, Pick<BankAccount, "id">>, parsed: ReadBankFile[], knownSha: Set<string>): PlannedBankFile[] {
  const imports = bankImports(settings);
  const docImports = new Set(imports.filter((x) => DOC_FILE.test(x.fileName)).map((x) => x.id));
  // 口座ごと: 取込済みの印・ゆるい印 (すべて / PDF・写真から読んだ明細)・並び・明細 (残高のつながりの確かめ)
  const caches = new Map<string, { fps: Set<string>; loose: Map<string, number>; looseDoc: Map<string, number>; seq: number; lines: Pick<BankLine, "id" | "date" | "dir" | "amount" | "balance" | "seq">[] }>();
  const bump = (m: Map<string, number>, k: string | undefined) => k && m.set(k, (m.get(k) ?? 0) + 1);
  const cacheOf = (id: string) => {
    let c = caches.get(id);
    if (!c) {
      const existing = bankLines(settings, { accountId: id });
      c = { fps: new Set(existing.map((l) => l.fp)), loose: new Map(), looseDoc: new Map(), seq: existing.reduce((a, l) => Math.max(a, l.seq), 0), lines: [...existing] };
      for (const l of existing) {
        bump(c.loose, looseKey(l));
        if (docImports.has(l.importId)) bump(c.looseDoc, looseKey(l));
      }
      caches.set(id, c);
    }
    return c;
  };
  return parsed.map((p): PlannedBankFile => {
    const failed = (error: string): PlannedBankFile => ({ read: p, error, accounts: [], unchanged: false });
    if (p.errors.length) return failed(p.errors.slice(0, 3).join(" / ") + (p.errors.length > 3 && p.ai ? ` / ${p.errors.at(-1)}` : ""));
    if (!p.parts.some((x) => x.lines.length)) return failed("明細の行がありません");
    const groups = new Map<string, ParsedStatement[]>();
    p.parts.forEach((x, i) => {
      const id = p.targets[i];
      if (id && x.lines.length) groups.set(id, [...(groups.get(id) ?? []), x]);
    });
    if ([...groups.keys()].some((id) => !live.has(id))) return failed("取り込む口座が見つかりません (使わない口座になっています)。口座のタブで確かめてください");
    const accounts: PlannedBankAccount[] = [];
    for (const [accountId, parts] of groups) {
      const c = cacheOf(accountId);
      const lines = parts.flatMap((x) => x.lines);
      const marks = lineFingerprints(lines);
      const seen = new Map<string, number>();
      const fresh: NewBankLine[] = [];
      let duplicates = 0;
      lines.forEach((l, i) => {
        const k = looseKey(l);
        const n = k ? (seen.get(k) ?? 0) + 1 : 0;
        if (k) seen.set(k, n);
        // PDF・写真の明細はゆるい印でも同じ明細とみなす (CSV で取り込んだ明細と摘要の書き方が違う)。CSV の明細は PDF・写真から取り込んだ明細とだけ
        const looseDup = k ? (p.doc ? (c.loose.get(k) ?? 0) : (c.looseDoc.get(k) ?? 0)) >= n : false;
        if (c.fps.has(marks[i]) || looseDup) {
          duplicates += 1;
          return;
        }
        c.fps.add(marks[i]);
        c.seq += 1;
        fresh.push({
          accountId,
          date: l.date,
          ...(l.valueDate ? { valueDate: l.valueDate } : {}),
          dir: l.dir,
          amount: l.amount,
          description: l.description.slice(0, 200),
          ...(l.payer ? { payer: l.payer.slice(0, 120) } : {}),
          ...(l.kindLabel ? { kindLabel: l.kindLabel } : {}),
          ...(l.ref ? { ref: l.ref } : {}),
          ...(l.balance !== undefined ? { balance: l.balance } : {}),
          seq: c.seq,
          fp: marks[i],
        });
      });
      for (const l of fresh) {
        bump(c.loose, looseKey(l));
        if (p.doc) bump(c.looseDoc, looseKey(l));
        c.lines.push({ id: `new:${accountId}:${l.seq}`, date: l.date, dir: l.dir, amount: l.amount, balance: l.balance, seq: l.seq });
      }
      const warnings = parts.flatMap((x) => x.warnings);
      // 足したあとの月の残高のつながり (前の月の最後の残高から)
      for (const m of [...new Set(fresh.map((l) => l.date.slice(0, 7)))].sort()) {
        const all = c.lines.filter((l) => l.date.startsWith(m));
        const prev = c.lines.filter((l) => l.date < `${m}-01` && l.balance !== undefined).sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq).slice(-1);
        for (const b of balanceBreaks([...prev, ...all] as BankLine[]).filter((x) => x.date.startsWith(m))) warnings.push(`${b.date} の残高が前の行からの計算 (${yen(b.expected)}) と合いません (${yen(b.actual)})。抜けている明細がないか確かめてください`);
      }
      const dates = lines.map((l) => l.date).sort();
      const from = parts.map((x) => x.from).filter(Boolean).sort()[0] ?? dates[0];
      const to = parts.map((x) => x.to).filter(Boolean).sort().at(-1) ?? dates.at(-1);
      accounts.push({ accountId, parts, lines: lines.length, fresh, duplicates, warnings, ...(from ? { from } : {}), ...(to ? { to } : {}) });
    }
    return { read: p, accounts, unchanged: accounts.every((a) => !a.fresh.length) && knownSha.has(p.sha) };
  });
}

/* ---------------- 取込 (書き込み) ---------------- */

export interface BankImportFileResult {
  name: string;
  added: number;
  duplicates: number;
  warnings: string[];
  error?: string;
  /** AI で読み取った (確かめ済み) */
  ai?: boolean;
  /** 新しい明細がなく、元のファイルも保存済みのため何もしなかった (skipUnchanged のとき) */
  unchanged?: true;
  /** 取り込んだ口座ごと (ファイルに口座が複数・選んだ口座と違う口座に振り分けたとき) */
  accounts: { id: string; label: string; added: number; duplicates: number }[];
}

/** 証憑に保存済みの銀行の明細のファイル (sha256 → 証憑の ID) */
function knownStatements(db: Pick<Database, "settings">): Map<string, string> {
  const known = new Map<string, string>();
  for (const d of evidenceDocs(db)) if (d.kind === "bank_statement" && !d.deleted) for (const x of d.files) known.set(x.sha256, d.id);
  return known;
}

/**
 * 読んだファイルを取り込む (同じ明細は 2 回取り込まない。元のファイルは証憑として保存。ファイルの中の口座ごとに、登録した口座へ振り分け済み)。
 * skipUnchanged = 新しい明細がなく元のファイルも保存済みのファイルは、取込の記録も残さない (bank-setup を 2 回動かしても何も変えない)
 */
export async function importBankStatements(userId: string, parsed: ReadBankFile[], opts: { today: string; skipUnchanged?: boolean }): Promise<BankImportFileResult[]> {
  // 証憑のファイルを先に保存 (同じファイルを保存済みなら保存しない)
  const known = knownStatements(getDb());
  const stored = new Map<string, { id: string; month: string; files: Awaited<ReturnType<typeof putEvidenceFiles>>["files"] }>();
  for (const p of parsed) {
    if (p.errors.length || known.has(p.sha) || !p.parts.some((x) => x.lines.length)) continue;
    const id = newId("ev");
    const month = opts.today.slice(0, 7);
    const r = await putEvidenceFiles(id, month, [{ name: p.file.name, bytes: p.file.bytes }]);
    if (r.files.length) stored.set(p.sha, { id, month, files: r.files });
  }

  const results: BankImportFileResult[] = [];
  await mutate((db) => {
    const now = nowIso();
    const accounts = bankAccounts(db.settings);
    const live = new Map(accounts.filter((a) => a.active).map((a) => [a.id, a]));
    const knownNow = knownStatements(db);
    const imports = bankImports(db.settings);
    for (const plan of planBankImport(db.settings, live, parsed, new Set(knownNow.keys()))) {
      const p = plan.read;
      if (plan.error) {
        results.push({ name: p.file.name, added: 0, duplicates: 0, warnings: [], error: plan.error, accounts: [] });
        continue;
      }
      if (opts.skipUnchanged && plan.unchanged) {
        results.push({ name: p.file.name, added: 0, duplicates: plan.accounts.reduce((a, x) => a + x.duplicates, 0), warnings: [], unchanged: true, accounts: plan.accounts.map((x) => ({ id: x.accountId, label: accountLabel(live.get(x.accountId)), added: 0, duplicates: x.duplicates })) });
        continue;
      }
      const recs: { rec: BankImport; acc: BankAccount; lines: number }[] = [];
      const res: BankImportFileResult = { name: p.file.name, added: 0, duplicates: 0, warnings: [], accounts: [], ...(p.ai ? { ai: true } : {}) };
      for (const a of plan.accounts) {
        const acc = live.get(a.accountId)!;
        const importId = newId("bki");
        for (const l of a.fresh) linesRow(db, a.accountId, l.date.slice(0, 7), userId, now).push({ id: newId("bkl"), ...l, importId });
        const rec: BankImport = { id: importId, accountId: a.accountId, fileName: p.file.name.slice(0, 120), format: a.parts[0].format, ...(a.from ? { from: a.from } : {}), ...(a.to ? { to: a.to } : {}), added: a.fresh.length, duplicates: a.duplicates, warnings: a.warnings.slice(0, 20), by: userId, at: now };
        recs.push({ rec, acc, lines: a.lines });
        res.added += a.fresh.length;
        res.duplicates += a.duplicates;
        res.warnings.push(...a.warnings);
        res.accounts.push({ id: a.accountId, label: accountLabel(acc), added: a.fresh.length, duplicates: a.duplicates });
      }
      // 証憑: 元のファイル (1 つのファイル = 1 件。同じファイルを保存済みなら、その証憑を取込の記録に残す)
      let evidenceId = knownNow.get(p.sha);
      const st = stored.get(p.sha);
      if (st && !evidenceId) {
        const from = recs.map((x) => x.rec.from).filter(Boolean).sort()[0];
        const to = recs.map((x) => x.rec.to).filter(Boolean).sort().at(-1);
        const total = recs.reduce((a, x) => a + x.lines, 0);
        const r = addEvidence(
          db,
          {
            id: st.id,
            month: st.month,
            kind: "bank_statement",
            title: `入出金明細 ${recs.map((x) => accountLabel(x.acc)).join("・")} ${from ?? ""}〜${to ?? ""}`.slice(0, 200),
            date: to,
            counterparty: recs[0].acc.bank,
            source: "upload",
            receivedAt: now,
            files: st.files,
            refs: recs.map((x) => ({ type: "bank_import", id: x.rec.id, label: recs.length > 1 ? `${p.file.name} (${accountLabel(x.acc)})` : p.file.name })),
            note: `${total} 行 (新しく取り込んだ ${res.added} 行${p.ai ? "・AI で読み取り" : ""})`,
          },
          userId,
          now,
        );
        evidenceId = r.doc.id;
        knownNow.set(p.sha, r.doc.id);
      }
      for (const { rec, acc } of recs) {
        if (evidenceId) rec.evidenceId = evidenceId;
        imports.unshift(rec);
        addAudit(db, { userId, action: "import", entity: "accounting", entityId: rec.id, entityLabel: `入出金明細 ${accountLabel(acc)}`, summary: `銀行の入出金明細を取込 (${p.file.name}${p.ai ? " · AI で読み取り" : ""} · ${rec.from ?? ""}〜${rec.to ?? ""} · 新しい明細 ${rec.added} 行${rec.duplicates ? ` · 取込済み ${rec.duplicates} 行` : ""})`, storeId: "hq" });
      }
      results.push(res);
    }
    if (results.some((r) => !r.error && !r.unchanged)) saveSettingRow(db, BANK_IMPORTS_ID, { list: JSON.parse(JSON.stringify(imports.slice(0, 300))) }, userId, now);
  });
  return results;
}
