import "server-only";
import { createHash } from "node:crypto";
import { ImapFlow, type MessageStructureObject } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import { getDb, mutate, syncDb } from "@/lib/db/store";
import { financeMailOn, formMailOn, hasMailItem, inboundMailState, inboundSettings, quoteMailOn, rememberSeenMails, setInboundMailState } from "@/lib/inbound/feed";
import { isBulkMail, matchMailSender, recordMail, stripSpamTag, type MailLike, type MailPush } from "@/lib/inbound/mail-record";
import { isWebFormMail, ownDomainsOf } from "@/lib/inbound/senders";
import { intakeWebFormMail, type WebFormMailJob } from "@/lib/inbound/web-form";
import { pushLater } from "@/lib/notify/push";
import { hasInboxMail, hasQuoteWords, isQuoteMail } from "@/lib/costing/inbox";
import { intakeQuote, INBOX_FILE_MAX, pdfToText, type IncomingQuote } from "@/lib/costing/inbox-intake";
import { htmlLinks, type FinanceMailJob, type FinanceMailKind } from "@/lib/finance-mail";
import { intakePayPayMail, intakeTimesPayMail, isPayPayMail, isTimesPayMail } from "@/lib/cashless/mail";
import { authResultsOf, authservList, senderAuth, type SenderAuthResult } from "@/lib/inbound/mail-auth";
import { billMailKind, hasBillWords, intakeBillMail } from "@/lib/bills/mail";
import { supplierBySender } from "@/lib/bills/senders";

/**
 * 会社のメールボックス (例: Xserver の info@ichijoya.co.jp) に届いたメールを通知にする (お客様のご要望 2026-11-26)
 * ------------------------------------------------------------
 * - IMAP で読む (imapflow)。メールボックスは読み取り専用で開き (EXAMINE)、本文も BODY.PEEK で読むので、メールソフトの「未読」は変わらない。
 *   削除・移動もしない
 * - 接続先: INBOUND_MAIL_HOST・INBOUND_MAIL_PORT (993)・INBOUND_MAIL_USER・INBOUND_MAIL_PASSWORD・INBOUND_MAIL_MAILBOX (INBOX)。
 *   なければ送信と同じ SMTP_HOST・SMTP_USER・SMTP_PASSWORD (Xserver は同じアカウントで IMAP も使える。smtp.〜 は imap.〜 に読み替え)。
 *   INBOUND_MAIL=off で止める
 * - 通知 (やりとり履歴・ベル) は、管理者が 設定 → 外部連携・AI で「メールの受信を通知する」をオンにしたときだけ (settings の inbound_settings.mailEnabled)。
 *   表示するのは登録した差出人 (お客様・仕入先・協力業者・「メールを表示する差出人」の一覧・社員) のメールだけ。登録のない差出人・自社のドメインの
 *   なりすましは記録しない (mail-record.ts・senders.ts。お客様のご質問 2026-12-10「■15」)
 * - ホームページのお問い合わせのフォームのメールは、問合せ登録の確認待ちに取り込む (web-form.ts。inbound_settings.formMail = 既定オン。通知がオフでも動く)
 * - 協力業者様の見積書の取り込み (inbound_settings.quoteMail。既定はオン) だけのときは、メールを記録せず、見積書のメールだけを取り込む
 * - 動くきっかけ: 画面の 1 分ごとの /api/notifications/summary (2 分に 1 回まで・応答は待たない) と定期の /api/cron/inbound-mail
 * - 最初の 1 回は直近 24 時間 (20 通まで) を読み、そのあとは前回より新しい UID だけ。UIDVALIDITY が変わったら起点を作り直す
 * - 1 回に読むのは 30 通まで (残りは次の回)。1 通は 512 KB まで読む (それより後ろの添付ファイルは読まない)
 * - 協力業者様の見積書のメール (PDF・写真の添付があり、件名・本文・ファイル名に「見積」「内訳」がある・協力業者のアドレスからの PDF) は、
 *   そのメールだけ 1 通まるごと (30 MB まで) を読み直し、添付ファイルを「届いた見積書」にする (src/lib/costing/inbox.ts。1 回 5 通まで)。
 *   言葉のない PDF のメール (お客様・自動送信・自分からを除く) も読み直し、PDF の文字に「見積」「内訳」があれば取り込む
 * - 経理のメール (src/lib/finance-mail.ts。inbound_settings.financeMail = 既定オン): PayPay の決済・入金のお知らせ・仕入先の請求書・
 *   Web で受け取る請求書の発行のお知らせ (1 回 10 通まで)。請求書のメールは 1 通まるごと読み直して添付ファイルを取り出す。
 *   言葉のない PDF のメールは、PDF の文字に請求書の言葉があれば (見積の言葉がなければ) 請求書として取り込む
 * - 迷惑メールのフォルダ (Xserver の迷惑メールフィルタの「迷惑メールフォルダへ移動する」= INBOX.Junk。IMAP の \Junk、INBOUND_MAIL_JUNK で指定・off で止める) も
 *   読み取り専用で読み、登録した差出人のメール・ホームページのフォーム・送信元の確認が通った PayPay などのお知らせ・登録した仕入先の請求書と見積書だけを拾う
 *   (お客様のご要望 2026-12-11「■15」: 迷惑メールフィルタで業務に必要なメールが除外されないように)。登録のない差出人は記録も数えもしない。
 *   最初の 1 回は今の最後の番号を起点にするだけ (前からあるメールは読まない)。送信元の確認で DMARC に失敗したメール (なりすまし) は拾わない。
 *   ほかの理由で送信元を確かめられないメールは、見積書・請求書として取り込まず、届いたメッセージの一覧にだけ「送信元を確認できません」の印つきで出す
 *   (やりとり履歴・プッシュ通知なし)。件名の先頭の迷惑メールの印 ([SPAM] など) は読み取りの前に外す
 * - 同じメールは 1 回だけ: メールソフトで受信箱と迷惑メールのフォルダのあいだを移したメールは番号が変わるため、Message-ID (なければ差出人・受け取った
 *   日時・件名) の印を覚えておき (inbound_feed の mail.seen。新しい 1,500 通)、2 つ目のフォルダでは通知・問合せ登録・見積書・請求書のどれにもしない
 */

