import "server-only";
import type { Database } from "@/lib/db/types";
import { getDb, mutate } from "@/lib/db/store";
import { evidenceDocs } from "@/lib/evidence/evidence";
import { NO_AI_MESSAGE } from "./pdf";
import { accountLabel, bankAccounts, type BankAccount } from "./lines";
import {
  BANK_FILE_RE,
  bankFileKindLabel,
  cleanBankAccountInput,
  importBankStatements,
  planBankImport,
  readBankFiles,
  saveBankAccountTo,
  type BankAccountFields,
  type BankAccountInput,
  type BankFileInput,
  type BankImportFileResult,
} from "./import";

/**
 * 銀行の口座の登録と入出金明細の取込の初めの設定 (開発担当の /api/cron/data-fix?task=bank-setup。確認 → apply=1、何度でも同じ):
 * 本文 { accounts: [口座のタブの欄と同じ項目], files: [{ name, base64 }] }。
 * 口座は画面の「口座」と同じ決まり (cleanBankAccountInput・saveBankAccountTo・変更履歴) で、登録のない口座だけを足す
 * (同じ口座 = 銀行・支店・種類・下 4 桁が同じ はそのまま。同じ銀行・下 4 桁で支店か種類の違う登録があれば問題として止める)。
 * 明細は画面の「明細の取込」と同じ処理 (readBankFiles → importBankStatements = 証憑に保存・取込済みの明細を除く) で、
 * ファイルの口座の情報 (口座番号の下 4 桁・支店など) だけで登録した口座に振り分ける (口座の情報がない・登録のない口座のファイルは問題)。
 * AI で読む PDF・写真は扱わない (画面から取り込む)。確認で問題が 1 つでもあれば何も書かない。
 * 入金・支払の記録と照合は作らない (取込は明細の行を足すだけ。照合は画面で人が選ぶ)。
 * 口座番号・名前はコードに書かず、本文で送る
 */
export interface BankSetupSpec {
  accounts?: Omit<BankAccountInput, "id" | "active">[];
  files?: { name: string; base64: string }[];
}

export interface BankSetupAccountPlan {
  label: string;
  action: "add" | "registered" | "conflict" | "invalid";
  /** 登録済みの口座の ID */
  id?: string;
  /** 登録済みの口座と違う項目 (変えない。画面で直す) */
  differs?: string[];
  reason?: string;
}

export interface BankSetupFilePlan {
  name: string;
  kind: string;
  accounts: { accountId?: string; label: string; from?: string; to?: string; lines: number; added: number; duplicates: number; totalIn: number; totalOut: number; opening?: number; closing?: number; warnings: string[] }[];
  added: number;
  duplicates: number;
  /** 新しい明細がなく、元のファイルも保存済み (取り込まない) */
  unchanged: boolean;
  problems: string[];
}

export interface BankSetupPlan {
  accounts: BankSetupAccountPlan[];
  files: BankSetupFilePlan[];
  problems: string[];
}

export class BankSetupError extends Error {}

const MAX_FILES = 20;
const MAX_BYTES = 4.2 * 1024 * 1024;
const NEW_PREFIX = "new:";

function decode(spec: BankSetupSpec): { files: BankFileInput[]; problems: string[] } {
  const problems: string[] = [];
  const files: BankFileInput[] = [];
  for (const f of (spec.files ?? []).slice(0, MAX_FILES)) {
    if (!f || typeof f.name !== "string" || typeof f.base64 !== "string") {
      problems.push("files の項目は { name, base64 } で送ってください");
      continue;
    }
    const name = f.name.slice(0, 120);
    if (!BANK_FILE_RE.test(name)) {
      problems.push(`${name}: CSV・Excel・全銀協の形式・PDF のファイルの名前ではありません`);
      continue;
    }
    const bytes = Buffer.from(f.base64, "base64");
    if (!bytes.length || bytes.length > MAX_BYTES) problems.push(`${name}: 空か大きすぎます (4.2 MB まで)`);
    else files.push({ name, bytes });
  }
  if ((spec.files?.length ?? 0) > MAX_FILES) problems.push(`ファイルは 1 回 ${MAX_FILES} 個までです`);
  return { files, problems };
}

