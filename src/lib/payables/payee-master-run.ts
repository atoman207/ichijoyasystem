import "server-only";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { addAudit } from "@/lib/db/store";
import type { Database } from "@/lib/db/types";
import { saveSettingRow } from "@/lib/bank/lines";
import { applyPayeeMaster, planPayeeMaster, readPayeeMaster, senderFromInput, type PayeeMasterPlan, type PayeeRow } from "./payee-master";
import { TRANSFER_SENDER_ID, transferSender } from "./transfer";
import { bankLabel, senderProblems, type TransferSender } from "./zengin";

/** 受取人マスタのファイル (PDF = pdftotext -layout / 文字のファイル) を文字にする */
export function payeeFileText(bytes: Uint8Array, fileName: string): Promise<string> {
  const head = Buffer.from(bytes.subarray(0, 5)).toString("latin1");
  if (head !== "%PDF-") return Promise.resolve(Buffer.from(bytes).toString("utf8"));
  void fileName;
  return new Promise((resolve) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payee-master-"));
    const file = path.join(dir, "in.pdf");
    fs.writeFileSync(file, bytes);
    execFile("pdftotext", ["-layout", "-enc", "UTF-8", "-l", "40", file, "-"], { maxBuffer: 16 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => {
      fs.rmSync(dir, { recursive: true, force: true });
      resolve(err ? "" : String(stdout));
    });
  });
}

export interface PayeeRunSummary {
  payees: number;
  own: number;
  fill: { name: string; code?: string; bank: string; fills: string[] }[];
  same: string[];
  differs: { name: string; registered: string; master: string }[];
  ambiguous: { name: string; payees: string[] }[];
  none: { name: string; code?: string }[];
  unmatched: string[];
  feeDiffers: { name: string; system: string; bank: string }[];
  problems: string[];
}

const fee = (v: "ours" | "theirs" | undefined) => (v === "theirs" ? "先方負担" : v === "ours" ? "当方負担" : "未設定");

export function summarizePayeePlan(plan: PayeeMasterPlan): PayeeRunSummary {
  const label = (p: PayeeRow) => `${p.kana} (${p.bankCode}-${p.branchCode} ${p.number.slice(-4).padStart(7, "*")})`;
  return {
    payees: plan.rows.length,
    own: plan.own,
    fill: plan.suppliers.filter((s) => s.action === "fill").map((s) => ({ name: s.name, code: s.code, bank: label(s.payees[0]), fills: s.fills })),
    same: plan.suppliers.filter((s) => s.action === "same").map((s) => s.name),
    differs: plan.suppliers.filter((s) => s.action === "differs").map((s) => ({ name: s.name, registered: "登録済みの口座", master: label(s.payees[0]) })),
    ambiguous: plan.suppliers.filter((s) => s.action === "ambiguous").map((s) => ({ name: s.name, payees: s.payees.map(label) })),
    none: plan.suppliers.filter((s) => s.action === "none").map((s) => ({ name: s.name, code: s.code })),
    unmatched: plan.unmatched.map((p) => p.kana),
    feeDiffers: plan.suppliers.filter((s) => s.payees.length === 1 && s.feeBearer && s.bankFeeBearer && s.feeBearer !== s.bankFeeBearer).map((s) => ({ name: s.name, system: fee(s.feeBearer), bank: fee(s.bankFeeBearer) })),
    problems: plan.problems,
  };
}

/** 受取人マスタを仕入先に入れる (mutate の中で呼ぶ。空の項目だけ) */
export function writePayeeMaster(db: Database, rows: PayeeRow[], map: Record<string, string>, userId: string, now: string, source: string): { changed: number; plan: PayeeMasterPlan } {
  const plan = planPayeeMaster(db.suppliers, rows, map);
  const changed = applyPayeeMaster(db.suppliers, plan, now);
  for (const c of changed) {
    const changes = [
      ...(c.fills.includes("口座") ? [{ field: "payProfile.bank", before: "", after: bankLabel(c.supplier.payProfile?.bank) }] : []),
      ...(c.fills.includes("振込手数料の負担") ? [{ field: "payProfile.feeBearer", before: c.before.feeBearer ?? "", after: c.supplier.payProfile?.feeBearer ?? "" }] : []),
      ...(c.fills.includes("銀行の登録の手数料区分") ? [{ field: "payProfile.bankFeeBearer", before: c.before.bankFeeBearer ?? "", after: c.supplier.payProfile?.bankFeeBearer ?? "" }] : []),
      ...(c.fills.includes("読み") ? [{ field: "kana", before: c.before.kana ?? "", after: c.supplier.kana ?? "" }] : []),
    ];
    addAudit(db, { userId, action: "update", entity: "supplier", entityId: c.supplier.id, entityLabel: c.supplier.name, summary: `銀行の受取人マスタから空の項目を入れました (${c.fills.join("・")}。${source})`, storeId: "hq", changes });
  }
  if (changed.length) addAudit(db, { userId, action: "update", entity: "data", entityId: "payee-master", entityLabel: "受取人マスタの取込", summary: `銀行の受取人マスタ ${rows.length} 件を読み、仕入先 ${changed.length} 社に空の項目を入れました (${source})`, storeId: "hq" });
  return { changed: changed.length, plan };
}

/** 依頼人マスタの値 → 振込元 (mutate の中で呼ぶ)。登録済みと違うときは replace のときだけ置き換える */
export function writeTransferSender(db: Database, input: Partial<TransferSender>, userId: string, now: string, replace: boolean): { saved: boolean; problems: string[]; differs?: boolean } {
  const before = transferSender(db.settings);
  const next = senderFromInput(input, before);
  const problems = senderProblems(next);
  if (problems.length) return { saved: false, problems };
  const same = before && JSON.stringify(before) === JSON.stringify(next);
  if (same) return { saved: false, problems: [] };
  if (before && !replace) return { saved: false, problems: [], differs: true };
  saveSettingRow(db, TRANSFER_SENDER_ID, JSON.parse(JSON.stringify(next)), userId, now);
  const label = (s: TransferSender | undefined) => (s ? `会社コード ${s.clientCode} / ${s.clientName} / ${s.bankCode}-${s.branchCode} ${s.number ?? ""}` : "(未登録)");
  addAudit(db, { userId, action: "update", entity: "accounting", entityId: TRANSFER_SENDER_ID, entityLabel: "総合振込の振込元", summary: "総合振込の振込元を銀行の依頼人マスタから設定", changes: [{ field: "sender", before: label(before), after: label(next) }], storeId: "hq" });
  return { saved: true, problems: [] };
}

export { readPayeeMaster };
