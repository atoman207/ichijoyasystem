// 実行: node scripts/tests/finance/pdf-link.test.mjs (npm run test:finance に含む)
// 帳票の PDF の開き方 (お客様のご連絡 2026-12-01: 中央店のパソコンだけ印刷のアイコンが出ない = Edge のアプリとして開いていた)
import fs from "node:fs";
import path from "node:path";
import { imp, ok, eq, section, summary } from "../hr/harness.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const D = await imp("lib/device.ts");

const UA = {
  winEdge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0",
  winChrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  linux: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  chromebook: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  android: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36",
};
// [名前, 端末, 指の操作 (pointer: coarse), アプリ (standalone), システムの画面の中で見る]
const CASES = [
  ["中央店: Windows の Edge のアプリ", { userAgent: UA.winEdge, maxTouchPoints: 0 }, false, true, false],
  ["Windows の Edge のアプリ (タッチパネル)", { userAgent: UA.winEdge, maxTouchPoints: 10 }, true, true, false],
  ["Windows の Chrome のアプリ", { userAgent: UA.winChrome, maxTouchPoints: 0 }, false, true, false],
  ["Windows の Edge (ブラウザー)", { userAgent: UA.winEdge, maxTouchPoints: 0 }, false, false, false],
  ["Windows の Chrome (ブラウザー)", { userAgent: UA.winChrome, maxTouchPoints: 0 }, false, false, false],
  ["Mac のアプリ", { userAgent: UA.mac, maxTouchPoints: 0 }, false, true, false],
  ["Chromebook のアプリ", { userAgent: UA.chromebook, maxTouchPoints: 10 }, true, true, false],
  ["Linux のパソコンのアプリ", { userAgent: UA.linux, maxTouchPoints: 0 }, false, true, false],
  ["iPhone (ブラウザー)", { userAgent: UA.iphone, maxTouchPoints: 5 }, true, false, true],
  ["iPhone のホーム画面のアプリ", { userAgent: UA.iphone, maxTouchPoints: 5 }, true, true, true],
  ["iPad のホーム画面のアプリ", { userAgent: UA.ipad, maxTouchPoints: 5 }, true, true, true],
  ["iPad (Macintosh と名乗る) のアプリ", { userAgent: UA.mac, maxTouchPoints: 5 }, true, true, true],
  ["iPad のアプリ + マウス", { userAgent: UA.mac, maxTouchPoints: 5 }, false, true, true],
  ["iPad のブラウザー + マウス (今までどおり別のタブ)", { userAgent: UA.mac, maxTouchPoints: 5 }, false, false, false],
  ["Android (ブラウザー)", { userAgent: UA.android, maxTouchPoints: 5 }, true, false, true],
  ["Android のホーム画面のアプリ", { userAgent: UA.android, maxTouchPoints: 5 }, true, true, true],
  ["Android の「PC 版サイト」", { userAgent: UA.linux, maxTouchPoints: 5 }, true, false, true],
  ["Android の「PC 版サイト」のアプリ", { userAgent: UA.linux, maxTouchPoints: 5 }, true, true, true],
];

section("帳票の PDF: システムの画面の中で見る端末 (スマートフォン・タブレットだけ)");
for (const [name, nav, coarse, app, want] of CASES) eq(D.viewsPdfInApp(nav, coarse, app), want, `${name} → ${want ? "システムの画面の中" : "PDF を別のタブ・別の画面"}`);

section("スマートフォン・タブレットの開き方は以前 (指の操作かアプリなら画面の中) と同じ・変わるのはパソコンだけ");
for (const [name, nav, coarse, app] of CASES) {
  const before = coarse || app;
  if (!D.isPcDevice(nav, coarse)) eq(D.viewsPdfInApp(nav, coarse, app), before, `${name}: 以前と同じ`);
  else ok(!D.viewsPdfInApp(nav, coarse, app), `${name}: パソコンはいつも PDF`);
}
eq(D.isPcDevice({ userAgent: "" }, true), false, "分からない端末で指の操作 = スマートフォンとして扱う (以前と同じ)");

section("画面の部品");
const link = read("src/components/features/PdfLink.tsx");
ok(/viewsPdfInApp\(navigator, touch, app\)/.test(link) && !/!touch && !app/.test(link), "帳票のボタンは端末の見分けで決める (アプリかどうかだけで決めない)");
ok(/target="_blank" rel="noopener"/.test(link), "パソコンは別のタブ・別の画面");
ok(/html:not\(\[data-device="pc"\]\) \.hide-in-app/.test(read("src/app/globals.css")), "印刷・別のタブのボタンは、パソコンのアプリでは隠さない");
ok(!/^\s*\.hide-in-app \{/m.test(read("src/app/globals.css")), "端末を見ずに隠す決まりが残っていない");
ok(/dataset\.device = isPcDevice\(/.test(read("src/components/layout/AppShell.tsx")), "AppShell がパソコンの印を付ける");
ok(/noun="帳票"/.test(read("src/app/(app)/docs/view/page.tsx")) && !/>地図を/.test(read("src/components/maps/MapViewer.tsx")), "帳票の画面に「地図を押すと…」と出さない");

// 帳票の PDF を直接開くリンク (PdfLink を通さない = スマートフォンで戻れない) がない
const direct = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.tsx$/.test(e.name)) {
      for (const m of fs.readFileSync(p, "utf8").matchAll(/<(a|Link|LinkButton)\s[^>]*href=\{`\/api\/pdf\/(quotes|invoices|receipts|delivery|batch)/g)) direct.push(`${path.relative(root, p)}: ${m[0].slice(0, 80)}`);
    }
  }
})(path.join(root, "src"));
eq(direct, [], "帳票の PDF のボタンはすべて PdfLink");

summary();
