/**
 * システムから送る通常のメール (お客様のご質問 2026-12-11「■14」: 見積書・請求書・発注書の送信とは別に、
 * 通常のメールのやりとりもシステムの中で完結させたい)。
 * 画面は /mail/new (src/app/(app)/mail/new/page.tsx)、送信は src/lib/actions/mail.ts の sendOrdinaryMail。
 * ここは import のない純粋な関数だけ (宛先の読み取り・返信の件名と引用・署名・添付の確かめ)。
 */

/** 宛先は 5 件まで (1 通ずつ別々に送る = ほかの宛先は相手に見えない) */
export const MAIL_TO_MAX = 5;
/** 添付は 5 つ・合計 4 MB まで (画面から送れる大きさ 4.5 MB の中に本文も入るため) */
export const MAIL_FILES_MAX = 5;
export const MAIL_FILES_BYTES = 4 * 1024 * 1024;
export const MAIL_SUBJECT_MAX = 150;
export const MAIL_BODY_MAX = 10_000;

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;

/** 宛先の欄 (カンマ・読点・セミコロン・空白・改行で区切る。「名前 <アドレス>」も読む) */
export function parseMailRecipients(text: string | undefined): { list: string[]; bad: string[]; tooMany: boolean } {
  const list: string[] = [];
  const bad: string[] = [];
  const raw = (text ?? "").normalize("NFKC");
  // 「名前 <アドレス>」の名前は捨てて、アドレスだけにする
  const parts = raw.replace(/[^,、;\n<>]*<([^<>]+)>/g, " $1 ").split(/[\s,、;]+/).map((s) => s.trim()).filter(Boolean);
  for (const p of parts) {
    const a = p.replace(/^mailto:/i, "").toLowerCase();
    if (!EMAIL_RE.test(a)) {
      if (!bad.includes(p)) bad.push(p);
      continue;
    }
    if (!list.includes(a)) list.push(a);
  }
  return { list: list.slice(0, MAIL_TO_MAX), bad, tooMany: list.length > MAIL_TO_MAX };
}

/** 返信の件名 (すでに Re: で始まれば変えない) */
export function replySubject(subject: string | undefined): string {
  const s = (subject ?? "").trim();
  if (!s) return "Re: ";
  return /^(re|ｒｅ)\s*[:：]/i.test(s) ? s : `Re: ${s}`;
}

/** 返信の本文の下に付ける元のメール (システムに残っているのは本文の先頭だけ) */
export function replyQuote(item: { from: string; fromDetail?: string; at: string; subject?: string; text: string }): string {
  const at = new Date(item.at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const who = item.fromDetail && item.fromDetail !== item.from ? `${item.from} <${item.fromDetail}>` : item.from;
  const lines = item.text.split(/\r?\n/).map((l) => `> ${l}`);
  return [`----- ${at} ${who} さんからのメール -----`, ...(item.subject ? [`件名: ${item.subject}`] : []), ...lines].join("\n");
}

/** 本文の下の署名 (会社名・店舗・名前・電話) */
export function mailSignature(p: { company: string; store?: string; name: string; phone?: string; email?: string }): string {
  return ["--", [p.company, p.store].filter(Boolean).join(" "), p.name, ...(p.phone ? [`TEL ${p.phone}`] : []), ...(p.email ? [p.email] : [])].join("\n");
}

/** 添付のファイル名 (場所の文字・使えない文字を外す。空なら「添付」) */
export function cleanMailFileName(name: string | undefined): string {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  const s = base.replace(/[\u0000-\u001f<>:"|?*]/g, "").trim().slice(0, 120);
  return s || "添付";
}

/** 添付の確かめ (数・合計の大きさ)。問題がなければ undefined */
export function mailFilesProblem(files: readonly { name: string; size: number }[]): string | undefined {
  if (files.length > MAIL_FILES_MAX) return `添付できるのは ${MAIL_FILES_MAX} つまでです。`;
  const total = files.reduce((a, f) => a + f.size, 0);
  if (total > MAIL_FILES_BYTES) return `添付は合計 ${Math.round(MAIL_FILES_BYTES / 1024 / 1024)} MB までです (いま ${(total / 1024 / 1024).toFixed(1)} MB)。大きなファイルは分けて送ってください。`;
  return undefined;
}

/**
 * 返信を表示するために「メールを表示する差出人」に登録する宛先を決める。
 * - 自社のドメイン (社員・会社のアドレス) は登録しない (own)
 * - 登録済み (known) は重ねない
 * - 一覧の上限までの空き (room) を超えた分は登録しない (full = 画面で知らせる)
 */
export function replyRegisterPlan(addresses: readonly string[], opts: { ownDomains: readonly string[]; known: (address: string) => boolean; room: number }): { add: string[]; own: string[]; full: string[] } {
  const own = opts.ownDomains.map((d) => d.trim().toLowerCase()).filter(Boolean);
  const out = { add: [] as string[], own: [] as string[], full: [] as string[] };
  let room = Math.max(0, opts.room);
  for (const raw of addresses) {
    const a = raw.trim().toLowerCase();
    if (!a || out.add.includes(a) || out.own.includes(a) || out.full.includes(a)) continue;
    const domain = a.slice(a.lastIndexOf("@") + 1);
    if (own.includes(domain)) {
      out.own.push(a);
      continue;
    }
    if (opts.known(a)) continue;
    if (room <= 0) {
      out.full.push(a);
      continue;
    }
    out.add.push(a);
    room--;
  }
  return out;
}
