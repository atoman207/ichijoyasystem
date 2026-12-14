import "server-only";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { folderTag, inboundMailConfig, listMailFolders, toMailLike } from "@/lib/inbound/mail";
import { isMailId } from "@/lib/inbound/mail-access";
import { stripSpamTag } from "@/lib/inbound/mail-record";
import { authResultsOf, authservList, senderAuth, type SenderAuthResult } from "@/lib/inbound/mail-auth";

/**
 * 届いたメール 1 通の全文と添付ファイルを、会社のメールボックスから読み取り専用で読む
 * (お客様のご要望 2026-12-14「■2」: メールの管理をできるだけシステムの中で完結させる)
 * ------------------------------------------------------------
 * - システムには本文の先頭 (600 文字) と番号だけを残しているので、押したときにメールサーバーから読む (EXAMINE・BODY.PEEK = 既読・移動・削除をしない)
 * - 番号 = 届いたメッセージの ID: mail_<UIDVALIDITY>_<UID> (受信箱) / mailj_… (迷惑メール) / mailf_<フォルダの印>_… (メールソフトで分けたフォルダ)
 * - メールソフトでほかのフォルダに移したメールは番号が変わるため、差出人と受け取った日時 (移しても変わらない) でほかのフォルダを探す
 * - 読んだメールはサーバーのメモリに 10 分だけ置く (添付ファイルを開くときに読み直さない)
 */

const MAX_BYTES = 30 * 1024 * 1024;
const KEEP_MS = 10 * 60 * 1000;
const KEEP_MAX = 12;

export interface MailFile {
  name: string;
  type: string;
  size: number;
  bytes: Buffer;
}
export interface MailMessage {
  id: string;
  at: string;
  fromAddress?: string;
  fromName?: string;
  replyTo?: string;
  to?: string;
  cc?: string;
  subject?: string;
  text: string;
  files: MailFile[];
  auth: SenderAuthResult;
  /** 大きすぎて途中までしか読めなかった (添付ファイルが欠けていることがある) */
  cut?: boolean;
}
export type MailLoad = { ok: true; mail: MailMessage } | { ok: false; error: string };

const g = globalThis as typeof globalThis & { __ichijoyaMailView?: Map<string, { at: number; mail: MailMessage }> };
const cache = (g.__ichijoyaMailView ??= new Map());

const addrText = (v: unknown): string | undefined => {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  const t = list.map((x) => (x as { text?: string }).text ?? "").filter(Boolean).join(", ");
  return t ? t.slice(0, 500) : undefined;
};

/** 1 通を読む。hint = 記録にある差出人と受け取った日時 (ほかのフォルダに移したメールを探す) */
export async function loadMailMessage(id: string, hint: { fromAddress?: string; at: string }): Promise<MailLoad> {
  if (!isMailId(id)) return { ok: false, error: "メールの番号が正しくありません。" };
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.at > KEEP_MS) cache.delete(k);
  const hit = cache.get(id);
  if (hit) return { ok: true, mail: hit.mail };
  const cfg = inboundMailConfig();
  if (!cfg) return { ok: false, error: "メールサーバーの設定がないため、メールの全文を読めません。" };
  const parts = id.split("_");
  const uid = Number(parts[parts.length - 1]);
  const uidValidity = parts[parts.length - 2];
  const tag = parts[0] === "mailf" ? parts[1] : undefined;
  const client = new ImapFlow({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: { user: cfg.user, pass: cfg.pass }, logger: false, disableAutoIdle: true, connectionTimeout: 12_000, greetingTimeout: 12_000, socketTimeout: 30_000 });
  const read = async (box: string, find: () => Promise<number | undefined>): Promise<{ source: Buffer; at: string } | undefined> => {
    const lock = await client.getMailboxLock(box, { readOnly: true });
    try {
      const u = await find();
      if (!u) return undefined;
      const m = await client.fetchOne(String(u), { uid: true, internalDate: true, source: { maxLength: MAX_BYTES } }, { uid: true });
      if (!m || !m.source) return undefined;
      const d = m.internalDate ? new Date(m.internalDate) : undefined;
      return { source: m.source, at: d && !Number.isNaN(d.getTime()) ? d.toISOString() : hint.at };
    } finally {
      lock.release();
    }
  };
  try {
    await client.connect();
    const folders = await listMailFolders(client, cfg.mailbox);
    const home = parts[0] === "mail" ? cfg.mailbox : parts[0] === "mailj" ? folders.find((f) => f.main)?.path : folders.find((f) => folderTag(f.path) === tag)?.path;
    let got = home
      ? await read(home, async () => {
          const mb = client.mailbox;
          return mb && String(mb.uidValidity) === uidValidity ? uid : undefined;
        }).catch(() => undefined)
      : undefined;
    // 番号が同じでも別のメールなら使わない (フォルダを作り直したときなど)
    if (got && Math.abs(Date.parse(got.at) - Date.parse(hint.at)) > 1000) got = undefined;
    if (!got && hint.fromAddress) {
      const at = Date.parse(hint.at);
      for (const box of [cfg.mailbox, ...folders.map((f) => f.path)]) {
        got = await read(box, async () => {
          const found = (await client.search({ from: hint.fromAddress, since: new Date(at - 86_400_000), before: new Date(at + 2 * 86_400_000) }, { uid: true })) || [];
          if (!found.length) return undefined;
          for await (const m of client.fetch(found.slice(-50).join(","), { uid: true, internalDate: true }, { uid: true })) {
            const d = m.internalDate ? new Date(m.internalDate).getTime() : NaN;
            if (Math.abs(d - at) <= 1000) return m.uid;
          }
          return undefined;
        }).catch(() => undefined);
        if (got) break;
      }
    }
    await client.logout().catch(() => undefined);
    if (!got) return { ok: false, error: "メールサーバーにこのメールが見つかりませんでした (メールソフトで削除した・ごみ箱に移した可能性があります)。" };
    const p = await simpleParser(got.source);
    const like = toMailLike(p);
    const auth = senderAuth(authResultsOf(p.headerLines), like.fromAddress, authservList((process.env.INBOUND_MAIL_AUTHSERV ?? "").trim()));
    const mail: MailMessage = {
      id,
      at: got.at,
      fromAddress: like.fromAddress?.trim().toLowerCase(),
      fromName: like.fromName,
      replyTo: p.replyTo?.value?.[0]?.address?.trim().toLowerCase(),
      to: addrText(p.to),
      cc: addrText(p.cc),
      subject: stripSpamTag(like.subject).subject,
      text: (like.text ?? "").replace(/\r\n?/g, "\n").replace(/\n{4,}/g, "\n\n\n").trim().slice(0, 100_000),
      files: (p.attachments ?? [])
        .filter((a) => a.content && !(a.related && /^image\//.test(a.contentType) && a.size < 20_000))
        .slice(0, 40)
        .map((a, i) => ({ name: (a.filename || `添付ファイル${i + 1}`).replace(/[\\/\r\n]/g, "_").slice(0, 150), type: (a.contentType || "application/octet-stream").toLowerCase(), size: a.size, bytes: Buffer.from(a.content) })),
      auth,
      ...(got.source.length >= MAX_BYTES ? { cut: true } : {}),
    };
    cache.set(id, { at: now, mail });
    while (cache.size > KEEP_MAX) cache.delete(cache.keys().next().value!);
    return { ok: true, mail };
  } catch (err) {
    client.close();
    console.warn("[mail-view] failed:", (err as Error).message);
    return { ok: false, error: "メールサーバーからメールを読めませんでした。少し待ってからもう一度お試しください。" };
  }
}