const env = (name: string) => (process.env[name] ?? "").trim().replace(/^["']|["']$/g, "");
const THROTTLE_MS = 2 * 60 * 1000;
const PER_RUN = 30;
const FIRST_RUN_MAX = 20;
const SOURCE_MAX = 512 * 1024;
const QUOTE_SOURCE_MAX = 30 * 1024 * 1024;
const QUOTE_PER_RUN = 5;
const FINANCE_PER_RUN = 10;
/** 迷惑メールのフォルダから 1 回に読む数 */
const JUNK_PER_RUN = 30;
/** 迷惑メールのフォルダで添付ファイルを読めなかったメールを読み直す回数 (これを超えたら、届いたメッセージの一覧にだけ出して先へ進む) */
const JUNK_RETRY_MAX = 3;
/**
 * 迷惑メールのフォルダに届いた、登録した差出人のメールのうち、送信元を確かめられないもの (DMARC の失敗ではない = 送信元の設定のない会社・転送) を
 * 届いたメッセージの一覧にだけ出す (やりとり履歴・プッシュ通知なし)。false にすると記録しない
 */
const JUNK_UNVERIFIED_FEED = true;

/**
 * 同じメールの印 (受信箱と迷惑メールのフォルダのあいだで移したメールを 1 通として扱う)。Message-ID があればそれ、なければ差出人・受け取った日時
 * (IMAP の INTERNALDATE。フォルダを移しても変わらない)・件名 (迷惑メールの印を外したもの) から作る短いハッシュ
 */
export function mailIdentity(messageId: string | undefined, m: { fromAddress?: string; subject?: string }, at: string): string {
  const id = (messageId ?? "").trim().replace(/^<+|>+$/g, "").trim().toLowerCase();
  const basis = id ? `i:${id}` : `f:${(m.fromAddress ?? "").trim().toLowerCase()}|${at}|${(stripSpamTag(m.subject).subject ?? "").trim()}`;
  return createHash("sha1").update(basis).digest("hex").slice(0, 16);
}

/** メールの添付ファイル (の名前と種類) を bodyStructure から集める */
export function attachmentNames(node: MessageStructureObject | undefined, out: string[] = []): string[] {
  if (!node) return out;
  const name = node.dispositionParameters?.filename || node.parameters?.name;
  const t = (node.type || "").toLowerCase();
  if (name && (node.disposition === "attachment" || node.disposition === "inline" || /^(application\/pdf|image\/)/.test(t))) out.push(name);
  else if (!name && t === "application/pdf") out.push("document.pdf");
  for (const c of node.childNodes ?? []) attachmentNames(c, out);
  return out;
}

export interface InboundMailConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  mailbox: string;
  /** どの環境変数を使っているか (画面の表示) */
  source: "INBOUND_MAIL_*" | "SMTP_*";
}

export function inboundMailConfig(): InboundMailConfig | null {
  if (/^(off|false|0|no)$/i.test(env("INBOUND_MAIL"))) return null;
  const own = env("INBOUND_MAIL_HOST");
  const host = own || env("SMTP_HOST").replace(/^smtp\./i, "imap.");
  const user = env("INBOUND_MAIL_USER") || env("SMTP_USER");
  const pass = env("INBOUND_MAIL_PASSWORD") || env("SMTP_PASSWORD");
  if (!host || !user || !pass) return null;
  const port = Number(env("INBOUND_MAIL_PORT")) || 993;
  // 暗号化: 993 は最初から TLS、143 はサーバーが対応していれば STARTTLS。INBOUND_MAIL_SECURE=false は試験用のサーバーだけ
  const secureEnv = env("INBOUND_MAIL_SECURE").toLowerCase();
  const secure = secureEnv ? !/^(false|0|no|off)$/.test(secureEnv) : port !== 143;
  return { host, port, secure, user, pass, mailbox: env("INBOUND_MAIL_MAILBOX") || "INBOX", source: own ? "INBOUND_MAIL_*" : "SMTP_*" };
}

/** このシステムが送るときのアドレス (自分の送信の控えを受信に数えない) */
function selfAddresses(cfg: InboundMailConfig): string[] {
  const from = env("MAIL_FROM");
  const m = from.match(/<([^>]+)>/);
  return [cfg.user, m ? m[1] : from].filter((a) => a.includes("@"));
}

function header(p: ParsedMail, name: string): string | undefined {
  const v = p.headers.get(name);
  if (v === undefined || v === null) return undefined;
  return typeof v === "string" ? v : typeof v === "object" && "text" in (v as object) ? String((v as { text?: string }).text ?? "") : String(v);
}

function listHas(p: ParsedMail, key: string): boolean {
  const v = p.headers.get("list");
  return Boolean(v && typeof v === "object" && key in (v as object)) || p.headers.has(`list-${key}`);
}

/** mailparser の結果 → 記録に使う項目 */
export function toMailLike(p: ParsedMail): MailLike {
  const from = p.from?.value?.[0];
  const html = typeof p.html === "string" ? p.html : "";
  const text = p.text?.trim() || html.replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li)>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  return {
    fromAddress: from?.address,
    fromName: from?.name,
    subject: p.subject,
    text,
    date: p.date && !Number.isNaN(p.date.getTime()) ? p.date.toISOString() : undefined,
    autoSubmitted: header(p, "auto-submitted"),
    precedence: header(p, "precedence"),
    // mailparser は List-Id・List-Unsubscribe などを 1 つの "list" (id・unsubscribe…) にまとめる
    listId: listHas(p, "id"),
    listUnsubscribe: listHas(p, "unsubscribe"),
  };
}

