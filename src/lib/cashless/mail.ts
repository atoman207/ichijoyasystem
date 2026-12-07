import type { FinanceMailJob, FinanceMailLike } from "@/lib/finance-mail";
import type { Database } from "@/lib/db/types";
import { getDb, mutate, newId } from "@/lib/db/store";
import { addEvidence, evidenceDocs, monthOf } from "@/lib/evidence/evidence";
import { putEvidenceFiles, textFile } from "@/lib/evidence/store";
import { isPayPayMailLike, isPayPaySender, isTimesPayMailLike, readPayPayMail, type PayPayMailRead } from "./mail-parse";
import type { SenderAuthResult } from "@/lib/inbound/mail-auth";
import { applyAutoLinks } from "./ops";
import { cashlessImports, cashlessPayouts, cashlessSettings, cashlessTxns, recordImport, storeKeyOf, upsertPayouts, upsertTxns, type CashlessProvider, type NewTxn } from "./model";
import { nameKey } from "@/lib/statements/read";

/**
 * PayPay の決済完了・入金のお知らせのメール (経理の第 2 段階)
 * ------------------------------------------------------------
 * src/lib/inbound/mail.ts が会社のメールボックスで見つけたメールを、取引 (決済・返金) か入金 (振込) として記録する。
 * メールは必ず証憑 (paypay_mail) として保存する (本文の文字のファイル)。読めない項目は推測せず要確認 (取込のタブの「確かめること」)。
 * 同じメール (sourceKey) は 2 回取り込まない。あとで取り込んだ明細の同じ決済とは 1 件にまとまる
 * 送信元の確認 (FinanceMailJob.auth = 会社のメールサーバーの DKIM・SPF・DMARC。src/lib/inbound/mail-auth.ts):
 * fail = なりすましの疑い → 記録しない (証憑にも入れない。取込のタブの「確かめること」に件名だけ) /
 * none = 確かめられない → 取引は要確認 (unsure) で、自動のひも付け・入金の記録・予約をしない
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

/**
 * メールの店舗をそろえる: PayPay の決済通知は「屋号 店舗名」(一畳屋 玉名店)、明細の店舗名の欄は「玉名店」。
 * 明細の取引と同じ店舗 (店舗の対応表) にするため、① 同じ端末の明細の取引の店舗 (端末 ID は店舗ごと) → ② 同じ店舗名 → ③ 店舗の対応表・明細の店舗名のうち、メールの店舗名の終わりと同じものが 1 つだけ → ④ メールのまま
 */
export function resolveMailStore(db: Pick<Database, "settings">, storeName: string | undefined, terminal: string | undefined): { storeKey: string; storeName?: string } {
  const own = storeKeyOf("paypay", storeName, terminal);
  const txns = cashlessTxns(db).filter((t) => t.provider === "paypay" && t.sources.includes("statement"));
  const known = new Map<string, string | undefined>();
  for (const k of Object.keys(cashlessSettings(db).stores)) if (k.startsWith("paypay:")) known.set(k, undefined);
  for (const t of txns) known.set(t.storeKey, t.storeName ?? known.get(t.storeKey));
  const term = terminal ? nameKey(terminal) : "";
  const byTerminal = term ? [...new Set(txns.filter((t) => t.terminal && nameKey(t.terminal) === term).map((t) => t.storeKey))] : [];
  if (byTerminal.length === 1) return { storeKey: byTerminal[0], storeName: known.get(byTerminal[0]) ?? storeName };
  if (known.has(own)) return { storeKey: own, ...(storeName ? { storeName } : {}) };
  const full = nameKey(storeName);
  if (full) {
    const tails = [...known.keys()].filter((k) => {
      const name = k.slice("paypay:".length);
      return name.length >= 2 && name !== full && full.endsWith(name);
    });
    if (tails.length === 1) return { storeKey: tails[0], storeName: known.get(tails[0]) ?? tails[0].slice("paypay:".length) };
  }
  return { storeKey: own, ...(storeName ? { storeName } : {}) };
}

const MISSING_NOTE = (r: PayPayMailRead) => (r.missing.length ? `メールから読めなかった項目: ${r.missing.join("・")}` : undefined);

