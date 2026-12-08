/**
 * 届いたメールの送信元の確かめ (なりすましの判定)
 * ------------------------------------------------------------
 * 会社のメールサーバー (Xserver) は、受け取ったメールのいちばん上に Authentication-Results を付ける
 * (DKIM の署名・SPF・DMARC を確かめた結果)。差出人 (From) の表示は誰でも書けるため、
 * 決済会社などを名乗るメールで記録を作るときは、この結果で差出人のドメインから届いたかを確かめる
 * (2026-12-07: 「PayPay <noreply@paypay.ne.jp>」を名乗る偽のメールが届いた = dkim=none・spf=none・dmarc=fail)。
 * - 見るのはいちばん上の Authentication-Results だけ (メールの中に偽の結果を書いても、自社のサーバーの結果がその上に付く)。
 *   それを付けたサーバー (authserv-id) が自社のメールサーバーでなければ「確かめられない」
 * - pass = DMARC が pass か、差出人のドメイン (またはそのサブドメイン・親のドメイン) の DKIM・SPF が pass
 * - fail = 自社のサーバーの結果があり、pass でない / none = 自社のサーバーの結果がない
 * import のないモジュール (テストで使う)
 */

export type SenderAuth = "pass" | "fail" | "none";

export interface SenderAuthResult {
  result: SenderAuth;
  /** 画面・記録に出す理由 */
  reason: string;
  /**
   * 差出人のドメインが DMARC を公開していて、その確認に失敗した (なりすましの強い印)。
   * DKIM・SPF を設定していない小さな会社のメール (fail だがなりすましとは限らない) と分けるため (仕入先の請求書のメールで使う)
   */
  dmarcFail?: boolean;
}

/** 自社のメールサーバー (authserv-id) の既定: Xserver のメールサーバー (sv708.xserver.jp など)。INBOUND_MAIL_AUTHSERV で変えられる */
export const DEFAULT_AUTHSERV = ["xserver.jp"];

interface AuthMethod {
  method: string;
  result: string;
  props: Record<string, string>;
}

const domainOf = (addr?: string): string => {
  const s = (addr ?? "").trim().toLowerCase().replace(/^.*</, "").replace(/>.*$/, "");
  const at = s.lastIndexOf("@");
  return (at >= 0 ? s.slice(at + 1) : s).replace(/\.$/, "");
};

/** 同じ組織のドメインか (同じ・どちらかがもう一方のサブドメイン) */
export function alignedDomain(a: string, b: string): boolean {
  const x = a.toLowerCase().replace(/\.$/, "");
  const y = b.toLowerCase().replace(/\.$/, "");
  if (!x || !y || !x.includes(".") || !y.includes(".")) return false;
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}

/** 括弧の注記 ((sv708.xserver.jp: domain of …)) を外す (入れ子も) */
function stripComments(s: string): string {
  let out = "";
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (depth === 0) out += ch;
      if (ch === "\\" && i + 1 < s.length) {
        if (depth === 0) out += s[i + 1];
        i++;
      } else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      if (depth === 0) out += ch;
    } else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
}

/** Authentication-Results の値 (「Authentication-Results:」のあと) を読む */
export function parseAuthResults(value: string): { authservId: string; methods: AuthMethod[] } {
  const v = stripComments(value.replace(/^\s*authentication-results\s*:/i, "").replace(/\r?\n[ \t]+/g, " "));
  const parts = v.split(";").map((p) => p.trim()).filter(Boolean);
  const authservId = (parts.shift() ?? "").split(/\s+/)[0].toLowerCase();
  const methods: AuthMethod[] = [];
  for (const p of parts) {
    const m = /^([a-z0-9_-]+)\s*=\s*([a-z0-9_-]+)(.*)$/i.exec(p);
    if (!m) continue;
    const props: Record<string, string> = {};
    for (const kv of m[3].matchAll(/([a-z0-9_.-]+)\s*=\s*("([^"]*)"|[^\s;]+)/gi)) props[kv[1].toLowerCase()] = (kv[3] ?? kv[2]).toLowerCase();
    methods.push({ method: m[1].toLowerCase(), result: m[2].toLowerCase(), props });
  }
  return { authservId, methods };
}

/** 自社のメールサーバーが付けた結果か */
export function trustedAuthserv(id: string, trusted: readonly string[] = DEFAULT_AUTHSERV): boolean {
  const x = id.toLowerCase();
  return Boolean(x) && trusted.some((t) => {
    const y = t.trim().toLowerCase().replace(/^\./, "");
    return Boolean(y) && (x === y || x.endsWith(`.${y}`));
  });
}

/** 環境の設定 INBOUND_MAIL_AUTHSERV (カンマ区切りのサーバー名・ドメイン) を読む */
export function authservList(raw: string | undefined): string[] {
  const list = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : DEFAULT_AUTHSERV;
}

/**
 * 送信元を確かめる
 * @param headers メールの Authentication-Results の値 (ヘッダーの上から順)
 * @param fromAddress 差出人 (From) のアドレス
 */
export function senderAuth(headers: readonly string[], fromAddress: string | undefined, trusted: readonly string[] = DEFAULT_AUTHSERV): SenderAuthResult {
  const from = domainOf(fromAddress);
  const top = headers[0];
  if (!top) return { result: "none", reason: "メールサーバーの送信元の確認の結果がありません" };
  const r = parseAuthResults(top);
  if (!trustedAuthserv(r.authservId, trusted)) return { result: "none", reason: "会社のメールサーバーの送信元の確認の結果がありません" };
  if (!from) return { result: "fail", reason: "差出人のアドレスが読めません" };
  const of = (name: string) => r.methods.filter((m) => m.method === name);
  const dmarc = of("dmarc");
  if (dmarc.some((m) => m.result === "pass" && (!m.props["header.from"] || alignedDomain(m.props["header.from"], from)))) return { result: "pass", reason: "DMARC: pass" };
  if (dmarc.some((m) => m.result === "fail")) return { result: "fail", reason: `差出人 (${from}) の送信元の確認に失敗しました (DMARC: fail)`, dmarcFail: true };
  const dkim = of("dkim").find((m) => m.result === "pass" && m.props["header.d"] && alignedDomain(m.props["header.d"], from));
  if (dkim) return { result: "pass", reason: `DKIM: pass (${dkim.props["header.d"]})` };
  const spf = of("spf").find((m) => {
    if (m.result !== "pass") return false;
    const mailfrom = m.props["smtp.mailfrom"] ? domainOf(m.props["smtp.mailfrom"]) : "";
    return Boolean(mailfrom) && alignedDomain(mailfrom, from);
  });
  if (spf) return { result: "pass", reason: "SPF: pass" };
  const seen = ["dkim", "spf"].map((n) => `${n.toUpperCase()}: ${of(n).map((m) => m.result).join("/") || "なし"}`).join("・");
  return { result: "fail", reason: `差出人 (${from}) から送られたことを確かめられませんでした (${seen})` };
}

/** mailparser の headerLines から Authentication-Results の値を上から順に取り出す */
export function authResultsOf(headerLines: readonly { key: string; line: string }[] | undefined): string[] {
  return (headerLines ?? []).filter((h) => h.key.toLowerCase() === "authentication-results").map((h) => h.line.replace(/^[^:]*:/, "").trim());
}