export interface MailPollResult {
  ok: boolean;
  skipped?: "disabled" | "not_configured" | "throttled" | "running";
  recorded?: number;
  baseline?: boolean;
  /** 届いた見積書として取り込んだメール */
  quotes?: number;
  /** 経理のメール (PayPay・請求書) として取り込んだメール */
  finance?: number;
  /** ホームページのお問い合わせとして問合せ登録に取り込んだメール */
  forms?: number;
  /** 登録のない差出人のため記録しなかったメール (自社のドメインのなりすましを含む) */
  ignored?: number;
  error?: string;
}

/** 本文の先頭 (届いた見積書に残す) */
function mailBodyPreview(text: string | undefined): string {
  return (text ?? "").replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 1000);
}

const g = globalThis as typeof globalThis & { __ichijoyaInboundMail?: { running: boolean; last: number } };
const state = (g.__ichijoyaInboundMail ??= { running: false, last: 0 });

/** 接続の誤りを社員に分かる言葉にする (パスワードなどは出さない) */
function mailError(err: unknown): string {
  const e = err as { authenticationFailed?: boolean; code?: string; message?: string; responseText?: string };
  if (e?.authenticationFailed) return "メールサーバーにログインできませんでした (ユーザー名・パスワードを確かめてください)";
  if (e?.code === "ENOTFOUND") return "メールサーバーが見つかりません (INBOUND_MAIL_HOST・SMTP_HOST を確かめてください)";
  if (e?.code === "ETIMEDOUT" || e?.code === "ECONNREFUSED" || e?.code === "ECONNRESET") return `メールサーバーに接続できませんでした (${e.code})`;
  return `メールの受信に失敗しました: ${(e?.responseText || e?.message || String(err)).slice(0, 160)}`;
}

/**
 * 新しいメールを読んで記録する。force = 間隔の制限を無視する (設定の「今すぐ確認」・定期実行)
 */
