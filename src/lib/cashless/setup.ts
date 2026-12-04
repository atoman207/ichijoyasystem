import "server-only";
import type { Database, StoreId } from "@/lib/db/types";
import { addAudit, getDb, mutate, nowIso } from "@/lib/db/store";
import { readStatementFile } from "@/lib/statements/read";
import { parseStatementTables, STATEMENT_KIND_LABEL } from "./parse";
import { importCashlessFiles, type ImportOutcome } from "./import";
import { cashlessMatch, type TxnState } from "./match";
import { cashlessSettings, PROVIDER_LABEL, saveCashlessSettings, storeKeyOf, type CashlessProvider } from "./model";

/**
 * PayPay・カードの照合の初めの設定 (開発担当の /api/cron/data-fix?task=cashless-setup。確認 → apply=1、何度でも同じ):
 * 決済会社の店舗 (明細の店舗名) → システムの店舗の対応と、お預かりした明細のファイルの取込を 1 回で行う。
 * 画面 (経理 → PayPay・カードの照合 の「設定」「取込」) と同じ処理 (取込は importCashlessFiles = 証憑に保存・自動のひも付け)。
 * 店舗名・明細の中身はコードに書かず、本文で送る。すでに別の店舗に決めてある対応は変えない (画面で直す)
 */
export interface CashlessSetupSpec {
  files?: { name: string; base64: string }[];
  stores?: { provider: CashlessProvider; name: string; storeId: StoreId }[];
}

export interface CashlessSetupPlan {
  files: { name: string; kind: string; provider?: CashlessProvider; rows: number; txns: number; payouts: number; period?: { from: string; to: string }; problems: string[] }[];
  stores: { provider: CashlessProvider; name: string; key: string; storeId: StoreId; before?: StoreId; action: "set" | "same" | "keep" }[];
  problems: string[];
}

const MAX_FILES = 20;
const MAX_BYTES = 4 * 1024 * 1024;

function decode(spec: CashlessSetupSpec): { files: { name: string; bytes: Buffer }[]; problems: string[] } {
  const problems: string[] = [];
  const files: { name: string; bytes: Buffer }[] = [];
  for (const f of (spec.files ?? []).slice(0, MAX_FILES)) {
    if (!f || typeof f.name !== "string" || typeof f.base64 !== "string") {
      problems.push("files の項目は { name, base64 } で送ってください");
      continue;
    }
    const bytes = Buffer.from(f.base64, "base64");
    if (!bytes.length || bytes.length > MAX_BYTES) problems.push(`${f.name}: 空か大きすぎます (4 MB まで)`);
    else files.push({ name: f.name.slice(0, 120), bytes });
  }
  if ((spec.files?.length ?? 0) > MAX_FILES) problems.push(`ファイルは 1 回 ${MAX_FILES} 個までです`);
  return { files, problems };
}

export function planCashlessSetup(db: Pick<Database, "settings" | "stores">, spec: CashlessSetupSpec, today: string): CashlessSetupPlan {
  const { files, problems } = decode(spec);
  const set = cashlessSettings(db);
  const storeIds = new Set(db.stores.map((s) => s.id));
  const stores: CashlessSetupPlan["stores"] = [];
  for (const x of spec.stores ?? []) {
    if (!x || (x.provider !== "paypay" && x.provider !== "card") || typeof x.name !== "string" || !x.name.trim()) {
      problems.push("stores の項目は { provider: paypay | card, name, storeId } で送ってください");
      continue;
    }
    if (!storeIds.has(x.storeId)) {
      problems.push(`${x.name}: 店舗 ${String(x.storeId)} がありません`);
      continue;
    }
    const key = storeKeyOf(x.provider, x.name);
    const before = set.stores[key] || undefined;
    stores.push({ provider: x.provider, name: x.name, key, storeId: x.storeId, ...(before ? { before } : {}), action: !before ? "set" : before === x.storeId ? "same" : "keep" });
  }
  const out: CashlessSetupPlan["files"] = files.map((f) => {
    try {
      const p = parseStatementTables(readStatementFile(f.name, f.bytes), { name: f.name, refDate: today });
      return { name: f.name, kind: STATEMENT_KIND_LABEL[p.kind ?? "unknown"], ...(p.provider ? { provider: p.provider } : {}), rows: p.rows, txns: p.txns.length, payouts: p.payouts.length, ...(p.period ? { period: p.period } : {}), problems: p.problems.slice(0, 10) };
    } catch {
      return { name: f.name, kind: STATEMENT_KIND_LABEL.unknown, rows: 0, txns: 0, payouts: 0, problems: ["ファイルを読めませんでした"] };
    }
  });
  for (const f of out) if (f.kind === STATEMENT_KIND_LABEL.unknown) problems.push(`${f.name}: 決済会社の明細として読めません`);
  return { files: out, stores, problems };
}

export async function applyCashlessSetup(spec: CashlessSetupSpec, userId: string, today: string): Promise<{ stores: number; outcome?: ImportOutcome; states: Partial<Record<TxnState, number>> }> {
  const { files } = decode(spec);
  let changed = 0;
  // 1. 店舗の対応 (取込の前に決めておくと、取込のあとの自動のひも付けが店舗で絞れる)
  await mutate((db) => {
    const plan = planCashlessSetup(db, { stores: spec.stores }, today);
    const set = cashlessSettings(db);
    const done: string[] = [];
    for (const s of plan.stores) {
      if (s.action !== "set") continue;
      set.stores[s.key] = s.storeId;
      done.push(`${PROVIDER_LABEL[s.provider]} ${s.name} → ${db.stores.find((x) => x.id === s.storeId)?.name ?? s.storeId}`);
    }
    changed = done.length;
    if (!done.length) return;
    saveCashlessSettings(db, set, userId, nowIso());
    addAudit(db, { userId, action: "update", entity: "cashless", entityId: "cashless_settings", entityLabel: "PayPay・カードの照合の設定", summary: `決済会社の店舗とシステムの店舗の対応を登録 (${done.join("・")})`.slice(0, 500), storeId: "hq" });
  });
  // 2. 明細の取込 (取込済みの取引は増えない)
  const outcome = files.length ? await importCashlessFiles(userId, files, { today }) : undefined;
  const states: Partial<Record<TxnState, number>> = {};
  for (const v of cashlessMatch(getDb()).views) states[v.state] = (states[v.state] ?? 0) + 1;
  return { stores: changed, ...(outcome ? { outcome } : {}), states };
}
