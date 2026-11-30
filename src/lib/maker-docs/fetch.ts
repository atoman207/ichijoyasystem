import "server-only";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";

/**
 * 外のサイトから資料を安全に取ってくる (メーカーの商品資料。第 2 段階 (2)(3))
 * ------------------------------------------------------------
 * - http / https だけ・ポートは 80 / 443 だけ。社内・サーバーの中のアドレス (127.0.0.1・10.x・192.168.x・169.254.x・::1 など) には繋がない
 *   (名前の引き直しで中のアドレスに変える攻撃を防ぐため、接続するときのアドレスを確かめる = lookup)
 * - 転送は 5 回まで (転送先も同じように確かめる)・20 秒・大きさの上限・種類 (Content-Type) の確認は呼び出し側
 * - 送るのは決まった User-Agent だけ (社員・お客様の情報は送らない)
 */

export class FetchError extends Error {}

const UA = "Mozilla/5.0 (compatible; IchijoyaDocs/1.0; +https://ichijoya-system.jp)";

function privateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const x = ip.toLowerCase();
  if (x === "::" || x === "::1") return true;
  if (x.startsWith("::ffff:")) return privateIp(x.slice(7));
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x);
}

/** 接続するアドレスを確かめる lookup (中のアドレスなら断る) */
const safeLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...(options as dns.LookupOptions), all: true }, (err, addresses) => {
    if (err) return callback(err, "", 4);
    const list = (addresses as unknown as dns.LookupAddress[]) ?? [];
    const bad = list.find((a) => privateIp(a.address));
    if (bad || !list.length) return callback(new FetchError("社内・サーバーの中のアドレスには接続できません。") as NodeJS.ErrnoException, "", 4);
    if ((options as dns.LookupOptions).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

export interface Fetched {
  url: string;
  status: number;
  contentType: string;
  bytes: Buffer;
}

export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new FetchError("URL の形が正しくありません。");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new FetchError("http・https の URL だけ取り込めます。");
  if (u.username || u.password) throw new FetchError("ユーザー名・パスワードの入った URL は使えません。");
  if (u.port && u.port !== "80" && u.port !== "443") throw new FetchError("ポートを指定した URL は使えません。");
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, "")) && privateIp(u.hostname.replace(/^\[|\]$/g, ""))) throw new FetchError("社内・サーバーの中のアドレスには接続できません。");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) throw new FetchError("社内・サーバーの中のアドレスには接続できません。");
  return u;
}

function once(u: URL, maxBytes: number, timeoutMs: number): Promise<{ status: number; location?: string; contentType: string; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(
      u,
      { method: "GET", lookup: safeLookup, headers: { "User-Agent": UA, Accept: "text/html,application/pdf,image/*;q=0.9,*/*;q=0.5", "Accept-Language": "ja,en;q=0.5" }, timeout: timeoutMs },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ status, location: String(res.headers.location), contentType, bytes: Buffer.alloc(0) });
        }
        const len = Number(res.headers["content-length"] ?? 0);
        if (len > maxBytes) {
          res.destroy();
          return reject(new FetchError(`ファイルが大きすぎます (${(len / 1048576).toFixed(1)} MB。${Math.floor(maxBytes / 1048576)} MB まで)。`));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (c: Buffer) => {
          total += c.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new FetchError(`ファイルが大きすぎます (${Math.floor(maxBytes / 1048576)} MB まで)。`));
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => resolve({ status, contentType, bytes: Buffer.concat(chunks) }));
        res.on("error", (e) => reject(new FetchError(`取得できませんでした (${e.message.slice(0, 80)})。`)));
      },
    );
    req.on("timeout", () => req.destroy(new FetchError("相手のサイトの応答に時間がかかりすぎました。")));
    req.on("error", (e) => reject(e instanceof FetchError ? e : new FetchError(`取得できませんでした (${(e as Error).message.slice(0, 80)})。`)));
    req.end();
  });
}

/** 取ってくる (転送をたどる)。status が 200 でなければ誤り */
export async function safeFetch(raw: string, opts: { maxBytes: number; timeoutMs?: number }): Promise<Fetched> {
  let u = checkUrl(raw);
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  for (let hop = 0; hop < 6; hop++) {
    const left = deadline - Date.now();
    if (left < 1000) throw new FetchError("相手のサイトの応答に時間がかかりすぎました。");
    const r = await once(u, opts.maxBytes, left);
    if (r.location) {
      if (hop === 5) throw new FetchError("転送が多すぎます。");
      u = checkUrl(new URL(r.location, u).toString());
      continue;
    }
    if (r.status === 401 || r.status === 403 || r.status === 429) throw new FetchError(`相手のサイトがシステムからの直接の取得を受け付けていません (${r.status})。ブラウザーで開いて保存し、「ファイルを取り込む」で取り込んでください (出典の URL も入れられます)。`);
    if (r.status !== 200) throw new FetchError(`相手のサイトが ${r.status} を返しました (ページがない・公開されていない可能性があります)。`);
    return { url: u.toString(), status: r.status, contentType: r.contentType, bytes: r.bytes };
  }
  throw new FetchError("転送が多すぎます。");
}

/** ファイルの中身から種類を決める (相手の Content-Type を信じない) */
export function sniffDoc(bytes: Buffer): { ext: string; type: string } | null {
  if (bytes.subarray(0, 1024).toString("latin1").includes("%PDF-")) return { ext: "pdf", type: "application/pdf" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: "jpg", type: "image/jpeg" };
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: "png", type: "image/png" };
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return { ext: "webp", type: "image/webp" };
  if (bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a") return { ext: "gif", type: "image/gif" };
  return null;
}

export const isHtml = (f: Fetched) => /text\/html|application\/xhtml/.test(f.contentType) || /^\s*(<!doctype html|<html)/i.test(f.bytes.subarray(0, 512).toString("utf8"));