export async function pollInboundMail(opts: { force?: boolean } = {}): Promise<MailPollResult> {
  const cfg = inboundMailConfig();
  if (!cfg) return { ok: false, skipped: "not_configured" };
  const db0 = await syncDb();
  const set0 = inboundSettings(db0);
  /** メールを記録して通知する (オフなら見積書の取り込みだけ) */
  const notify = Boolean(set0.mailEnabled);
  const quotesOn = quoteMailOn(set0);
  const financeOn = financeMailOn(set0);
  const formOn = formMailOn(set0);
  if (!notify && !quotesOn && !financeOn && !formOn) return { ok: true, skipped: "disabled" };
  if (state.running) return { ok: true, skipped: "running" };
  const st = inboundMailState(db0);
  const now = Date.now();
  // ほかのサーバー (本番・テスト・開発) と重ならないように、保存した最後の実行の時刻でも間隔を守る
  if (!opts.force && st.lastRunAt && now - Date.parse(st.lastRunAt) < THROTTLE_MS) return { ok: true, skipped: "throttled" };
  state.running = true;
  state.last = now;
  const runAt = new Date(now).toISOString();
  const client = new ImapFlow({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: { user: cfg.user, pass: cfg.pass }, logger: false, disableAutoIdle: true, connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 45_000 });
  try {
    await client.connect();
    // Xserver のメールサーバーは読み取り専用で開いたとき (EXAMINE) に次の UID (UIDNEXT) を返さないため、STATUS でも聞いておく
    // (返さないまま進めると、読んだところ (lastUid) が残らず、毎回「最初の 1 回」になっていた。2026-12-01 の本番で分かった)
    const stat = await client.status(cfg.mailbox, { uidNext: true }).catch(() => undefined);
    const lock = await client.getMailboxLock(cfg.mailbox, { readOnly: true });
    let recorded = 0;
    let ignored = 0;
    let baseline = false;
    const formJobs: WebFormMailJob[] = [];
    const formUids = new Set<number>();
    /** 取り込み済みのメールの印 (受信箱と迷惑メールのフォルダのあいだで移したメールを重ねない) */
    const seen = new Set(st.seen ?? []);
    const quoteJobs: IncomingQuote[] = [];
    const financeJobs: FinanceMailJob[] = [];
    const pushes: MailPush[] = [];
    try {
      const box = client.mailbox;
      if (!box) throw new Error("メールボックスを開けませんでした");
      const uidValidity = String(box.uidValidity);
      const uidNext = Number.isFinite(box.uidNext) ? box.uidNext : Number(stat ? stat.uidNext : undefined);
      if (!Number.isFinite(uidNext)) throw new Error("メールボックスの次の番号 (UIDNEXT) を取得できませんでした");
      const top = Math.max(0, uidNext - 1);
      let uids: number[];
      if (st.uidValidity !== uidValidity || typeof st.lastUid !== "number") {
        // 最初の 1 回 (または起点の作り直し): 直近 24 時間の 20 通まで
        baseline = true;
        const since = new Date(now - 24 * 3600 * 1000);
        const found = (await client.search({ since }, { uid: true })) || [];
        uids = found.filter((u) => u <= top).sort((a, b) => a - b).slice(-FIRST_RUN_MAX);
      } else {
        const last = st.lastUid;
        if (top <= last) uids = [];
        else {
          const found = (await client.search({ uid: `${last + 1}:*` }, { uid: true })) || [];
          uids = found.filter((u) => u > last).sort((a, b) => a - b).slice(0, PER_RUN);
        }
      }
      const parsed: { uid: number; at: string; mail: MailLike; auth: SenderAuthResult; ident: string; spam: boolean }[] = [];
      const quoteMails: { uid: number; at: string; mail: MailLike; needsWords?: boolean; ident: string }[] = [];
      const financeMails: { uid: number; at: string; mail: MailLike; kind: FinanceMailKind; links: string[]; auth: SenderAuthResult }[] = [];
      // 送信元の確認 (なりすまし): 会社のメールサーバー (INBOUND_MAIL_AUTHSERV。既定は Xserver) が付けた Authentication-Results
      const authserv = authservList(env("INBOUND_MAIL_AUTHSERV"));
      // 自社のドメイン (info@ と送信元のアドレス。自社のドメインを名乗るなりすましを見分ける・ホームページのフォームのメール)
      const ownDomains = ownDomainsOf([cfg.user, env("MAIL_FROM")]);
      const customerAddrs = new Set(db0.customers.map((c) => (c.email ?? "").trim().toLowerCase()).filter(Boolean));
      if (uids.length) {
        for await (const m of client.fetch(uids.join(","), { uid: true, internalDate: true, bodyStructure: true, source: { maxLength: SOURCE_MAX } }, { uid: true })) {
          if (!m.source) continue;
          try {
            const p = await simpleParser(m.source);
            const internal = m.internalDate ? new Date(m.internalDate) : undefined;
            const mail = toMailLike(p);
            // 迷惑メールの印 ([SPAM] など) は見分ける前に 1 回だけ外す (印は届いたメッセージの一覧の「迷惑メール」の印にする)
            const tag = stripSpamTag(mail.subject);
            mail.subject = tag.subject;
            const at = internal && !Number.isNaN(internal.getTime()) ? internal.toISOString() : mail.date ?? runAt;
            // 迷惑メールのフォルダから移したメール (そちらで取り込み済み) は重ねない
            const ident = mailIdentity(p.messageId, mail, at);
            if (seen.has(ident)) continue;
            seen.add(ident);
            const auth = senderAuth(authResultsOf(p.headerLines), mail.fromAddress, authserv);
            parsed.push({ uid: m.uid, at, mail, auth, ident, spam: tag.spam });
            const fileNames = attachmentNames(m.bodyStructure);
            const fromSelf = selfAddresses(cfg).some((a) => a.toLowerCase() === (mail.fromAddress ?? "").trim().toLowerCase());
            // ホームページのお問い合わせのフォーム → 問合せ登録の確認待ち (ほかの取り込み・通知には重ねない)
            if (formOn && !baseline && !fromSelf && isWebFormMail(mail, ownDomains, auth.result)) {
              formUids.add(m.uid);
              formJobs.push({ sourceKey: `mail_${uidValidity}_${m.uid}`, mailKey: ident, receivedAt: at, fromAddress: mail.fromAddress, replyTo: p.replyTo?.value?.[0]?.address, subject: mail.subject, text: (mail.text ?? "").slice(0, 20000), ...(tag.spam ? { junk: true } : {}) });
              continue;
            }
            // 経理のメール (PayPay の決済・入金のお知らせ・仕入先の請求書・Web の請求書のお知らせ)。見積書より先に見分ける
            let fin: FinanceMailKind | undefined;
            if (financeOn && !baseline && !fromSelf && financeMails.length < FINANCE_PER_RUN) {
              const like = { ...mail, fileNames, bulk: isBulkMail(mail) };
              fin = isPayPayMail(like) ? "paypay" : isTimesPayMail(like) ? "timespay" : billMailKind(like, db0.suppliers);
              if (fin) financeMails.push({ uid: m.uid, at, mail, kind: fin, links: htmlLinks(typeof p.html === "string" ? p.html : undefined), auth });
            }
            if (!fin && (quotesOn || financeOn) && !baseline && !fromSelf && quoteMails.length < QUOTE_PER_RUN) {
              const bulk = isBulkMail(mail);
              if (quotesOn && isQuoteMail({ ...mail, fileNames, bulk }, db0.suppliers)) quoteMails.push({ uid: m.uid, at, mail, ident });
              // 件名・本文・ファイル名に言葉のない PDF (協力業者様がスキャナーの名前のまま送ったなど): PDF の文字で確かめる。お客様からのメールは除く
              else if (!bulk && fileNames.some((n) => /\.pdf$/i.test(n)) && !customerAddrs.has((mail.fromAddress ?? "").trim().toLowerCase())) quoteMails.push({ uid: m.uid, at, mail, needsWords: true, ident });
            }
          } catch (err) {
            console.warn("[inbound-mail] parse failed:", m.uid, (err as Error).message);
          }
        }
      }
      // 協力業者様の見積書のメール: 1 通まるごと読み直して添付ファイルを取り出す
      for (const q of quoteMails) {
        try {
          const full = await client.fetchOne(String(q.uid), { uid: true, source: { maxLength: QUOTE_SOURCE_MAX } }, { uid: true });
          if (!full || !full.source) continue;
          const p = await simpleParser(full.source);
          const files = (p.attachments ?? []).filter((a) => a.content && a.size <= INBOX_FILE_MAX).map((a) => ({ name: a.filename || "attachment", bytes: Buffer.from(a.content) }));
          if (!files.length) continue;
          const addr = (q.mail.fromAddress ?? "").trim().toLowerCase();
          // 迷惑メールのフォルダから移したメールで、そちらで見積書として取り込み済み (この仕組みより前の取り込み)
          if (hasInboxMail(db0, { fromDetail: addr, receivedAt: q.at })) continue;
          // 仕入先マスタのメール・請求書を送ってくるアドレス・「メールを表示する差出人」で仕入先につないだアドレス
          const supplier = addr ? matchMailSender(db0, addr).supplier : undefined;
          quoteJobs.push({ via: "mail", sourceKey: `mail_${uidValidity}_${q.uid}`, receivedAt: q.at, from: supplier?.name || q.mail.fromName || addr || "差出人不明", fromDetail: addr || undefined, supplierId: supplier?.id, ...(addr ? { senderKey: `m:${addr}` } : {}), ...(q.needsWords ? { needsWords: true } : {}), subject: q.mail.subject, body: mailBodyPreview(q.mail.text), files });
        } catch (err) {
          console.warn("[inbound-mail] quote attachments failed:", q.uid, (err as Error).message);
        }
      }
      // 経理のメール: 請求書・タイムズペイのお知らせは 1 通まるごと読み直して添付ファイルを取り出す。PayPay の知らせ・Web の請求書のお知らせは本文だけ
      for (const f of financeMails) {
        const addr = (f.mail.fromAddress ?? "").trim().toLowerCase();
        // 仕入先のメール・「請求書・領収書の受け取り方」で登録した送信元 (src/lib/bills/senders.ts)
        const supplier = addr ? supplierBySender(db0.suppliers, addr)?.supplier : undefined;
        const job: FinanceMailJob = { kind: f.kind, sourceKey: `mail_${uidValidity}_${f.uid}`, receivedAt: f.at, fromAddress: addr || undefined, fromName: f.mail.fromName, subject: f.mail.subject, text: (f.mail.text ?? "").slice(0, 20000), links: f.links, files: [], auth: f.auth, ...(supplier ? { supplierId: supplier.id } : {}) };
        // 請求書・タイムズペイのお知らせ (振込明細などの添付) は 1 通まるごと読み直して添付ファイルを取り出す。なりすましの疑いのあるメールは読み直さない
        if (f.kind === "bill" || (f.kind === "timespay" && f.auth.result !== "fail")) {
          try {
            const full = await client.fetchOne(String(f.uid), { uid: true, source: { maxLength: QUOTE_SOURCE_MAX } }, { uid: true });
            if (!full || !full.source) continue;
            const p = await simpleParser(full.source);
            job.files = (p.attachments ?? []).filter((a) => a.content && a.size <= INBOX_FILE_MAX).map((a) => ({ name: a.filename || "attachment", bytes: Buffer.from(a.content) }));
            if (!job.links.length) job.links = htmlLinks(typeof p.html === "string" ? p.html : undefined);
          } catch (err) {
            console.warn("[inbound-mail] bill attachments failed:", f.uid, (err as Error).message);
            continue;
          }
        }
        financeJobs.push(job);
      }
      // 読んだところまで進める (読めなかったメールで止まらないように)。最初の 1 回は今の最後まで
      const nextLast = baseline ? top : Math.max(st.lastUid ?? 0, ...uids);
      const self = selfAddresses(cfg);
      // 経理のメール (請求書・PayPay のお知らせ)・届いた見積書は、それぞれの画面 (請求書の受信箱・決済の照合・届いた見積書) に取り込むので、
      // 通知の一覧・仕入先とのやりとりに重ねない (ホームページのフォームのメールは問合せ登録へ)
      const ownScreens = new Set([...financeMails.map((f) => f.uid), ...quoteMails.filter((q) => !q.needsWords).map((q) => q.uid), ...formUids]);
      const routed = new Set([...ownScreens, ...quoteMails.map((q) => q.uid)]);
      await mutate((db) => {
        pushes.length = 0;
        ignored = 0;
        recorded = 0;
        // 取り込んだメールの印 (このあと迷惑メールのフォルダに移されても重ねない)
        const remember: string[] = [];
        // 通知がオフでも、仕入先・協力業者のメール (発注の返信) は記録して発注した社員に知らせる (お客様のご要望 2026-12-09)
        for (const p of parsed.sort((a, b) => a.uid - b.uid)) {
          if (routed.has(p.uid)) remember.push(p.ident);
          if (ownScreens.has(p.uid) || (!notify && baseline)) continue;
          // 迷惑メールのフォルダで記録済みのメールを、メールソフトで受信箱に戻した (この仕組みより前の記録)
          if (hasMailItem(db, p.mail.fromAddress, p.at, p.mail.subject, "mailj_")) continue;
          const res = recordMail(db, p.mail, { id: `mail_${uidValidity}_${p.uid}`, at: p.at, selfAddresses: self, suppliersOnly: !notify, pushes, auth: p.auth, ownDomains, ...(p.spam ? { junk: true } : {}) });
          if (res === "recorded") recorded++;
          else if (res === "unregistered" || res === "forged") ignored++;
          if ((res === "recorded" || res === "duplicate") && !routed.has(p.uid)) remember.push(p.ident);
        }
        rememberSeenMails(db, remember);
        const cur = inboundMailState(db);
        // ほかのサーバーが先に進めていたら戻さない
        const keep = cur.uidValidity === uidValidity && typeof cur.lastUid === "number" && cur.lastUid > nextLast ? cur.lastUid : nextLast;
        setInboundMailState(db, { uidValidity, lastUid: keep, lastRunAt: runAt, lastOkAt: runAt, lastError: undefined, received: (cur.received ?? 0) + recorded });
      });
    } finally {
      lock.release();
    }
    // 迷惑メールのフォルダ (登録した差出人などのメールだけを拾う。失敗しても受信箱の結果は残す)
    try {
      recorded += await readJunkFolder(client, { cfg, notify, quotesOn, financeOn, formOn, runAt, formJobs, quoteJobs, financeJobs, pushes });
    } catch (err) {
      console.warn("[inbound-mail] junk folder failed:", (err as Error).message);
    }
    await client.logout().catch(() => undefined);
    if (pushes.length) pushLater(pushes);
    let quotes = 0;
    for (const job of quoteJobs) {
      // 言葉のない PDF のメール: PDF の文字に請求書の言葉があり、見積の言葉がなければ請求書として取り込む
      if (job.needsWords && financeOn) {
        let text = "";
        for (const f of job.files.filter((x) => x.bytes.subarray(0, 1024).toString("latin1").includes("%PDF-")).slice(0, 3)) text += `${await pdfToText(f.bytes)}\n`;
        if (hasBillWords(text) && !hasQuoteWords(text)) {
          financeJobs.push({ kind: "bill", sourceKey: job.sourceKey, receivedAt: job.receivedAt, fromAddress: job.fromDetail, fromName: job.from, subject: job.subject, text: job.body ?? "", links: [], files: job.files, ...(job.supplierId ? { supplierId: job.supplierId } : {}) });
          continue;
        }
      }
      if (!quotesOn) continue;
      quotes++;
      await intakeQuote(job).catch((err) => console.warn("[inbound-mail] quote intake failed:", job.sourceKey, (err as Error).message));
    }
    for (const job of financeJobs) await intakeFinanceMail(job).catch((err) => console.warn("[inbound-mail] finance intake failed:", job.kind, job.sourceKey, (err as Error).message));
    let forms = 0;
    for (const job of formJobs) {
      const res = await intakeWebFormMail(job).catch((err) => {
        console.warn("[inbound-mail] web form intake failed:", job.sourceKey, (err as Error).message);
        return "skipped" as const;
      });
      if (res === "created") forms++;
    }
    return { ok: true, recorded, baseline, quotes: quotes || undefined, finance: financeJobs.length || undefined, forms: forms || undefined, ignored: ignored || undefined };
  } catch (err) {
    const msg = mailError(err);
    console.warn("[inbound-mail]", msg);
    client.close();
    await mutate((db) => setInboundMailState(db, { lastRunAt: runAt, lastError: msg })).catch(() => undefined);
    return { ok: false, error: msg };
  } finally {
    state.running = false;
  }
}