/** 同じ口座の見分け (銀行・支店・種類・下 4 桁。下 4 桁のない口座はない同士で) */
const sameIdentity = (a: Pick<BankAccount, "bank" | "branch" | "type" | "last4">, f: Pick<BankAccount, "bank" | "branch" | "type" | "last4">) =>
  a.bank === f.bank && (a.branch ?? "") === (f.branch ?? "") && a.type === f.type && (a.last4 ?? "") === (f.last4 ?? "");

const OTHER_FIELDS: [keyof BankAccountFields, string][] = [
  ["nickname", "呼び名"],
  ["bankCode", "銀行コード"],
  ["branchCode", "支店コード"],
  ["storeId", "店舗"],
  ["note", "メモ"],
];

/** 本文の口座を、足す・登録済み・問題 に分ける (書かない) */
function planAccounts(db: Pick<Database, "settings" | "stores">, list: BankSetupSpec["accounts"]): { accounts: (BankSetupAccountPlan & { fields?: BankAccountFields })[]; problems: string[] } {
  const existing = bankAccounts(db.settings);
  const problems: string[] = [];
  const accounts: (BankSetupAccountPlan & { fields?: BankAccountFields })[] = [];
  const adding: BankAccountFields[] = [];
  (list ?? []).forEach((raw, i) => {
    const c = cleanBankAccountInput({ ...(raw && typeof raw === "object" ? raw : {}), id: undefined });
    if ("error" in c) {
      problems.push(`口座 ${i + 1}: ${c.error}`);
      accounts.push({ label: `口座 ${i + 1}`, action: "invalid", reason: c.error });
      return;
    }
    const f = c.fields;
    const label = accountLabel(f);
    if (f.storeId && !db.stores.some((s) => s.id === f.storeId)) {
      problems.push(`${label}: 店舗 ${f.storeId} がありません`);
      accounts.push({ label, action: "invalid", reason: `店舗 ${f.storeId} がありません` });
      return;
    }
    if (adding.some((a) => sameIdentity(a, f))) {
      problems.push(`${label}: 本文に同じ口座が 2 回あります`);
      accounts.push({ label, action: "invalid", reason: "本文に同じ口座が 2 回あります" });
      return;
    }
    const same = existing.find((a) => sameIdentity(a, f));
    if (same) {
      const differs = OTHER_FIELDS.filter(([k]) => f[k] !== undefined && f[k] !== same[k as keyof BankAccount]).map(([, l]) => l);
      accounts.push({ label: accountLabel(same), action: "registered", id: same.id, ...(differs.length ? { differs } : {}), ...(same.active ? {} : { reason: "使わない口座になっています (この口座への取込はできません)" }) });
      return;
    }
    const near = existing.find((a) => a.bank === f.bank && a.last4 && a.last4 === f.last4);
    if (near) {
      const reason = `同じ銀行・下 4 桁の口座 (${accountLabel(near)}) が、支店か種類の違う登録であります。口座のタブで確かめてください`;
      problems.push(`${label}: ${reason}`);
      accounts.push({ label, action: "conflict", id: near.id, reason });
      return;
    }
    adding.push(f);
    accounts.push({ label, action: "add", fields: f });
  });
  return { accounts, problems };
}

const sum = (xs: number[]) => xs.reduce((a, x) => a + x, 0);

