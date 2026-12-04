import type { FinanceMailJob, FinanceMailLike } from "@/lib/finance-mail";
import type { Database } from "@/lib/db/types";
import { getDb, mutate, newId } from "@/lib/db/store";
import { addEvidence, evidenceDocs, monthOf } from "@/lib/evidence/evidence";
import { putEvidenceFiles, textFile } from "@/lib/evidence/store";
import { isPayPayMailLike, isPayPaySender, readPayPayMail, type PayPayMailRead } from "./mail-parse";
import { applyAutoLinks } from "./ops";
import { cashlessPayouts, cashlessTxns, recordImport, storeKeyOf, upsertPayouts, upsertTxns, type NewTxn } from "./model";

/**
 * PayPay の決済完了・入金のお知らせのメール (経理の第 2 段階)
 * ------------------------------------------------------------
 * src/lib/inbound/mail.ts が会社のメールボックスで見つけたメールを、取引 (決済・返金) か入金 (振込) として記録する。
 * メールは必ず証憑 (paypay_mail) として保存する (本文の文字のファイル)。読めない項目は推測せず要確認 (取込のタブの「確かめること」)。
 * 同じメール (sourceKey) は 2 回取り込まない。あとで取り込んだ明細の同じ決済とは 1 件にまとまる
 */

/** PayPay の決済・入金のメールか */
export function isPayPayMail(m: FinanceMailLike): boolean {
  return isPayPayMailLike(m);
}

const SYSTEM = "system";

/** 受信の日 (日本時間) */
const jstDay = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + 9 * 3600000).toISOString().slice(0, 10) : iso.slice(0, 10);
};

const MISSING_NOTE = (r: PayPayMailRead) => (r.missing.length ? `メールから読めなかった項目: ${r.missing.join("・")}` : undefined);