/** 迷惑メールのフォルダの名前 (INBOUND_MAIL_JUNK → IMAP の \Junk のフォルダ)。ないとき・off のときは undefined */
async function junkMailboxOf(client: ImapFlow, inbox: string): Promise<string | undefined> {
  const name = env("INBOUND_MAIL_JUNK");
  if (/^(off|false|0|no)$/i.test(name)) return undefined;
  if (name) return name === inbox ? undefined : name;
  const list = await client.list().catch(() => []);
  const junk = list.find((b) => b.specialUse === "\\Junk")?.path;
  return junk && junk !== inbox ? junk : undefined;
}

/** 1 通まるごと読み直して添付ファイル (と HTML のリンク) を取り出す (いま開いているフォルダ) */
async function fullAttachments(client: ImapFlow, uid: number): Promise<{ files: { name: string; bytes: Buffer }[]; html?: string } | undefined> {
  const full = await client.fetchOne(String(uid), { uid: true, source: { maxLength: QUOTE_SOURCE_MAX } }, { uid: true });
  if (!full || !full.source) return undefined;
  const p = await simpleParser(full.source);
  return { files: (p.attachments ?? []).filter((a) => a.content && a.size <= INBOX_FILE_MAX).map((a) => ({ name: a.filename || "attachment", bytes: Buffer.from(a.content) })), html: typeof p.html === "string" ? p.html : undefined };
}