/** このメール (sourceKey) はもう取り込んだか */
export function payPayMailSeen(db: Pick<Database, "settings">, sourceKey: string): boolean {
  const ref = `mail:${sourceKey}`;
  return evidenceDocs(db).some((d) => d.sourceRef === ref) || cashlessTxns(db).some((t) => (t.mailKeys ?? []).includes(sourceKey)) || cashlessPayouts(db).some((p) => (p.mailKeys ?? []).includes(sourceKey));
}

/** メールボックスから読み直したメール (取り込む前の確かめ。データの手直し paypay-mail) */
export interface PayPayMailInput {
  /** mail_<UIDVALIDITY>_<UID> (メールボックスの読み取りと同じ印 = 2 回取り込まない) */
  sourceKey: string;
  receivedAt: string;
  fromAddress?: string;
  fromName?: string;
  subject?: string;
  text: string;
}

export function planPayPayMail(db: Pick<Database, "settings">, m: PayPayMailInput, auth?: SenderAuthResult): { sourceKey: string; subject?: string; accepted: boolean; seen: boolean; auth?: SenderAuthResult; read?: PayPayMailRead; storeKey?: string; storeName?: string; storeId?: string } {
  const accepted = isPayPayMail({ fromAddress: m.fromAddress, fromName: m.fromName, subject: m.subject, text: m.text, fileNames: [], bulk: false });
  const seen = payPayMailSeen(db, m.sourceKey) || mailRejected(db, m.sourceKey);
  if (!accepted) return { sourceKey: m.sourceKey, subject: m.subject, accepted, seen, ...(auth ? { auth } : {}) };
  if (auth?.result === "fail") return { sourceKey: m.sourceKey, subject: m.subject, accepted, seen, auth };
  const read = readPayPayMail({ subject: m.subject, text: m.text, receivedAt: jstDay(m.receivedAt) });
  const store = read.kind === "sale" || read.kind === "refund" ? resolveMailStore(db, read.storeName, read.terminal) : undefined;
  const storeId = store ? cashlessSettings(db).stores[store.storeKey] : undefined;
  return { sourceKey: m.sourceKey, subject: m.subject, accepted, seen, ...(auth ? { auth } : {}), read, ...(store ? { storeKey: store.storeKey, ...(store.storeName ? { storeName: store.storeName } : {}) } : {}), ...(storeId ? { storeId } : {}) };
}

/** 送信元を確かめられずに取り込まなかったメール (取込の記録の ID) */
const rejectedImportId = (sourceKey: string) => `cim_rejected_${sourceKey}`;
const mailRejected = (db: Pick<Database, "settings">, sourceKey: string) => cashlessImports(db).some((i) => i.id === rejectedImportId(sourceKey));

/**
 * なりすましの疑いのあるメール (送信元の確認 = fail) を記録しない。取込のタブの「確かめること」に件名と理由だけを残す
 * (本文・リンクは残さない = 偽のリンクを画面に出さない)。同じメールは 1 回だけ
 */
async function rejectMail(job: FinanceMailJob, provider: CashlessProvider, label: string): Promise<void> {
  const now = new Date().toISOString();
  await mutate((db) => {
    if (mailRejected(db, job.sourceKey)) return;
    recordImport(
      db,
      {
        id: rejectedImportId(job.sourceKey),
        at: now,
        by: SYSTEM,
        linked: 0,
        files: [
          {
            name: (job.subject || `${label} のお知らせ`).slice(0, 120),
            kind: "mail",
            provider,
            rows: 0,
            added: 0,
            same: 0,
            merged: 0,
            payouts: 0,
            problems: [
              `${label}を名乗るメール (差出人 ${job.fromAddress ?? "不明"}・${jstDay(job.receivedAt)} 受信) は、送信元を確かめられなかったため取り込んでいません (なりすましの可能性があります)。${job.auth?.reason ?? ""}`,
              `メールのリンクは開かず、${label}の管理画面で取引・入金を確かめてください`,
            ],
          },
        ],
      },
      SYSTEM,
      now,
    );
  });
}