/** 取り込む (サーバーで呼ぶ) */
export async function intakePayPayMail(job: FinanceMailJob): Promise<void> {
  const ref = `mail:${job.sourceKey}`;
  const seen = (db: Pick<Database, "settings">) =>
    evidenceDocs(db).some((d) => d.sourceRef === ref) || cashlessTxns(db).some((t) => (t.mailKeys ?? []).includes(job.sourceKey)) || cashlessPayouts(db).some((p) => (p.mailKeys ?? []).includes(job.sourceKey));
  if (seen(getDb())) return;
  const r = readPayPayMail({ subject: job.subject, text: job.text, receivedAt: jstDay(job.receivedAt) });
  const month = monthOf(job.receivedAt);
  const id = newId("evd");
  const body = [`件名: ${job.subject ?? ""}`, `差出人: ${job.fromName ? `${job.fromName} ` : ""}<${job.fromAddress ?? ""}>`, `受信: ${job.receivedAt}`, "", job.text].join("\n");
  const stored = await putEvidenceFiles(id, month, [textFile("mail.txt", body), ...job.files]);
  const now = new Date().toISOString();
  await mutate((db) => {
    if (seen(db)) return;
    const amount = r.kind === "payout" ? r.deposit : r.amount;
    const date = r.kind === "payout" ? r.payoutDate : r.date;
    const ev = addEvidence(
      db,
      {
        id,
        month,
        kind: "paypay_mail",
        title: (job.subject || "PayPay のお知らせ").slice(0, 200),
        ...(date ? { date } : {}),
        ...(amount !== undefined ? { amount: r.kind === "refund" ? -amount : amount } : {}),
        counterparty: "PayPay",
        source: "mail",
        sourceRef: ref,
        receivedAt: job.receivedAt,
        files: stored.files,
        ...(MISSING_NOTE(r) ? { note: MISSING_NOTE(r) } : {}),
      },
      SYSTEM,
      now,
    );
    const evidenceId = ev.doc.id;
    const problems: string[] = [];
    // 差出人が PayPay でないメール (転送など) は、だれでも同じ件名で送れるため要確認 (自動ではひも付けない。match.ts)
    const forwarded = isPayPaySender(job.fromAddress) ? "" : "差出人が PayPay のアドレスではありません (転送されたメールなど)";
    if ((r.kind === "sale" || r.kind === "refund") && r.amount !== undefined) {
      const kind = r.kind;
      const signed = kind === "refund" ? -r.amount : r.amount;
      const needs = [
        !r.date ? `決済の日時が読めなかったため、メールの受信日 (${jstDay(job.receivedAt)}) にしています` : "",
        !r.storeName ? "店舗が読めませんでした" : "",
        forwarded,
      ].filter(Boolean);
      const n: NewTxn = {
        provider: "paypay",
        method: "paypay",
        key: r.txnNo ? `paypay:${r.txnNo}:${kind}` : `paypay:mail:${job.sourceKey}`,
        source: "mail",
        evidenceId,
        mailKey: job.sourceKey,
        ...(r.txnNo ? { txnNo: r.txnNo } : {}),
        date: r.date ?? jstDay(job.receivedAt),
        ...(r.time ? { time: r.time } : {}),
        amount: signed,
        kind,
        storeKey: storeKeyOf("paypay", r.storeName, r.terminal),
        ...(r.storeName ? { storeName: r.storeName } : {}),
        ...(r.terminal ? { terminal: r.terminal } : {}),
        ...(r.payDetail ? { payDetail: r.payDetail } : {}),
        ...(needs.length ? { needsCheck: `メールから取り込みました: ${needs.join("・")}。明細を取り込むと確かめられます` } : {}),
        // 転送されたメール・日時の読めなかったメールは、その日の予定の案件に自動で入金を記録しない (人が選ぶ)
        ...(forwarded || !r.date ? { unsure: [forwarded, !r.date ? "決済の日時が読めませんでした" : ""].filter(Boolean).join("・") } : {}),
      };
      upsertTxns(db, [n], SYSTEM, now);
    } else if (r.kind === "payout" && r.deposit !== undefined && r.payoutDate) {
      upsertPayouts(
        db,
        [
          {
            provider: "paypay",
            date: r.payoutDate,
            deposit: r.deposit,
            ...(r.gross !== undefined ? { gross: r.gross } : {}),
            ...(r.fee !== undefined ? { fee: r.fee } : {}),
            ...(r.transferFee !== undefined ? { transferFee: r.transferFee } : {}),
            ...(r.periodFrom ? { periodFrom: r.periodFrom } : {}),
            ...(r.periodTo ? { periodTo: r.periodTo } : {}),
            ...(r.count !== undefined ? { count: r.count } : {}),
            source: "mail",
            key: `paypay:mail-payout:${r.payoutDate}:${r.deposit}`,
            evidenceId,
            mailKey: job.sourceKey,
            ...(r.gross === undefined || forwarded ? { needsCheck: [forwarded, r.gross === undefined ? "メールに売上金額 (手数料を引く前) がありませんでした。対象の取引を選んで消し込んでください" : ""].filter(Boolean).join("。") } : {}),
          },
        ],
        SYSTEM,
        now,
      );
    } else {
      problems.push(r.kind === "unknown" ? "決済・入金のどちらのお知らせか分かりませんでした" : `${r.missing.join("・")}が読めませんでした`);
    }
    if (problems.length) {
      // 読めなかったメールだけ取込の記録に残す (取込のタブの「確かめること」に出す)
      recordImport(db, { id: newId("cim"), at: now, by: SYSTEM, linked: 0, files: [{ name: (job.subject || "PayPay のお知らせ").slice(0, 120), kind: "mail", provider: "paypay", rows: 0, added: 0, same: 0, merged: 0, payouts: 0, evidenceId, problems: [...problems, "メールを開いて内容を確かめ、必要なら請求書の画面で入金を記録してください"] }] }, SYSTEM, now);
    }
    applyAutoLinks(db, SYSTEM, now);
  });
}