/**
 * 迷惑メールのフォルダを読む (お客様のご要望 2026-12-11「■15」)。拾うのは次のメールだけで、ほかは記録も「登録のない差出人」の一覧への記録もしない:
 * 登録した差出人 (お客様・仕入先・協力業者・メールを表示する差出人・社員) のメール / ホームページのお問い合わせのフォーム /
 * 送信元の確認が通った PayPay・タイムズペイのお知らせ / 仕入先の送信元からの請求書・見積書 (送信元を確かめられたものだけ)。
 * 記録したメールには「迷惑メールフォルダに届きました」の印。DMARC に失敗したメール (なりすまし) は拾わない。
 * 同じメールが受信箱にも届いていた (メールソフトで移した) ときは重ねない。
 * 見積書・請求書の数が 1 回の上限を超えたとき・添付ファイルを読めなかったときは、そのメールから先を次の回に読み直す (読めないメールは 3 回まで)。
 * 戻り値 = 記録した件数
 */
async function readJunkFolder(
  client: ImapFlow,
  ctx: { cfg: InboundMailConfig; notify: boolean; quotesOn: boolean; financeOn: boolean; formOn: boolean; runAt: string; formJobs: WebFormMailJob[]; quoteJobs: IncomingQuote[]; financeJobs: FinanceMailJob[]; pushes: MailPush[] },
): Promise<number> {
  const box = await junkMailboxOf(client, ctx.cfg.mailbox);
  if (!box) return 0;
  const stat = await client.status(box, { uidNext: true }).catch(() => undefined);
  const lock = await client.getMailboxLock(box, { readOnly: true });
  // 受信箱を読んだあとの最新 (受信箱で取り込んだメールの印を含む)
  const db0 = getDb();
  const st = inboundMailState(db0);
  const seen = new Set(st.seen ?? []);
  const self = selfAddresses(ctx.cfg);
  const authserv = authservList(env("INBOUND_MAIL_AUTHSERV"));
  const ownDomains = ownDomainsOf([ctx.cfg.user, env("MAIL_FROM")]);
  type Kept = { uid: number; at: string; mail: MailLike; auth: SenderAuthResult; ident: string; feedOnly: boolean };
  const keep: Kept[] = [];
  const forms: { uid: number; job: WebFormMailJob }[] = [];
  const quoteJobs: { uid: number; ident: string; job: IncomingQuote }[] = [];
  const financeJobs: { uid: number; ident: string; job: FinanceMailJob }[] = [];
  let uidValidity = "";
  let next = 0;
  /** ここから先 (この番号を含む) は次の回に読み直す */
  let cap = Number.POSITIVE_INFINITY;
  let retry: { uid: number; n: number } | undefined;
  try {
    const mb = client.mailbox;
    if (!mb) return 0;
    uidValidity = String(mb.uidValidity);
    const uidNext = Number.isFinite(mb.uidNext) ? mb.uidNext : Number(stat ? stat.uidNext : undefined);
    if (!Number.isFinite(uidNext)) return 0;
    const top = Math.max(0, uidNext - 1);
    const prev = st.junk;
    if (!prev || prev.mailbox !== box || prev.uidValidity !== uidValidity) {
      // 最初の 1 回 (またはフォルダが作り直された): いまの最後の番号から先だけを読む
      next = top;
    } else {
      next = prev.lastUid;
      if (top > prev.lastUid) {
        const found = (await client.search({ uid: `${prev.lastUid + 1}:*` }, { uid: true })) || [];
        const uids = found.filter((u) => u > prev.lastUid).sort((a, b) => a - b).slice(0, JUNK_PER_RUN);
        if (uids.length) {
          next = uids[uids.length - 1];
          type Heavy = { uid: number; at: string; mail: MailLike; auth: SenderAuthResult; ident: string } & (
            | { type: "quote"; supplierId: string; supplierName: string; addr: string }
            | { type: "finance"; kind: FinanceMailKind; links: string[]; supplierId?: string }
          );
          const heavy: Heavy[] = [];
          for await (const m of client.fetch(uids.join(","), { uid: true, internalDate: true, bodyStructure: true, source: { maxLength: SOURCE_MAX } }, { uid: true })) {
            if (!m.source) continue;
            try {
              const p = await simpleParser(m.source);
              const internal = m.internalDate ? new Date(m.internalDate) : undefined;
              const mail = toMailLike(p);
              // 迷惑メールの印 ([SPAM] など) は見分ける前に 1 回だけ外す
              mail.subject = stripSpamTag(mail.subject).subject;
              const at = internal && !Number.isNaN(internal.getTime()) ? internal.toISOString() : mail.date ?? ctx.runAt;
              const addr = (mail.fromAddress ?? "").trim().toLowerCase();
              if (!addr || self.some((a) => a.toLowerCase() === addr)) continue;
              // 受信箱で取り込み済みのメール (メールソフトで迷惑メールに移した)・同じ回に 2 通ある同じメール
              const ident = mailIdentity(p.messageId, mail, at);
              if (seen.has(ident)) continue;
              seen.add(ident);
              const auth = senderAuth(authResultsOf(p.headerLines), mail.fromAddress, authserv);
              // DMARC に失敗したメール (差出人のドメインを名乗るなりすまし) は拾わない
              if (auth.dmarcFail) continue;
              const key = `mailj_${uidValidity}_${m.uid}`;
              if (ctx.formOn && isWebFormMail(mail, ownDomains, auth.result)) {
                forms.push({ uid: m.uid, job: { sourceKey: key, mailKey: ident, junk: true, receivedAt: at, fromAddress: mail.fromAddress, replyTo: p.replyTo?.value?.[0]?.address, subject: mail.subject, text: (mail.text ?? "").slice(0, 20000) } });
                continue;
              }
              const verified = auth.result !== "fail";
              const fileNames = attachmentNames(m.bodyStructure);
              const like = { ...mail, fileNames, bulk: isBulkMail(mail) };
              const supplier = supplierBySender(db0.suppliers, addr)?.supplier;
              if (ctx.financeOn) {
                // PayPay・タイムズペイは送信元の確認が通ったものだけ (迷惑メールには偽のお知らせが多い)。
                // 請求書は登録した仕入先の送信元で、送信元を確かめられたものだけ (仕入先を名乗る偽の請求書・振込先の変更を取り込まない)
                const kind: FinanceMailKind | undefined = auth.result === "pass" && isPayPayMail(like) ? "paypay" : auth.result === "pass" && isTimesPayMail(like) ? "timespay" : supplier && verified ? billMailKind(like, db0.suppliers) : undefined;
                if (kind) {
                  heavy.push({ type: "finance", uid: m.uid, at, mail, auth, ident, kind, links: htmlLinks(typeof p.html === "string" ? p.html : undefined), supplierId: supplier?.id });
                  continue;
                }
              }
              const sender = matchMailSender(db0, addr);
              // 見積書も送信元を確かめられたものだけ (仕入先として案件の候補・差出人の覚えに使うため)
              if (ctx.quotesOn && sender.supplier && verified && isQuoteMail(like, db0.suppliers) && !hasInboxMail(db0, { fromDetail: addr, receivedAt: at })) {
                heavy.push({ type: "quote", uid: m.uid, at, mail, auth, ident, supplierId: sender.supplier.id, supplierName: sender.supplier.name, addr });
                continue;
              }
              if (sender.customer || sender.supplier || sender.entry || sender.staff) {
                if (verified || JUNK_UNVERIFIED_FEED) keep.push({ uid: m.uid, at, mail, auth, ident, feedOnly: !verified });
              }
            } catch (err) {
              console.warn("[inbound-mail] junk parse failed:", m.uid, (err as Error).message);
            }
          }
          // 見積書・請求書: 1 通まるごと読み直す (番号の順。上限を超えた・読めなかったメールから先は次の回)
          let quoteCount = 0;
          let financeCount = 0;
          for (const h of heavy.sort((a, b) => a.uid - b.uid)) {
            if (h.type === "quote" ? quoteCount >= QUOTE_PER_RUN : financeCount >= FINANCE_PER_RUN) {
              cap = h.uid;
              break;
            }
            const needsFull = h.type === "quote" || h.kind === "bill" || h.kind === "timespay";
            const full = needsFull ? await fullAttachments(client, h.uid).catch(() => undefined) : undefined;
            if (needsFull && !full) {
              const n = prev.retry?.uid === h.uid ? prev.retry.n + 1 : 1;
              if (n < JUNK_RETRY_MAX) {
                cap = h.uid;
                retry = { uid: h.uid, n };
                break;
              }
              // 何度読んでも添付ファイルを読めない: 仕入先の見積書・請求書は届いたメッセージの一覧に出して先へ進む (メールソフトで確かめていただく)
              console.warn("[inbound-mail] junk attachments failed, giving up:", h.uid);
              if (h.type === "quote" || h.kind === "bill") keep.push({ uid: h.uid, at: h.at, mail: h.mail, auth: h.auth, ident: h.ident, feedOnly: false });
              continue;
            }
            if (h.type === "quote") {
              quoteCount++;
              // 取り込める添付ファイルがない (大きすぎるなど): 届いたメッセージの一覧に出す
              if (!full?.files.length) {
                keep.push({ uid: h.uid, at: h.at, mail: h.mail, auth: h.auth, ident: h.ident, feedOnly: false });
                continue;
              }
              quoteJobs.push({ uid: h.uid, ident: h.ident, job: { via: "mail", sourceKey: `mailj_${uidValidity}_${h.uid}`, receivedAt: h.at, from: h.supplierName, fromDetail: h.addr, supplierId: h.supplierId, senderKey: `m:${h.addr}`, subject: h.mail.subject, body: mailBodyPreview(h.mail.text), files: full.files } });
            } else {
              financeCount++;
              const job: FinanceMailJob = { kind: h.kind, sourceKey: `mailj_${uidValidity}_${h.uid}`, receivedAt: h.at, fromAddress: (h.mail.fromAddress ?? "").trim().toLowerCase() || undefined, fromName: h.mail.fromName, subject: h.mail.subject, text: (h.mail.text ?? "").slice(0, 20000), links: h.links, files: [], auth: h.auth, ...(h.supplierId ? { supplierId: h.supplierId } : {}) };
              if (full) {
                job.files = full.files;
                if (!job.links.length) job.links = htmlLinks(full.html);
              }
              financeJobs.push({ uid: h.uid, ident: h.ident, job });
            }
          }
          if (Number.isFinite(cap)) next = Math.max(prev.lastUid, cap - 1);
        }
      }
    }
  } finally {
    lock.release();
  }
  // 次の回に読み直すメール (cap から先) はここでは何もしない
  const done = (uid: number) => uid < cap;
  for (const f of forms) if (done(f.uid)) ctx.formJobs.push(f.job);
  for (const q of quoteJobs) if (done(q.uid)) ctx.quoteJobs.push(q.job);
  for (const f of financeJobs) if (done(f.uid)) ctx.financeJobs.push(f.job);
  let recorded = 0;
  await mutate((db) => {
    recorded = 0;
    const remember = [...forms, ...quoteJobs, ...financeJobs].filter((x) => done(x.uid)).map((x) => ("ident" in x ? x.ident : x.job.mailKey ?? ""));
    for (const k of keep.filter((x) => done(x.uid)).sort((a, b) => a.uid - b.uid)) {
      // メールソフトで受信箱から迷惑メールに移したメール (この仕組みより前に受信箱で記録済み = 同じ差出人・同じ受け取った日時・同じ件名) は重ねない
      if (hasMailItem(db, k.mail.fromAddress, k.at, k.mail.subject)) continue;
      const res = recordMail(db, k.mail, { id: `mailj_${uidValidity}_${k.uid}`, at: k.at, selfAddresses: self, suppliersOnly: !ctx.notify, pushes: ctx.pushes, auth: k.auth, ownDomains, junk: true, ...(k.feedOnly ? { feedOnly: true } : {}) });
      if (res === "recorded") recorded++;
      if (res === "recorded" || res === "duplicate") remember.push(k.ident);
    }
    rememberSeenMails(db, remember);
    const cur = inboundMailState(db).junk;
    if (cur && cur.mailbox === box && cur.uidValidity === uidValidity && cur.lastUid > next) return; // ほかのサーバーが先に進めていたら戻さない
    setInboundMailState(db, { junk: { mailbox: box, uidValidity, lastUid: next, ...(retry ? { retry } : {}) } });
  });
  return recorded;
}

/** 経理のメールをそれぞれの取り込みに渡す */
async function intakeFinanceMail(job: FinanceMailJob): Promise<void> {
  if (job.kind === "paypay") await intakePayPayMail(job);
  else if (job.kind === "timespay") await intakeTimesPayMail(job);
  else await intakeBillMail(job);
}

/** 画面の読み込みから (2 分に 1 回まで。応答は待たない) */
export function triggerInboundMail(): void {
  const t = Date.now();
  if (state.running || t - state.last < THROTTLE_MS) return;
  const set = inboundSettings(getDb());
  if (!inboundMailConfig() || !(set.mailEnabled || quoteMailOn(set) || financeMailOn(set) || formMailOn(set))) return;
  state.last = t;
  pollInboundMail().catch((err) => console.warn("[inbound-mail] failed:", (err as Error).message));
}
