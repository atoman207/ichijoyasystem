import "server-only";
import { mutate, syncDb } from "@/lib/db/store";
import { readReception } from "@/lib/ai/reception";
import { withAiContext } from "@/lib/ai/usage";
import { aiIntakeSettings } from "@/lib/ai-intake";
import { toDateKey } from "@/lib/format";
import { normalizeReception, receptionHref } from "@/lib/reception";
import { newReceptionDoc, pushReceptionDoc } from "@/lib/reception-docs";
import { addInbound } from "@/lib/inbound/feed";
import { SYSTEM_USER } from "@/lib/notify/inbound";

/**
 * ホームページのお問い合わせのフォームのメール → 問合せ登録の確認待ち (お客様のご質問 2026-12-10「■15 メールの取り込み」)
 * ------------------------------------------------------------
 * 一畳屋様のホームページのお問い合わせは、フォームから info@ にメール (差出人 form@ichijoya.co.jp・件名「【一畳屋】ホームページからお問い合わせ」)
 * で届く。これまではメールソフトで読んで手で入力していた。src/lib/inbound/mail.ts がフォームのメール (senders.ts の isWebFormMail) を見分けて
 * ここに渡し、電話のシステムの受付 (/api/integrations/phone-call) と同じく、AI が内容を読み取って確認待ちの受付 (documents の kind = reception、
 * 入り方 = mail・入口 = web) にする。問い合わせ・お客様の登録は、担当者が問合せ登録の画面で確かめてから (AI の判定だけでは登録しない)。
 * フォームから届く営業・広告 (AI の内容の種類 = sales) も受付にはするが、ベルでは知らせない (届いたメッセージの一覧に「営業の可能性」)。
 * 受付の店舗は AI 受付の既定の店舗 (設定 → 外部連携・AI。既定は本部 = 本部・管理者の問合せ登録に出る)。同じメールは 1 件だけ (ID = doc_<メールの ID>)
 */

export interface WebFormMailJob {
  /** mail_<UIDVALIDITY>_<UID> (迷惑メールのフォルダは mailj_<UIDVALIDITY>_<UID>) */
  sourceKey: string;
  /**
   * 同じメールの印 (Message-ID などの短いハッシュ。mail.ts の mailIdentity)。受信箱と迷惑メールのフォルダのあいだで移したメールは
   * sourceKey が変わるので、これで 2 件目の受付を作らない
   */
  mailKey?: string;
  /** 迷惑メールのフォルダに届いた (件名に迷惑メールの印があった) メール。届いたメッセージの一覧に印を出す */
  junk?: boolean;
  /** form = ホームページのフォームのメール (自動) / mail = お客様から直接届いたメール (「メールの確認」で人が「問い合わせとして登録」を押した) */
  origin?: "form" | "mail";
  receivedAt: string;
  fromAddress?: string;
  fromName?: string;
  /** フォームに入力されたお客様のメール (返信先) */
  replyTo?: string;
  subject?: string;
  text: string;
}

/** AI に渡す文 (件名・届いた日時・返信先 + 本文) */
export function webFormText(job: Pick<WebFormMailJob, "subject" | "receivedAt" | "replyTo" | "text" | "origin" | "fromName">): string {
  const at = new Date(job.receivedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
  return [job.origin === "mail" ? `会社のメールに直接届いたメールです。${job.fromName ? `差出人の名前: ${job.fromName}` : ""}` : `ホームページのお問い合わせのフォームから届いたメールです。`, job.subject ? `件名: ${job.subject}` : "", `届いた日時: ${at}`, job.replyTo ? `返信先のメールアドレス: ${job.replyTo}` : "", "", job.text.trim()].filter((l, i) => l || i === 4).join("\n").slice(0, 20_000);
}

export async function intakeWebFormMail(job: WebFormMailJob): Promise<"created" | "duplicate" | "skipped"> {
  if (job.text.replace(/\s/g, "").length < 10) return "skipped";
  const id = `doc_${job.sourceKey}`.slice(0, 80);
  const db = await syncDb();
  const same = (d: { id: string; kind?: string; extracted?: Record<string, unknown> }) => d.id === id || (Boolean(job.mailKey) && d.kind === "reception" && d.extracted?._mailKey === job.mailKey);
  if (db.documents.some(same)) return "duplicate";
  const text = webFormText(job);
  const read = await withAiContext({ kind: "reception" }, () => readReception(db, { text, today: toDateKey(new Date(job.receivedAt)) }));
  if (!read.fields.email && job.replyTo) read.fields = normalizeReception({ ...read.fields, email: job.replyTo });
  const byMail = job.origin === "mail";
  const storeId = aiIntakeSettings(db).defaultStore;
  const stamp = new Date(job.receivedAt).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const created = await mutate((d) => {
    if (d.documents.some(same)) return false;
    const doc = newReceptionDoc({ id, uploadedBy: SYSTEM_USER, storeId, source: "mail", channel: byMail ? "email" : "web", fileName: `${byMail ? "メールのお問い合わせ" : "ホームページのお問い合わせ"} ${stamp}`, text, read });
    if (job.mailKey) doc.extracted = { ...(doc.extracted ?? {}), _mailKey: job.mailKey };
    pushReceptionDoc(d, doc, SYSTEM_USER);
    const f = read.fields;
    const sales = f.callType === "sales";
    addInbound(d, {
      id: job.sourceKey,
      channel: "email",
      at: job.receivedAt,
      from: f.customerName ? `${f.customerName} 様` : f.companyName || (byMail ? job.fromName || job.fromAddress || "メールのお問い合わせ" : "ホームページのお問い合わせ"),
      fromDetail: byMail ? job.fromAddress : "ホームページのフォーム",
      subject: f.summary || job.subject,
      text: f.detail || f.summary || job.text,
      storeId,
      href: receptionHref(id),
      ref: byMail ? "メール → 問合せ登録の確認待ち" : sales ? "ホームページのフォーム (営業の可能性)" : "ホームページのお問い合わせ → 問合せ登録の確認待ち",
      ...(sales && !byMail ? { bulk: true } : { party: "customer" as const }),
      ...(job.junk ? { junk: true } : {}),
    });
    return true;
  });
  return created ? "created" : "duplicate";
}