/** 確認 (書かない): 口座の登録と、ファイルごとの形・振り分ける口座・期間・新しい明細と取込済みの明細・問題 */
export async function planBankSetup(db: Database, spec: BankSetupSpec, today: string): Promise<BankSetupPlan> {
  const { files, problems } = decode(spec);
  const acc = planAccounts(db, spec.accounts);
  problems.push(...acc.problems);
  // これから登録する口座も、振り分けと取込済みの確かめでは登録済みとみなす
  const virtual: BankAccount[] = acc.accounts.flatMap((a, i) => (a.action === "add" && a.fields ? [{ ...a.fields, storeId: undefined, id: `${NEW_PREFIX}${i}`, active: true, createdBy: "", createdAt: "" }] : []));
  const registered = bankAccounts(db.settings);
  const routing = [...registered, ...virtual];
  const live = new Map(routing.filter((a) => a.active).map((a) => [a.id, a]));
  const label = (id: string) => `${accountLabel(live.get(id))}${id.startsWith(NEW_PREFIX) ? " (これから登録)" : ""}`;
  const parsed = await readBankFiles(files, { accounts: routing, today, noAi: true });
  const known = new Set<string>();
  for (const d of evidenceDocs(db)) if (d.kind === "bank_statement" && !d.deleted) for (const x of d.files) known.add(x.sha256);
  const plans = planBankImport(db.settings, live, parsed, known);
  const out: BankSetupFilePlan[] = plans.map((p) => {
    const fileProblems: string[] = [];
    if (p.error) fileProblems.push(p.error.includes(NO_AI_MESSAGE) ? "AI で読み取る PDF・写真は、画面 (銀行の入出金明細 → 明細の取込) から取り込んでください" : p.error);
    return {
      name: p.read.file.name,
      kind: bankFileKindLabel(p.read),
      accounts: p.accounts.map((a) => {
        const lines = a.parts.flatMap((x) => x.lines);
        const withBalance = lines.filter((l) => l.balance !== undefined);
        const first = a.parts.find((x) => x.opening !== undefined);
        return {
          ...(a.accountId.startsWith(NEW_PREFIX) ? {} : { accountId: a.accountId }),
          label: label(a.accountId),
          ...(a.from ? { from: a.from } : {}),
          ...(a.to ? { to: a.to } : {}),
          lines: a.lines,
          added: a.fresh.length,
          duplicates: a.duplicates,
          totalIn: sum(lines.filter((l) => l.dir === "in").map((l) => l.amount)),
          totalOut: sum(lines.filter((l) => l.dir === "out").map((l) => l.amount)),
          ...(first?.opening !== undefined ? { opening: first.opening } : {}),
          ...(withBalance.length ? { closing: withBalance[withBalance.length - 1].balance } : {}),
          warnings: a.warnings,
        };
      }),
      added: sum(p.accounts.map((a) => a.fresh.length)),
      duplicates: sum(p.accounts.map((a) => a.duplicates)),
      unchanged: p.unchanged,
      problems: fileProblems,
    };
  });
  for (const f of out) for (const x of f.problems) problems.push(`${f.name}: ${x}`);
  return { accounts: acc.accounts.map((a) => ({ label: a.label, action: a.action, ...(a.id ? { id: a.id } : {}), ...(a.differs ? { differs: a.differs } : {}), ...(a.reason ? { reason: a.reason } : {}) })), files: out, problems };
}

/**
 * 書き込み (確認で問題のないときだけ呼ぶ): 1. 登録のない口座を足す (画面の口座の登録と同じ) → 2. 明細の取込 (画面の取込と同じ。
 * 新しい明細がなく元のファイルも保存済みのファイルは取込の記録も残さない = 2 回目は何も変えない)。入金・支払の記録と照合は作らない
 */
export async function applyBankSetup(spec: BankSetupSpec, userId: string, today: string): Promise<{ added: { id: string; label: string }[]; files: BankImportFileResult[] }> {
  const { files } = decode(spec);
  const added = await mutate((db) => {
    const plan = planAccounts(db, spec.accounts);
    if (plan.problems.length) throw new BankSetupError(plan.problems.join(" / "));
    const out: { id: string; label: string }[] = [];
    for (const a of plan.accounts) {
      if (a.action !== "add" || !a.fields) continue;
      const r = saveBankAccountTo(db, undefined, a.fields, userId);
      if ("error" in r) throw new BankSetupError(r.error);
      out.push({ id: r.account.id, label: r.label });
    }
    return out;
  });
  if (!files.length) return { added, files: [] };
  const parsed = await readBankFiles(files, { accounts: bankAccounts(getDb().settings), today, userId, noAi: true });
  return { added, files: await importBankStatements(userId, parsed, { today, skipUnchanged: true }) };
}