/** 送信元を確かめられなかった (会社のメールサーバーの結果がない) ときの注記 */
const unverifiedNote = (job: FinanceMailJob) => (job.auth?.result === "none" ? `送信元を確かめられませんでした (${job.auth.reason})` : "");

/** 取り込む (サーバーで呼ぶ) */
export async function intakePayPayMail(job: FinanceMailJob): Promise<void> {
  const ref = `mail:${job.sourceKey}`;
  const seen = (db: Pick<Database, "settings">) => payPayMailSeen(db, job.sourceKey) || mailRejected(db, job.sourceKey);
  if (seen(getDb())) return;
  if (job.auth?.result === "fail") return rejectMail(job, "paypay", "PayPay");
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
    // 送信元を確かめられなかったメール (会社のメールサーバーの結果がない) も同じ
    const forwarded = [isPayPaySender(job.fromAddress) ? "" : "差出人が PayPay のアドレスではありません (転送されたメールなど)", unverifiedNote(job)].filter(Boolean).join("・");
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
        ...resolveMailStore(db, r.storeName, r.terminal),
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

/** タイムズペイ (カード決済) の振込・明細のお知らせのメールか (src/lib/cashless/mail-parse.ts) */
export function isTimesPayMail(m: FinanceMailLike): boolean {
  return isTimesPayMailLike(m);
}

/**
 * タイムズペイのお知らせのメールを証憑 (決済会社の取引・入金の明細) に保存する。
 * 本文の形がまだ分からないため取引・入金は作らず、取込のタブの「確かめること」で明細の取り込みを案内する。
 * なりすましの疑い (送信元の確認 = fail) は保存しない。同じメール (sourceKey) は 1 回だけ
 */
export async function intakeTimesPayMail(job: FinanceMailJob): Promise<void> {
  const ref = `mail:${job.sourceKey}`;
  const seen = (db: Pick<Database, "settings">) => evidenceDocs(db).some((d) => d.sourceRef === ref) || mailRejected(db, job.sourceKey);
  if (seen(getDb())) return;
  if (job.auth?.result === "fail") return rejectMail(job, "card", "タイムズペイ");
  const month = monthOf(job.receivedAt);
  const id = newId("evd");
  const body = [`件名: ${job.subject ?? ""}`, `差出人: ${job.fromName ? `${job.fromName} ` : ""}<${job.fromAddress ?? ""}>`, `受信: ${job.receivedAt}`, "", job.text].join("\n");
  const stored = await putEvidenceFiles(id, month, [textFile("mail.txt", body), ...job.files]);
  const now = new Date().toISOString();
  const unverified = unverifiedNote(job);
  await mutate((db) => {
    if (seen(db)) return;
    const ev = addEvidence(
      db,
      {
        id,
        month,
        kind: "settlement_statement",
        title: (job.subject || "タイムズペイのお知らせ").slice(0, 200),
        counterparty: "タイムズペイ",
        source: "mail",
        sourceRef: ref,
        receivedAt: job.receivedAt,
        files: stored.files,
        ...(unverified ? { note: unverified } : {}),
      },
      SYSTEM,
      now,
    );
    const files = job.files.map((f) => f.name);
    recordImport(
      db,
      {
        id: newId("cim"),
        at: now,
        by: SYSTEM,
        linked: 0,
        files: [
          {
            name: (job.subject || "タイムズペイのお知らせ").slice(0, 120),
            kind: "mail",
            provider: "card",
            rows: 0,
            added: 0,
            same: 0,
            merged: 0,
            payouts: 0,
            evidenceId: ev.doc.id,
            problems: [
              `タイムズペイからのメールを証憑に保存しました${files.length ? ` (添付: ${files.join("・").slice(0, 200)})` : ""}。メールの内容は自動では読み取りません`,
              "振込明細・利用明細は、タイムズペイの管理画面からダウンロードしたファイル (またはメールの添付) を「取込」で取り込んでください",
              ...(unverified ? [unverified] : []),
            ],
          },
        ],
      },
      SYSTEM,
      now,
    );
  });
}
