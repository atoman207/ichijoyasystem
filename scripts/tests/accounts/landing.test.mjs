/**
 * ログインのあとの最初の画面のテスト (お客様のご要望 2026-12-01「ログイン後の初期画面は予定表」)
 *   node scripts/tests/accounts/landing.test.mjs   (npm run test:accounts)
 * - ログインのあとの移動先 (nextAfterLogin = session.ts の safeNext): 指定なし・/・使えない値は予定表、指定があればその画面
 * - ログイン済みの / の読み込み (opensHomeFromOutside): ブックマーク・アドレスバー・ほかのアプリのリンクは予定表へ、
 *   メニューの「ホーム」(画面の中の移動)・先読み・読み込み直し・システムの中のリンクはホームのまま
 * - proxy.ts・ログイン・公開ホーム・新規登録・確認用ログインが同じ LANDING_PATH を使う
 */
import fs from "node:fs";
import path from "node:path";
import { createJiti } from "jiti";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "../../..");
const jiti = createJiti(import.meta.url, { alias: { "@": path.join(root, "src") }, interopDefault: true });
const L = await jiti.import(path.join(root, "src/lib/landing.ts"));

let pass = 0;
const fails = [];
const ok = (c, m) => (c ? pass++ : (fails.push(m), console.log("  ✗", m)));
const eq = (a, b, m) => ok(a === b, `${m}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);

console.log("1. 最初の画面");
eq(L.LANDING_PATH, "/schedule", "最初の画面は予定表");

console.log("2. ログインのあとの移動先");
eq(L.nextAfterLogin(undefined), "/schedule", "指定なし");
eq(L.nextAfterLogin(null), "/schedule", "null");
eq(L.nextAfterLogin(""), "/schedule", "空");
eq(L.nextAfterLogin("/"), "/schedule", "/ (ホーム) は予定表");
eq(L.nextAfterLogin("/customers/c_1"), "/customers/c_1", "開こうとした画面に戻る");
eq(L.nextAfterLogin("/?period=today"), "/?period=today", "検索の文字つきのホームはそのまま");
eq(L.nextAfterLogin("/schedule?view=day&date=2026-12-02"), "/schedule?view=day&date=2026-12-02", "予定表の日");
eq(L.nextAfterLogin("//evil.example"), "/schedule", "外のサイト (//)");
eq(L.nextAfterLogin("/\\evil.example"), "/schedule", "外のサイト (/\\)");
eq(L.nextAfterLogin("https://evil.example/"), "/schedule", "外のサイト (https)");
eq(L.nextAfterLogin("/login"), "/schedule", "ログインに戻さない");
eq(L.nextAfterLogin("/login?next=/x"), "/schedule", "ログインに戻さない (検索の文字つき)");
eq(L.nextAfterLogin("/x\r\nSet-Cookie: a=b"), "/schedule", "改行");
// 2026-12-02 の点検: ブラウザーはタブ・改行を消し、\ を / として読むので、途中のタブ・\ でも外のサイトになる
eq(L.nextAfterLogin("/\t/evil.example"), "/schedule", "外のサイト (/<タブ>/)");
eq(L.nextAfterLogin("/%09/evil.example".replace("%09", "\t")), "/schedule", "外のサイト (%09 を読んだ形)");
eq(L.nextAfterLogin("/\x00/evil.example"), "/schedule", "制御文字");
{
  const SP = await jiti.import(path.join(root, "src/lib/site-path.ts"));
  const ML = await jiti.import(path.join(root, "src/lib/msg-link.ts"));
  eq(SP.isSitePath("/schedule?view=week&date=2026-12-02&store=koshi#x"), true, "同じサイトの場所 (検索の文字・#)");
  for (const bad of ["//evil", "/\\evil", "/\t/evil", "/\n/evil", "https://evil", "evil", "", undefined]) eq(SP.isSitePath(bad), false, `同じサイトの場所でない: ${JSON.stringify(bad)}`);
  eq(ML.splitMsgLink("保存しました [[予定表で確認]](/\\evil.example)").link, undefined, "知らせのボタンは外のサイトにしない (\\)");
  eq(ML.splitMsgLink("保存しました [[予定表で確認]](/schedule?view=week)").link?.href, "/schedule?view=week", "知らせのボタン (同じサイト)");
  // 戻り先を確かめるところは、すべて同じ判定 (isSitePath) を使う
  const uses = ["src/lib/actions/guards.ts", "src/lib/landing.ts", "src/lib/msg-link.ts", "src/lib/actions/schedule.ts", "src/app/(app)/schedule/new/page.tsx", "src/app/(app)/notices/[id]/open/route.ts"];
  for (const f of uses) ok(fs.readFileSync(path.join(root, f), "utf8").includes("isSitePath("), `${f} は isSitePath で確かめる`);
  const loose = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(e.name) && /returnTo\.startsWith\("\/"\) && !sp\.returnTo\.startsWith\("\/\/"\)/.test(fs.readFileSync(p, "utf8"))) loose.push(path.relative(root, p)); } };
  walk(path.join(root, "src"));
  eq(loose.join(", "), "", "returnTo を // だけで確かめている画面がない");
}

console.log("3. ログイン済みで / を開いたとき");
const H = (o) => ({ get: (k) => o[k.toLowerCase()] ?? null });
const html = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
// Chrome・Edge・Firefox・Safari 16.4 以降
ok(L.opensHomeFromOutside(H({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", "sec-fetch-site": "none", accept: html })), "ブックマーク・アドレスバー (none) → 予定表");
ok(L.opensHomeFromOutside(H({ "sec-fetch-dest": "document", "sec-fetch-site": "cross-site", referer: "https://line.me/", accept: html })), "ほかのアプリ・サイトのリンク (cross-site) → 予定表");
ok(!L.opensHomeFromOutside(H({ "sec-fetch-dest": "document", "sec-fetch-site": "same-origin", referer: "https://ichijoya-system.jp/schedule", accept: html })), "システムの中のリンクを新しいタブで (same-origin) → ホーム");
ok(!L.opensHomeFromOutside(H({ "sec-fetch-dest": "document", "sec-fetch-site": "none", "cache-control": "max-age=0", accept: html })), "読み込み直し (max-age=0) → ホーム");
ok(!L.opensHomeFromOutside(H({ "sec-fetch-dest": "document", "sec-fetch-site": "none", "cache-control": "no-cache", pragma: "no-cache", accept: html })), "強制の読み込み直し (no-cache) → ホーム");
ok(!L.opensHomeFromOutside(H({ "sec-fetch-dest": "empty", "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin", rsc: "1", accept: "*/*" })), "メニューの「ホーム」(画面の中の移動) → ホーム");
ok(!L.opensHomeFromOutside(H({ "sec-fetch-dest": "empty", "sec-fetch-site": "same-origin", rsc: "1", "next-router-prefetch": "1" })), "Next.js の先読み → ホーム");
// Sec-Fetch-* を送らない古いブラウザー
ok(L.opensHomeFromOutside(H({ accept: html })), "古いブラウザー: Referer なし → 予定表");
ok(!L.opensHomeFromOutside(H({ accept: html, referer: "https://ichijoya-system.jp/orders" })), "古いブラウザー: Referer あり → ホーム");
ok(!L.opensHomeFromOutside(H({ accept: "*/*", rsc: "1" })), "古いブラウザー: 画面の中の移動 → ホーム");
ok(!L.opensHomeFromOutside(H({ accept: "application/json" })), "文書でない読み込み → ホーム");
// Headers オブジェクトでも読める (proxy.ts は request.headers をそのまま渡す)
const real = new Headers({ "Sec-Fetch-Dest": "document", "Sec-Fetch-Site": "none", Accept: html });
ok(L.opensHomeFromOutside(real), "Headers (大文字のヘッダー名)");

console.log("4. 同じ LANDING_PATH を使う");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const proxy = read("src/proxy.ts");
ok(/pathname === "\/" && !request\.nextUrl\.search && opensHomeFromOutside\(request\.headers\)/.test(proxy), "proxy.ts: 検索の文字のない / だけを判定");
ok(/NextResponse\.redirect\(new URL\(LANDING_PATH, request\.url\)\)/.test(proxy), "proxy.ts: 予定表へ (Next.js が相対パスの Location に直す)");
ok(proxy.indexOf("opensHomeFromOutside(request.headers)") > proxy.indexOf("if (!hasSession)"), "proxy.ts: ログインしていない / は今までどおり公開ホーム");
ok(/return nextAfterLogin\(next\)/.test(read("src/lib/auth/session.ts")), "session.ts の safeNext");
const auth = read("src/lib/actions/auth.ts");
ok(/safeNext\(String\(formData\.get\("next"\) \?\? ""\)\)/.test(auth), "ログイン: 指定なしは safeNext の既定 (予定表)");
ok(/setSessionCookie\(user!\);\s*redirect\(LANDING_PATH\)/.test(auth), "確認用ログイン");
ok(/getSessionUser\(\)\) redirect\(LANDING_PATH\)/.test(read("src/app/home/page.tsx")), "ログイン済みの公開ホーム");
ok(/getSessionUser\(\)\) redirect\(LANDING_PATH\)/.test(read("src/app/signup/page.tsx")), "ログイン済みの新規登録");
ok(/start_url: "\/login"/.test(read("src/app/manifest.ts")), "ホーム画面のアプリはログインの画面から (ログイン済みなら予定表)");
ok(/canViewCompanySchedule\(user: User\): boolean \{\s*return user\.active;/.test(read("src/lib/auth/permissions.ts")), "予定表は有効な社員なら誰でも見られる (最初の画面で断られない)");

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) process.exit(1);
