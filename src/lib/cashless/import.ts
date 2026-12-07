import "server-only";
import { createHash } from "node:crypto";
import type { Database } from "@/lib/db/types";
import { addAudit, getDb, mutate, newId, nowIso } from "@/lib/db/store";
import { readStatementFile } from "@/lib/statements/read";
import { addEvidence, evidenceDocs, monthOf, type EvidenceFile } from "@/lib/evidence/evidence";
import { putEvidenceFiles } from "@/lib/evidence/store";
import { parseStatementTables, STATEMENT_KIND_LABEL, type ParsedStatement } from "./parse";
import { applyAutoLinks, autoSummary } from "./ops";
import { pairPayoutTxns, PROVIDER_LABEL, recordImport, upsertPayouts, upsertTxns, type CashlessImport, type CashlessImportFile, type CashlessProvider } from "./model";

/**
 * 決済会社の明細の取込 (サーバー): 読む → ファイルを証憑 (settlement_statement) として保存 → 取引・入金を足す (同じ取引は増えない) → 自動でひも付け
 * ファイルは中身が同じなら前に保存した証憑を使い回す (2 回取り込んでも証憑は 1 件)
 */

export interface ImportInput {
  name: string;
  bytes: Buffer;
}

export interface ImportOutcome {
  import: CashlessImport;
  /** 画面に出す要約 */
  summary: string;
}

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export async function importCashlessFiles(userId: string, files: ImportInput[], opts: { provider?: CashlessProvider; today: string }): Promise<ImportOutcome> {
  const parsed: { file: ImportInput; p: ParsedStatement; hash: string }[] = [];
  for (const f of files) {
    let p: ParsedStatement;
    try {
      p = parseStatementTables(readStatementFile(f.name, f.bytes), { name: f.name, provider: opts.provider, refDate: opts.today });
    } catch {
      p = { txns: [], payouts: [], headers: [], problems: ["ファイルを読めませんでした (CSV・Excel のファイルを選んでください)"], rows: 0 };
    }
    parsed.push({ file: f, p, hash: sha(f.bytes) });
  }
  // 証憑のファイル (読めたファイルだけ。中身が同じ証憑があれば使い回す)
  const db0 = getDb();
  const known = new Map<string, string>();
  for (const d of evidenceDocs(db0)) if (d.kind === "settlement_statement" && !d.deleted) for (const f of d.files) known.set(f.sha256, d.id);
  const month = monthOf(opts.today);
  const stored = new Map<number, { id: string; files: EvidenceFile[] } | { reuse: string }>();
  for (const [i, x] of parsed.entries()) {
    if (!x.p.kind) continue;
    const reuse = known.get(x.hash);
    if (reuse) {
      stored.set(i, { reuse });
      continue;
    }
    const id = newId("evd");
    const r = await putEvidenceFiles(id, month, [{ name: x.file.name, bytes: x.file.bytes }]);
    if (r.files.length) stored.set(i, { id, files: r.files });
    else x.p.problems.push(...r.skipped);
  }
  const now = nowIso();
  let out!: ImportOutcome;
  await mutate((db: Database) => {
    const fileRows: CashlessImportFile[] = [];
    for (const [i, x] of parsed.entries()) {
      const { p, file } = x;
      let evidenceId: string | undefined;
      const s = stored.get(i);
      if (s && "reuse" in s) evidenceId = s.reuse;
      else if (s) {
        const provider = p.provider ? PROVIDER_LABEL[p.provider] : undefined;
        const r = addEvidence(
          db,
          {
            id: s.id,
            month,
            kind: "settlement_statement",
            title: `${STATEMENT_KIND_LABEL[p.kind ?? "unknown"]} ${file.name}`.slice(0, 200),
            ...(p.period ? { date: p.period.to } : {}),
            ...(p.kind === "payout" && p.payouts.length ? { amount: p.payouts.reduce((a, y) => a + y.deposit, 0) } : {}),
            ...(provider ? { counterparty: provider } : {}),
            source: "upload",
            receivedAt: now,
            files: s.files,
            ...(p.period ? { note: `明細の期間 ${p.period.from} 〜 ${p.period.to} · ${p.rows} 行` } : {}),
          },
          userId,
          now,
        );
        evidenceId = r.doc.id;
      }
      const tx = upsertTxns(db, p.txns.map((t) => ({ ...t, ...(evidenceId ? { evidenceId } : {}) })), userId, now);
      const po = upsertPayouts(db, p.payouts.map((y) => ({ ...y, ...(evidenceId ? { evidenceId } : {}) })), userId, now);
      fileRows.push({
        name: file.name.slice(0, 120),
        kind: p.kind ?? "unknown",
        ...(p.provider ? { provider: p.provider } : {}),
        rows: p.rows,
        added: tx.added.length,
        same: tx.same,
        merged: tx.merged,
        payouts: po.added.length,
        ...(p.period ? { period: p.period } : {}),
        ...(evidenceId ? { evidenceId } : {}),
        problems: p.problems.slice(0, 10),
      });
    }
    // 入金 (振込) の明細と、その入金の取引の明細を組にする (PayPay の入金データ: サービスの内訳 + 取引の明細)
    const paired = pairPayoutTxns(db, userId, now);
    const auto = applyAutoLinks(db, userId, now);
    const imp: CashlessImport = { id: newId("cim"), at: now, by: userId, files: fileRows, linked: auto.linked, ...(auto.recorded ? { recorded: auto.recorded } : {}), ...(auto.held ? { held: auto.held } : {}), ...(auto.applied ? { applied: auto.applied } : {}) };
    recordImport(db, imp, userId, now);
    const added = fileRows.reduce((a, f) => a + f.added, 0);
    const same = fileRows.reduce((a, f) => a + f.same + f.merged, 0);
    const payouts = fileRows.reduce((a, f) => a + f.payouts, 0);
    const bad = fileRows.filter((f) => f.kind === "unknown");
    out = {
      import: imp,
      summary: [
        `${fileRows.length} 個のファイルを取り込みました: 新しい取引 ${added} 件`,
        same ? `取込済みの取引 ${same} 件` : "",
        payouts ? `入金 (振込) ${payouts} 件` : "",
        paired ? `入金 (振込) ${paired} 件に、その入金の取引を組にしました` : "",
        autoSummary(auto),
        bad.length ? `読めなかったファイル ${bad.map((f) => f.name).join("・")}` : "",
      ]
        .filter(Boolean)
        .join("・"),
    };
    addAudit(db, { userId, action: "create", entity: "cashless", entityId: imp.id, entityLabel: "決済会社の明細の取込", summary: `${fileRows.map((f) => f.name).join("・")}: ${out.summary}`.slice(0, 500) });
  });
  return out;
}
