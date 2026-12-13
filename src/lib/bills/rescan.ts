import "server-only";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { getDb, syncDb } from "@/lib/db/store";
import { attachmentNames, inboundMailConfig, toMailLike } from "@/lib/inbound/mail";
import { isBulkMail, stripSpamTag } from "@/lib/inbound/mail-record";
import { authResultsOf, authservList, senderAuth } from "@/lib/inbound/mail-auth";
import { htmlLinks, type FinanceMailJob } from "@/lib/finance-mail";
import { INBOX_FILE_MAX } from "@/lib/costing/inbox-intake";
import { supplierBySender } from "./senders";
import { billMailKind } from "./mail-kind";
import { billDocs, billMeta, noticeOfSource } from "./inbox";
import { intakeBillMail } from "./mail";

/**
 * 届いたメールを、今の見分け方で請求書・Web の請求書のお知らせとして見直す (開発担当の /api/cron/data-fix?task=bill-mail-rescan)
 * ------------------------------------------------------------
 * 請求書の受信箱は 2026-12-05 から。それより前に届いたお知らせ (ZAC・楽楽明細・Web 帳票) と、見分け方を直す前に届いたお知らせ
 * (イケヒコの「帳票ご確認のお願い」は「請求」と書かれていなかった) を、取得が必要な請求書に入れる。
 * メールボックスは読み取り専用で開く (EXAMINE・BODY.PEEK。未読・移動は変えない)。すでに受信箱・お知らせにあるメール (同じ mail_<UIDVALIDITY>_<UID>) は入れない。
 * apply = false は一覧だけ
 */

const SOURCE_MAX = 512 * 1024;
const FULL_MAX = 30 * 1024 * 1024;

export interface RescanRow {
  sourceKey: string;
  receivedAt: string;
  fromAddress?: string;
  subject?: string;
  kind: "bill" | "bill_notice";
  /** recorded = 記録済み / new = 入れる / spoofed = 送信元の確認に失敗 (取り込むが仕入先を決めない) */
  state: "recorded" | "new" | "spoofed";
  supplier?: string;
}

export async function rescanBillMails(opts: { since: string; until?: string; apply: boolean; /** 入れるメールを mail_<UIDVALIDITY>_<UID> で選ぶ (一覧で確かめてから) */ only?: string[] }): Promise<{ ok: boolean; error?: string; rows: RescanRow[]; applied: number }> {
  const cfg = inboundMailConfig();
  if (!cfg) return { ok: false, error: "メールの受信の設定がありません", rows: [], applied: 0 };
  await syncDb();
  const db0 = getDb();
  const client = new ImapFlow({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: { user: cfg.user, pass: cfg.pass }, logger: false, disableAutoIdle: true, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000 });
  const rows: RescanRow[] = [];
  const jobs: FinanceMailJob[] = [];
  const authserv = authservList(process.env.INBOUND_MAIL_AUTHSERV);
  const recorded = new Set(billDocs(db0).map((d) => billMeta(d)!.sourceKey));
  try {
    await client.connect();
    const lock = await client.getMailboxLock(cfg.mailbox, { readOnly: true });
    try {
      const box = client.mailbox;
      if (!box) throw new Error("メールボックスを開けませんでした");
      const uidValidity = String(box.uidValidity);
      const query: { since: Date; before?: Date } = { since: new Date(`${opts.since}T00:00:00+09:00`) };
      if (opts.until) query.before = new Date(Date.parse(`${opts.until}T00:00:00+09:00`) + 24 * 3600 * 1000);
      const uids = ((await client.search(query, { uid: true })) || []).sort((a, b) => a - b);
      const found: { uid: number; row: RescanRow; links: string[]; auth: ReturnType<typeof senderAuth>; text: string; fromName?: string }[] = [];
      if (uids.length) {
        for await (const m of client.fetch(uids.join(","), { uid: true, internalDate: true, bodyStructure: true, source: { maxLength: SOURCE_MAX } }, { uid: true })) {
          if (!m.source) continue;
          try {
            const p = await simpleParser(m.source);
            const mail = toMailLike(p);
            mail.subject = stripSpamTag(mail.subject).subject;
            const like = { ...mail, fileNames: attachmentNames(m.bodyStructure), bulk: isBulkMail(mail) };
            const kind = billMailKind(like, db0.suppliers);
            if (kind !== "bill" && kind !== "bill_notice") continue;
            const sourceKey = `mail_${uidValidity}_${m.uid}`;
            const internal = m.internalDate ? new Date(m.internalDate) : undefined;
            const at = internal && !Number.isNaN(internal.getTime()) ? internal.toISOString() : (mail.date ?? new Date().toISOString());
            const auth = senderAuth(authResultsOf(p.headerLines), mail.fromAddress, authserv);
            const addr = (mail.fromAddress ?? "").trim().toLowerCase();
            const supplier = addr ? supplierBySender(db0.suppliers, addr)?.supplier : undefined;
            const done = recorded.has(sourceKey) || Boolean(noticeOfSource(db0, sourceKey));
            const row: RescanRow = { sourceKey, receivedAt: at, ...(addr ? { fromAddress: addr } : {}), ...(mail.subject ? { subject: mail.subject.slice(0, 120) } : {}), kind, state: done ? "recorded" : auth.result === "fail" && auth.dmarcFail ? "spoofed" : "new", ...(supplier ? { supplier: supplier.name } : {}) };
            rows.push(row);
            if (!done) found.push({ uid: m.uid, row, links: htmlLinks(typeof p.html === "string" ? p.html : undefined), auth, text: (mail.text ?? "").slice(0, 20000), fromName: mail.fromName });
          } catch (err) {
            console.warn("[bills/rescan] parse failed:", m.uid, (err as Error).message);
          }
        }
      }
      if (opts.apply) {
        for (const f of found) {
          if (opts.only?.length && !opts.only.includes(f.row.sourceKey)) continue;
          const supplier = f.row.fromAddress ? supplierBySender(db0.suppliers, f.row.fromAddress)?.supplier : undefined;
          const job: FinanceMailJob = { kind: f.row.kind, sourceKey: f.row.sourceKey, receivedAt: f.row.receivedAt, fromAddress: f.row.fromAddress, fromName: f.fromName, subject: f.row.subject, text: f.text, links: f.links, files: [], auth: f.auth, ...(supplier ? { supplierId: supplier.id } : {}) };
          if (f.row.kind === "bill") {
            const full = await client.fetchOne(String(f.uid), { uid: true, source: { maxLength: FULL_MAX } }, { uid: true });
            if (full && full.source) {
              const p = await simpleParser(full.source);
              job.files = (p.attachments ?? []).filter((a) => a.content && a.size <= INBOX_FILE_MAX).map((a) => ({ name: a.filename || "attachment", bytes: Buffer.from(a.content) }));
            }
          }
          jobs.push(job);
        }
      }
    } finally {
      lock.release();
    }
    await client.logout().catch(() => undefined);
  } catch (err) {
    client.close();
    return { ok: false, error: (err as Error).message.slice(0, 200), rows, applied: 0 };
  }
  // 古い順に取り込む (同じ帳票の再送のお知らせは、最初のお知らせにまとまる)
  let applied = 0;
  for (const job of jobs.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))) {
    try {
      await intakeBillMail(job);
      applied++;
    } catch (err) {
      console.warn("[bills/rescan] intake failed:", job.sourceKey, (err as Error).message);
    }
  }
  return { ok: true, rows, applied };
}
